"""Host-side lookup for saved words. No network I/O inside a database transaction."""
from concurrent.futures import Future, ThreadPoolExecutor, TimeoutError
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import logging
import math
import os
import threading
import time

import httpx

from lele_growth.child_service import ApiError, require
from lele_growth.plugins import private_store
from lele_growth.plugins.policy import active_context, assert_fences
from . import youdao
from .domain_items import ITEM, check_version, source_text, valid

PLUGIN = 'english-learning'
DICTIONARY_MINOR = 15
QUEUE = 'english-dict-queue'
CACHE = {'core': 'english-dict-core', 'more': 'english-dict-more'}
# Bump only the section whose stored representation has changed, independently of plugin releases.
CACHE_FORMAT = {CACHE['core']: 2, CACHE['more']: 3}
_retry_upgrade: dict[tuple, float] = {}
FENCES = ('child_id', 'plugin_id', 'generation', 'config_revision', 'release_epoch', 'release_id')
LIMIT = 1024 * 1024
GLOSS_CHARS = 384
PREFETCH_RETRY_SECONDS = (30, 60, 120)
POLL_INTERVAL_SECONDS = 5
POLL_BUDGET_SECONDS = 300
_lock = threading.Lock()
_flights: dict[tuple, Future] = {}
_workers = ThreadPoolExecutor(max_workers=4, thread_name_prefix='dictionary')
_resume_at = 0.0
_invalid_count = 0
_log = logging.getLogger(__name__)


def save_enabled():
    return os.getenv('LELE_YOUDAO_DISABLED') != '1' and os.getenv('LELE_YOUDAO_LIVE_ONLY') != '1'


def compact_gloss(gloss):
    if not isinstance(gloss, str):
        return ''
    return gloss if len(gloss) <= GLOSS_CHARS else gloss[:GLOSS_CHARS - 1].rstrip() + '…'


def list_display(data):
    """Limit only the projection, including the header of a sharded entry."""
    common = data.get('commonMeanings') if isinstance(data, dict) else None
    gloss = ''
    for row in common if isinstance(common, list) else ():
        if not isinstance(row, dict) or not isinstance(row.get('zh'), str) or not row['zh'].strip():
            continue
        gloss += ('；' if gloss else '') + f"{row.get('pos') or ''} {row['zh']}".strip()
        if len(gloss) > GLOSS_CHARS:
            break
    return {'gloss': compact_gloss(gloss)}


def _pause(seconds):
    global _resume_at
    with _lock:
        _resume_at = max(_resume_at, time.monotonic() + seconds)


def _retry_after(header):
    try:
        if header.isdigit():
            return max(1, float(header))
        return max(1, parsedate_to_datetime(header).timestamp() - time.time())
    except (TypeError, ValueError, OverflowError, IndexError):
        return 60


def _unavailable():
    return ApiError(503, '有道词典暂时无法查询，请稍后重试。', 'dictionary_unavailable')


def _fetch(word, section, deadline):
    global _invalid_count
    names = youdao.SECTIONS[section]
    form = {'q': word, 'le': 'en', 'doctype': 'json', 'jsonversion': '2',
            'dicts': json.dumps({'count': str(len(names)), 'dicts': [names]}, separators=(',', ':'))}
    start = time.monotonic()
    try:
        with httpx.Client(trust_env=False, follow_redirects=False) as client:
            for attempt in range(2):
                remaining = deadline - time.monotonic()
                if remaining <= 0 or time.monotonic() < _resume_at:
                    break
                try:
                    with client.stream('POST', 'https://dict.youdao.com/jsonapi', data=form,
                                       timeout=min(3, remaining)) as response:
                        status = response.status_code
                        if status in (401, 403):
                            _pause(float('inf'))
                        if status == 429:
                            _pause(_retry_after(response.headers.get('retry-after', '')))
                        if status >= 500 and not attempt:
                            continue
                        if status != 200:
                            break
                        if response.headers.get('content-type', '').split(';')[0].strip().lower() != 'application/json':
                            raise youdao.InvalidResponse()
                        data = bytearray()
                        for chunk in response.iter_bytes(8192):
                            if len(data) + len(chunk) > LIMIT or time.monotonic() >= deadline:
                                raise youdao.InvalidResponse()
                            data.extend(chunk)
                        raw = json.loads(data)
                        if any(str(youdao.get(raw, key)) == '40' for key in ('code', 'errorCode')):
                            _pause(float('inf'))
                        parsed = youdao.parse(raw, word, section)
                        if len(json.dumps(parsed)) > LIMIT - 8192:
                            raise youdao.InvalidResponse()
                        with _lock:
                            _invalid_count = 0
                        _log.info('Dictionary %s %s bytes=%d duration_ms=%d', section, parsed.get('state', 'more'),
                                  len(data), (time.monotonic() - start) * 1000)
                        return parsed
                except (httpx.TimeoutException, httpx.NetworkError):
                    continue
    except (ValueError, RecursionError, UnicodeError, httpx.HTTPError):
        with _lock:
            _invalid_count += 1
            pause = _invalid_count >= 3
        if pause:
            _pause(60)
    _log.warning('Dictionary %s unavailable after %d ms', section, (time.monotonic() - start) * 1000)
    raise _unavailable()


