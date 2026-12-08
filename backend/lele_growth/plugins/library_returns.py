"""Match circulation receipts and courier orders while holding the reader's write lock."""
from datetime import timedelta, timezone
import re

from psycopg.types.json import Jsonb

from lele_growth.child_service import require
from .library_orders import resource_key
from .policy import rows_dict

RETURN = 'member/loans/return'
LOAN_PATHS = (RETURN, 'member/loans/renew')
_CHINA = timezone(timedelta(hours=8))
_BLOCKED = {'code': 'RETURN_ALREADY_BOOKED', 'message': '所选图书已有预约记录，请查看「我的订单 → 还回单」。'}


def cycle_keys(keys, targets):
    """Scope only the barcode keys present in this set to their own recorded loan dates."""
    scoped = set(keys)
    for item in targets or ():
        if isinstance(item, dict) and item.get('barcode') and item.get('loanDate'):
            barcode = resource_key('loan-copy', item['barcode'])
            if barcode in keys:
                scoped.discard(barcode)
                scoped.add(resource_key('loan-cycle', [item['barcode'], item['loanDate']]))
    return scoped


def pending_matches(row, keys, barcode_keys):
    stored = set(row['result'].get('pendingResourceKeys', row['resource_keys']))
    if not stored.isdisjoint(keys):
        return True
    targets = row['baseline'].get('targets')
    if not targets:
        barcodes = {key for key in stored if key.startswith('loan-copy:')}
        return not barcodes or not barcodes.isdisjoint(barcode_keys)
    # Each pending key must match the same baseline item as the requested barcode or cycle.
    for item in targets:
        if not isinstance(item, dict) or not item.get('barcode'):
            return True
        barcode = resource_key('loan-copy', item['barcode'])
        if not item.get('loanDate'):
            if barcode in stored and barcode in barcode_keys:
                return True
            continue
        cycle = resource_key('loan-cycle', [item['barcode'], item['loanDate']])
        aliases = {barcode, cycle, cycle.replace('loan-cycle:', 'return-copy:', 1)}
        if not aliases.isdisjoint(stored) and not aliases.isdisjoint(keys):
            return True
    return False


def _local_stamp(value):
    return value.astimezone(_CHINA).strftime('%Y-%m-%d %H:%M:%S')


def _match_order(row, orders, claimed):
    targets = row['baseline'].get('targets') or []
    if (not isinstance(targets, list) or not targets or not row['completed_at']
            or not all(isinstance(item, dict) and isinstance(item.get('barcode'), str) for item in targets)):
        return None
    copies = resource_key('copies', sorted(item['barcode'] for item in targets))
    linked = row['baseline'].get('officialReturnOrder', {}).get('id')
    expected = row['baseline'].get('returnDelivery', {})
    prior = row['result'].get('previousReturnIds')
    start = row['result'].get('returnDispatchTime') or _local_stamp(row['created_at'])
    end = _local_stamp(row['completed_at'])
    matches = [order for order in orders if order['copies'] == copies and start <= order['createdAt'] <= end
               and (not expected or (order['libraryCode'], order['couponId']) ==
                    (expected.get('libraryCode'), expected.get('couponId')))
               and order['id'] not in claimed and order['id'] not in (prior or ())]
    if len(matches) != 1:
        return None
    order = matches[0]
    # The start second can hide an order from before a legacy submission. It can
    # also be a second plausible match, so count it before checking this boundary.
    if (not linked or linked == order['id']) and (prior is not None or linked or order['createdAt'] > start):
        return order


def _valid_observations(orders):
    if not isinstance(orders, list) or len(orders) > 200:
        return False
    patterns = {'id': r'[1-9][0-9]{0,15}', 'copies': r'copies:[a-f0-9]{64}', 'status': r'[0-9]{1,4}',
                'createdAt': r'[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}',
                'libraryCode': r'[A-Za-z0-9_-]{0,40}', 'couponId': r'(?:[1-9][0-9]{0,11})?'}
    return all(isinstance(order, dict) and set(order) == patterns.keys() and all(
        isinstance(order[k], str) and re.fullmatch(pattern, order[k]) for k, pattern in patterns.items()
    ) for order in orders) and len({order['id'] for order in orders}) == len(orders)


