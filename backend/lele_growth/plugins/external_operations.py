"""Durable external writes: bound credentials, account serialization and no replay."""
from datetime import datetime, timezone
import hashlib
import json
import re
import uuid
from psycopg.types.json import Jsonb
from lele_growth.child_service import require
from . import library_sessions, private_store
from .policy import row_dict

TERMINAL = {'succeeded', 'failed', 'cancelled'}
UNRESOLVED = {'prepared', 'dispatching', 'uncertain', 'partially_succeeded', 'needs_repair'}
LIBRARY_KINDS = {'library-member', 'library-order', 'library-cleanup'}


def account_fingerprint(provider, userid):
    return hashlib.sha256(f'{provider}:{userid}'.encode()).hexdigest()

def public(row, internal=False):
    value = dict(operationId=str(row['operation_id']), kind=row['kind'], state=row['state'],
                 stage=row['stage'], stageVersion=row['stage_version'], bindingRevision=row['binding_revision'],
                 result=row['result'], createdAt=row['created_at'].isoformat(), updatedAt=row['updated_at'].isoformat())
    if internal:
        value.update(canonicalRequest=row['sanitized_request'], baseline=row['baseline'])
    return value

def _lease_is_active(cur, plugin_id, fingerprint, operation_id):
    cur.execute('SELECT lease_until>now() AS valid FROM lele.plugin_external_leases WHERE plugin_id=%s AND remote_fingerprint=%s AND operation_id=%s',
                (plugin_id, fingerprint, operation_id))
    lease = row_dict(cur)
    return bool(lease and lease['valid'])


def _library_keys(keys):
    require(isinstance(keys, list) and 1 <= len(keys) <= 40 and all(isinstance(key, str)
            and re.fullmatch(r'[a-z0-9-]{1,20}:[a-f0-9]{64}', key) for key in keys),
            400, '图书馆操作缺少有效的核对标识。', 'VALIDATION_ERROR')


def _library_order(cur, current, fingerprint, keys, *, receipt_owner=None):
    _library_keys(keys)
    cur.execute('''SELECT * FROM lele.plugin_external_operations
WHERE plugin_id=%s AND remote_fingerprint=%s AND kind='library-order'
  AND (%s::text IS NULL OR (child_id=%s AND baseline->>'receiptOwner'=%s))
  AND ((state IN ('dispatching','uncertain','needs_repair') AND resource_keys ?| %s)
       OR (state='succeeded' AND resource_keys ?| %s))
ORDER BY updated_at DESC LIMIT 1''',
                (current['plugin_id'], fingerprint, receipt_owner, current['child_id'], receipt_owner, keys,
                 [key for key in keys if key.startswith('cart-id:')]))
    return row_dict(cur)


def _library_begin(cur, current, fingerprint, kind, keys):
    _library_keys(keys)
    cur.execute('SELECT 1 FROM lele.plugin_external_leases WHERE plugin_id=%s AND remote_fingerprint=%s AND lease_until>now()',
                (current['plugin_id'], fingerprint))
    require(cur.fetchone() is None, 409, '该读者证正在处理另一项操作，请稍候。', 'OPERATION_IN_PROGRESS')
    if kind == 'library-order':
        require(_library_order(cur, current, fingerprint, keys) is None,
                409, '所选图书已有提交记录，请先核对原回执。', 'ORDER_ALREADY_RECORDED')


def _operation_id(payload):
    try:
        return str(uuid.UUID(payload.get('operationId')))
    except (ValueError, TypeError, AttributeError):
        require(False, 400, '操作标识不正确。', 'VALIDATION_ERROR')


def _lock_account(cur, plugin_id, fingerprint):
    cur.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s,0))', (plugin_id + ':' + fingerprint,))