def _forget(key, future):
    with _lock:
        if _flights.get(key) is future:
            del _flights[key]


def lookup(key, word, section):
    """Bound concurrent upstream work, including a stalled DNS/TLS connection."""
    deadline = time.monotonic() + 6
    with _lock:
        job = _flights.get(key)
        if job is None:
            if len(_flights) >= 4 or time.monotonic() < _resume_at:
                raise _unavailable()
            job = _flights[key] = _workers.submit(_fetch, word, section, deadline)
    job.add_done_callback(lambda finished: _forget(key, finished))
    try:
        return job.result(timeout=max(0, deadline - time.monotonic()))
    except TimeoutError:
        raise _unavailable() from None


def invalidate(cur, scope, identifier):
    cur.execute("""DELETE FROM lele.plugin_private_records
        WHERE plugin_id=%s AND child_id=%s AND (record_id=%s OR starts_with(record_id,%s))
        AND collection=ANY(%s)""",
                (scope['plugin_id'], scope['child_id'], identifier, identifier + ':', [*CACHE.values(), QUEUE]))


def enqueue(cur, scope, item):
    if (not save_enabled() or scope['plugin_id'] != PLUGIN or not scope.get('actorId')
            or scope['manifest']['platformApi']['minMinor'] < DICTIONARY_MINOR):
        return
    # This transaction only publishes a reference, never a second copy of the spelling.
    ticket = {k: scope[k] for k in FENCES}
    ticket.update(actorId=scope['actorId'], version=item['version'])
    # Only queue tickets carry a lease. The expiry index lets an idle worker avoid scanning the wordbook.
    private_store.put(cur, scope, QUEUE, item['id'], ticket, expires_at=datetime.now(timezone.utc))


def enqueue_missing(cur, scope, items):
    """Only parents arm missing tickets. Return poll delays for unfinished work."""
    if (not items or not save_enabled() or scope['plugin_id'] != PLUGIN or not scope.get('actorId')
            or scope['manifest']['platformApi']['minMinor'] < DICTIONARY_MINOR):
        return {}
    if not _is_parent(cur, scope['child_id'], scope['actorId']):
        return {}
    # Read existing leases, retries and done markers together. Polls must not
    # replace a ticket, reset its retry budget or keep trying to insert it.
    cur.execute("""SELECT record_id, expires_at, payload ? 'failures' FROM lele.plugin_private_records
        WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=ANY(%s)""",
        (scope['child_id'], scope['plugin_id'], QUEUE, [item['id'] for item in items]))
    existing = {key: (due, retry) for key, due, retry in cur.fetchall()}
    now = datetime.now(timezone.utc)
    pause = max(0, _resume_at - time.monotonic())
    pending = {}
    for item in items:
        key = item['id']
        wait = pause
        if key in existing:
            due, retry = existing[key]
            if due is None:
                continue
            if retry:
                wait = max(wait, (due - now).total_seconds())
        else:
            ticket = {k: scope[k] for k in FENCES}
            ticket.update(actorId=scope['actorId'], version=item['version'])
            private_store.put_if_absent(cur, scope, QUEUE, key, ticket, expires_at=now)
        # Allow a tick to finish after a retry. Don't poll through long or
        # indefinite provider pauses beyond the list's five-minute budget.
        if wait <= POLL_BUDGET_SECONDS - POLL_INTERVAL_SECONDS:
            pending[key] = math.ceil(wait) + POLL_INTERVAL_SECONDS
    return pending


