"""Zero-fee borrowing, durable order receipts and Cart-only recovery."""

import math
import re
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from lele_plugin_sdk.bridge import BridgeError

from .journal import digest, operation_id
from .upstream import LibraryError, cart_entries, map_addresses, map_cart, map_coupons
from .upstream.values import COVER_HOSTS, RECORD_ID, valid_volume

ORDER_REJECTIONS = {'UPSTREAM_REJECTED', 'AUTH_EXPIRED', 'UPSTREAM_ACCESS_DENIED', 'UPSTREAM_RATE_LIMIT', 'QUERY_BUSY'}
IDENTIFIER = re.compile(r'[1-9]\d{0,11}')
LIBRARY = re.compile(r'[A-Za-z0-9_-]{1,40}')

def _is(value, pattern, limit=160):
    return isinstance(value, str) and len(value) <= limit and bool(pattern.fullmatch(value))


def _key(item):
    return item['recordId'], item['libraryCode'], item['volume']


def _row_key(row):
    return str(row['recno']), row['libraryCode'], row['volinfo']


def _check_input(value):
    if set(value) != {'items', 'addressId', 'coupons'} or not _is(value.get('addressId'), IDENTIFIER):
        raise LibraryError('VALIDATION_ERROR', '请选择图书、地址和每个书库的免邮券。')
    items, coupons = value['items'], value['coupons']
    if not isinstance(items, list) or not 1 <= len(items) <= 20 or not isinstance(coupons, list) or not 1 <= len(coupons) <= 20:
        raise LibraryError('VALIDATION_ERROR', '每次可选 1 至 20 册图书。')
    for item in items:
        if (not isinstance(item, dict) or set(item) != {'recordId', 'libraryCode', 'volume'}
                or not _is(item.get('recordId'), RECORD_ID) or not _is(item.get('libraryCode'), LIBRARY) or not valid_volume(item.get('volume'))):
            raise LibraryError('VALIDATION_ERROR', '所选图书或册次格式不正确。')
    if len({(item['recordId'], item['volume']) for item in items}) != len(items):
        raise LibraryError('ORDER_SELECTION_INVALID', '同一图书册次只能选一次。')
    for coupon in coupons:
        if (not isinstance(coupon, dict) or set(coupon) != {'libraryCode', 'couponId'}
                or not _is(coupon.get('libraryCode'), LIBRARY) or not _is(coupon.get('couponId'), IDENTIFIER)):
            raise LibraryError('VALIDATION_ERROR', '请选择有效的免邮券。')
    if len({coupon['libraryCode'] for coupon in coupons}) != len(coupons):
        raise LibraryError('ORDER_COUPON_INVALID', '每个书库请选择一张免邮券。')


def _numeric(value):
    if type(value) not in (str, int, float):
        return None
    try:
        result = float(value)
    except (ValueError, OverflowError):
        return None
    return result if math.isfinite(result) else None


def _owned_cart(raw, reader_id):
    if not isinstance(raw, list) or any(not isinstance(group, dict) or str(group.get('readerId')) != reader_id for group in raw):
        raise LibraryError('UPSTREAM_FORMAT', '借书车归属无法确认，请重新连接图书馆。')
    return cart_entries(raw, reader_id)


@dataclass
class Snapshot:
    cart: list
    entries: list
    addresses: list
    coupons: list
    card_no: str


def _snapshot(client, token, reader):
    reader_id, reader_no, card = str(reader['id']), str(reader['readerNo']), reader['cardNo']
    with ThreadPoolExecutor(max_workers=2) as pool:
        cart = pool.submit(client.cart, token, reader_id)
        addresses = pool.submit(client.addresses, token, reader_no)
        coupons = pool.submit(client.coupons_mine, token, reader_no)
        member = pool.submit(client.member_info, token, reader['openId'])
        raw_cart, raw_addresses, raw_coupons, info = (future.result() for future in (cart, addresses, coupons, member))
    if not isinstance(info, dict) or str(info.get('recno')) != reader_no or info.get('cardNo') != card:
        raise LibraryError('READER_IDENTITY_MISMATCH', '借阅卡身份不一致，请重新连接图书馆。')
    if info.get('status') != 'n':
        raise LibraryError('ORDER_READER_BLOCKED', '借阅卡当前不可借阅，请在官方小程序核对。')
    entries = _owned_cart(raw_cart, reader_id)
    coupons_public = map_coupons([], raw_coupons, reader_no)['mine']
    free = {str(raw['couponrecno']) for raw in raw_coupons
            if str(raw.get('type')) == '3' and _numeric(raw.get('paymentamount')) == 0}
    addresses_public = [{key: value for key, value in row.items() if key != 'memo'} for row in map_addresses(raw_addresses, reader_no)]
    return Snapshot(map_cart(raw_cart, reader_id, cover_hosts=COVER_HOSTS), entries, addresses_public,
                    [coupon for coupon in coupons_public if coupon['status'] == 'usable' and coupon['id'] in free], card)


