"""Child/plugin-scoped learning book. The bridge supplies a locked transaction."""
from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import json
from uuid import UUID, uuid4

from lele_growth.child_service import require
from lele_growth.plugins import private_store

from . import domain_challenges as challenges
from . import dictionary
from .domain_items import (
    DIALOGUE_MARKS, ITEM, MAX_BATCH, MAX_ITEMS, WORD_MARKS, change_task, check_version, edit,
    format_dialogue_text, new_item, public_item, source_key, source_text, valid, validate_material_size,
)

BATCH = 'english-batch'
RECEIPT = 'english-print'
OPERATION = 'english-operation'
DIALOGUE_RESULT = 'english-dialogue-result'
PAGE_SIZE = 50
WORD_BOOK_PAGE_SIZE = 250
POLL_HINT_BYTES = len(json.dumps({'glossPollAfter': dictionary.POLL_BUDGET_SECONDS}))
# Both the bridge and worker wrap the payload, ASCII-escape it and cap it at 1 MiB.
PAGE_BYTES = 1024 * 1024 - 8192
MAX_PRINT_WORDS = 100
WORD_SKILL_KEYS = ('canRead', 'canWrite')
WORD_STATUS_MINOR = 16
WORD_STATUS_MARKS = {'生词': '待学习', '学习中': '学习中', '会读': '学习中', '会写': '已学会'}
BOOK_ACTIONS = {
    'wordbook-mark': ('word', 'mark'), 'wordbook-edit': ('word', 'edit'),
    'wordbook-mastery': ('word', 'mastery'),
    'wordbook-delete': ('word', 'delete'), 'sentence-mark': ('dialogue', 'mark'),
    'sentence-edit': ('dialogue', 'edit'), 'sentence-delete': ('dialogue', 'delete'),
    'sentence-practice': ('dialogue', 'practice'),
}
FIELDS = {
    'wordbook': {'cursor'}, 'wordbook-import': {'entries', 'previousBatchId'}, 'wordbook-mark': {'id', 'mark'},
    'wordbook-mastery': {'id', *WORD_SKILL_KEYS},
    'wordbook-print': {'ids'},
    'sentences': {'cursor'}, 'sentence-import': {'source'}, 'sentence-mark': {'id', 'mark'},
    'wordbook-edit': {'id', 'source', 'version'}, 'sentence-edit': {'id', 'source', 'version'},
    'wordbook-delete': {'id', 'version'}, 'sentence-delete': {'id', 'version'},
    'sentence-practice': {'id'},
    'library': {'cursor'}, 'import': {'kind', 'entries'}, 'mark': {'id', 'mark', 'paused'},
    'edit': {'id', 'version', 'source', 'content'}, 'retry': {'id', 'key'},
    'regenerate': {'id', 'key'}, 'variant': {'id'}, 'dialogue-result': {'id', 'result'},
    'print': {'ids'}, 'practice-print': {'id', 'done', 'changed'}, 'challenge-start': set(),
    'challenge-step': {'id', 'phase', 'index', 'answer'},
}


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def operation_id(value):
    valid(isinstance(value, str))
    try:
        parsed = UUID(value)
    except ValueError:
        valid(False, '操作编号不正确。')
    valid(str(parsed) == value.lower(), '操作编号不正确。')
    return str(parsed)


def load(cur, scope, collection, key):
    row = private_store.get(cur, scope, collection, key)
    require(row, 404, '学习记录不存在。', 'english_record_not_found')
    return row['payload']


def load_failure_details(cur, scope, rows):
    # Legacy items at the private-store limit may have room for 'failed' only.
    pending = {}
    for collection, key, item in rows:
        if collection == ITEM:
            for entry in item['tasks']:
                if entry['state'] == 'failed' and not entry.get('detail'):
                    pending[f"{key}:{entry['key']}"] = (item['version'], entry)
    if pending:
        cur.execute("""SELECT record_id,payload FROM lele.plugin_private_records
                       WHERE child_id=%s AND plugin_id=%s AND collection='english-generation-failure'
                         AND record_id=ANY(%s)""", (scope['child_id'], scope['plugin_id'], list(pending)))
        for key, saved in cur.fetchall():
            version, entry = pending[key]
            if (saved.get('version') == version and saved.get('key') == entry['key']
                    and isinstance(saved.get('detail'), str)):
                entry['detail'] = saved['detail']


