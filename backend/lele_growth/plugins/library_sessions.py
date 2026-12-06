"""Trusted reader binding and encrypted Foshan Library sessions."""

import base64
import hmac
import re
import uuid
from datetime import datetime, timedelta, timezone
from hashlib import sha256

from lele_growth.child_service import require
from . import credential_vault, private_store
from .policy import row_dict

PLUGIN_ID = 'zhishudali'
PROVIDER = 'foshan-library'
BINDING = 'library-binding'
SESSIONS = 'login-session'
CHALLENGE = 'library-login-challenge'
REFRESH = 'library-refresh'
OPENID = re.compile(r'[A-Za-z0-9_-]{10,80}')
RESERVED_COLLECTIONS = frozenset({BINDING, SESSIONS, CHALLENGE, REFRESH})
JOB_ACTIONS = frozenset({'library.get', 'library.refresh.begin', 'library.refresh.finish', 'library.refresh.fail', 'library.invalidate'})
ACTIONS = JOB_ACTIONS | {'library.challenge', 'library.login.begin', 'library.login.finish', 'library.login.fail',
                         'library.disconnect', 'library.verify-binding'}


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
    data.update(status='connected', credentialId=credential_id, credentialRevision=cred['revision'],
                expiresAt=cred['expires_at'].isoformat(), readerNo=session['readerNo'], binding=binding,
                receiptOwner=session['receiptOwner'],
                referenceKey=hmac.digest(key, reference_scope, 'sha256').hex(),
                token=credential_vault.token(cur, scope, credential_id, vault))
    return data


def _verify_login(payload, binding, *, reader_no=None, receipt_owner=None):
    token, masked = payload.get('token'), payload.get('maskedAccount')
    require(payload.get('readerId') == binding.get('readerId') and isinstance(token, str)
            and re.fullmatch(r'[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', token)
            and len(token) <= 32768 and isinstance(masked, str) and re.fullmatch(r'\*{4}[A-Za-z0-9]{0,4}', masked),
            400, '图书馆返回的登录身份不正确。', 'UPSTREAM_FORMAT')
    number = payload.get('readerNo')
    owner = payload.get('receiptOwner')
    require(isinstance(number, str) and re.fullmatch(r'[1-9]\d{0,11}', number)
            and (reader_no is None or reader_no == number) and isinstance(owner, str) and re.fullmatch('[a-f0-9]{64}', owner)
            and (receipt_owner is None or owner == receipt_owner), 400, '读者身份已改变。', 'BINDING_CHANGED')
    try:
        expiry = datetime.fromisoformat(payload['expiresAt'])
        require(expiry.tzinfo is not None and datetime.now(timezone.utc) < expiry <= datetime.now(timezone.utc) + timedelta(days=2),
                400, '图书馆会话有效期不正确。', 'UPSTREAM_FORMAT')
    except (KeyError, TypeError, ValueError):
        require(False, 400, '图书馆会话有效期不正确。', 'UPSTREAM_FORMAT')
    return token, expiry, number, masked, owner


def _password(value):
    require(isinstance(value, str) and len(value) <= 256 and bool(value.strip()), 400, '请输入读者证密码。', 'VALIDATION_ERROR')
    try:
        from cryptography.hazmat.decrepit.ciphers.algorithms import TripleDES
    except ImportError:
        from cryptography.hazmat.primitives.ciphers.algorithms import TripleDES
    from cryptography.hazmat.primitives.ciphers import Cipher, modes
    from cryptography.hazmat.primitives.padding import PKCS7

    # The library's login protocol uses DES ECB with this fixed public key.
    pad = PKCS7(64).padder()
    data = pad.update(value.strip().encode()) + pad.finalize()
    cipher = Cipher(TripleDES(b'ABCDEFGH' * 3), modes.ECB()).encryptor()
    return base64.b64encode(cipher.update(data) + cipher.finalize()).decode()