def _assemble(value, snapshot):
    selected = []
    by_library = {}
    selected_keys = {_key(item) for item in value['items']}
    membership_ids = Counter(str(row.get('deleteId')) for row in snapshot.entries)
    for item in value['items']:
        matches = [row for row in snapshot.entries if _row_key(row) == _key(item)]
        if len(matches) != 1:
            raise LibraryError('ORDER_CART_CHANGED', '所选图书已变化，请返回借书车重新选择。')
        row = matches[0]
        if (not _is(str(row.get('deleteId')), IDENTIFIER) or
                any(not isinstance(row.get(field), str) or not row[field].strip() for field in ('title', 'libraryName'))):
            raise LibraryError('UPSTREAM_FORMAT', '借书车图书信息不完整。')
        if membership_ids[str(row['deleteId'])] != 1:
            raise LibraryError('UPSTREAM_FORMAT', '借书车记录发生重复，请重新加载。')
        if (_numeric(row.get('canLoanCount')) or 0) <= 0:
            raise LibraryError('ORDER_UNAVAILABLE', '所选图书已不可借，请返回借书车调整。')
        selected.append({'deleteId': int(row['deleteId']), 'key': list(_row_key(row))})
        by_library.setdefault(row['libraryCode'], []).append(row)
    address = next((row for row in snapshot.addresses if row['id'] == value['addressId']), None)
    if (not address or not all(address[field].strip() for field in ('name', 'province', 'city', 'area'))
            or not re.fullmatch(r'1[3-9]\d{9}', address['phone']) or len(address['detail'].strip()) < 4):
        raise LibraryError('ORDER_ADDRESS_INVALID', '收货地址已变化或不完整，请重新选择。')
    coupon_ids = {coupon['libraryCode']: coupon['couponId'] for coupon in value['coupons']}
    if coupon_ids.keys() != by_library.keys():
        raise LibraryError('ORDER_COUPON_INVALID', '请为每个书库选择一张有效免邮券。')
    groups, payload = [], []
    for code, rows in by_library.items():
        coupon = next((row for row in snapshot.coupons if row['id'] == coupon_ids[code] and row['libraryCode'] == code), None)
        if not coupon:
            raise LibraryError('ORDER_COUPON_INVALID', '免邮券已失效或不适用于所选书库。')
        library_name = rows[0]['libraryName']
        items = [entry for entry in snapshot.cart if entry['book']['libCode'] == code and
                 (entry['book']['recordId'], code, entry['volume']) in selected_keys]
        groups.append({'libraryCode': code, 'libraryName': library_name, 'items': items, 'coupon': coupon, 'amount': 0})
        payload.append({
            'cardNo': snapshot.card_no, 'coupon': '1', 'couponrecno': int(coupon['id']), 'libraryCode': code,
            'libraryName': library_name, 'needMoney': 0, 'couponTitle': coupon['title'],
            'sendAddress': ''.join(address[field] for field in ('province', 'city', 'area', 'town', 'detail')),
            'list': [{'barcode': '', 'bibRecno': str(row['recno']), 'volinfo': row['volinfo'], 'title': row['title'],
                      **{field: row.get(field) for field in ('author', 'contents', 'imageurl', 'isbn', 'pubDate', 'publish')}} for row in rows],
            'sendPhone': address['phone'], 'sender': address['name'], 'type': '1',
        })
    return address, groups, payload, selected


def _keys(selected):
    return [key for row in selected for key in ('cart-id:' + digest(row['deleteId']),
                                                'volume:' + digest([row['key'][0], row['key'][2]]))]


def _intent(selected, address, groups):
    delivery = [address[field] for field in ('id', 'name', 'phone', 'province', 'city', 'area', 'town', 'detail')]
    books = sorted([*row['key'], row['deleteId']] for row in selected)
    coupons = sorted([group['libraryCode'], group['coupon']['id'], group['amount']] for group in groups)
    return digest([books, delivery, coupons])


