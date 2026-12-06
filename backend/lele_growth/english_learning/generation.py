"""Claim and fence individual English generation steps across short host transactions."""
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
import base64
import hashlib
import json
import queue
import threading
import time
import uuid

from lele_growth.child_service import ApiError, require
from lele_growth.plugins import private_store
from lele_growth.storage import StoreError
from . import domain_items, model_settings, providers

ITEM = domain_items.ITEM
STAGING = 'english-generation-stage'
TESTS = 'english-model-tests'
FAILURES = 'english-generation-failure'
BATCH = 12
PARALLEL = 3
JOB_SECONDS = 195
PREVIEW_SECONDS = 32
STEP_SECONDS = 100
LEASE_SECONDS = 130
CHUNK = 36 * 1024
_UPLOAD_SLOTS = threading.BoundedSemaphore(8)


def _store(service, child, kind, content, mime, deadline):
    """Bound storage I/O separately from the qualified transaction that publishes the URL."""
    from .media import store_generated
    require(deadline > time.monotonic(), 504, '媒体保存时间已用完。', 'english_media_timeout')
    if not _UPLOAD_SLOTS.acquire(blocking=False):
        raise ApiError(503, '媒体存储正忙，请重试。', 'english_media_busy')
    result = queue.Queue(1)

    def upload():
        try:
            result.put(store_generated(service, child, kind, content, mime))
        except (ApiError, StoreError) as error:
            invalid_media = (getattr(error, 'kind', None) == 'english_invalid_audio'
                             or isinstance(error, StoreError) and error.status == 400 and '图片格式' in error.message)
            result.put(providers.malformed() if invalid_media else None)
        except Exception:
            result.put(None)
        finally:
            _UPLOAD_SLOTS.release()

    threading.Thread(target=upload, daemon=True).start()
    try:
        metadata = result.get(timeout=max(0, deadline - time.monotonic()))
    except queue.Empty:
        metadata = None
    if isinstance(metadata, ApiError):
        raise metadata
    require(isinstance(metadata, dict), 503, '保存媒体失败，请重试。', 'english_media_save')
    return metadata


def _attach(cur, current, meta):
    from .media import attach_generated
    return attach_generated(cur, current, meta)


def _scope(current):
    return current['child_id'], current['plugin_id']


def _capability(key):
    if key in ('text', 'questions'):
        return 'text'
    return 'image' if key == 'image' or key.startswith('image-') else 'speech'


def _material(item, key):
    content = item['content']
    if key == 'image':
        return {'scene': content.get('scene', ''), 'turns': content['turns']}
    if key.startswith('image-'):
        sense = content['senses'][int(key[6:])]
        return {'word': item['source'], 'pos': sense['pos'], 'meaning': sense['zh']}
    dialect, _, index = key.partition('-')
    if dialect in ('uk', 'us'):
        british = dialect == 'uk'
        entry = content['senses'][int(index)] if index else content
        return {'line': item['source'], 'role': 'A', 'accent': 'British English' if british else 'American English',
                'ipa': entry.get('ipaUK' if british else 'ipaUS', '')}
    if key.startswith('example-'):
        return {'line': content['senses'][int(key[8:])]['example'], 'role': 'A'}
    if key.startswith('turn-'):
        turn = content['turns'][int(key[5:])]
        return {'line': turn['en'], 'role': turn['role']}
    raise ValueError('unknown media key')


def _drop_chunks(cur, current, stage):
    if stage and stage.get('chunks'):
        cur.execute('''DELETE FROM lele.plugin_private_records WHERE child_id=%s AND plugin_id=%s
                       AND collection=%s AND record_id=ANY(%s)''',
                    (*_scope(current), STAGING, _chunk_ids(stage)))


def _chunk_ids(stage):
    return [f"{stage['id']}:{i}" for i in range(stage['chunks'])]


_ELIGIBLE = """FROM lele.plugin_private_records r CROSS JOIN LATERAL jsonb_array_elements(r.payload->'tasks') t
    WHERE r.child_id=%s AND r.plugin_id=%s AND r.collection=%s
    AND (t->>'state'='queued'
      OR (t->>'state'='unconfigured' AND (t->>'settingsRevision') IS DISTINCT FROM
          COALESCE((SELECT revision::text FROM lele.plugin_private_records WHERE child_id=%s AND plugin_id=%s
                    AND collection=%s AND record_id='current'), '0'))
      OR (t->>'state' IN ('running','saving') AND COALESCE((t->>'leaseUntil')::bigint,0)<=%s))
    AND (t->>'key'='text' OR r.payload->'tasks' @> '[{"key":"text","state":"ready"}]'::jsonb)"""