def library(cur, scope, body):
    cursor = body.get('cursor', '')
    valid(isinstance(cursor, str) and len(cursor) <= 530, '学习本游标不正确。')
    after = ('', '')
    if cursor and cursor != 'records':
        collection, sep, key = cursor.partition(':')
        valid(sep and collection in (ITEM, RECEIPT), '学习本游标不正确。')
        after = (collection, private_store.namespace(key))
    challenge = None if cursor else challenges.expand(cur, scope, challenges.active(cur, scope))
    result = {'items': [], 'challenge': challenge, 'receipts': [],
              'canConfigure': scope.get('canConfigure') is True, 'nextCursor': None}
    cur.execute("""
        SELECT collection, record_id, payload FROM lele.plugin_private_records
        WHERE child_id=%s AND plugin_id=%s AND collection IN (%s,%s)
          AND (collection,record_id)>(%s,%s)
        ORDER BY collection,record_id LIMIT %s
    """, (scope['child_id'], scope['plugin_id'], ITEM, RECEIPT, *after, PAGE_SIZE + 1))
    rows = cur.fetchall()
    load_failure_details(cur, scope, rows)
    used = len(json.dumps(result))
    last = 'records'
    for index, (collection, key, payload) in enumerate(rows):
        if index == PAGE_SIZE:
            result['nextCursor'] = last
            break
        value = public_item(payload) if collection == ITEM else payload
        size = len(json.dumps(value)) + 2
        if size > PAGE_BYTES - 1024 and collection == ITEM:
            # Detached explanations are optional; one legacy item must fit on its
            # own continuation page even with many out-of-line task failures.
            for entry in value['tasks']:
                entry.pop('detail', None)
            size = len(json.dumps(value)) + 2
        if used + size > PAGE_BYTES:
            result['nextCursor'] = last
            break
        result['items' if collection == ITEM else 'receipts'].append(value)
        used += size
        last = collection + ':' + key
    return result


def word_skills(mark, can_read, can_write):
    # A single legacy mastery mark had no separate reading and writing values.
    mastered = mark == '已学会'
    return {'canRead': can_read if type(can_read) is bool else mastered,
            'canWrite': can_write if type(can_write) is bool else mastered}


def supports_word_status(scope):
    return scope['manifest']['platformApi']['minMinor'] >= WORD_STATUS_MINOR


def word_status(mark, skills):
    if skills['canWrite']:
        return '会写'
    if skills['canRead']:
        return '会读'
    return '学习中' if mark in ('学习中', '重点练习', '已学会') else '生词'


def _row_display(brief, common):
    # Cached rows carry the stamped projection; older rows derive it from stored data.
    if isinstance(brief, dict):
        return dictionary.compact_gloss(brief.get('gloss'))
    return dictionary.list_display({'commonMeanings': common})['gloss']