def _saved(cur, scope, collection, key, version):
    record = private_store.get(cur, scope, collection, key)
    if not record or record['payload'].get('version') != version:
        return 0, None
    stored = record['payload']
    fmt = stored.get('formatVersion', 1)
    if 'data' in stored:
        return fmt, stored['data']
    count = stored.get('parts')
    if type(count) is not int or not 0 < count <= 64:
        return 0, None
    parts = []
    for index in range(count):
        chunk = private_store.get(cur, scope, collection, f'{key}:{index}')
        if not chunk or not isinstance(chunk['payload'].get('part'), str):
            return 0, None
        parts.append(chunk['payload']['part'])
    try:
        return fmt, json.loads(''.join(parts))
    except ValueError:
        return 0, None


def _readable(section, data):
    """Minimum structure required by the renderer, including legacy core entries."""
    if not isinstance(data, dict):
        return False
    if section == 'more':
        sections = data.get('sections')
        return (isinstance(sections, list) and bool(sections) and
                all(isinstance(s, dict) and isinstance(s.get('items'), list) for s in sections))
    if data.get('state') != 'matched' or not all(isinstance(data.get(k), list) for k in
            ('phones', 'senses', 'summaries', 'examples', 'forms', 'phrases', 'readings')):
        return False
    for row in data['senses'] + data['summaries']:
        if not isinstance(row, dict) or not isinstance(row.get('zh'), str) or not isinstance(row.get('pos'), str):
            return False
    def indices(row, name):
        return (isinstance(row, dict) and isinstance(row.get(name), list) and
                all(type(i) is int and 0 <= i < len(data[name]) for i in row[name]))
    return (all(indices(s, 'examples') for s in data['senses']) and
            all(indices(r, 'phones') and indices(r, 'senses') for r in data['readings']))


def _compatible(section, fmt, data):
    if fmt != CACHE_FORMAT[CACHE[section]] or not _readable(section, data):
        return False
    if section == 'more':
        return True
    common = data.get('commonMeanings')
    return (isinstance(common, list) and bool(common) and
            all(isinstance(row, dict) and isinstance(row.get('pos'), str) and
                isinstance(row.get('zh'), str) and row['zh'].strip() for row in common))


def _save(cur, scope, collection, key, version, result):
    # The wordbook list reads only this narrow projection; never the full payload.
    extra = {'brief': list_display(result)} if collection == CACHE['core'] else {}
    payload = dict(version=version, formatVersion=CACHE_FORMAT[collection], data=result, **extra)
    if len(json.dumps(payload, ensure_ascii=False).encode()) > private_store.MAX_RECORD_BYTES:
        # Long entries can exceed one private record. Publish all parts in the same transaction.
        encoded = json.dumps(result, separators=(',', ':'))
        size = private_store.MAX_RECORD_BYTES // 2 - 128  # account for escaping inside the JSON string
        chunks = [encoded[i:i + size] for i in range(0, len(encoded), size)]
        for index, part in enumerate(chunks):
            private_store.put(cur, scope, collection, f'{key}:{index}', {'part': part})
        payload = dict(version=version, formatVersion=CACHE_FORMAT[collection], parts=len(chunks), **extra)
    private_store.put(cur, scope, collection, key, payload)


def detail(transact, body):
    valid(isinstance(body, dict) and body.keys() == {'id', 'version', 'section'})
    key, section = body['id'], body['section']
    valid(isinstance(section, str) and section in CACHE)
    require(os.getenv('LELE_YOUDAO_DISABLED') != '1', 503, '在线查词已关闭。', 'dictionary_disabled')
    persist = save_enabled()

    def current(cur, scope):
        record = private_store.get(cur, scope, ITEM, key)
        require(record, 404, '学习记录不存在。', 'english_record_not_found')
        item = record['payload']
        valid(item['kind'] == 'word')
        check_version(item, body)
        return source_text('word', item['source'])

    def prepare(cur, scope):
        word = current(cur, scope)
        identity = tuple(scope[k] for k in FENCES) + (key, body['version'], word, section, CACHE_FORMAT[CACHE[section]])
        saved = _saved(cur, scope, CACHE[section], key, body['version']) if persist else (0, None)
        return word, identity, saved

    word, identity, (fmt, cached) = transact(prepare)
    if _compatible(section, fmt, cached):
        return cached

    # Only known, readable layouts can serve as a fallback during a refresh.
    usable = fmt in (1, CACHE_FORMAT[CACHE[section]]) and _readable(section, cached)
    if usable:
        fallback = cached
        if section == 'core':
            fallback = dict(cached, **youdao.fallback_meanings(cached['summaries'], cached['senses']))
        with _lock:
            if _retry_upgrade.get(identity, 0) > time.monotonic():
                return fallback
    try:
        result = lookup(identity, word, section)
    except ApiError as error:
        if not usable or error.kind != 'dictionary_unavailable':
            raise
        result = None

    def finish(cur, scope):
        require(current(cur, scope) == word, 409, '单词已修改，请刷新。', 'english_version_conflict')
        if not _compatible(section, CACHE_FORMAT[CACHE[section]], result):
            if not usable:
                return result
            # Throttle failed upgrades, never expire or overwrite valid old data.
            with _lock:
                if len(_retry_upgrade) >= 256:
                    _retry_upgrade.pop(next(iter(_retry_upgrade)))
                _retry_upgrade[identity] = time.monotonic() + 60
            return fallback
        updated = result
        if section == 'core' and usable and fmt == 1 and CACHE_FORMAT[CACHE[section]] == 2:
            # Only the learning glosses are new in v2. Preserve existing reading and example indices.
            updated = dict(cached, commonSource=result['commonSource'], commonMeanings=result['commonMeanings'])
        if persist and save_enabled():
            _save(cur, scope, CACHE[section], key, body['version'], updated)
        return updated

    return transact(finish)