def _eligibility_args(current, now):
    return (*_scope(current), ITEM, *_scope(current), model_settings.COLLECTION, int(now))


def has_work(cur, current, now):
    """Read-only scheduler admission, using the exact same predicates as the claim."""
    stamp = now.timestamp() if isinstance(now, datetime) else now
    cur.execute('SELECT EXISTS (SELECT 1 ' + _ELIGIBLE + ')', _eligibility_args(current, stamp))
    return cur.fetchone()[0]


def _claim(cur, current, vault):
    now = int(time.time())
    cur.execute("SELECT r.record_id,r.payload,r.revision,t->>'key' " + _ELIGIBLE + """
        ORDER BY r.updated_at,r.record_id,CASE WHEN t->>'key'='questions' THEN 0 ELSE 1 END
        LIMIT 1 FOR UPDATE OF r SKIP LOCKED""", _eligibility_args(current, now))
    row = cur.fetchone()
    if row is None:
        return None
    record_id, item, record_revision, key = row
    task = next(t for t in item['tasks'] if t['key'] == key)
    task.clear()
    task['key'] = key
    work = {'id': record_id, 'key': key, 'version': item['version'], 'child': current['child_id'],
            'token': str(uuid.uuid4()), 'kind': _capability(key), 'item': item}
    stage = None
    if item.get('_staged'):
        active_keys = {t['key'] for t in item['tasks']}
        for unused in item['_staged'].keys() - active_keys:
            _drop_chunks(cur, current, item['_staged'].pop(unused))
    if work['kind'] != 'text':
        material = _material(item, key)
        signature = hashlib.sha256(json.dumps(material, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        work.update(material=material, signature=signature)
        stage = item.get('_staged', {}).get(key)
        if stage and stage['signature'] != signature:
            _drop_chunks(cur, current, stage)
            del item['_staged'][key]
            stage = None
    if stage:
        # A manual retry advances item.version, but unchanged material can reuse its own bytes.
        work['stage'] = stage
    else:
        settings, revision = model_settings.read(cur, current)
        try:
            work['connection'] = model_settings.connection(settings, work['kind'], current, vault)
        except ApiError as error:
            state = 'unconfigured' if error.kind == 'english_unconfigured' else 'failed'
            task.update(state=state, settingsRevision=revision, detail=error.error)
            return _write_claim(cur, current, item, task, record_revision, {'status': state})
    task.update(state='saving' if stage else 'running', lease=work['token'], leaseUntil=now + LEASE_SECONDS)
    return _write_claim(cur, current, item, task, record_revision, work)


def _write_claim(cur, current, item, task, revision, work):
    try:
        private_store.put(cur, current, ITEM, item['id'], item, expected_revision=revision)
        return work
    except ApiError as error:
        if error.kind != 'plugin_private_record_too_large':
            raise
    _state(task, 'failed', '条目空间不足，请缩短学习内容后重试。')
    _write_failure(cur, current, item, task, revision)
    return {'status': 'failed'}


def _write_failure(cur, current, item, task, revision):
    try:
        private_store.put(cur, current, ITEM, item['id'], item, expected_revision=revision)
    except ApiError as error:
        if error.kind != 'plugin_private_record_too_large':
            raise
        # "failed" occupies exactly as many bytes as "queued". Even a full-size
        # admitted item can retain that state; move just the explanation out of line.
        detail = task.pop('detail')
        private_store.put(cur, current, ITEM, item['id'], item, expected_revision=revision)
        private_store.put(cur, current, FAILURES, f"{item['id']}:{task['key']}",
                          {'version': item['version'], 'key': task['key'], 'detail': detail})


def _update(transact, work, change):
    def commit(cur, current):
        cur.execute('''SELECT payload,revision FROM lele.plugin_private_records
                    WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=%s FOR UPDATE''',
                    (*_scope(current), ITEM, work['id']))
        row = cur.fetchone()
        if not row:
            return False
        item, revision = row
        task = next((t for t in item['tasks'] if t['key'] == work['key']), None)
        if (not task or task.get('lease') != work['token'] or task.get('leaseUntil', 0) <= time.time()
                or task.get('leaseVersion', item['version']) != work['version']):
            return False
        change(cur, current, item, task)
        if task['state'] == 'failed':
            _write_failure(cur, current, item, task, revision)
        else:
            private_store.put(cur, current, ITEM, work['id'], item, expected_revision=revision)
        return True
    return transact(commit)


def _state(task, state, detail=None):
    key = task['key']
    task.clear()
    task.update(key=key, state=state)
    if detail:
        task['detail'] = detail


def _replace_text(cur, current, item, content):
    # The domain owns content versions and invalidation for the editor and worker.
    # Also retain ready media when the model only reorders otherwise identical rows.
    kind, previous = item['kind'], item['content']
    rows = 'senses' if kind == 'word' else 'turns'
    old_inputs = domain_items.dependencies(kind, previous) if previous.get(rows) else {}
    new_inputs = domain_items.dependencies(kind, content)
    old_media = item['media'].copy()
    old_tasks = {t['key']: t for t in item['tasks']}
    obsolete = domain_items.replace_generated_text(item, content)
    stages = item.get('_staged', {})
    dropped = {key: stages.pop(key) for key in obsolete}
    moved = {k: v for k, v in old_inputs.items() if k not in new_inputs or v != new_inputs[k]}
    for task in item['tasks']:
        key = task['key']
        if '-' not in key or key in old_inputs and old_inputs[key] == new_inputs[key]:
            continue
        prior = next((k for k, v in moved.items() if k.partition('-')[0] == key.partition('-')[0]
                      and v == new_inputs[key] and (k in old_media or k in dropped)), None)
        if prior is None:
            continue
        del moved[prior]
        if prior in old_media:
            item['media'][key] = old_media[prior]
            if old_tasks.get(prior, {}).get('state') == 'ready':
                _state(task, 'ready')
        if prior in dropped:
            stages[key] = dropped.pop(prior)
    for stage in dropped.values():
        _drop_chunks(cur, current, stage)
    domain_items.validate_material_size(item)


def _text_done(work, content):
    def apply(cur, current, item, task):
        if work['key'] == 'text':
            _replace_text(cur, current, item, content)
            return
        if item['content'].get('questions') != content:
            prior = item['version']
            item['version'] += 1
            for sibling in item['tasks']:
                if sibling['state'] in ('running', 'saving'):
                    sibling.setdefault('leaseVersion', prior)
            item['content']['questions'] = content
        _state(task, 'ready')
        domain_items.validate_material_size(item)
    return apply


def _make_media(work, deadline):
    config, material = work['connection'], work['material']
    if work['kind'] == 'image':
        return providers.image(config, json.dumps(material, ensure_ascii=False), deadline)
    return providers.speech(config, material['line'], material['role'], material.get('accent', config['accent']), deadline,
                            ipa=material.get('ipa'))


def _stage_data(data, mime):
    chunks = [base64.b64encode(data[i:i + CHUNK]).decode('ascii') for i in range(0, len(data), CHUNK)]
    return {'id': uuid.uuid4().hex, 'mime': mime, 'chunks': len(chunks),
            'sha256': hashlib.sha256(data).hexdigest()}, chunks


def _insert_chunks(cur, current, stage, chunks, *, expires_at=None):
    # One bulk write. Every child-scoped chunk stays below the private record size limit.
    cur.execute('''INSERT INTO lele.plugin_private_records(child_id,plugin_id,collection,record_id,payload,expires_at)
                SELECT %s,%s,%s,id,jsonb_build_object('data',chunk),%s FROM unnest(%s::text[],%s::text[]) u(id,chunk)''',
                (*_scope(current), STAGING, expires_at, _chunk_ids(stage), chunks))


def _stage_bytes(transact, work, data, mime):
    stage, chunks = _stage_data(data, mime)
    stage['signature'] = work['signature']

    def save(cur, current, item, task):
        _insert_chunks(cur, current, stage, chunks)
        item.setdefault('_staged', {})[work['key']] = stage
        task.update(state='saving', leaseUntil=int(time.time()) + LEASE_SECONDS)
    return _update(transact, work, save)


def _restore(transact, stage):
    def read(cur, current):
        cur.execute('''SELECT record_id,payload->>'data' FROM lele.plugin_private_records
                    WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=ANY(%s)''',
                    (*_scope(current), STAGING, _chunk_ids(stage)))
        return dict(cur.fetchall())
    chunks = transact(read)
    try:
        data = b''.join(base64.b64decode(chunks[k], validate=True) for k in _chunk_ids(stage))
    except (KeyError, ValueError):
        data = b''
    require(data and hashlib.sha256(data).hexdigest() == stage['sha256'], 503,
            '暂存媒体校验失败。', 'english_stage_invalid')
    return data, stage['mime']


def _save_metadata(work, metadata):
    def save(cur, current, item, task):
        stage = item['_staged'][work['key']]
        _drop_chunks(cur, current, stage)
        stage.update(metadata=metadata, chunks=0)
    return save


def _media_done(work, metadata):
    def attach(cur, current, item, task):
        item['media'][work['key']] = _attach(cur, current, metadata)
        del item['_staged'][work['key']]
        _state(task, 'ready')
    return attach


def _run_step(transact, work, service, deadline):
    stage = work.get('stage') or {}
    saving = bool(stage)
    try:
        if work['kind'] == 'text':
            adapter = providers.questions if work['key'] == 'questions' else providers.lesson
            content = adapter(work['connection'], work['item'], deadline)
            ok = _update(transact, work, _text_done(work, content))
        else:
            metadata = stage.get('metadata')
            if metadata is None:
                if stage:
                    data, mime = _restore(transact, stage)
                else:
                    data, mime = _make_media(work, deadline)
                    saving = True
                    if not _stage_bytes(transact, work, data, mime):
                        return 'stale'
                metadata = _store(service, work['child'], work['kind'], data, mime, deadline)
                if not _update(transact, work, _save_metadata(work, metadata)):
                    return 'stale'
            ok = _update(transact, work, _media_done(work, metadata))
        return 'ready' if ok else 'stale'
    except Exception as error:
        # Never persist upstream response bodies, headers, object URLs or SDK exceptions.
        detail = '保存媒体失败，可重试该项。' if saving else '生成失败，请重试该项。'
        if isinstance(error, ApiError) and ((error.kind or '').startswith('english_provider_') or error.kind == 'english_material_too_large'):
            detail = error.error
        def fail(cur, current, item, task):
            if saving and isinstance(error, ApiError) and error.kind in ('english_stage_invalid', 'english_provider_output'):
                _drop_chunks(cur, current, item.get('_staged', {}).pop(work['key'], None))
            _state(task, 'failed', detail)
        # Qualification failures propagate if the host has revoked this invocation.
        return 'failed' if _update(transact, work, fail) else 'stale'


def _generate(transact, service, vault):
    deadline = time.monotonic() + JOB_SECONDS
    counts = {}
    claimed = 0
    pending = set()
    with ThreadPoolExecutor(max_workers=PARALLEL) as pool:
        while True:
            while claimed < BATCH and len(pending) < PARALLEL and deadline - time.monotonic() > 12:
                work = transact(lambda cur, current: _claim(cur, current, vault))
                if work is None:
                    break
                claimed += 1
                if 'status' in work:
                    state = work['status']
                    counts[state] = counts.get(state, 0) + 1
                else:
                    step_deadline = min(deadline, time.monotonic() + STEP_SECONDS)
                    pending.add(pool.submit(_run_step, transact, work, service, step_deadline))
            if not pending:
                break
            done, pending = wait(pending, return_when=FIRST_COMPLETED)
            for future in done:
                state = future.result()
                counts[state] = counts.get(state, 0) + 1
    return {'processed': claimed, 'counts': counts}


def _preview(transact, payload, service, vault):
    kind = payload.get('kind')
    require(isinstance(kind, str) and kind in model_settings.DEFAULT, 400, '模型测试类型不正确。')
    identifier = model_settings.operation_id(payload)
    token = uuid.uuid4().hex
    deadline = time.monotonic() + PREVIEW_SECONDS

    def begin(cur, current):
        # Expiry can retire preview bytes, but must not redispatch an old paid operation.
        receipt = private_store.get(cur, current, TESTS, identifier, include_expired=True)
        state, revision = model_settings.read(cur, current)
        previous = {'kind': kind, 'revision': revision, 'parts': {}}
        expires = datetime.now(timezone.utc) + timedelta(days=1)
        if receipt:
            previous = receipt['payload']
            require(previous['kind'] == kind, 409, '操作编号已用于其他测试。')
            expires = datetime.fromisoformat(receipt['expiresAt'])
            require(expires > datetime.now(timezone.utc), 410, '测试预览已过期，请发起新的测试。')
            if 'result' in previous:
                return previous
            require(previous['until'] <= time.time(), 409, '该测试正在进行。')
            require(previous['revision'] == revision, 409, '模型配置已改变，请重新开始测试。')
        connection = model_settings.connection(state, kind, current, vault)
        cur.execute('''DELETE FROM lele.plugin_private_records WHERE child_id=%s AND plugin_id=%s
                    AND collection=%s AND expires_at<=now()''', (*_scope(current), STAGING))
        previous.update(token=token, until=time.time() + PREVIEW_SECONDS + 4)
        private_store.put(cur, current, TESTS, identifier, previous, expires_at=expires)
        return {'connection': connection, 'child': current['child_id'], 'revision': revision,
                'expires': expires, 'parts': previous['parts']}

    work = transact(begin)
    if 'result' in work:
        return work['result']
    config = work['connection']
    result = {'kind': kind}

    def checkpoint(change):
        def commit(cur, current):
            row = private_store.get(cur, current, TESTS, identifier)
            require(row and row['payload'].get('token') == token and row['payload']['until'] > time.time(),
                    409, '测试已到期或重新开始。')
            require(model_settings.read(cur, current)[1] == work['revision'], 409, '模型配置已改变，请重新测试。')
            state = row['payload']
            change(cur, current, state)
            private_store.put(cur, current, TESTS, identifier, state, expected_revision=row['revision'],
                              expires_at=work['expires'])
        transact(commit)

    def prepare_part(part, generate):
        staged = work['parts'].get(part)
        if staged and 'metadata' in staged:
            return
        if staged:
            content, mime = _restore(transact, staged)
        else:
            content, mime = generate()
            staged, chunks = _stage_data(content, mime)
            def stage_part(cur, current, state):
                _insert_chunks(cur, current, staged, chunks, expires_at=work['expires'])
                state['parts'][part] = staged
            checkpoint(stage_part)
        try:
            metadata = _store(service, work['child'], kind, content, mime, deadline)
        except ApiError as error:
            if error.kind == 'english_provider_output':
                def discard_invalid(cur, current, state):
                    _drop_chunks(cur, current, state['parts'].pop(part))
                checkpoint(discard_invalid)
            raise
        def remember(cur, current, state):
            _drop_chunks(cur, current, state['parts'][part])
            state['parts'][part] = {'metadata': metadata}
        checkpoint(remember)

    try:
        if kind == 'general':
            sample = providers.chat(config, 'Return a greeting for an English learner in the string field greeting.',
                                    {'sample': 'Hello!'}, deadline)
            result['preview'] = {'message': providers.fields(sample, ('greeting',), 240)['greeting']}
        elif kind == 'text':
            sample = providers.lesson(config, {'kind': 'word', 'source': 'bat'}, deadline)
            result.update(preview=sample, message='bat 的词义和例句已生成。')
        elif kind == 'image':
            prepare_part('image', lambda: providers.image(config, 'A single red pencil centered on a plain desk.', deadline))
            result['message'] = '红铅笔场景图已保存。'
        else:
            for role, line in [('A', 'What color is the pencil?'), ('B', 'It is red.')]:
                prepare_part(role, lambda: providers.speech(config, line, role, config['accent'], deadline))
            result['message'] = '两种角色音色已生成。'

        def finish(cur, current, state):
            if kind == 'image':
                result['preview'] = {'imageUrl': _attach(cur, current, state['parts']['image']['metadata'])}
            if kind == 'speech':
                result['preview'] = {'audioUrls': [_attach(cur, current, state['parts'][role]['metadata'])
                                                   for role in ('A', 'B')]}
            state.clear()
            state.update(kind=kind, result=result)
        checkpoint(finish)
        return result
    except Exception:
        def release(cur, current):
            row = private_store.get(cur, current, TESTS, identifier)
            if row and row['payload'].get('token') == token:
                state = row['payload']
                state.pop('token')
                state['until'] = 0
                private_store.put(cur, current, TESTS, identifier, state,
                                  expected_revision=row['revision'], expires_at=work['expires'])
        transact(release)
        raise


def handle(transact, action, payload, service, vault):
    """The bridge qualifies the actor or job and fences the installation on every callback."""
    if action == 'generate':
        return _generate(transact, service, vault)
    if action == 'settings':
        return transact(lambda cur, current: model_settings.public(*model_settings.read(cur, current)))
    if action == 'settings-save':
        return transact(lambda cur, current: model_settings.save(cur, current, payload, vault))
    if action == 'settings-test':
        return _preview(transact, payload, service, vault)
    raise ApiError(404, '生成操作不存在。', 'english_action_unknown')