def wordbook(cur, scope, body):
    cursor = body.get('cursor', '')
    if cursor != '':
        private_store.namespace(cursor)
    cur.execute("""
        SELECT word.record_id, word.payload->>'source', word.payload->>'mark', word.payload->'version',
               word.payload->'canRead', word.payload->'canWrite', word.payload->'printed',
               COALESCE((batch.payload->>'importedAt')::timestamptz,
                        (word.payload->>'createdAt')::timestamptz, word.created_at),
               COALESCE(batch.payload->>'importId', batch.record_id, word.record_id),
               COALESCE((batch.payload->>'importOffset')::integer, 0) + COALESCE((
                   SELECT entry.ordinality - 1
                   FROM jsonb_array_elements_text(batch.payload->'createdIds') WITH ORDINALITY AS entry(id)
                   WHERE entry.id=word.record_id
               ), 0),
               dict.record_id, dict.payload->'brief',
               CASE WHEN jsonb_typeof(dict.payload->'brief') IS DISTINCT FROM 'object'
                    THEN dict.payload->'data'->'commonMeanings' END
        FROM lele.plugin_private_records word
        LEFT JOIN lele.plugin_private_records batch
          ON batch.child_id=word.child_id AND batch.plugin_id=word.plugin_id
          AND batch.collection=%s AND batch.record_id=word.payload->>'batchId'
        LEFT JOIN lele.plugin_private_records dict
          ON dict.child_id=word.child_id AND dict.plugin_id=word.plugin_id
          AND dict.collection=%s AND dict.record_id=word.record_id
        WHERE word.child_id=%s AND word.plugin_id=%s AND word.collection=%s
          AND word.payload->>'kind'='word' AND word.record_id>%s
        ORDER BY word.record_id LIMIT %s
    """, (BATCH, dictionary.CACHE['core'], scope['child_id'], scope['plugin_id'], ITEM, cursor,
          WORD_BOOK_PAGE_SIZE + 1))
    rows = cur.fetchall()
    words = []
    missing = []
    used = len(json.dumps({'words': [], 'nextCursor': None}))
    single_status = supports_word_status(scope)
    for (key, source, mark, version, can_read, can_write, printed, imported_at, import_id, import_index,
         cache_id, brief, common) in rows[:WORD_BOOK_PAGE_SIZE]:
        skills = word_skills(mark, can_read, can_write)
        state = ({'mark': word_status(mark, skills)} if single_status else
                 {'mark': mark if mark in WORD_MARKS else WORD_MARKS[0], **skills})
        word = {'id': key, 'source': source, **state, 'version': version, 'printed': printed or 0,
                'gloss': _row_display(brief, common),
                'importOrder': {'at': imported_at.astimezone(timezone.utc).isoformat(timespec='microseconds'),
                                'batchId': import_id, 'index': import_index}}
        # ASCII-escaped JSON is one byte per character. Reserve the optional poll hint
        # before arming tickets so a continuation never starts work for unseen rows.
        size = len(json.dumps(word)) + 2 + (POLL_HINT_BYTES if cache_id is None else 0)
        if words and used + size + len(key) > PAGE_BYTES:
            break
        words.append(word)
        used += size
        if cache_id is None:
            missing.append(word)
    pending = dictionary.enqueue_missing(cur, scope, missing)
    for word in missing:
        if word['id'] in pending:
            word['glossPollAfter'] = pending[word['id']]
    return {'words': words, 'nextCursor': words[-1]['id'] if len(words) < len(rows) else None}


def sentences(cur, scope, body):
    cursor = body.get('cursor', '')
    if cursor != '':
        private_store.namespace(cursor)
    cur.execute("""
        SELECT record_id, payload->>'source', payload->>'mark', payload->>'createdAt',
               payload #> '{content,turns}', payload->'version',
               payload->'practiced', payload->>'lastPracticedAt'
        FROM lele.plugin_private_records
        WHERE child_id=%s AND plugin_id=%s AND collection=%s
          AND payload->>'kind'='dialogue' AND record_id>%s
        ORDER BY record_id LIMIT %s
    """, (scope['child_id'], scope['plugin_id'], ITEM, cursor, PAGE_SIZE + 1))
    items = []
    used = 0
    next_cursor = None
    for key, source, mark, created_at, turns, version, practiced, last_practiced_at in cur.fetchall():
        item = {'id': key, 'source': format_dialogue_text(source),
                'mark': mark if mark in DIALOGUE_MARKS else DIALOGUE_MARKS[0],
                'createdAt': created_at, 'turns': turns or [], 'version': version,
                'practiced': practiced or 0, 'lastPracticedAt': last_practiced_at}
        size = len(json.dumps(item)) + 2
        if len(items) == PAGE_SIZE or (items and used + size > PAGE_BYTES):
            next_cursor = items[-1]['id']
            break
        items.append(item)
        used += size
    return {'sentences': items, 'nextCursor': next_cursor}


def capacity(cur, scope, adding):
    cur.execute("""SELECT count(*) FROM lele.plugin_private_records
                   WHERE child_id=%s AND plugin_id=%s AND collection=%s""",
                (scope['child_id'], scope['plugin_id'], ITEM))
    require(cur.fetchone()[0] + adding <= MAX_ITEMS, 409, f'每个孩子最多可保存 {MAX_ITEMS} 条学习材料。',
            'english_item_quota')


def matching_sources(cur, scope, kind, keys, *, exclude_id=None):
    # Use the importer's Unicode rules for stored text too, including legacy items.
    cur.execute("""
        SELECT record_id, payload->>'source' FROM lele.plugin_private_records
        WHERE child_id=%s AND plugin_id=%s AND collection=%s AND payload->>'kind'=%s
          AND NOT (payload ? 'variantOf') AND jsonb_typeof(payload->'source')='string'
          AND record_id IS DISTINCT FROM %s
    """, (scope['child_id'], scope['plugin_id'], ITEM, kind, exclude_id))
    matches = {}
    for record_id, source in cur:
        key = source_key(source)
        if key in keys:
            matches[key] = record_id
            if len(matches) == len(keys):
                break
    return matches