def _manage(cur, scope, context, action, payload, vault, owner, saved, binding_record):
    require(owner, 403, '仅儿童负责人可管理图书馆账号。', 'OWNER_REQUIRED')
    binding = _data(binding_record)
    now = datetime.now(timezone.utc)
    revision = _data(saved).get('bindingRevision', 0)
    require(type(payload.get('bindingRevision')) is int and payload['bindingRevision'] == revision,
            409, '图书馆账号状态已改变，请刷新。', 'BINDING_CHANGED')
    if action == 'library.disconnect':
        _revoke(cur, scope)
        _put(cur, scope, SESSIONS, {'bindingRevision': revision + 1}, saved)
        return current(cur, scope, vault, owner, None, binding) | {'bindingRevision': revision + 1}
    require(vault is not None, 503, '图书馆登录服务尚未配置。', 'plugin_vault_unavailable')
    challenge = _record(cur, scope, CHALLENGE)
    state = _data(challenge)
    if action == 'library.challenge':
        if state.get('bindingRevision') == revision:
            require(state.get('state') != 'dispatching', 409, '登录请求正在处理，请稍候。', 'OPERATION_IN_PROGRESS')
            require(state.get('issuedAt', 0) + 2 <= now.timestamp(), 429, '请稍后刷新验证码。', 'RATE_LIMIT')
        state = dict(challengeId=uuid.uuid4().hex, actorId=context['actorId'], bindingRevision=revision,
                     state='ready', issuedAt=now.timestamp())
        _put(cur, scope, CHALLENGE, state, challenge, expires_at=now + timedelta(minutes=2))
        response = {'challengeId': state['challengeId']}
        if binding:
            response['openid'] = binding['openid']
        return response
    require(state.get('challengeId') == payload.get('challengeId') and state.get('bindingRevision') == revision
            and state.get('actorId') == context['actorId'], 409, '验证码已过期，请刷新。', 'CAPTCHA_EXPIRED')
    if action == 'library.login.begin':
        require(state.get('state') == 'ready', 409, '请刷新验证码后重新登录。', 'CAPTCHA_EXPIRED')
        supplied = payload.get('openid')
        require(supplied is None or isinstance(supplied, str), 400, 'OpenID 格式不正确，请核对后重试。', 'LOGIN_OPENID_INVALID')
        openid = (supplied or '').strip()
        require(openid or binding, 400, '请输入此读者证绑定的 OpenID。', 'LOGIN_OPENID_REQUIRED')
        if openid:
            require(OPENID.fullmatch(openid), 400, 'OpenID 格式不正确，请核对后重试。', 'LOGIN_OPENID_INVALID')
        change_openid = bool(openid and openid != binding.get('openid'))
        if change_openid:
            state['openidDigest'] = sha256(openid.encode('ascii')).hexdigest()
        encoded = _password(payload.get('password'))
        _put(cur, scope, CHALLENGE, state | {'state': 'dispatching'}, challenge, expires_at=now + timedelta(seconds=50))
        return {'binding': binding, 'encodedPassword': encoded, 'openid': openid if change_openid else None}
    require(state.get('state') == 'dispatching', 409, '登录状态已改变。', 'BINDING_CHANGED')
    openid_digest = state.pop('openidDigest', '')
    if action == 'library.login.fail':
        _put(cur, scope, CHALLENGE, state | {'state': 'used'}, challenge, expires_at=now + timedelta(seconds=10))
        return {}
    require(action == 'library.login.finish', 400, '图书馆登录动作不正确。', 'VALIDATION_ERROR')
    if openid_digest:
        verified = {'readerId': payload.get('readerId'), 'openid': payload.get('verifiedOpenid')}
        validate_binding(verified)
        require(not binding or verified['readerId'] == binding['readerId'], 409,
                '此证号与当前绑定的读者证不一致。', 'BINDING_CHANGED')
        require(hmac.compare_digest(openid_digest, sha256(verified['openid'].encode('ascii')).hexdigest()),
                409, 'OpenID 核验结果已改变，请重新登录。', 'BINDING_CHANGED')
        binding = verified
    token, expiry, reader_no, masked, receipt_owner = _verify_login(payload, binding)
    credential_id = uuid.uuid4().hex
    key, nonce, ciphertext = vault.encrypt(provider=PROVIDER, plugin_id=PLUGIN_ID, child_id=scope['child_id'],
                                          credential_id=credential_id, token=token)
    _revoke(cur, scope)
    cur.execute("""INSERT INTO lele.plugin_credentials(id,child_id,plugin_id,provider,key_id,nonce,ciphertext,expires_at,masked_account,state)
VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,'active')""",
                (credential_id, scope['child_id'], PLUGIN_ID, PROVIDER, key, nonce, ciphertext, expiry, masked))
    if openid_digest:
        _put(cur, scope, BINDING, binding, binding_record)
    record = _put(cur, scope, SESSIONS, dict(credentialId=credential_id, userid=binding['readerId'], readerNo=reader_no,
                bindingRevision=revision + 1, maskedAccount=masked, receiptOwner=receipt_owner, referenceKeyId=key), saved)
    _put(cur, scope, CHALLENGE, state | {'state': 'used'}, challenge, expires_at=now + timedelta(seconds=10))
    return current(cur, scope, vault, owner, record, binding)