def _unique_orders(cur, current, fingerprint, rows, orders):
    cur.execute("""SELECT operation_id,baseline #>> '{officialReturnOrder,id}'
FROM lele.plugin_external_operations WHERE plugin_id=%s AND remote_fingerprint=%s AND kind='library-member'
AND sanitized_request->>'path'=%s AND baseline #>> '{officialReturnOrder,id}'=ANY(%s)""",
                (current['plugin_id'], fingerprint, RETURN, [order['id'] for order in orders]))
    owners = {order_id: op_id for op_id, order_id in cur.fetchall()}
    matches = {}
    for row in rows:
        match = _match_order(row, orders, {id_ for id_, owner in owners.items() if owner != row['operation_id']})
        if match is None:
            return {}
        matches[row['operation_id']] = match
    return matches if len({order['id'] for order in matches.values()}) == len(rows) else {}


def verify_dispatch(cur, current, fingerprint, operation, orders):
    cancelled = operation['baseline'].get('cancelledReturnIds')
    if not cancelled:
        return
    require(_valid_observations(orders), 409, _BLOCKED['message'], _BLOCKED['code'])
    rows = rows_dict(cur.execute("""SELECT operation_id,baseline,result,created_at,completed_at
FROM lele.plugin_external_operations WHERE plugin_id=%s AND remote_fingerprint=%s AND kind='library-member'
AND state='succeeded' AND sanitized_request->>'path'=%s AND baseline #>> '{officialReturnOrder,status}'='2'
AND baseline #>> '{officialReturnOrder,id}'=ANY(%s)""", (current['plugin_id'], fingerprint, RETURN, cancelled)))
    matches = _unique_orders(cur, current, fingerprint, rows, orders)
    require({order['id'] for order in matches.values() if order['status'] == '2'} == set(cancelled)
            and all(order['status'] in ('2', '10') for order in orders), 409, _BLOCKED['message'], _BLOCKED['code'])


def booked(cur, current, fingerprint, keys, review, baseline):
    copies = [key for key in keys if key.startswith('return-copy:')]
    require(copies, 400, '缺少还书预约的借阅记录。', 'VALIDATION_ERROR')
    rows = rows_dict(cur.execute("""SELECT operation_id,baseline,result,created_at,completed_at
FROM lele.plugin_external_operations WHERE plugin_id=%s AND remote_fingerprint=%s AND kind='library-member'
AND state='succeeded' AND sanitized_request->>'path'=%s AND resource_keys ?| %s ORDER BY operation_id""",
                                 (current['plugin_id'], fingerprint, RETURN, copies)))
    if not rows:
        return None
    if review is None:
        return _BLOCKED
    cancelled = [row['baseline']['officialReturnOrder']['id'] for row in rows
                 if row['baseline'].get('officialReturnOrder', {}).get('status') == '2']
    rows = [row for row in rows if row['baseline'].get('officialReturnOrder', {}).get('status') != '2']
    if not rows:
        baseline['cancelledReturnIds'] = cancelled
        return None
    version = resource_key('receipts', [str(row['operation_id']) for row in rows])
    if review == {}:
        return {**_BLOCKED, 'returnCheck': {'version': version, 'since': _local_stamp(min(row['created_at'] for row in rows))}}
    require(isinstance(review, dict) and _valid_observations(review.get('orders')), 400,
            '还回单核对信息不完整。', 'VALIDATION_ERROR')
    if review.get('version') != version:
        return _BLOCKED
    orders = review['orders']
    matches = _unique_orders(cur, current, fingerprint, rows, orders)
    if not matches:
        return _BLOCKED
    released = all(order['status'] == '2' for order in orders)
    for operation_id, order in matches.items():
        # A cancellation only releases its copies in the transaction admitting the replacement.
        if released or order['status'] != '2':
            cur.execute("""UPDATE lele.plugin_external_operations SET baseline=jsonb_set(baseline,'{officialReturnOrder}',%s)
WHERE operation_id=%s""", (Jsonb({'id': order['id'], 'status': order['status']}), operation_id))
    if released:
        baseline['cancelledReturnIds'] = cancelled + [order['id'] for order in matches.values()]
    return None if released else _BLOCKED