def _request_hash(payload):
    canonical = payload.get('canonicalRequest')
    require(isinstance(canonical, dict), 400, '操作参数不正确。', 'VALIDATION_ERROR')
    encoded = json.dumps(canonical, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()
    require(len(encoded) <= 32768, 400, '操作参数过大。', 'VALIDATION_ERROR')
    return hashlib.sha256(encoded).hexdigest()


def _check_stage(old, payload):
    require(type(payload.get('expectedStageVersion')) is int and payload['expectedStageVersion'] == old['stage_version'],
            409, '操作状态已改变，请核对结果。', 'REVISION_CONFLICT')


def _finish_state(payload):
    state = payload.get('state')
    require(isinstance(state, str) and state in TERMINAL | {'uncertain', 'partially_succeeded', 'needs_repair'},
            400, '操作状态不正确。', 'VALIDATION_ERROR')
    require(isinstance(payload.get('result'), dict) and len(json.dumps(payload['result']).encode()) <= 65536,
            400, '操作结果不正确。', 'VALIDATION_ERROR')
    return state


def _update_stage(cur, old, payload, state, *, admission=None):
    baseline = old['baseline'] | {'dispatchAdmission': admission} if admission else old['baseline']
    cur.execute('''UPDATE lele.plugin_external_operations SET state=%s,stage=%s,stage_version=stage_version+1,
result=%s,baseline=%s,completed_at=CASE WHEN %s THEN now() ELSE NULL END,updated_at=now() WHERE operation_id=%s RETURNING *''',
                (state, str(payload.get('stage', old['stage']))[:100], Jsonb(payload.get('result', old['result'])),
                 Jsonb(baseline), state in TERMINAL, old['operation_id']))
    updated = row_dict(cur)
    if state in TERMINAL or (old['kind'] in LIBRARY_KINDS and state in ('uncertain', 'partially_succeeded', 'needs_repair')):
        cur.execute('DELETE FROM lele.plugin_external_leases WHERE plugin_id=%s AND remote_fingerprint=%s AND operation_id=%s',
                    (old['plugin_id'], old['remote_fingerprint'], old['operation_id']))
    return {'ok': True, 'data': {'operation': public(updated, True)}}


def _admission(context):
    token = context.get('scopeToken')
    require(isinstance(token, str) and bool(token), 403, '缺少操作执行凭据。', 'plugin_context_invalid')
    return hashlib.sha256(token.encode()).hexdigest()


def _close_member(cur, current, context, payload, binding, credential, fingerprint, old):
    require(type(payload.get('bindingRevision')) is int and payload['bindingRevision'] == binding['bindingRevision']
            and payload.get('credentialId') == credential['id'] and payload.get('credentialRevision') == credential['revision'],
            409, '图书馆账号状态已改变。', 'BINDING_CHANGED')
    path = payload.get('path')
    require(isinstance(path, str) and re.fullmatch(r'member/(cart|favorites|addresses)/[a-z]+', path),
            400, '图书馆操作类型不正确。', 'VALIDATION_ERROR')
    result = {'code': 'OPERATION_CANCELLED', 'message': '原操作未发送，可以重新操作。'}
    if old:
        require(old['kind'] == 'library-member' and old['sanitized_request'].get('path') == path
                and old['actor_id'] == context['actorId'] and old['binding_revision'] == binding['bindingRevision']
                and old['credential_id'] == credential['id'],
                403, '无权结束此操作。', 'RESOURCE_FORBIDDEN')
        if old['state'] != 'prepared' or _lease_is_active(cur, current['plugin_id'], fingerprint, old['operation_id']):
            return {'ok': True, 'data': {'operation': public(old, True)}}
        return _update_stage(cur, old, {'stage': 'closed-before-dispatch', 'result': result}, 'cancelled')

    canonical = {'path': path}
    cur.execute('''INSERT INTO lele.plugin_external_operations(operation_id,child_id,plugin_id,actor_id,binding_revision,
credential_id,credential_revision,remote_fingerprint,kind,request_hash,hash_key_id,state,stage,sanitized_request,
baseline,result,completed_at)
VALUES(%s,%s,%s,%s,%s,%s,%s,%s,'library-member',%s,'sha256','cancelled','closed-before-dispatch',%s,%s,%s,now())
ON CONFLICT(operation_id) DO NOTHING RETURNING *''',
                (_operation_id(payload), current['child_id'], current['plugin_id'], context['actorId'],
                 binding['bindingRevision'], credential['id'], credential['revision'], fingerprint,
                 _request_hash({'canonicalRequest': canonical}), Jsonb(canonical),
                 Jsonb({'receiptOwner': binding['receiptOwner']}), Jsonb(result)))
    closed = row_dict(cur)
    require(closed is not None, 409, '操作标识已用于其他请求。', 'OPERATION_CONFLICT')
    return {'ok': True, 'data': {'operation': public(closed, True)}}


def finish_admitted(cur, current, context, payload):
    # The runtime verifies the signed, live invocation before this call. After
    # disable or a release switch it can only finish its own dispatched write.
    require('plugin.external-operations' in context.get('capabilities', []), 403, '请求未获外部操作能力。', 'plugin_capability_denied')
    identifier = _operation_id(payload)
    cur.execute('''SELECT remote_fingerprint FROM lele.plugin_external_operations
WHERE operation_id=%s AND plugin_id=%s AND child_id=%s AND state='dispatching' ''',
                (identifier, current['plugin_id'], current['child_id']))
    dispatched = row_dict(cur)
    if not dispatched:
        return None
    _lock_account(cur, current['plugin_id'], dispatched['remote_fingerprint'])
    cur.execute('SELECT * FROM lele.plugin_external_operations WHERE operation_id=%s FOR UPDATE', (identifier,))
    old = row_dict(cur)
    require(old and old['state'] == 'dispatching' and old['kind'] in LIBRARY_KINDS and old['actor_id'] == context['actorId']
            and old['baseline'].get('dispatchAdmission') == _admission(context)
            and old['credential_id'] == payload.get('credentialId') and old['credential_revision'] == payload.get('credentialRevision')
            and old['binding_revision'] == payload.get('bindingRevision'),
            409, '图书馆操作结果需要核对。', 'OPERATION_CONFLICT')
    _check_stage(old, payload)
    require(old['request_hash'] == _request_hash(payload), 409, '回执与原操作不一致。', 'OPERATION_CONFLICT')
    return _update_stage(cur, old, payload, _finish_state(payload))


def handle(cur, current, context, action, payload):
    require('plugin.external-operations' in context.get('capabilities', []), 403, '当前请求未获外部操作能力。', 'plugin_capability_denied')
    is_library = current['plugin_id'] == library_sessions.PLUGIN_ID
    if action == 'operation.close-member':
        require(is_library, 403, '此应用不能结束图书馆操作。', 'plugin_capability_denied')
    cur.execute("SELECT 1 FROM lele.memberships m JOIN lele.users u ON u.id=m.user_id WHERE m.child_id=%s AND m.user_id=%s AND u.status='active'", (current['child_id'], context['actorId']))
    require(cur.fetchone(), 403, '无权操作此儿童的应用。' if is_library else '无权操作该儿童的课程。', 'RESOURCE_FORBIDDEN')
    saved = private_store.get(cur, current, 'login-session', 'current')
    binding = saved['payload'] if saved else {}
    cur.execute("SELECT * FROM lele.plugin_credentials WHERE id=%s AND child_id=%s AND plugin_id=%s AND state='active'", (binding.get('credentialId'), current['child_id'], current['plugin_id']))
    credential = row_dict(cur)
    receipt_owner = binding.get('receiptOwner')
    require(credential and credential['expires_at'] and credential['expires_at'] > datetime.now(timezone.utc)
            and (not is_library or (receipt_owner and credential['provider'] == library_sessions.PROVIDER)),
            409, '请重新登录图书馆账号。' if is_library else '请重新登录美森账号。', 'RECONNECT_REQUIRED')
    fingerprint = account_fingerprint(credential['provider'], binding.get('userid'))
    # Same upstream account bound to another child must share the same write fence.
    _lock_account(cur, current['plugin_id'], fingerprint)
    if action == 'operation.find-order':
        require(is_library, 403, '图书馆操作能力不适用于此应用。', 'plugin_capability_denied')
        order = _library_order(cur, current, fingerprint, payload.get('resourceKeys'), receipt_owner=receipt_owner)
        return {'ok': True, 'data': {'operation': public(order, True) if order else None}}
    if action == 'operation.list':
        if is_library:
            cur.execute('''SELECT * FROM lele.plugin_external_operations WHERE child_id=%s AND plugin_id=%s
AND remote_fingerprint=%s AND baseline->>'receiptOwner'=%s AND kind='library-order'
AND state IN ('dispatching','uncertain','needs_repair')
ORDER BY updated_at DESC LIMIT 50''', (current['child_id'], current['plugin_id'], fingerprint, receipt_owner))
        else:
            cur.execute("SELECT * FROM lele.plugin_external_operations WHERE child_id=%s AND plugin_id=%s AND remote_fingerprint=%s AND state=ANY(%s) ORDER BY created_at LIMIT 50", (current['child_id'], current['plugin_id'], fingerprint, list(UNRESOLVED)))
        return {'ok': True, 'data': {'operations': [public(row_dict_from(cur, r), is_library) for r in cur.fetchall()]}}
    operation_id = _operation_id(payload)
    cur.execute('SELECT * FROM lele.plugin_external_operations WHERE operation_id=%s FOR UPDATE', (operation_id,))
    old = row_dict(cur)
    if old:
        require(old['child_id'] == current['child_id'] and old['plugin_id'] == current['plugin_id'], 403, '操作不属于当前儿童。', 'RESOURCE_FORBIDDEN')
        require(old['remote_fingerprint'] == fingerprint, 409, '账号状态已改变。', 'BINDING_CHANGED')
        require(not is_library or old['baseline'].get('receiptOwner') == receipt_owner,
                403, '该回执不属于当前读者证。', 'RESOURCE_FORBIDDEN')
        if action == 'operation.get': return {'ok': True, 'data': public(old, True)}
        if action == 'operation.check-dispatch':
            require(is_library and old['state'] == 'dispatching' and old['actor_id'] == context['actorId']
                    and old['baseline'].get('dispatchAdmission') == _admission(context)
                    and old['credential_id'] == credential['id'] and old['credential_revision'] == credential['revision']
                    and old['binding_revision'] == binding['bindingRevision'] and _lease_is_active(cur, current['plugin_id'], fingerprint, operation_id),
                    409, '操作资格已变化，请核对结果。', 'RESULT_UNCERTAIN')
            return {'ok': True, 'data': {'operation': public(old, True)}}
    if action == 'operation.close-member':
        # The account lock and row lock are held across lookup and closure.
        return _close_member(cur, current, context, payload, binding, credential, fingerprint, old)
    if old and action == 'operation.begin' and old['kind'] == 'library-member' and old['state'] == 'cancelled':
        # A sealed ID can arrive before the original request's hash is known.
        require(old['actor_id'] == context['actorId'] and old['binding_revision'] == binding['bindingRevision']
                and old['credential_id'] == credential['id'],
                403, '无权操作此记录。', 'RESOURCE_FORBIDDEN')
        canonical = payload.get('canonicalRequest')
        require(payload.get('kind') == 'library-member' and isinstance(canonical, dict)
                and canonical.get('path') == old['sanitized_request'].get('path'),
                409, '操作标识已用于其他请求。', 'OPERATION_CONFLICT')
        return {'ok': True, 'data': {'mayExecute': False, 'operation': public(old, True)}}
    if not old:
        require(action == 'operation.begin', 404, '操作记录不存在。', 'OPERATION_NOT_FOUND')
    request_hash = _request_hash(payload)
    if old:
        require(old['request_hash'] == request_hash, 409, '操作标识已用于其他请求。', 'OPERATION_CONFLICT')
        if action == 'operation.begin': return {'ok': True, 'data': {'mayExecute': False, 'operation': public(old, True)}}
        _check_stage(old, payload)
        require(old['state'] not in TERMINAL, 409, '操作已经结束，不能再次发送。', 'OPERATION_CONFLICT')
        admission = None
        if action == 'operation.mark-dispatch':
            require(old['credential_id'] == credential['id'] and old['binding_revision'] == binding['bindingRevision'], 409, '账号状态已改变。', 'BINDING_CHANGED')
            require(not is_library or (old['credential_revision'] == credential['revision'] and old['actor_id'] == context['actorId']),
                    409, '图书馆账号状态已改变。', 'BINDING_CHANGED')
            require(old['state'] == 'prepared', 409, '操作已经发送，请核对结果。', 'RESULT_UNCERTAIN')
            require(_lease_is_active(cur, current['plugin_id'], fingerprint, operation_id), 409, '操作已超时，请核对结果。', 'RESULT_UNCERTAIN')
            state = 'dispatching'
            admission = _admission(context) if is_library else None
        elif action == 'operation.stage':
            require(old['state'] in ('dispatching', 'needs_repair'), 409, '操作阶段不正确。', 'OPERATION_CONFLICT')
            state = old['state']
        elif action == 'operation.finish':
            state = _finish_state(payload)
        else: require(False, 400, '操作动作不正确。', 'VALIDATION_ERROR')
        return _update_stage(cur, old, payload, state, admission=admission)
    require(action == 'operation.begin', 404, '操作记录不存在。', 'OPERATION_NOT_FOUND')
    require(type(payload.get('bindingRevision')) is int and payload['bindingRevision'] == binding['bindingRevision'], 409, '账号状态已改变。', 'BINDING_CHANGED')
    kind = payload.get('kind')
    if is_library:
        require(isinstance(kind, str) and kind in LIBRARY_KINDS, 400, '图书馆操作类型不正确。', 'VALIDATION_ERROR')
        require(payload.get('credentialId') == credential['id'] and payload.get('credentialRevision') == credential['revision'],
                409, '图书馆账号状态已改变。', 'BINDING_CHANGED')
        _library_begin(cur, current, fingerprint, kind, payload.get('resourceKeys'))
    else:
        require(kind in ('book', 'preview', 'cancel', 'change-draft', 'change-courseware', 'favorite', 'adjust-order'),
                400, '操作类型不正确。', 'VALIDATION_ERROR')
        cur.execute("SELECT 1 FROM lele.plugin_external_operations WHERE plugin_id=%s AND remote_fingerprint=%s AND state=ANY(%s) LIMIT 1", (current['plugin_id'], fingerprint, list(UNRESOLVED)))
        require(cur.fetchone() is None, 409, '该美森账号有尚未确认的操作，请先核对结果。', 'OPERATION_IN_PROGRESS')
    baseline = payload.get('baseline', {})
    require(isinstance(baseline, dict) and len(json.dumps(baseline).encode()) <= 32768, 400, '操作核对数据过大。', 'VALIDATION_ERROR')
    if is_library:
        baseline = baseline | {'receiptOwner': receipt_owner}
    cur.execute('''INSERT INTO lele.plugin_external_operations(operation_id,child_id,plugin_id,actor_id,binding_revision,
credential_id,credential_revision,remote_fingerprint,kind,request_hash,hash_key_id,resource_keys,state,stage,sanitized_request,baseline)
VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'sha256',%s,'prepared','validate',%s,%s) RETURNING *''',
                (operation_id, current['child_id'], current['plugin_id'], context['actorId'], binding['bindingRevision'], credential['id'], credential['revision'], fingerprint, kind, request_hash, Jsonb(payload.get('resourceKeys', [])), Jsonb(payload['canonicalRequest']), Jsonb(baseline)))
    result = row_dict(cur)
    cur.execute("INSERT INTO lele.plugin_external_leases(plugin_id,remote_fingerprint,operation_id,lease_until) VALUES(%s,%s,%s,now()+interval '60 seconds') ON CONFLICT(plugin_id,remote_fingerprint) DO UPDATE SET operation_id=EXCLUDED.operation_id,lease_until=EXCLUDED.lease_until,updated_at=now()", (current['plugin_id'], fingerprint, operation_id))
    return {'ok': True, 'data': {'mayExecute': True, 'operation': public(result, True)}}

def row_dict_from(cur, row): return {column.name: value for column, value in zip(cur.description, row)}
