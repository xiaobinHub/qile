"""Trusted reader binding and encrypted Foshan Library credentials."""

import base64
import hashlib
import hmac
import json
import re
import uuid
from datetime import datetime, timedelta, timezone

from cryptography.hazmat.primitives.padding import PKCS7

from lele_growth.child_service import ApiError, require
from . import credential_vault, private_store
from .policy import row_dict

PLUGIN_ID = 'zhishudali'
PROVIDER = 'foshan-library'
BINDING = 'library-binding'
SESSIONS = 'login-session'
CHALLENGE = 'library-login-challenge'
REMEMBERED = 'library-remembered-login'
REFRESH = 'library-refresh'
OPENID = re.compile(r'[A-Za-z0-9_-]{10,80}')
RESERVED_COLLECTIONS = frozenset({BINDING, SESSIONS, CHALLENGE, REMEMBERED, REFRESH})
JOB_ACTIONS = frozenset({'library.get', 'library.refresh.begin', 'library.invalidate'})
MANAGE_ACTIONS = frozenset({'library.challenge', 'library.login.begin', 'library.login.finish', 'library.login.fail',
                            'library.disconnect', 'library.forget-login', 'library.reveal-password'})
ACTIONS = JOB_ACTIONS | MANAGE_ACTIONS | {'library.verify-binding'}
SAVED_LOGIN_UNAVAILABLE = '已记住的密码不可用，请重新输入密码。'


def _record(cur, scope, collection):
    record = private_store.get(cur, scope, collection, 'current', include_expired=True)
    if record and record['expiresAt'] and datetime.fromisoformat(record['expiresAt']) <= datetime.now(timezone.utc):
        return record | {'payload': {}}
    return record


def _data(record):
    return record['payload'] if record else {}


def _put(cur, scope, collection, value, old, *, expires_at=None):
    return private_store.put(cur, scope, collection, 'current', value,
                             expected_revision=old['revision'] if old else 0, expires_at=expires_at)


def _remembered_record(cur, scope, actor):
    return private_store.get(cur, scope, REMEMBERED, actor)


def _forget_login(cur, scope, actor):
    old = _remembered_record(cur, scope, actor)
    if old:
        private_store.delete(cur, scope, REMEMBERED, actor, expected_revision=old['revision'])


def _remembered_login(cur, scope, vault, actor, binding):
    saved = _data(_remembered_record(cur, scope, actor))
    if saved.get('binding') != binding:
        return None
    try:
        login = json.loads(vault.decrypt(provider=REMEMBERED, plugin_id=PLUGIN_ID, child_id=scope['child_id'],
                                         credential_id=actor, **saved['sealed']))
    except (ApiError, KeyError, TypeError, ValueError):
        return None
    if isinstance(login, dict) and all(isinstance(login.get(name), str) and login[name]
                                      for name in ('username', 'encodedPassword')):
        return login


def _seal_login(vault, scope, actor, username, encoded_password):
    value = json.dumps({'username': username, 'encodedPassword': encoded_password})
    key, nonce, ciphertext = vault.encrypt(provider=REMEMBERED, plugin_id=PLUGIN_ID, child_id=scope['child_id'],
                                          credential_id=actor, token=value)
    return {'key_id': key, 'nonce': nonce, 'ciphertext': ciphertext}


def _sealed_digest(sealed):
    require(isinstance(sealed, dict) and set(sealed) == {'key_id', 'nonce', 'ciphertext'}
            and all(isinstance(part, str) and 0 < len(part) <= 4096 for part in sealed.values()),
            409, '待保存的登录信息已失效，请重新登录。', 'BINDING_CHANGED')
    return hashlib.sha256(json.dumps(sealed, sort_keys=True).encode()).hexdigest()


def _revoke(cur, scope):
    cur.execute("""UPDATE lele.plugin_credentials SET state='revoked',updated_at=now()
WHERE child_id=%s AND plugin_id=%s AND provider=%s AND state='active'""",
                (scope['child_id'], PLUGIN_ID, PROVIDER))