def import_entries(cur, scope, body, op, *, generate=True):
    kind, entries = body.get('kind'), body.get('entries')
    valid(kind in ('word', 'dialogue'))
    valid(isinstance(entries, list) and 1 <= len(entries) <= MAX_BATCH, f'每批可录入 1 至 {MAX_BATCH} 条。')
    sources = [source_text(kind, entry) for entry in entries]
    keys = [source_key(source) for source in sources]
    found = matching_sources(cur, scope, kind, set(keys))
    capacity(cur, scope, len(set(keys) - found.keys()))
    created_at = timestamp()
    created, existing = [], []
    batch = {'id': op, 'kind': kind, 'createdAt': created_at, 'createdIds': created, 'existingIds': existing}
    if 'previousBatchId' in body:
        previous = load(cur, scope, BATCH, operation_id(body['previousBatchId']))
        valid(previous['kind'] == kind, '上一批录入记录不匹配。')
        batch.update(importId=previous.get('importId', previous['id']),
                     importedAt=previous.get('importedAt', previous['createdAt']),
                     importOffset=previous.get('importOffset', 0) + len(previous['createdIds']))
    for key, source in zip(keys, sources):
        if key in found:
            existing.append(found[key])
        else:
            item = new_item(kind, source, generate=generate)
            item.update(batchId=op, createdAt=created_at)
            validate_material_size(item)
            private_store.put(cur, scope, ITEM, item['id'], item, expected_revision=0)
            if kind == 'word' and not generate:
                dictionary.enqueue(cur, scope, item)
            created.append(item['id'])
            found[key] = item['id']
    private_store.put(cur, scope, BATCH, op, batch, expected_revision=0)
    return {'batchId': op, 'created': len(created), 'existing': len(existing)}


def discard_stages(cur, scope, item, keys):
    # Drop provisional generation bytes in the same transaction as the edit.
    # Published URLs may still be referenced by a frozen challenge.
    staged = item.get('_staged', {})
    chunk_ids = []
    for key in keys:
        stage = staged.pop(key, None)
        if stage:
            chunk_ids.extend(f"{stage['id']}:{i}" for i in range(stage.get('chunks', 0)))
    if chunk_ids:
        cur.execute("""DELETE FROM lele.plugin_private_records WHERE child_id=%s AND plugin_id=%s
                       AND collection='english-generation-stage' AND record_id=ANY(%s)""",
                    (scope['child_id'], scope['plugin_id'], chunk_ids))


def record_dialogue_practice(cur, scope, item, op, *, result=None):
    practiced_at = timestamp()
    event = {'id': item['id'], 'version': item['version'], 'createdAt': practiced_at}
    if result is not None:
        event['result'] = result
    private_store.put(cur, scope, DIALOGUE_RESULT, op, event, expected_revision=0)
    item.update(practiced=(item.get('practiced') or 0) + 1, lastPracticedAt=practiced_at)


