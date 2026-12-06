"""Match borrowing intents and admit their short-lived quotes under the reader lock."""
import hashlib
import json
import re
import uuid

from psycopg.types.json import Jsonb

from lele_growth.child_service import require
from .policy import row_dict, rows_dict


_VOLUME_PART = r'[^:|\s\x00-\x1f\x7f\ud800-\udfff][^:|\x00-\x1f\x7f\ud800-\udfff]*'
_VOLUME = re.compile(rf'{_VOLUME_PART}(?::{_VOLUME_PART})?')


def valid_item_key(record, library, volume):
    return (isinstance(record, str) and re.fullmatch(r'[0-9]{1,12}', record) is not None
            and isinstance(library, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,40}', library) is not None
            and isinstance(volume, str) and 3 <= len(volume) <= 160 and _VOLUME.fullmatch(volume) is not None)


def resource_key(kind, value):
    raw = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()
    return kind + ':' + hashlib.sha256(raw).hexdigest()


def match(cur, current, fingerprint, binding, keys, intent):
    cart_keys = [key for key in keys if key.startswith('cart-id:')]
    rows = rows_dict(cur.execute("""SELECT o.* FROM lele.plugin_external_operations o
WHERE plugin_id=%s AND remote_fingerprint=%s AND kind='library-order'
  AND ((state IN ('dispatching','uncertain') AND resource_keys ?| %s)
    OR (state='prepared' AND resource_keys ?| %s AND EXISTS (
        SELECT 1 FROM lele.plugin_external_leases l WHERE l.operation_id=o.operation_id
          AND l.plugin_id=o.plugin_id AND l.remote_fingerprint=o.remote_fingerprint
          AND l.lease_until>clock_timestamp()) AND EXISTS (
        SELECT 1 FROM lele.plugin_private_records q WHERE q.plugin_id=o.plugin_id AND q.child_id=o.child_id
          AND q.collection='checkout-quote' AND q.record_id=o.operation_id::text
          AND q.expires_at>clock_timestamp() AND q.payload->>'bindingRevision'=o.binding_revision::text))
    OR (state IN ('succeeded','needs_repair') AND resource_keys ?| %s))""",
        (current['plugin_id'], fingerprint, keys, keys, cart_keys)))
    if len(rows) == 1:
        order = rows[0]
        if (intent and order['baseline'].get('intentDigest') == intent and set(order['resource_keys']) == set(keys)
                and str(order['child_id']) == str(current['child_id'])
                and order['binding_revision'] == binding['bindingRevision']
                and order['baseline'].get('receiptOwner') == binding['receiptOwner']):
            return order, []
    # Return only keys the requester supplied, even across children sharing a card.
    conflicts = set()
    for order in rows:
        applicable = cart_keys if order['state'] in ('succeeded', 'needs_repair') else keys
        conflicts.update(set(order['resource_keys']).intersection(applicable))
    return None, sorted(conflicts)


def quote(cur, current, identifier, binding_revision, *, include_expired=False):
    cur.execute("""SELECT payload, expires_at, expires_at>clock_timestamp() AS valid
FROM lele.plugin_private_records
WHERE child_id=%s AND plugin_id=%s AND collection='checkout-quote' AND record_id=%s
FOR SHARE""", (current['child_id'], current['plugin_id'], identifier))
    row = row_dict(cur)
    if row:
        require(row['payload'].get('bindingRevision') == binding_revision, 409,
                '图书馆账号已改变，请重新确认操作。', 'BINDING_CHANGED')
    return row if row and (row['valid'] or include_expired) else None


def possible_legacy_receipt(cur, current, fingerprint, owner, identifier, snapshot):
    # 1.4 used UUIDv4 and could return a different order without recording the link.
    if uuid.UUID(identifier).version != 4 or (snapshot and snapshot['payload'].get('intentDigest')):
        return False
    keys = None
    if snapshot:
        keys = []
        for row in snapshot['payload']['items']:
            for kind, value in [('cart-id', row['deleteId']), ('volume', [row['key'][0], row['key'][2]])]:
                keys.append(resource_key(kind, value))
    cur.execute("""SELECT 1 FROM lele.plugin_external_operations WHERE plugin_id=%s AND child_id=%s
AND remote_fingerprint=%s AND baseline->>'receiptOwner'=%s AND kind='library-order'
AND baseline->>'intentDigest' IS NULL AND (stage IN ('submit','submitted','dispatch','complete') OR state='dispatching')
AND (%s::text[] IS NULL OR resource_keys ?| %s) LIMIT 1""",
                (current['plugin_id'], current['child_id'], fingerprint, owner, keys, keys))
    return cur.fetchone() is not None


def close_quote(cur, current, identifier, actor, binding, credential, fingerprint, request_hash, canonical,
                *, state, stage, result, baseline):
    # Persist the disposition of this specific quote even when it never owns a lease.
    cur.execute("""INSERT INTO lele.plugin_external_operations(operation_id,child_id,plugin_id,actor_id,
binding_revision,credential_id,credential_revision,remote_fingerprint,kind,request_hash,hash_key_id,
state,stage,sanitized_request,baseline,result,completed_at)
VALUES(%s,%s,%s,%s,%s,%s,%s,%s,'library-order',%s,'sha256',%s,%s,%s,%s,%s,now()) RETURNING *""",
        (identifier, current['child_id'], current['plugin_id'], actor, binding['bindingRevision'],
         credential['id'], credential['revision'], fingerprint, request_hash, state, stage, Jsonb(canonical),
         Jsonb(baseline | {'receiptOwner': binding['receiptOwner']}), Jsonb(result)))
    return row_dict(cur)


def original_receipt(cur, row):
    if row['kind'] != 'library-order' or row['stage'] != 'equivalent-quote':
        return row
    cur.execute("""SELECT * FROM lele.plugin_external_operations
WHERE operation_id=%s AND plugin_id=%s AND child_id=%s AND remote_fingerprint=%s
  AND baseline->>'receiptOwner'=%s AND kind='library-order' AND stage<>'equivalent-quote'""",
        (row['result']['receiptId'], row['plugin_id'], row['child_id'],
         row['remote_fingerprint'], row['baseline']['receiptOwner']))
    original = row_dict(cur)
    require(original is not None, 409, '原借阅回执暂时无法核对。', 'RESULT_UNCERTAIN')
    return original