def validate_binding(binding):
    require(isinstance(binding, dict) and set(binding) == {'readerId', 'openid'},
            400, '请提供已核实的读者 ID 和微信绑定。', 'VALIDATION_ERROR')
    require(isinstance(binding['readerId'], str) and re.fullmatch(r'[1-9][0-9]{0,11}', binding['readerId'])
            and isinstance(binding['openid'], str) and OPENID.fullmatch(binding['openid']),
            400, '读者 ID 或微信绑定格式不正确。', 'VALIDATION_ERROR')


def configure(cur, scope, binding):
    require(scope['plugin_id'] == PLUGIN_ID, 403)
    validate_binding(binding)
    previous = _record(cur, scope, BINDING)
    if _data(previous) == binding:
        return False
    saved = _record(cur, scope, SESSIONS)
    _revoke(cur, scope)
    _forget_login(cur, scope, scope['owner_id'])
    _put(cur, scope, SESSIONS, {'bindingRevision': _data(saved).get('bindingRevision', 0) + 1}, saved)
    _put(cur, scope, BINDING, binding, previous)
    return True


def current(cur, scope, vault, owner, saved, binding):
    session = _data(saved)
    data = dict(status='unbound', configured=bool(binding), canManageConnection=owner,
                bindingRevision=session.get('bindingRevision', 0), maskedAccount=session.get('maskedAccount'))
    credential_id = session.get('credentialId')
    if not credential_id:
        return data
    cur.execute("""SELECT expires_at,state,revision FROM lele.plugin_credentials
WHERE id=%s AND child_id=%s AND plugin_id=%s AND provider=%s""",
                (credential_id, scope['child_id'], PLUGIN_ID, PROVIDER))
    cred = row_dict(cur)
    if (not cred or not cred['expires_at'] or cred['expires_at'] <= datetime.now(timezone.utc)
            or cred['state'] != 'active' or not session.get('receiptOwner')):
        data['status'] = 'reconnect_required'
        return data
    require(vault is not None, 503, '图书馆登录服务尚未配置。', 'plugin_vault_unavailable')
    key_id = session.get('referenceKeyId')
    key = vault.keys.get(key_id) or vault.keys[vault.active_key_id()]
    reference_scope = f'book-reference:{PLUGIN_ID}:{scope["child_id"]}:{credential_id}'.encode()
    reader = {'readerId': binding.get('readerId'), 'openid': binding.get('openid')}
    if session.get('readerType'):
        reader['readerType'] = session['readerType']
    data.update(status='connected', credentialId=credential_id, credentialRevision=cred['revision'],
                expiresAt=cred['expires_at'].isoformat(), readerNo=session['readerNo'], binding=reader,
                receiptOwner=session['receiptOwner'],
                referenceKey=hmac.digest(key, reference_scope, 'sha256').hex(),
                token=credential_vault.token(cur, scope, credential_id, vault))
    if session.get('wechatUnbound'):
        data['wechatUnbound'] = True
    return data


def _login_credential(payload):
    token, masked = payload.get('token'), payload.get('maskedAccount')
    reader_id = payload.get('readerId')
    require(isinstance(reader_id, str) and re.fullmatch(r'[1-9][0-9]{0,11}', reader_id) and isinstance(token, str)
            and re.fullmatch(r'[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', token)
            and len(token) <= 32768 and isinstance(masked, str) and re.fullmatch(r'\*{4}[A-Za-z0-9]{0,4}', masked),
            400, '图书馆返回的登录身份不正确。', 'UPSTREAM_FORMAT')
    number = payload.get('readerNo')
    owner = payload.get('receiptOwner')
    require(isinstance(number, str) and re.fullmatch(r'[1-9][0-9]{0,11}', number)
            and isinstance(owner, str) and re.fullmatch('[a-f0-9]{64}', owner),
            400, '图书馆返回的登录身份不正确。', 'UPSTREAM_FORMAT')
    try:
        expiry = datetime.fromisoformat(payload['expiresAt'])
        require(expiry.tzinfo is not None and datetime.now(timezone.utc) < expiry,
                400, '图书馆会话有效期不正确。', 'UPSTREAM_FORMAT')
    except (KeyError, TypeError, ValueError):
        require(False, 400, '图书馆会话有效期不正确。', 'UPSTREAM_FORMAT')
    return token, expiry, number, masked, owner