def _conflict_message(keys, selected, titles=None):
    conflicts = set(keys)
    books = []
    for row in selected:
        if conflicts.intersection(_keys([row])):
            record, _, volume = row['key']
            title = (titles or {}).get(tuple(row['key']))
            books.append(f'《{title}》({volume})' if title else f'{record} ({volume})')
    return '以下图书已有借阅提交记录：' + '、'.join(books) + '。请返回借书车选择其余图书，再核对订单。'


def _receipt(operation):
    state = operation['state']
    result = operation.get('result') or {}
    if state in ('prepared', 'dispatching'):
        elapsed = datetime.now(timezone.utc) - datetime.fromisoformat(operation['updatedAt'])
        if state == 'dispatching' and elapsed > timedelta(seconds=45):
            status, message = 'uncertain', '提交结果待核对，请在官方小程序查看订单。'
        else:
            status, message = 'processing', '正在确认本次提交，请稍候。'
    else:
        status = {'succeeded': 'submitted', 'needs_repair': 'submitted', 'failed': 'rejected',
                  'cancelled': 'rejected'}.get(state, 'uncertain')
        message = result.get('message', '提交结果待核对，请在官方小程序查看订单。')
        if result.get('conflictKeys'):
            message = _conflict_message(result['conflictKeys'], operation['baseline']['items'])
    count = result.get('count', len((operation.get('baseline') or {}).get('items', [])))
    return {'id': operation['operationId'], 'status': status, 'cleanup': 'done' if state in ('succeeded', 'failed', 'cancelled') else 'pending',
            'count': count, 'amount': 0, 'message': message}


