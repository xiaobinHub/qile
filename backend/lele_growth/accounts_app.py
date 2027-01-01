"""Explicit FastAPI parent/admin application factories. Import never connects to DB.

Start with: uvicorn 'lele_growth.accounts_app:create_from_env' --factory --host 127.0.0.1
Set LELE_ACCOUNTS_CONFIG to an explicit config and LELE_SURFACE=parent|admin.
"""
from __future__ import annotations
import json
import os
import re
from pathlib import Path

from lele_growth.paths import WEB_ROOT

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, FileResponse, Response
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException

from lele_growth.child_service import ApiError, ChildService, initialize, bootstrap, import_child, SESSION_SECONDS
from lele_growth.storage import StoreError
from lele_growth.media_types import ImageResponse, MAX_IMAGE_BYTES

MAX_BODY_BYTES = 8 * 1024 * 1024
LIBRARY_COVER_ORIGINS = ' '.join((
    'https://s.fslib.com.cn', 'https://r1.wh-rfid.com',
    *(f'https://img{number}.doubanio.com' for number in range(1, 10)),
))


def reject_json_constant(value):
    raise ValueError('Non-finite JSON numbers are not accepted')


def create_app(config_path, surface='parent', *, secure_cookies=False):
    if surface not in ('parent','admin'):
        raise ApiError(503,'服务入口配置无效。')
    service=ChildService(config_path)
    production=service.config['environment']=='production'
    storage=service.config['_object_storage']
    avatar_origin = f" https://{storage['bucket']}.oss-{storage['region']}.aliyuncs.com" if storage and storage['provider']=='oss' else ''
    cover_origins = f' {LIBRARY_COVER_ORIGINS}' if surface == 'parent' else ''
    dictionary_audio = ' https://dict.youdao.com/dictvoice' if surface == 'parent' else ''
    # An opt-in HTTPS development listener can share the host with HTTP on another port.
    secure_cookies = production or secure_cookies
    cookie_name=('__Host-' if secure_cookies else '')+'lele_'+surface
    app=FastAPI(docs_url=None,redoc_url=None,openapi_url=None)
    app.state.service=service
    app.state.surface=surface
    from lele_growth.plugins.dev_mode import DevRegistry, mount_proxy
    development = DevRegistry(service.config)
    mount_proxy(app, service, development, surface, cookie_name)

    @app.exception_handler(ApiError)
    async def api_error(request,error):
        content={'error':error.error}
        if error.kind: content['kind']=error.kind
        if error.dispatch_state: content['dispatchState']=error.dispatch_state
        return JSONResponse(content,status_code=error.status,headers={'Retry-After':'5'} if error.kind=='plugin_updating' else None)

    @app.exception_handler(StoreError)
    async def store_error(request,error):
        return JSONResponse({'error':error.message},status_code=int(error.status))

    @app.exception_handler(HTTPException)
    async def http_error(request,error):
        return JSONResponse({'error':'接口不存在。' if error.status_code==404 else '请求无法处理。'},status_code=error.status_code)

    @app.middleware('http')
    async def headers(request,call_next):
        response=await call_next(request)
        response.headers['Cache-Control']='private, no-store' if '/assets/' in request.url.path else 'no-store'
        response.headers['X-Content-Type-Options']='nosniff'
        response.headers['Referrer-Policy']='same-origin'
        response.headers['X-Frame-Options']='DENY'
        if 'Content-Security-Policy' not in response.headers: response.headers['Content-Security-Policy']=f"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://mp.mison.cn https://file.mison.cn{avatar_origin}{cover_origins}; connect-src 'self' https://file.mison.cn; media-src 'self' https://mp.mison.cn https://file.mison.cn{dictionary_audio}; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        if production: response.headers['Strict-Transport-Security']='max-age=31536000'
        return response

    @app.get('/api/health')
    @app.get('/health')
    def health():
        from lele_growth.plugins.manifest import FRONTEND_API_MINOR, PLATFORM_API_MINOR
        status={'environment':service.config['environment'],'service':'lele-task-manager','storage':'postgres','platformMinor':PLATFORM_API_MINOR,'frontendMinor':FRONTEND_API_MINOR}
        try:
            service.transaction(lambda cur: cur.execute('SELECT 1'))
        except (ApiError,StoreError):
            return JSONResponse({**status,'ok':False,'databaseReady':False,'error':'数据库暂时无法访问。'},status_code=503)
        return {**status,'ok':True,'databaseReady':True}

    if surface == 'parent':
        @app.api_route('/api/children/{child_id}/plugins/english-learning/assets/{asset_id}', methods=['GET', 'HEAD'])
        def english_asset(child_id: str, asset_id: str, request: Request):
            from lele_growth.english_learning.media import read_generated
            content, mime = read_generated(service, child_id, asset_id, request.cookies.get(cookie_name))
            size = len(content)
            headers = {'Accept-Ranges': 'bytes', 'Content-Length': str(size)}
            if request.method == 'HEAD':
                return Response(media_type=mime, headers=headers)
            requested = request.headers.get('range')
            # Short learning clips fit in memory. Serve single ranges (including
            # Safari's initial probe) from the already authenticated, verified file.
            if requested and (match := re.fullmatch(r'bytes=(\d{0,18})-(\d{0,18})', requested)):
                first, last = match.groups()
                start = int(first) if first else max(0, size - int(last or 0))
                end = min(size - 1, int(last)) if first and last else size - 1
                if start > end:
                    return Response(status_code=416, headers={'Content-Range': f'bytes */{size}'})
                headers.update({'Content-Range': f'bytes {start}-{end}/{size}', 'Content-Length': str(end - start + 1)})
                return Response(content[start:end+1], media_type=mime, status_code=206, headers=headers)
            return Response(content, media_type=mime, headers=headers)

    @app.api_route('/api/{path:path}',methods=['GET','POST','PATCH','DELETE','PUT','OPTIONS'])
    async def api(path:str,request:Request):
        upload=re.fullmatch(r'children/([^/]+)/assets',path) if request.method=='POST' and surface=='parent' else None
        body_bytes=bytearray()
        async for chunk in request.stream():
            body_bytes.extend(chunk)
            if len(body_bytes)>(MAX_IMAGE_BYTES if upload else MAX_BODY_BYTES):
                raise ApiError(413,'提交内容过大。')
        if upload:
            result=await run_in_threadpool(service.media.upload,upload[1],bytes(body_bytes),request.headers.get('content-type','').split(';')[0].strip(),request.headers.get('x-upload-id'),request.headers.get('x-membership-version'),request.cookies.get(cookie_name),request.headers.get('x-csrf-token'),request.headers.get('origin'))
            return JSONResponse(result)
        try:
            body=json.loads(body_bytes, parse_constant=reject_json_constant) if body_bytes else {}
        except (ValueError,UnicodeError):
            raise ApiError(400,'请求格式不正确。') from None
        if body_bytes and request.headers.get('content-type','').split(';')[0].strip()!='application/json':
            raise ApiError(415,'请使用 JSON 请求格式。')
        if request.method=='GET' and ('/plugins' in path or path.startswith('admin/plugin')):
            body={**dict(request.query_params),**body}
        from lele_growth.plugins.gateway import PluginGateway
        def invoke_plugin():
            match = re.fullmatch(r'children/[^/]+/plugins/([^/]+)/runtime(?:/.*)?', path)
            if not match:
                return NotImplemented
            admitted = False
            try:
                with development.admission(match[1], request.headers.get('x-plugin-dev-session'), request.headers.get('x-plugin-dev-revision'),
                                           release_id=request.headers.get('x-plugin-release')):
                    admitted = True
                    return PluginGateway(service).route(request.method, path, body, request.cookies.get(cookie_name),
                                                        request.headers.get('x-csrf-token'), request.headers.get('origin'), surface)
            except ApiError as error:
                if not admitted:
                    error.dispatch_state = 'not_dispatched'
                raise
        result=await run_in_threadpool(invoke_plugin)
        if result is NotImplemented:
            result=await run_in_threadpool(service.request,request.method,path,body,request.cookies.get(cookie_name),request.headers.get('x-csrf-token'),request.headers.get('origin'),surface,request.client.host if request.client else 'unknown',frontend_api=request.headers.get('x-plugin-frontend-api'))
        entry_match = re.fullmatch(r'children/[^/]+/plugins/([^/]+)/entry', path) if request.method == 'GET' else None
        if entry_match:
            descriptor = await run_in_threadpool(development.descriptor, entry_match[1], result.get('releaseId'))
            if descriptor is not None:
                base = descriptor['base']
                if descriptor['state'] == 'ready':
                    descriptor['compiledEntry'] = base + '__compiled/entry.js'
                result = {**result, 'development': descriptor, 'entry': base + '@plugin-entry', 'styles': []}
        if isinstance(result,ImageResponse):
            return Response(result.content,media_type=result.mime)
        token=result.pop('_cookie',None); clear=result.pop('_clear_cookie',False)
        response=JSONResponse(result)
        if token:
            response.set_cookie(cookie_name,token,max_age=SESSION_SECONDS[surface],httponly=True,secure=secure_cookies,samesite='strict',path='/')
        if clear:
            response.delete_cookie(cookie_name,path='/',httponly=True,secure=secure_cookies,samesite='strict')
        return response

    web_root=WEB_ROOT
    def page():
        file=web_root/'admin-dist'/'index.html' if surface=='admin' else web_root/'parent-dist'/'index.html'
        if not file.is_file(): raise ApiError(503,'页面尚未准备好。')
        return FileResponse(file)

    app.add_api_route('/',page,methods=['GET'])
    if surface=='parent':
        app.add_api_route('/children/{child_id}',page,methods=['GET'])

    @app.get('/plugin-assets/{plugin_id}/{version}/{asset:path}')
    def plugin_asset(plugin_id:str,version:str,asset:str,request:Request):
        from lele_growth.plugins.assets import authorized_asset
        return FileResponse(authorized_asset(service,request.cookies.get(cookie_name),plugin_id,version,asset,surface))

    # Serve only built frontend assets, never source/config or arbitrary paths.
    asset_prefix = '/admin-assets/{asset}' if surface == 'admin' else '/parent-assets/{asset}'
    @app.get(asset_prefix)
    def frontend_asset(asset: str):
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:js|css|woff2|png|webp)', asset):
            raise ApiError(404, '文件不存在。')
        root = (web_root / ('admin-dist' if surface == 'admin' else 'parent-dist')).resolve()
        file = (root / asset).resolve()
        if file.parent != root or not file.is_file():
            raise ApiError(404, '文件不存在。')
        return FileResponse(file)
    return app


def create_from_env():
    path=os.environ.get('LELE_ACCOUNTS_CONFIG')
    if not path: raise ApiError(503,'必须显式指定 LELE_ACCOUNTS_CONFIG。')
    return create_app(path,os.environ.get('LELE_SURFACE','parent'))