def _password_cipher():
    try:
        from cryptography.hazmat.decrepit.ciphers.algorithms import TripleDES
    except ImportError:
        from cryptography.hazmat.primitives.ciphers.algorithms import TripleDES
    from cryptography.hazmat.primitives.ciphers import Cipher, modes

    # The library's login protocol uses DES ECB with this fixed public key.
    return Cipher(TripleDES(b'ABCDEFGH' * 3), modes.ECB())


def _password(value):
    require(isinstance(value, str) and len(value) <= 256 and bool(value.strip()), 400, '请输入读者证密码。', 'VALIDATION_ERROR')
    pad = PKCS7(64).padder()
    data = pad.update(value.strip().encode()) + pad.finalize()
    cipher = _password_cipher().encryptor()
    return base64.b64encode(cipher.update(data) + cipher.finalize()).decode()


def _reveal_password(encoded):
    try:
        cipher = _password_cipher().decryptor()
        data = cipher.update(base64.b64decode(encoded, validate=True)) + cipher.finalize()
        unpad = PKCS7(64).unpadder()
        password = (unpad.update(data) + unpad.finalize()).decode()
    except ValueError:
        raise ApiError(409, SAVED_LOGIN_UNAVAILABLE, 'SAVED_LOGIN_UNAVAILABLE') from None
    require(0 < len(password) <= 256 and bool(password.strip()), 409, SAVED_LOGIN_UNAVAILABLE, 'SAVED_LOGIN_UNAVAILABLE')
    return password