class Checkout:
    def __init__(self, client, session, reader, journal):
        self.client, self.session, self.reader, self.journal = client, session, reader, journal
        self.token = session['token']
        self.reader_id = str(reader['id']) if reader else None

    def _live(self):
        return _snapshot(self.client, self.token, self.reader)

    def _owned(self, identifier):
        operation = self.journal.get(identifier)
        if operation['kind'] != 'library-order':
            raise LibraryError('ORDER_NOT_FOUND', '找不到本次借阅回执。')
        return operation

    def context(self):
        data = self._live()
        return {'cart': data.cart, 'addresses': data.addresses, 'coupons': data.coupons}

    def prepare(self, body):
        _check_input(body)
        address, groups, payload, selected = _assemble(body, self._live())
        keys = _keys(selected)
        intent = _intent(selected, address, groups)
        match = self.journal.call('operation.find-order', {'resourceKeys': keys, 'intentDigest': intent})
        titles = {(item['book']['recordId'], group['libraryCode'], item['volume']): item['book']['title']
                  for group in groups for item in group['items']}
        if match.get('conflictKeys'):
            raise LibraryError('ORDER_SELECTION_CONFLICT', _conflict_message(match['conflictKeys'], selected, titles))
        if match.get('operation'):
            return {'receipt': _receipt(match['operation'])}
        # Legacy UUIDv4 quotes could return a different receipt without recording
        # its ID. New confirmations remain distinguishable after snapshot expiry.
        identifier = str(uuid.uuid5(uuid.NAMESPACE_URL, 'zhishudali/checkout/' + uuid.uuid4().hex))
        expiry = (datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat()
        self.journal.call('private.put', {'collection': 'checkout-quote', 'recordId': identifier, 'expectedRevision': 0,
                                         'expiresAt': expiry, 'payload': {'input': body, 'digest': digest([payload, selected]),
                                                                          'items': selected, 'intentDigest': intent, 'resourceKeys': keys,
                                                                          'bindingRevision': self.session['bindingRevision']}})
        return {'quote': {'id': identifier, 'expiresAt': expiry, 'address': address, 'groups': groups,
                          'count': len(selected), 'amount': 0}}

    def status(self, identifier, *, before_submit=False):
        identifier = operation_id(identifier)
        result = self.journal.call('operation.order-status', {'operationId': identifier})
        if result['operation']:
            return _receipt(result['operation'])
        if result.get('legacyUncertain'):
            return {'id': identifier, 'count': result['count'], 'amount': 0, 'status': 'uncertain', 'cleanup': 'pending',
                    'message': '旧版确认可能关联已有借阅订单，请核对原回执或馆方订单记录。'}
        waiting = result['quoteExpiresAt'] is not None
        if waiting and before_submit:
            return None
        return {'id': identifier, 'count': result['count'], 'amount': 0,
                'status': 'processing' if waiting else 'rejected', 'cleanup': 'pending' if waiting else 'done',
                'message': '尚未收到本次提交，正在核对。' if waiting else '本次借阅未提交，可返回借书车重新确认。'}

    def receipts(self):
        return {'items': [_receipt(row) for row in self.journal.call('operation.list', {})['operations']]}

    def _finish(self, operation, state, stage, message):
        return self.journal.update(operation, 'operation.finish', state=state, stage=stage,
                                   result={'count': len(operation['baseline'].get('items', [])), 'message': message})

    def submit(self, identifier):
        identifier = operation_id(identifier)
        record = self.journal.call('private.get', {'collection': 'checkout-quote', 'recordId': identifier})['record']
        if not record:
            # Another request can be admitted before the snapshot expires.
            return self.status(identifier)
        if record['payload']['bindingRevision'] != self.session['bindingRevision']:
            raise LibraryError('BINDING_CHANGED', '图书馆账号已改变，请重新确认操作。')
        quote = record['payload']
        keys = _keys(quote['items'])
        admitted = self.journal.begin(identifier, 'library-order', {'digest': quote['digest']}, keys,
                                      baseline={'items': quote['items']})
        if rejection := admitted.get('rejection'):
            message = _conflict_message(rejection['conflictKeys'], quote['items']) if rejection.get('conflictKeys') else rejection['message']
            raise LibraryError(rejection['code'], message)
        operation = admitted['operation']
        if not admitted['mayExecute']:
            return _receipt(operation)
        try:
            _, _, payload, selected = _assemble(quote['input'], self._live())
            if datetime.fromisoformat(record['expiresAt']) <= datetime.now(timezone.utc):
                raise LibraryError('ORDER_QUOTE_EXPIRED', '确认信息已过期，请重新核对订单。')
            if digest([payload, selected]) != quote['digest']:
                raise LibraryError('ORDER_CHANGED', '图书、地址或优惠券信息已变化，请重新确认订单。')
        except LibraryError as error:
            self._finish(operation, 'failed', 'validate', str(error))
            raise
        try:
            self.client.before_write = lambda: self.journal.guard(operation)
            self.client.insert_order(self.token, self.reader_id, payload)
        except LibraryError as error:
            certain = operation['state'] == 'prepared' or (not error.uncertain and error.code in ORDER_REJECTIONS)
            return _receipt(self._finish(operation, 'failed' if certain else 'uncertain', 'submit',
                                         str(error) if certain else '提交结果待核对，请在官方小程序查看订单。'))
        saved = self._finish(operation, 'needs_repair', 'submitted', '借阅订单已提交，借书车还有待清理的图书。')
        return self._cleanup(saved)

    def cleanup(self, identifier):
        return self._cleanup(self._owned(identifier))

    def _cleanup(self, order):
        if order['state'] != 'needs_repair' or order['stage'] != 'submitted':
            return _receipt(order)
        try:
            admitted = self.journal.begin(str(uuid.uuid4()), 'library-cleanup', {'receiptId': order['operationId']},
                                          ['cleanup:' + digest(order['operationId'])])
        except (BridgeError, LibraryError, OSError):
            return _receipt(order)
        cleanup = admitted['operation']
        selected = {row['deleteId']: tuple(row['key']) for row in order['baseline']['items']}
        try:
            targets = self._targets(selected)
            if targets:
                self.client.before_write = lambda: self.journal.guard(cleanup)
                try:
                    self.client.remove_cart(self.token, targets)
                except LibraryError as error:
                    if not error.uncertain:
                        raise
                if self._targets(selected):
                    raise LibraryError('ACTION_UNCONFIRMED', '借书车仍有待清理图书。')
            # Persist completion first. A lost cleanup response never turns into a new order.
            order = self._finish(order, 'succeeded', 'complete', '借阅订单已提交，本次选中的图书已移出借书车。')
            self._finish(cleanup, 'succeeded', 'complete', '已清理借书车。')
        except (BridgeError, LibraryError, OSError):
            try:
                self._finish(cleanup, 'failed', 'cleanup', '借书车清理暂未确认，可重新核对。')
            except (BridgeError, OSError):
                pass
        return _receipt(order)

    def _targets(self, selected):
        cart = _owned_cart(self.client.cart(self.token, self.reader_id), self.reader_id)
        targets = set()
        for row in cart:
            if not _is(str(row.get('deleteId')), IDENTIFIER):
                raise LibraryError('UPSTREAM_FORMAT', '借书车条目标识异常。')
            identifier = int(row['deleteId'])
            if identifier in selected:
                if _row_key(row) != selected[identifier]:
                    raise LibraryError('ORDER_CART_CHANGED', '借书车已变化，请核对后手动处理。')
                targets.add(identifier)
        return sorted(targets)
