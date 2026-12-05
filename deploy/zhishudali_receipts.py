"""Preview or carry unresolved Foshan Library receipts into the plugin."""

import argparse
import hashlib
import json
from datetime import datetime
from pathlib import Path
import re
import sys
import uuid

from psycopg.types.json import Jsonb

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))

from lele_growth.child_service import ApiError, ChildService, require
from lele_growth.plugins import library_sessions, private_store
from lele_growth.plugins.external_operations import account_fingerprint
from lele_growth.plugins.policy import active_context, row_dict

ID = re.compile(r'[1-9][0-9]{0,11}')
VOLUME = re.compile(r'[^:|\s\x00-\x1f\x7f][^:|\x00-\x1f\x7f]*:[^:|\s\x00-\x1f\x7f][^:|\x00-\x1f\x7f]*')
FILE = re.compile(r'[a-f0-9-]{36}\.json')


def _digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def _private_json(path):
    require(path.is_file() and not path.is_symlink() and path.stat().st_mode & 0o077 == 0 and path.stat().st_size <= 32768,
            400, '旧回执或身份文件权限、类型或大小不正确。')
    value = json.loads(path.read_text())
    require(isinstance(value, dict), 400, '旧回执或身份文件格式不正确。')
    return value


def _items(value):
    require(isinstance(value, list) and 1 <= len(value) <= 20, 400, '旧回执图书列表无效。')
    items = []
    for item in value:
        identifier = item.get('deleteId') if isinstance(item, dict) else None
        require(type(identifier) is int and ID.fullmatch(str(identifier)) and isinstance(item.get('key'), str),
                400, '旧回执书车标识无效。')
        key = json.loads(item['key'])
        require(isinstance(key, list) and len(key) == 3 and all(isinstance(part, str) for part in key),
                400, '旧回执图书标识无效。')
        record, library, volume = key
        require(ID.fullmatch(record) and re.fullmatch(r'[A-Za-z0-9_-]{1,40}', library)
                and len(volume) <= 160 and VOLUME.fullmatch(volume), 400, '旧回执图书册次无效。')
        items.append({'deleteId': identifier, 'key': key})
    require(len({item['deleteId'] for item in items}) == len(items), 400, '旧回执书车条目重复。')
    return items


def import_receipts(service, child_id, directory, identity, *, apply=False):
    require(set(identity) == {'readerId', 'readerNo', 'cardNo'} and all(isinstance(value, str) for value in identity.values())
            and ID.fullmatch(identity['readerId']) and ID.fullmatch(identity['readerNo']) and 1 <= len(identity['cardNo']) <= 50,
            400, '请提供已核实的旧端读者身份。')
    require(directory.is_dir() and not directory.is_symlink(), 400, '旧回执目录无效。')
    owner = _digest([identity['readerId'], identity['readerNo'], identity['cardNo']])
    candidates = []
    for file in sorted(directory.iterdir()):
        if not FILE.fullmatch(file.name):
            continue
        row = _private_json(file)
        if row.get('owner') != owner:
            continue
        state, cleanup = row.get('status'), row.get('cleanup')
        require(state in ('processing', 'uncertain', 'submitted', 'rejected') and cleanup in ('pending', 'done'),
                400, '旧回执状态无效。')
        if state == 'rejected' or (state == 'submitted' and cleanup == 'done'):
            continue
        identifier = str(uuid.UUID(row.get('id', '')))
        created = datetime.fromisoformat(row.get('createdAt', ''))
        items = _items(row.get('items'))
        require(file.stem == identifier and row.get('amount') == 0 and row.get('count') == len(items) and created.tzinfo,
                400, '旧回执摘要无效。')
        candidates.append((identifier, created, items, state == 'submitted'))

    def work(cur):
        scope = active_context(cur, library_sessions.PLUGIN_ID, child_id, require_enabled=False)
        record = private_store.get(cur, scope, library_sessions.SESSIONS, 'current')
        saved = record['payload'] if record else {}
        require(saved.get('userid') == identity['readerId'] and saved.get('readerNo') == identity['readerNo']
                and saved.get('receiptOwner') == owner,
                409, '请先在目标儿童中连接相同的读者证。')
        plugin = scope['plugin_id']
        fingerprint = account_fingerprint(library_sessions.PROVIDER, identity['readerId'])
        cur.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s,0))', (f'{plugin}:{fingerprint}',))
        cur.execute('SELECT 1 FROM lele.plugin_external_leases WHERE plugin_id=%s AND remote_fingerprint=%s AND lease_until>now()',
                    (plugin, fingerprint))
        require(cur.fetchone() is None, 409, '读者证正在处理操作，请稍后核对再导入。')
        insert, existing, conflicts = [], 0, 0
        for identifier, created, items, submitted in candidates:
            canonical = {'legacyReceipt': identifier}
            baseline = {'items': items, 'receiptOwner': owner}
            cur.execute('''SELECT plugin_id,child_id,remote_fingerprint,sanitized_request,baseline
FROM lele.plugin_external_operations WHERE operation_id=%s''', (identifier,))
            prior = row_dict(cur)
            if prior:
                if prior == {'plugin_id': plugin, 'child_id': child_id, 'remote_fingerprint': fingerprint,
                             'sanitized_request': canonical, 'baseline': baseline}:
                    existing += 1
                else:
                    conflicts += 1
                continue
            keys = [key for row in items for key in ('cart-id:' + _digest(row['deleteId']),
                                                     'volume:' + _digest([row['key'][0], row['key'][2]]))]
            state, stage = ('needs_repair', 'submitted') if submitted else ('uncertain', 'submit')
            message = '旧版借阅已提交，借书车还有待清理的图书。' if submitted else '旧版借阅结果待核对，请在官方小程序查看订单。'
            result = {'count': len(items), 'message': message}
            insert.append((identifier, child_id, plugin, scope['owner_id'], saved['bindingRevision'], fingerprint,
                           _digest(canonical), Jsonb(keys), state, stage, Jsonb(canonical), Jsonb(baseline), Jsonb(result), created))
        if apply:
            require(conflicts == 0, 409, '存在回执冲突，请先核对预演结果。')
            cur.executemany('''INSERT INTO lele.plugin_external_operations(operation_id,child_id,plugin_id,actor_id,binding_revision,
remote_fingerprint,kind,request_hash,hash_key_id,resource_keys,state,stage,sanitized_request,baseline,result,created_at)
VALUES(%s,%s,%s,%s,%s,%s,'library-order',%s,'sha256',%s,%s,%s,%s,%s,%s,%s)''', insert)
        return {'toImport': len(insert), 'alreadyImported': existing, 'conflicts': conflicts, 'applied': apply}

    return service.transaction(work)


def main():
    parser = argparse.ArgumentParser(description='从旧端导入待核对或待清理的借阅回执，默认预演。')
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--child-id', required=True)
    parser.add_argument('--source-directory', required=True, type=Path)
    parser.add_argument('--identity-file', required=True, type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        service = ChildService(args.config)
        if service.config['environment'] == 'production':
            from lele_growth.production_maintenance import production_service
            service = production_service(args.config)
        result = import_receipts(service, args.child_id, args.source_directory, _private_json(args.identity_file), apply=args.apply)
        print(json.dumps(result, ensure_ascii=False))
    except ApiError as error:
        parser.exit(1, error.error + '\n')
    except (OSError, ValueError, TypeError, AttributeError):
        parser.exit(1, '无法读取或解析旧回执。\n')


if __name__ == '__main__':
    main()
