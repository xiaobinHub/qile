"""Confirm a courier pickup for current loans using an eligible free-shipping coupon."""

from datetime import date, datetime, timedelta, timezone
import re

from .journal import digest
from .upstream import LibraryError, map_coupons
from .upstream.catalog import fields, input_id
from .upstream.errors import invalid, malformed
from .upstream.loans import MAX_RETURN_BATCH, loan_key, loan_records, loan_targets
from .upstream.orders import map_history
from .upstream.values import LIBRARY_CODE, LOAN_BARCODE, READER_ID, RECORD_ID, UNSAFE_TEXT, count, display, identifier, valid_volume

CONTEXT = 'returns/context'
OPTIONS = 'returns/options'
DELIVERY_KEYS = ('addressId', 'libraryCode')
SUBMIT_KEYS = ('items', *DELIVERY_KEYS, 'couponId', 'pickupStartTime', 'pickupEndTime', 'deliveryRevision')
PENDING_MESSAGE = '预约结果待核对，请查看「我的订单 → 还回单」。'
_CHINA = timezone(timedelta(hours=8))
_DAY = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}')
_STAMP = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}')
_PHONE = re.compile(r'1[3-9][0-9]{9}')
_DIGEST = re.compile(r'[a-f0-9]{64}')
_ZERO = re.compile(r'0+(?:\.0+)?')


def _pickup_stamp(value):
    if isinstance(value, str) and _STAMP.fullmatch(value):
        try:
            return datetime.fromisoformat(value).replace(tzinfo=_CHINA)
        except ValueError:
            pass
    return None


def _targets(items):
    return loan_targets(items, MAX_RETURN_BATCH, '预约还书')


def submit_targets(body):
    fields(body, SUBMIT_KEYS, SUBMIT_KEYS)
    input_id(body['addressId'], READER_ID)
    input_id(body['libraryCode'], LIBRARY_CODE)
    input_id(body['couponId'], READER_ID)
    input_id(body['deliveryRevision'], _DIGEST)
    start, end = (_pickup_stamp(body[key]) for key in ('pickupStartTime', 'pickupEndTime'))
    if not start or not end or start.date() != end.date() or start >= end:
        raise invalid('请选择有效的上门取件时段。')
    return _targets(body['items'])


def _selected(view, targets):
    records = loan_records(view.client, view.token, view.readerNo)
    items, books = [], []
    for target in targets:
        pair = records.get(target['barcode'])
        if not pair or loan_key(pair[0]) != target:
            raise LibraryError('RETURN_LOANS_CHANGED', '借阅记录已变化，请返回当前借阅重新选择。')
        loan, raw = pair
        record = identifier(raw.get('bibrecno'), RECORD_ID)
        if not record or not int(record) or not loan['title'].strip() or (loan['volume'] and not valid_volume(loan['volume'])):
            raise malformed('所选图书的还书信息不完整。')
        item = {**loan, 'publisher': display(raw.get('publish'))}
        items.append(item)
        books.append({'barcode': loan['barcode'], 'bibRecno': int(record), 'volinfo': loan['volume'],
                      'author': loan['author'], 'imageurl': loan['cover'], 'isbn': display(raw.get('isbn'), 80),
                      'publish': item['publisher'], 'title': loan['title']})
    return items, books


def _contact_text(value, limit):
    if isinstance(value, str) and len(value) <= limit and not UNSAFE_TEXT.search(value):
        return value.strip()
    return ''


def _libraries(view):
    raw = view.client.libraries(view.token)
    if not isinstance(raw, list) or any(not isinstance(row, dict) for row in raw):
        raise malformed('图书馆返回的收件书库格式异常。')
    libraries = {}
    for row in raw:
        if str(row.get('status')) != '1':
            continue
        library = {'code': identifier(row.get('libid'), LIBRARY_CODE), 'name': _contact_text(row.get('libname'), 160),
                   'contactName': _contact_text(row.get('pickcontacts'), 80),
                   'contactPhone': _contact_text(row.get('pickcontactsphone'), 40),
                   'address': _contact_text(row.get('pickaddress'), 500)}
        if not all(library.values()):
            continue
        if library['code'] in libraries:
            raise malformed('图书馆返回了重复的收件书库。')
        libraries[library['code']] = library
    return libraries


def _addresses(view):
    return view.read('member/addresses', {})['items']


def context(view, body):
    fields(body, ('items',), ('items',))
    targets = _targets(body['items'])
    with view.client._http.budget(25):
        items, _ = _selected(view, targets)
        return {'items': items, 'addresses': _addresses(view), 'libraries': list(_libraries(view).values())}


def _verified_contact(raw, expected):
    error = malformed('物流预检返回的寄件或收件信息与当前选择不一致。')
    if not isinstance(raw, dict):
        raise error
    limits = {'name': 80, 'phone': 40, 'mobile': 40, 'fullAddress': 500, 'warehouseCode': 80}
    contact = {key: _contact_text(raw.get(key), limit) or None for key, limit in limits.items()}
    if (contact['name'], contact['mobile'] or contact['phone'], contact['fullAddress']) != expected:
        raise error
    return contact


