"""Child-scoped reading records with atomic deduplication and private OSS covers."""
import hashlib
import re
import time
import unicodedata

from lele_growth.child_service import ApiError, require
from lele_growth.media_types import decode_image, image_url
from lele_growth.storage import StoreError
from . import library_sessions, private_store
from .policy import active_context, assert_fences, catalog_row

BOOKS = 'reading-books'
INDEX = 'reading-index'
PAGE = 48
FIELDS = {'title', 'author', 'publisher', 'volume', 'year', 'isbn', 'recordId', 'date',
          'source', 'wordSource', 'pages', 'words', 'pendingWords'}
NUMBERS = {'words', 'pendingWords', 'pages'}
CONFLICT = (409, '阅读记录已更新，请刷新后重新操作。', 'READING_CHANGED')


def _public(child, key, revision, data):
    item = dict(data)
    asset = item.pop('imageAssetId', None)
    return dict(item, id=key, revision=revision, cover=image_url(child, asset) if asset else '')


def _fold(value):
    return ''.join(unicodedata.normalize('NFKC', value).casefold().split())


def _check_duplicate(cur, child, key, book, distinct):
    cur.execute("""SELECT payload FROM lele.plugin_private_records
        WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id<>%s
        AND (payload->>'isbn'=%s OR payload->>'recordId'=%s OR payload->>'isbn'='' OR %s='')""",
                (child, library_sessions.PLUGIN_ID, BOOKS, key, book['isbn'], book['recordId'] or None, book['isbn']))
    for other, in cur.fetchall():
        if other.get('deleted'):
            continue
        if _fold(other['volume']) != _fold(book['volume']):
            if book['isbn'] and other['isbn'] == book['isbn']:
                require(book['volume'] and other['volume'], 409,
                        '同一 ISBN 有多册，请为每本书填写卷册或版次。', 'BOOK_VOLUME_REQUIRED')
            continue
        field = 'isbn' if book['isbn'] and other['isbn'] else 'recordId'
        if book[field] and other[field]:
            require(book[field] != other[field], 409, f"《{other['title']}》已于 {other['date']} 读完。", 'BOOK_EXISTS')
        elif not distinct and _fold(book['title']) == _fold(other['title']) and all(
                not book[k] or not other[k] or _fold(book[k]) == _fold(other[k]) for k in ('author', 'publisher')):
            raise ApiError(409, f"已有同名图书，读完日期为 {other['date']}，请核对版本。", 'BOOK_SIMILAR')


def _list(cur, current, payload):
    child = current['child_id']
    start = payload.get('start', 0)
    require(type(start) is int and 0 <= start < 2**31, 400)
    counter = private_store.get(cur, current, INDEX, 'current')
    version = counter['revision'] if counter else 0
    require(not start or payload.get('revision') == version, *CONFLICT)
    cur.execute("""SELECT record_id, revision, payload FROM lele.plugin_private_records
        WHERE child_id=%s AND plugin_id=%s AND collection=%s AND NOT (payload ? 'deleted')
        ORDER BY record_id LIMIT %s OFFSET %s""", (child, current['plugin_id'], BOOKS, PAGE + 1, start))
    rows = cur.fetchall()
    return {'revision': version, 'next': start + PAGE if len(rows) > PAGE else None,
            'items': [_public(child, *row) for row in rows[:PAGE]]}