def require_parent(cur, child, actor):
    require(_is_parent(cur, child, actor), 403, '没有此孩子的访问权限。', 'membership_revoked')


def _is_parent(cur, child, actor):
    cur.execute("""SELECT 1 FROM lele.memberships m JOIN lele.users u ON u.id=m.user_id
        WHERE m.child_id=%s AND m.user_id=%s AND u.status='active' AND u.role='parent'
        AND NOT u.must_change_password
        FOR SHARE OF m,u""", (child, actor))
    return cur.fetchone() is not None


def prefetch_one(service):
    """One best-effort lookup per runtime tick. A miss can always be retried interactively."""
    if not save_enabled() or time.monotonic() < _resume_at:
        return

    def take(cur):
        cur.execute("""UPDATE lele.plugin_private_records
            SET expires_at=now()+interval '30 seconds', revision=revision+1, updated_at=now()
            WHERE ctid=(
            SELECT ctid FROM lele.plugin_private_records
            WHERE plugin_id=%s AND collection=%s AND expires_at<=now()
            ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED
        ) RETURNING child_id,record_id,payload,expires_at""", (PLUGIN, QUEUE))
        return cur.fetchone()

    pending = service.transaction(take)
    if not pending:
        return
    child, identifier, ticket, lease = pending

    def transact(callback):
        def work(cur):
            scope = active_context(cur, PLUGIN, child)
            assert_fences(scope, ticket)
            require('plugin.private-state' in scope['capabilities'], 403)
            require_parent(cur, child, ticket['actorId'])
            return callback(cur, scope)
        return service.transaction(work)

    completed = False
    retry = False
    try:
        detail(transact, dict(id=identifier, version=ticket['version'], section='core'))
        completed = True
    except ApiError as error:
        if error.kind == 'dictionary_unavailable':
            if time.monotonic() < _resume_at:
                return  # Provider-wide pauses don't consume this word's retry budget.
            retry = True

    def ack(cur):
        # If the process stops before acknowledgement the lease becomes claimable again.
        # An intervening edit replaced this ticket and must not be acknowledged here.
        if retry:
            failures = ticket.get('failures', 0)
            # NULL leaves a done marker after the last attempt. A manual
            # lookup can still succeed, and editing the spelling starts fresh.
            delay = PREFETCH_RETRY_SECONDS[failures] if failures < len(PREFETCH_RETRY_SECONDS) else None
            cur.execute("""UPDATE lele.plugin_private_records
                SET expires_at=now()+%s::int * interval '1 second',
                    payload=jsonb_set(payload, '{failures}', to_jsonb(%s::int)),
                    revision=revision+1, updated_at=now()
                WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=%s AND expires_at=%s""",
                (delay, failures + 1, child, PLUGIN, QUEUE, identifier, lease))
            return
        if completed:
            cur.execute("""SELECT 1 FROM lele.plugin_private_records
                WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=%s""",
                (child, PLUGIN, CACHE['core'], identifier))
            if not cur.fetchone():
                # Attempted with nothing savable. Typos and misses are never cached;
                # the done marker keeps backfill from re-queueing them every visit.
                cur.execute("""UPDATE lele.plugin_private_records
                    SET expires_at=NULL, revision=revision+1, updated_at=now()
                    WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=%s AND expires_at=%s""",
                    (child, PLUGIN, QUEUE, identifier, lease))
                return
        cur.execute("""DELETE FROM lele.plugin_private_records
            WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=%s AND expires_at=%s""",
            (child, PLUGIN, QUEUE, identifier, lease))
    service.transaction(ack)