def _pickup_days(rows, now):
    error = malformed('图书馆返回的上门取件时段格式异常。')
    if not isinstance(rows, list):
        raise error
    days = {}
    for row in rows:
        day = row.get('dateKey') if isinstance(row, dict) else None
        if not isinstance(day, str) or not _DAY.fullmatch(day) or not isinstance(row.get('pickupSliceTimes'), list):
            raise error
        try:
            date.fromisoformat(day)
        except ValueError:
            raise error from None
        slots = days.setdefault(day, set())
        for slot in row['pickupSliceTimes']:
            if not isinstance(slot, dict):
                raise error
            start, end = (f'{day} {slot.get(key)}' for key in ('startTime', 'endTime'))
            start_at, end_at = _pickup_stamp(start), _pickup_stamp(end)
            if not start_at or not end_at or start_at >= end_at:
                raise error
            if start_at > now:
                slots.add((start, end))
    return [{'date': day, 'slots': [{'startTime': start, 'endTime': end} for start, end in sorted(slots)]}
            for day, slots in sorted(days.items()) if slots]


def _is_free(value):
    if type(value) in (int, float):
        return value == 0
    return isinstance(value, str) and _ZERO.fullmatch(value.strip()) is not None


def _coupons(view, library_code, now):
    raw = view.client.coupons_mine(view.token, view.readerNo, library_code=library_code)
    mine = map_coupons([], raw, view.readerNo, now=now)['mine']
    free_ids = {str(count(row['couponrecno'])) for row in raw
                if row.get('type') == '3' and _is_free(row.get('paymentamount'))}
    return [coupon for coupon in mine if coupon['id'] in free_ids and coupon['status'] == 'usable'
            and coupon['libraryCode'] == library_code]


def _delivery(view, address_id, library_code):
    address = next((row for row in _addresses(view) if row['id'] == address_id), None)
    if (not address or not _PHONE.fullmatch(address['phone']) or len(address['detail'].strip()) < 4
            or not all(address[key].strip() for key in ('name', 'province', 'city', 'area'))):
        raise LibraryError('RETURN_ADDRESS_INVALID', '寄件地址已变化或不完整，请重新选择。')
    library = _libraries(view).get(library_code)
    if not library:
        raise LibraryError('RETURN_LIBRARY_INVALID', '所选书库暂时无法收件，请更换收件书库。')
    full_address = ''.join(address[key].strip() for key in ('province', 'city', 'area', 'town', 'detail'))
    delivery = {'libraryCode': library_code, 'sendAddress': full_address, 'sendPhone': address['phone'],
                'sender': address['name'].strip()}
    precheck = view.client.pickup_options(view.token, delivery)
    if not isinstance(precheck, dict):
        raise malformed('图书馆返回的上门取件信息格式异常。')
    send = _verified_contact(precheck.get('sendContact'), (delivery['sender'], delivery['sendPhone'], full_address))
    receive = _verified_contact(precheck.get('receiverContact'),
                                (library['contactName'], library['contactPhone'], library['address']))
    now = datetime.fromtimestamp(view.client.now(), timezone.utc)
    revision = digest([address_id, library, delivery, send, receive])
    options = {'address': address, 'library': library, 'days': _pickup_days(precheck.get('pickupSliceTimes'), now),
               'coupons': _coupons(view, library_code, now), 'deliveryRevision': revision}
    return options, {**delivery, 'sendContact': send, 'receiverContact': receive}


def options(view, body):
    fields(body, DELIVERY_KEYS, DELIVERY_KEYS)
    address_id = input_id(body['addressId'], READER_ID)
    library_code = input_id(body['libraryCode'], LIBRARY_CODE)
    with view.client._http.budget(25):
        available, _ = _delivery(view, address_id, library_code)
        return available


def matching_orders(view, targets, since):
    """Read all overlapping returns in the receipt window, including cancelled orders."""
    error = malformed('馆方还回单暂时无法完整核对，请稍后再试。')
    loans = {target['barcode']: target['loanDate'] for target in targets}
    query = {'type': '2', 'status': 'all', 'page': 1, 'pageSize': 10}
    matches, seen = [], set()
    last_stamp, total = None, None
    while True:
        raw = view.client.order_history(view.token, view.readerNo, query)
        history = map_history(raw, view.readerNo, query, view.client.cover_hosts)
        page = history['pagination']
        if total is None:
            total = page['total']
        more = query['page'] * query['pageSize'] < total
        if (total != page['total'] or more != page['hasNextPage'] or
                len(history['items']) != min(query['pageSize'], total - len(seen))):
            raise error
        for order, raw_order in zip(history['items'], raw['list'], strict=True):
            stamp = order['createdAt']
            if not _pickup_stamp(stamp) or (last_stamp and stamp > last_stamp) or order['id'] in seen:
                raise error
            last_stamp = stamp
            seen.add(order['id'])
            if stamp < since:
                continue
            barcodes = [identifier(book.get('barcode'), LOAN_BARCODE) for book in raw_order['list']]
            if not barcodes or None in barcodes or len(set(barcodes)) != len(barcodes):
                raise error
            if any(code in loans and loans[code] <= stamp[:10] for code in barcodes):
                matches.append({'id': order['id'], 'status': order['status'], 'createdAt': stamp,
                                'copies': 'copies:' + digest(sorted(barcodes)), 'libraryCode': order['libraryCode'],
                                'couponId': identifier(raw_order.get('couponrecno'), READER_ID) or ''})
                if len(matches) > 200:
                    raise error
        if not more or (last_stamp and last_stamp < since):
            return matches
        query['page'] += 1