def _refresh(cur, scope, action, payload, vault, session):
    now = datetime.now(timezone.utc)
    stamp = {name: session.get(name) for name in ('credentialId', 'credentialRevision', 'bindingRevision')}
    require(session['status'] == 'connected' and all(value == payload.get(name) for name, value in stamp.items()),
            409, '图书馆账号状态已改变。', 'BINDING_CHANGED')
    old = _record(cur, scope, REFRESH)
    if action == 'library.refresh.begin':
        if all(_data(old).get(name) == value for name, value in stamp.items()):
            return {'acquired': False, 'pending': _data(old).get('state') == 'pending'}
        expiry = datetime.fromisoformat(session['expiresAt'])
        if not payload.get('force') and expiry > now + timedelta(minutes=10):
            return {'acquired': False}
        attempt_id = uuid.uuid4().hex
        _put(cur, scope, REFRESH, stamp | {'attemptId': attempt_id, 'state': 'pending', 'force': payload.get('force') is True},
             old, expires_at=now + timedelta(seconds=45))
        return {'acquired': True, 'attemptId': attempt_id}
    if action == 'library.invalidate':
        cur.execute("""UPDATE lele.plugin_credentials SET state='revoked',updated_at=now()
WHERE id=%s AND child_id=%s AND plugin_id=%s AND provider=%s AND revision=%s""",
                    (stamp['credentialId'], scope['child_id'], PLUGIN_ID, PROVIDER, stamp['credentialRevision']))
        return {}
    attempt = _data(old)
    require(attempt.get('state') == 'pending' and attempt.get('attemptId') == payload.get('attemptId')
            and all(attempt.get(name) == value for name, value in stamp.items()),
            409, '图书馆续期请求已失效。', 'BINDING_CHANGED')
    if action == 'library.refresh.fail':
        _put(cur, scope, REFRESH, attempt | {'state': 'cooldown'}, old, expires_at=now + timedelta(seconds=20))
        return {}
    token, expires, _, _, _ = _verify_login(payload, session['binding'], reader_no=session['readerNo'],
                                           receipt_owner=session['receiptOwner'])
    previous_expiry = datetime.fromisoformat(session['expiresAt'])
    replaced = attempt.get('force') and expires == previous_expiry and token != session['token']
    require(expires > previous_expiry or replaced, 409, '图书馆会话未延长。', 'RENEWAL_UNCHANGED')
    credential_id = stamp['credentialId']
    key, nonce, ciphertext = vault.encrypt(provider=PROVIDER, plugin_id=PLUGIN_ID, child_id=scope['child_id'],
                                          credential_id=credential_id, token=token)
    cur.execute("""UPDATE lele.plugin_credentials SET key_id=%s,nonce=%s,ciphertext=%s,expires_at=%s,
revision=revision+1,updated_at=now() WHERE id=%s AND child_id=%s AND plugin_id=%s AND provider=%s AND revision=%s""",
                (key, nonce, ciphertext, expires, credential_id, scope['child_id'], PLUGIN_ID, PROVIDER, stamp['credentialRevision']))
    require(cur.rowcount == 1, 409, '图书馆账号状态已改变。', 'BINDING_CHANGED')
    return session | {'token': token, 'expiresAt': expires.isoformat(), 'credentialRevision': stamp['credentialRevision'] + 1}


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
    elif action in ('library.challenge', 'library.login.begin', 'library.login.finish', 'library.login.fail', 'library.disconnect'):
        data = _manage(cur, scope, context, action, payload, vault, owner, saved, binding_record)
    else:
        data = current(cur, scope, vault, owner, saved, _data(binding_record))
        if action == 'library.get' and data['status'] == 'connected':
            refresh = _data(_record(cur, scope, REFRESH))
            data['renewalPending'] = refresh.get('state') == 'pending' and all(
                data[field] == refresh.get(field) for field in ('credentialId', 'credentialRevision', 'bindingRevision'))
        elif action != 'library.get':
            data = _refresh(cur, scope, action, payload, vault, data)
    return {'ok': True, 'data': data}