def _manage(cur, scope, context, action, payload, vault, owner, saved, binding_record):
    require(owner, 403, '仅儿童负责人可管理图书馆账号。', 'OWNER_REQUIRED')
    actor = context['actorId']
    binding = _data(binding_record)
    now = datetime.now(timezone.utc)
    revision = _data(saved).get('bindingRevision', 0)
    require(type(payload.get('bindingRevision')) is int and payload['bindingRevision'] == revision,
            409, '图书馆账号状态已改变，请刷新。', 'BINDING_CHANGED')
    if action == 'library.disconnect':
        _revoke(cur, scope)
        _put(cur, scope, SESSIONS, {'bindingRevision': revision + 1}, saved)
        return current(cur, scope, vault, owner, None, binding) | {'bindingRevision': revision + 1}
    if action == 'library.reveal-password':
        require(vault is not None, 503, '图书馆登录服务尚未配置。', 'plugin_vault_unavailable')
        username = payload.get('username')
        remembered = _remembered_login(cur, scope, vault, actor, binding)
        require(remembered and isinstance(username, str) and remembered['username'] == username.strip(),
                409, SAVED_LOGIN_UNAVAILABLE, 'SAVED_LOGIN_UNAVAILABLE')
        return {'password': _reveal_password(remembered['encodedPassword'])}
    challenge = _record(cur, scope, CHALLENGE)
    state = _data(challenge)
    if action == 'library.forget-login':
        require(state.get('bindingRevision') != revision or state.get('state') != 'dispatching',
                409, '登录请求正在处理，请稍候。', 'OPERATION_IN_PROGRESS')
        _forget_login(cur, scope, actor)
        return {}
    require(vault is not None, 503, '图书馆登录服务尚未配置。', 'plugin_vault_unavailable')
    if action == 'library.challenge':
        if state.get('bindingRevision') == revision:
            require(state.get('state') != 'dispatching', 409, '登录请求正在处理，请稍候。', 'OPERATION_IN_PROGRESS')
            require(state.get('issuedAt', 0) + 2 <= now.timestamp(), 429, '请稍后刷新验证码。', 'RATE_LIMIT')
        state = dict(challengeId=uuid.uuid4().hex, actorId=actor, bindingRevision=revision,
                     state='ready', issuedAt=now.timestamp())
        _put(cur, scope, CHALLENGE, state, challenge, expires_at=now + timedelta(minutes=2))
        response = {'challengeId': state['challengeId']}
        prefill = binding.get('openid') or binding.get('prefillOpenid')
        if prefill:
            response['openid'] = prefill
        remembered = _remembered_login(cur, scope, vault, actor, binding)
        if remembered:
            response['rememberedUsername'] = remembered['username']
        return response
    require(state.get('challengeId') == payload.get('challengeId') and state.get('bindingRevision') == revision
            and state.get('actorId') == actor, 409, '验证码已过期，请刷新。', 'CAPTCHA_EXPIRED')
    if action == 'library.login.begin':
        require(state.get('state') == 'ready', 409, '请刷新验证码后重新登录。', 'CAPTCHA_EXPIRED')
        supplied = payload.get('openid')
        require(supplied is None or isinstance(supplied, str), 400, 'OpenID 格式不正确，请核对后重试。', 'LOGIN_OPENID_INVALID')
        openid = (supplied or '').strip()
        require(openid, 400, '请输入此读者证绑定的 OpenID。', 'LOGIN_OPENID_REQUIRED')
        require(OPENID.fullmatch(openid), 400, 'OpenID 格式不正确，请核对后重试。', 'LOGIN_OPENID_INVALID')
        remember, use_saved = payload.get('rememberLogin'), payload.get('useSavedPassword', False)
        require((remember is None or type(remember) is bool) and type(use_saved) is bool
                and (not use_saved or remember is True and payload.get('password') is None),
                400, '记住账号和密码的选项不正确，请重新选择。', 'VALIDATION_ERROR')
        username = payload.get('username')
        if remember:
            require(isinstance(username, str) and 1 <= len(username.strip()) <= 50,
                    400, '请输入读者证号。', 'VALIDATION_ERROR')
            username = username.strip()
        if use_saved:
            remembered = _remembered_login(cur, scope, vault, actor, binding)
            require(remembered and remembered['username'] == username,
                    409, SAVED_LOGIN_UNAVAILABLE, 'SAVED_LOGIN_UNAVAILABLE')
            encoded = remembered['encodedPassword']
        else:
            encoded = _password(payload.get('password'))
        response = {'binding': binding if binding.get('openid') else {}, 'encodedPassword': encoded, 'openid': openid}
        if remember:
            sealed = _seal_login(vault, scope, actor, username, encoded)
            state['rememberDigest'] = _sealed_digest(sealed)
            response['sealedLogin'] = sealed
        elif remember is False:
            state['forgetAfterLogin'] = True
        _put(cur, scope, CHALLENGE, state | {'state': 'dispatching'}, challenge, expires_at=now + timedelta(seconds=50))
        return response
    require(state.get('state') == 'dispatching', 409, '登录状态已改变。', 'BINDING_CHANGED')
    state.pop('openidDigest', None)
    remembered_digest = state.pop('rememberDigest', None)
    forget_after_login = state.pop('forgetAfterLogin', False)
    if action == 'library.login.fail':
        _put(cur, scope, CHALLENGE, state | {'state': 'used'}, challenge, expires_at=now + timedelta(seconds=10))
        return {}
    require(action == 'library.login.finish', 400, '图书馆登录动作不正确。', 'VALIDATION_ERROR')
    token, expiry, reader_no, masked, receipt_owner = _login_credential(payload)
    openid = payload.get('openid', payload.get('verifiedOpenid', binding.get('openid')))
    require(openid is None or (isinstance(openid, str) and OPENID.fullmatch(openid)),
            400, '图书馆返回的 OpenID 格式异常。', 'UPSTREAM_FORMAT')
    next_binding = {'readerId': payload['readerId'], 'openid': openid}
    prefill = payload.get('prefillOpenid')
    if openid is None and isinstance(prefill, str) and OPENID.fullmatch(prefill):
        next_binding['prefillOpenid'] = prefill
    if remembered_digest:
        sealed = payload.get('sealedLogin')
        require(hmac.compare_digest(_sealed_digest(sealed), remembered_digest),
                409, '待保存的登录信息已失效，请重新登录。', 'BINDING_CHANGED')
        old = _remembered_record(cur, scope, actor)
        private_store.put(cur, scope, REMEMBERED, actor, {'binding': next_binding, 'sealed': sealed},
                          expected_revision=old['revision'] if old else 0)
    elif forget_after_login or next_binding != binding:
        _forget_login(cur, scope, actor)
    credential_id = uuid.uuid4().hex
    key, nonce, ciphertext = vault.encrypt(provider=PROVIDER, plugin_id=PLUGIN_ID, child_id=scope['child_id'],
                                          credential_id=credential_id, token=token)
    _revoke(cur, scope)
    cur.execute("""INSERT INTO lele.plugin_credentials(id,child_id,plugin_id,provider,key_id,nonce,ciphertext,expires_at,masked_account,state)
VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,'active')""",
                (credential_id, scope['child_id'], PLUGIN_ID, PROVIDER, key, nonce, ciphertext, expiry, masked))
    if next_binding != binding:
        _put(cur, scope, BINDING, next_binding, binding_record)
    session = dict(credentialId=credential_id, userid=next_binding['readerId'], readerNo=reader_no,
                   bindingRevision=revision + 1, maskedAccount=masked, receiptOwner=receipt_owner, referenceKeyId=key)
    reader_type = payload.get('readerType')
    if isinstance(reader_type, str) and 0 < len(reader_type) <= 80:
        session['readerType'] = reader_type
    if openid is None and payload.get('wechatUnbound') is True:
        session['wechatUnbound'] = True
    record = _put(cur, scope, SESSIONS, session, saved)
    _put(cur, scope, CHALLENGE, state | {'state': 'used'}, challenge, expires_at=now + timedelta(seconds=10))
    return current(cur, scope, vault, owner, record, next_binding)