def begin(view, journal, identifier, canonical, keys, baseline, body):
    baseline = {**baseline, 'returnDelivery': {key: body[key] for key in ('libraryCode', 'couponId')}}

    def admit(review):
        return journal.begin(identifier, 'library-member', canonical, keys, baseline=baseline, return_review=review)

    admitted = admit({})
    rejection = admitted.get('rejection', {})
    check = rejection.get('returnCheck')
    if check:
        try:
            with view.client._http.budget(12):
                orders = matching_orders(view, baseline['targets'], check['since'])
        except (LibraryError, OSError) as error:
            if isinstance(error, LibraryError) and error.code == 'AUTH_EXPIRED':
                raise
            raise LibraryError('RETURN_ALREADY_BOOKED', '暂时无法核对原预约，请查看还回单后再试。') from None
        admitted = admit({'version': check['version'], 'orders': orders})
        rejection = admitted.get('rejection', {})
    if rejection:
        raise LibraryError(rejection['code'], rejection['message'])
    return admitted


def submit(view, body, progress):
    targets = progress.targets
    start, end = (body[key] for key in ('pickupStartTime', 'pickupEndTime'))
    with view.client._http.budget(30):
        _, books = _selected(view, targets)
        available, delivery = _delivery(view, body['addressId'], body['libraryCode'])
        if body['deliveryRevision'] != available['deliveryRevision']:
            raise LibraryError('RETURN_DELIVERY_CHANGED', '寄件或收件信息已变化，请重新核对后提交。')
        selected_slot = {'startTime': start, 'endTime': end}
        slot_unavailable = LibraryError('RETURN_SLOT_UNAVAILABLE', '所选上门时段已不可用，请重新选择。')
        if not any(selected_slot in day['slots'] for day in available['days']):
            raise slot_unavailable
        if not any(coupon['id'] == body['couponId'] for coupon in available['coupons']):
            raise LibraryError('RETURN_COUPON_UNAVAILABLE', '所选免邮券已不可用，请重新核对。')
        payload = {**delivery, 'cardNo': view.cardNo, 'coupon': '1', 'couponrecno': int(body['couponId']),
                   'pickupStartTime': start, 'pickupEndTime': end, 'type': '2', 'list': books}
        # A previous order can have the same copies, coupon and second as this one.
        cancelled = set(progress.operation['baseline'].get('cancelledReturnIds', []))
        since = (min(item['loanDate'] for item in targets) + ' 00:00:00' if cancelled else
                 datetime.fromisoformat(progress.operation['createdAt']).astimezone(_CHINA).strftime('%Y-%m-%d %H:%M:%S'))
        try:
            with view.client._http.budget(5):
                previous = matching_orders(view, targets, since)
        except (LibraryError, OSError) as error:
            if isinstance(error, LibraryError) and error.code == 'AUTH_EXPIRED':
                raise
            if cancelled:
                raise LibraryError('RETURN_ALREADY_BOOKED', '暂时无法核对原预约，请查看还回单后再试。') from None
            progress.result['previousReturnIds'] = None
        else:
            if (not cancelled.issubset(order['id'] for order in previous if order['status'] == '2')
                    or any(order['status'] not in ('2', '10') for order in previous)):
                raise LibraryError('RETURN_ALREADY_BOOKED', '所选图书已有预约记录，请查看「我的订单 → 还回单」。')
            progress.result['previousReturnIds'] = [order['id'] for order in previous]
            if cancelled:
                progress.return_orders = previous
        start_at = _pickup_stamp(start)

        def check_pickup_time():
            now = datetime.fromtimestamp(view.client.now(), _CHINA)
            if now >= start_at:
                raise slot_unavailable
            return now

        def guard_pickup():
            progress.result['returnDispatchTime'] = check_pickup_time().strftime('%Y-%m-%d %H:%M:%S')
            progress.guard()
            # The host's dispatch check can itself wait on another operation.
            check_pickup_time()

        view.client.before_write = guard_pickup
        view.client.insert_order(view.token, view.readerId, [payload])
    return {'ok': True}