def item_action(cur, scope, action, body, op, *, expected_kind=None):
    record = private_store.get(cur, scope, ITEM, body.get('id'))
    require(record, 404, '学习记录不存在。', 'english_record_not_found')
    item = record['payload']
    if expected_kind:
        valid(item['kind'] == expected_kind, '请在当前列表选择学习材料。')
    if action == 'mark':
        valid('mark' in body or 'paused' in body)
        if 'mark' in body:
            mark = body['mark']
            if expected_kind == 'word' and supports_word_status(scope):
                valid(isinstance(mark, str) and mark in WORD_STATUS_MARKS, '请选择一个单词状态。')
                # Keep the saved format readable by earlier package and host versions.
                item.update(mark=WORD_STATUS_MARKS[mark], canRead=mark == '会读', canWrite=mark == '会写')
            else:
                valid(mark in (WORD_MARKS if item['kind'] == 'word' else DIALOGUE_MARKS))
                item['mark'] = mark
        if 'paused' in body:
            valid(type(body['paused']) is bool)
            item['paused'] = body['paused']
    elif action == 'mastery':
        valid(not supports_word_status(scope), '请选择一个单词状态。')
        changes = {key: body[key] for key in WORD_SKILL_KEYS if key in body}
        valid(changes and all(type(value) is bool for value in changes.values()), '请选择是或否。')
        item.update(word_skills(item.get('mark'), item.get('canRead'), item.get('canWrite')))
        item.update(changes)
    elif action == 'edit':
        existing_source = item['source']
        source = source_text(item['kind'], body['source']) if 'source' in body else existing_source
        # Keep saved translations and media when only blank lines have changed.
        if item['kind'] == 'dialogue' and source == format_dialogue_text(existing_source):
            source = existing_source
        if source != existing_source and 'variantOf' not in item:
            found = matching_sources(cur, scope, item['kind'], {source_key(source)}, exclude_id=item['id'])
            require(not found, 409, '学习本中已经有这一条。', 'english_duplicate_source')
        discard_stages(cur, scope, item, edit(item, body, source, generate=expected_kind is None))
        if item['kind'] == 'word' and source != existing_source:
            dictionary.invalidate(cur, scope, item['id'])
            if expected_kind == 'word':
                dictionary.enqueue(cur, scope, item)
    elif action == 'delete':
        check_version(item, body)
        if item['kind'] == 'word':
            dictionary.invalidate(cur, scope, item['id'])
        discard_stages(cur, scope, item, list(item.get('_staged', {})))
        private_store.delete(cur, scope, ITEM, item['id'], expected_revision=record['revision'])
        return {'id': item['id']}
    elif action == 'practice':
        record_dialogue_practice(cur, scope, item, op)
        private_store.put(cur, scope, ITEM, item['id'], item, expected_revision=record['revision'])
        return {key: item[key] for key in ('id', 'practiced', 'lastPracticedAt')}
    elif action in ('retry', 'regenerate'):
        change_task(item, body.get('key'), retry=action == 'retry')
        if action == 'regenerate':
            discard_stages(cur, scope, item, [body['key']])
    elif action == 'variant':
        valid(item['kind'] == 'dialogue', '只有对话可以换场景。')
        capacity(cur, scope, 1)
        turns = item['content'].get('turns', [])
        source = '\n'.join(f"{turn['role']}: {turn['en']}" for turn in turns) if turns else item['source']
        variant = new_item('dialogue', source)
        variant.update(variantOf=item['id'], batchId=op, createdAt=timestamp())
        validate_material_size(variant)
        private_store.put(cur, scope, ITEM, variant['id'], variant, expected_revision=0)
        private_store.put(cur, scope, BATCH, op, {'id': op, 'kind': 'dialogue', 'createdAt': variant['createdAt'],
                          'createdIds': [variant['id']], 'existingIds': []}, expected_revision=0)
        return {'id': variant['id']}
    else:
        result = body.get('result')
        valid(item['kind'] == 'dialogue' and result in ('independent', 'hinted', 'again'))
        record_dialogue_practice(cur, scope, item, op, result=result)
        item['lastResult'] = result
        item['mark'] = {'independent': '已学会', 'hinted': '待练习', 'again': '重点练习'}[result]
    private_store.put(cur, scope, ITEM, item['id'], item)
    return {'id': item['id']}


def selection(values, allow_empty=False, *, limit=MAX_PRINT_WORDS):
    valid(isinstance(values, list) and len(values) <= limit and (allow_empty or values),
          f'请选择最多 {limit} 个单词。')
    keys = [private_store.namespace(value) for value in values]
    valid(len(keys) == len(set(keys)), '字帖中有重复的单词。')
    return keys


def increment_word_prints(cur, scope, ids):
    cur.execute("""
        UPDATE lele.plugin_private_records
        SET payload=jsonb_set(payload, '{printed}', to_jsonb(COALESCE((payload->>'printed')::bigint, 0) + 1)),
            revision=revision+1, updated_at=now()
        WHERE child_id=%s AND plugin_id=%s AND collection=%s
          AND record_id=ANY(%s) AND payload->>'kind'='word'
    """, (scope['child_id'], scope['plugin_id'], ITEM, ids))
    return cur.rowcount