def _invalidate(cur, scope, payload, session):
    stamp = {name: session.get(name) for name in ('credentialId', 'credentialRevision', 'bindingRevision')}
    require(session['status'] == 'connected' and all(value == payload.get(name) for name, value in stamp.items()),
            409, '图书馆账号状态已改变。', 'BINDING_CHANGED')
    cur.execute("""UPDATE lele.plugin_credentials SET state='revoked',updated_at=now()
WHERE id=%s AND child_id=%s AND plugin_id=%s AND provider=%s AND revision=%s""",
                (stamp['credentialId'], scope['child_id'], PLUGIN_ID, PROVIDER, stamp['credentialRevision']))
    require(cur.rowcount == 1, 409, '图书馆账号状态已改变。', 'BINDING_CHANGED')
    return {}


def handle(cur, scope, context, action, payload, vault):
    actor = context.get('actorId')
    if actor is not None:
        cur.execute("""SELECT 1 FROM lele.memberships m JOIN lele.users u ON u.id=m.user_id
WHERE m.child_id=%s AND m.user_id=%s AND u.status='active'""", (scope['child_id'], actor))
        require(cur.fetchone(), 403, '无权访问该儿童的图书馆账号。', 'RESOURCE_FORBIDDEN')
    owner = actor is not None and actor == scope['owner_id']
    saved = _record(cur, scope, SESSIONS)
    binding_record = _record(cur, scope, BINDING)
    if action == 'library.verify-binding':
        require(_data(saved).get('bindingRevision') == payload.get('bindingRevision') and
                _data(saved).get('credentialId') == payload.get('credentialId'),
                409, '图书馆账号已改变，请刷新。', 'BINDING_CHANGED')
        data = {}
    elif action in MANAGE_ACTIONS:
        data = _manage(cur, scope, context, action, payload, vault, owner, saved, binding_record)
    elif action == 'library.refresh.begin':
        # Installed predecessors can continue using their current Token during the update.
        data = {'acquired': False}
    else:
        data = current(cur, scope, vault, owner, saved, _data(binding_record))
        if action == 'library.invalidate':
            data = _invalidate(cur, scope, payload, data)
    return {'ok': True, 'data': data}