def handle(service, context, action, payload):
    child = context['childId']
    actor = context['actorId']
    require(action in ('reading.save', 'reading.delete', 'reading.list'), 400)
    member_version = None

    def scope(cur):
        # Match PluginGateway's lock order: catalog, child advisory lock, child rows.
        catalog_row(cur, library_sessions.PLUGIN_ID)
        cur.execute('SELECT id, login_name, nickname, role, status, must_change_password FROM lele.users WHERE id=%s', (actor,))
        user = cur.fetchone()
        require(user and user[4] == 'active' and not user[5], 403, '账号不可用。', 'membership_revoked')
        member = service.access(cur, user, child, write=action != 'reading.list')
        require(member_version is None or member[4] == member_version, 409, '孩子的访问权限已变化。', 'membership_changed')
        current = active_context(cur, library_sessions.PLUGIN_ID, child)
        assert_fences(current, context)
        require(time.time() < context.get('expiresAt', 0) and
                'plugin.private-state' in context['capabilities'] and 'plugin.private-state' in current['capabilities'],
                403, '阅读记录权限已失效。', 'plugin_capability_denied')
        return current, user, member

    if action == 'reading.list':
        return service.transaction(lambda cur: _list(cur, scope(cur)[0], payload))

    key, expected = payload.get('id'), payload.get('revision')
    require(isinstance(key, str) and re.fullmatch('[a-f0-9]{32}', key) and type(expected) is int and expected >= 0, 400)
    deleting = action == 'reading.delete'
    cover = payload.get('cover', '')
    require(isinstance(cover, str), 400)
    asset_id = None
    if not deleting:
        require(FIELDS <= payload.keys() and all(isinstance(payload[k], str) for k in FIELDS - NUMBERS)
                and all(payload[k] is None or type(payload[k]) is int for k in NUMBERS), 400)
        if cover.startswith('data:'):
            # Validate permission both before the object I/O and inside the final child lock.
            member_version = service.transaction(lambda cur: scope(cur)[2][4])
            with service.media.upload_guard.acquire(actor):
                try:
                    image = decode_image(cover)
                    token = hashlib.sha256(f'{member_version}/{key}/{expected}/{image.sha256}'.encode()).hexdigest()
                    upload = service.media.stage(child, image, 'reading:' + token, lambda cur: scope(cur)[1:],
                                                 retry_expired=True)
                except StoreError as error:
                    raise ApiError(error.status, error.message, 'COVER_UNAVAILABLE') from None
                require(upload['status'] in ('attached', 'staged'), 409, '封面正在上传，请稍后重试。', 'COVER_UPLOADING')
                asset_id = upload['assetId']

    def commit(cur):
        current, user, _ = scope(cur)
        old = private_store.get(cur, current, BOOKS, key)
        previous = old['payload'] if old else {}
        revision = old['revision'] if old else 0
        if deleting:
            require(expected > 0, 400)
            if previous.get('deleted'):
                return {'deleted': True}
            require(revision == expected, *CONFLICT)
            # Keep only the identifier to reject a late replay of a deleted creation.
            data = {'deleted': True}
        else:
            data = {field: payload[field] for field in FIELDS}
            if asset_id:
                data['imageAssetId'] = asset_id
            elif cover:
                existing = previous.get('imageAssetId')
                require(existing and cover == image_url(child, existing), 400, '请重新选择封面。', 'COVER_INVALID')
                data['imageAssetId'] = existing
            if revision == expected + 1 and previous == data:
                return {'item': _public(child, key, revision, data)}
            require(revision == expected and not previous.get('deleted'), *CONFLICT)
            if data['source'] == 'order' and not expected:
                session = private_store.get(cur, current, library_sessions.SESSIONS, 'current')
                require(session and type(payload.get('bindingRevision')) is int
                        and session['payload'].get('bindingRevision') == payload['bindingRevision'],
                        409, '图书馆账号已改变，请重新选择借阅单。', 'BINDING_CHANGED')
            _check_duplicate(cur, child, key, data, payload.get('distinct') is True)
            if asset_id:
                service.media.attach(cur, user, child, {'imageAssetId': asset_id})
        saved = private_store.put(cur, current, BOOKS, key, data, expected_revision=expected)
        private_store.put(cur, current, INDEX, 'current', {})
        return {'deleted': True} if deleting else {'item': _public(child, key, saved['revision'], data)}

    return service.transaction(commit)