def print_words(cur, scope, body):
    ids = selection(body.get('ids'))
    words = []
    for key in ids:
        item = load(cur, scope, ITEM, key)
        valid(item['kind'] == 'word', '字帖只支持单词。')
        words.append({'id': key, 'word': item['source']})
    increment_word_prints(cur, scope, ids)
    receipt = {'id': str(uuid4()), 'createdAt': timestamp(), 'words': words, 'done': []}
    private_store.put(cur, scope, RECEIPT, receipt['id'], receipt, expected_revision=0)
    return {'receipt': receipt}


def practice_print(cur, scope, body):
    receipt = load(cur, scope, RECEIPT, body.get('id'))
    words = [row['id'] for row in receipt['words']]
    before = set(receipt['done'])
    if 'changed' in body:
        changes = body['changed']
        valid(isinstance(changes, dict) and len(changes) <= MAX_PRINT_WORDS
              and all(type(v) is bool for v in changes.values()))
        valid(changes.keys() <= set(words), '完成记录包含了这份字帖以外的词。')
        # A client can also supply its view of done for backwards compatibility.
        # Only explicit checkbox intent is authoritative when both are present.
        done = {key for key in words if changes.get(key, key in before)}
    else:
        done = set(selection(body.get('done'), allow_empty=True))
        valid(done.issubset(words), '完成记录包含了这份字帖以外的词。')
    for key in before ^ done:
        row = private_store.get(cur, scope, ITEM, key)
        if row:
            item = row['payload']
            item['practiced'] += 1 if key in done else -1
            private_store.put(cur, scope, ITEM, key, item)
    receipt['done'] = [key for key in words if key in done]
    private_store.put(cur, scope, RECEIPT, receipt['id'], receipt)
    return {'receipt': receipt}


def mutation(cur, scope, action, body, op):
    if action == 'wordbook-import':
        result = import_entries(cur, scope, {**body, 'kind': 'word'}, op, generate=False)
        return {**result, 'continuationBatchId': op}
    if action == 'sentence-import':
        return import_entries(cur, scope, {'kind': 'dialogue', 'entries': [body.get('source')]},
                              op, generate=False)
    if action == 'wordbook-print':
        ids = selection(body.get('ids'), limit=MAX_ITEMS)
        return {'recorded': increment_word_prints(cur, scope, ids)}
    if action in BOOK_ACTIONS:
        kind, item_operation = BOOK_ACTIONS[action]
        return item_action(cur, scope, item_operation, body, op, expected_kind=kind)
    if action == 'import':
        return import_entries(cur, scope, body, op)
    if action == 'print':
        return print_words(cur, scope, body)
    if action == 'practice-print':
        return practice_print(cur, scope, body)
    if action == 'challenge-start':
        return {'challenge': challenges.start(cur, scope)}
    if action == 'challenge-step':
        return {'challenge': challenges.step(cur, scope, body)}
    return item_action(cur, scope, action, body, op)


def handle(transact, action, payload):
    """Dispatch a route and return direct data. Never perform external I/O here."""
    valid(isinstance(action, str) and action in FIELDS and isinstance(payload, dict))
    fields = FIELDS[action]
    readers = {'library': library, 'wordbook': wordbook, 'sentences': sentences}
    if action in readers:
        valid(payload.keys() <= fields)
        return transact(lambda cur, current: readers[action](cur, current, payload))
    valid(payload.keys() <= fields | {'operationId'})
    op = operation_id(payload.get('operationId'))
    body = {key: value for key, value in payload.items() if key != 'operationId'}
    try:
        canonical = json.dumps([action, body], sort_keys=True, allow_nan=False, separators=(',', ':'))
    except (TypeError, ValueError, RecursionError):
        valid(False)
    digest = sha256(canonical.encode('ascii')).hexdigest()

    def apply(cur, scope):
        previous = private_store.get(cur, scope, OPERATION, op)
        if previous:
            saved = previous['payload']
            require(saved['hash'] == digest, 409, '此操作编号已用于其他请求。', 'english_operation_conflict')
            result = saved['result']
        else:
            result = mutation(cur, scope, action, body, op)
            private_store.put(cur, scope, OPERATION, op, {'hash': digest, 'result': result}, expected_revision=0)
        if 'challenge' in result:
            challenge = challenges.expand(cur, scope, result['challenge'])
            require(challenge is not None, 409, '挑战记录不完整，请重新开始。', 'english_challenge_conflict')
            return {'challenge': challenge}
        return result
    return transact(apply)
