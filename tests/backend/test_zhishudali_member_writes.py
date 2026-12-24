"""Member receipts through the worker router, a synthetic library and an in-memory Bridge."""

from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import unittest
from unittest.mock import patch
import uuid

from tests.backend.test_zhishudali_upstream import (
    A, ADDRESS, B, BINDING, BOOK, COUPON_BASE, LOAN, READER, FakeLibrary, PRIVATE, TEXT_VOLUME, TOKEN, envelope, jwt, page, selection,
)
from lele_plugin_sdk.bridge import BridgeError
from zhishudali import handle
from zhishudali.return_booking import matching_orders
from zhishudali.journal import digest
from zhishudali.upstream import LibraryError
from zhishudali.upstream.loans import loan_key
from zhishudali.upstream.values import COVER_HOSTS


class MemoryBridge:
    def __init__(self):
        self.rows = {}
        self.lists = []
        self.dispatch_checks = 0
        self.expire_on_check = None
        self.session = {'bindingRevision': 3, 'credentialId': 'fixture', 'credentialRevision': 1,
                        'status': 'connected', 'token': TOKEN, 'binding': BINDING, 'referenceKey': 'test-only',
                        'receiptOwner': 'fixture-owner',
                        'expiresAt': (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()}

    @staticmethod
    def public(row, *, get=False):
        keys = ('operationId', 'kind', 'state', 'stage', 'stageVersion', 'bindingRevision', 'result', 'canonicalRequest', 'baseline', 'createdAt')
        result = {key: deepcopy(row[key]) for key in keys if key in row}
        if get and row['state'] in ('prepared', 'dispatching'):
            result['leaseActive'] = row['leaseActive']
        return result

    def __call__(self, action, payload):
        if action == 'library.get':
            return dict(self.session)
        if action == 'library.verify-binding':
            assert payload['bindingRevision'] == self.session['bindingRevision']
            return {}
        if action == 'operation.list':
            self.lists.append(payload)
            assert payload['kind'] == 'library-member'
            return {'operations': [self.public(row) for row in self.rows.values()]}
        identifier = payload['operationId']
        row = self.rows.get(identifier)
        if action == 'operation.begin':
            execute = row is None
            if execute:
                row = self.rows[identifier] = {**deepcopy(payload), 'state': 'prepared', 'stageVersion': 1,
                                                'createdAt': '2030-01-02T16:30:00+00:00',
                                                'stage': 'validate', 'result': {}, 'leaseActive': True}
                row['baseline']['receiptOwner'] = self.session['receiptOwner']
            elif row['canonicalRequest'] != payload['canonicalRequest']:
                raise BridgeError('OPERATION_CONFLICT', '操作编号不同。')
            return {'operation': self.public(row), 'mayExecute': execute}
        if not row:
            raise BridgeError('OPERATION_NOT_FOUND', '操作记录不存在。')
        if action == 'operation.get':
            return self.public(row, get=True)
        if action == 'operation.check-dispatch':
            assert payload == {'operationId': identifier}
            self.dispatch_checks += 1
            if self.dispatch_checks == self.expire_on_check:
                row['leaseActive'] = False
            if (row['state'] != 'dispatching' or not row['leaseActive'] or
                    any(self.session[key] != row[key] for key in ('bindingRevision', 'credentialId', 'credentialRevision'))):
                raise BridgeError('RESULT_UNCERTAIN', '操作资格已变化，请核对结果。')
        else:
            if payload['expectedStageVersion'] != row['stageVersion']:
                raise BridgeError('REVISION_CONFLICT', '回执已变化。')
            if action == 'operation.mark-dispatch':
                if row['state'] != 'prepared' or not row['leaseActive']:
                    raise BridgeError('RESULT_UNCERTAIN', '操作未获准派发。')
                row['state'] = 'dispatching'
            elif action == 'operation.stage':
                if row['state'] not in ('dispatching', 'needs_repair'):
                    raise BridgeError('OPERATION_CONFLICT', '操作阶段不正确。')
            else:
                assert action == 'operation.finish'
                if payload['stage'] == 'reconciled' and row['leaseActive']:
                    raise BridgeError('OPERATION_IN_PROGRESS', '原操作仍在处理，请稍后再核对。')
                row.update(state=payload['state'], leaseActive=False)
            row.update(result=deepcopy(payload['result']), stage=payload['stage'], stageVersion=row['stageVersion'] + 1)
        return {'operation': self.public(row)}


class MemberWriteTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeLibrary()
        self.client = self.fake.client()
        self.bridge = MemoryBridge()
        self.id = str(uuid.uuid4())

    def request(self, path, body=None):
        return handle(self.bridge, self.client, 'binding/3/' + path, 'POST' if body is not None else 'GET', body or {})

    def write(self, path, **body):
        return self.request('member/' + path, {**body, 'operationId': self.id})

    def status(self):
        return self.request('member/operations/' + self.id)

    def cart_remove_input(self, target):
        rows = self.request('member/cart')['items']
        row, = [row for row in rows if (row['book']['recordId'], row['book']['libCode'], row['volume']) ==
                (target['recordId'], target['libraryCode'], target['volume'])]
        return {**target, 'rowRef': row['rowRef']}

    def pending(self, path, **body):
        with self.assertRaises(LibraryError) as problem:
            self.write(path, **body)
        self.assertEqual((problem.exception.code, problem.exception.operation_id), ('ACTION_UNCONFIRMED', self.id))

    def test_current_loans_follow_pagination_and_require_the_bound_reader(self):
        self.client = self.fake.client(cover_hosts=COVER_HOSTS)
        self.fake.loans = [{**LOAN, 'barcode': f'FS{number:04}'} for number in range(12)]
        self.fake.loans[0]['retudate'] = 20300102  # Already Jan 3 in Foshan.
        self.fake.loans[-1]['renewnum'] = 1
        data = self.request('member/loans')
        self.assertEqual(len(data['items']), 12)
        self.assertEqual([row['status'] for row in data['items']], ['overdue'] + ['on_loan'] * 10 + ['renewed'])
        self.assertEqual(data['items'][-1]['cover'], LOAN['imageurl'])
        self.assertEqual(data['items'][-1]['dueDate'], '2030-01-03')
        self.assertNotIn(PRIVATE, json.dumps(data))
        for number, call in enumerate(self.fake.calls, 1):
            self.assertEqual((call.path, call.method, call.query), ('/reader/queryMyLoanBook', 'GET', {
                'startPage': [str(number)], 'pageSize': ['10'],
            }))
            self.assertEqual(call.headers['token'], TOKEN)
        self.assertEqual(len(self.fake.calls), 2)
        self.fake.loans[-1]['readerRecno'] = '999'
        with self.assertRaisesRegex(LibraryError, '归属'):
            self.request('member/loans')
        self.fake.loans[-1] = dict(self.fake.loans[0])
        with self.assertRaisesRegex(LibraryError, '重复'):
            self.request('member/loans')
        self.fake.loans = []
        self.assertEqual(self.request('member/loans')['items'], [])

    def test_renewal_posts_only_current_selected_copies_and_replays_mixed_result(self):
        self.fake.loans = [{**LOAN, 'barcode': f'FS100{number}'} for number in range(4)]
        self.fake.loans[1]['renewnum'] = 1
        first, second, stale, missing = map(loan_key, self.request('member/loans')['items'])
        self.fake.loans[2]['retudate'] = 20300104
        self.fake.loans.pop()
        with self.assertRaisesRegex(LibraryError, '重复'):
            self.write('loans/renew', items=[first, first])
        self.assertEqual(self.bridge.rows, {})
        sent = []
        original_transport = self.fake.transport

        def renew(call):
            barcode, = call.query['barcode']
            if barcode == second['barcode']:
                return envelope(None, code=0, success=False, message='超过最大可续借次数，不能续借')
            self.fake.loans[0].update(retudate=20300202, renewnum=1)
            return envelope(None)

        def transport(request, timeout):
            if '/reader/renew?' in request.full_url:
                sent.append((request.get_method(), request.data))
            return original_transport(request, timeout)

        self.fake.overrides['/reader/renew'] = renew
        self.client._http.transport = transport
        items = [first, second, stale, missing]
        response = self.write('loans/renew', items=items)
        self.assertEqual([item['state'] for item in response['items']], ['succeeded', 'failed', 'failed', 'failed'])
        self.assertIn('超过最大可续借次数', response['items'][1]['message'])
        self.assertEqual(sent, [('POST', b'null'), ('POST', b'null')])
        self.assertEqual(self.request('member/loans')['items'][0]['dueDate'], '2030-02-02')
        self.assertEqual(self.status()['state'], 'partially_succeeded')
        self.assertEqual(self.write('loans/renew', items=items), response)
        self.assertEqual(self.fake.count('/reader/renew'), 2)
        self.assertEqual(self.bridge.rows[self.id]['result']['pendingResourceKeys'], [])

    def test_renewal_timeout_tracks_only_the_sent_copy_and_can_confirm_by_readback(self):
        self.fake.loans = [{**LOAN, 'barcode': f'FS100{number}'} for number in range(3)]
        items = list(map(loan_key, self.request('member/loans')['items']))

        def renew(call):
            if call.query['barcode'] == [items[0]['barcode']]:
                return envelope(None)
            raise TimeoutError

        self.fake.overrides['/reader/renew'] = renew
        response = self.write('loans/renew', items=items)
        self.assertEqual([item['state'] for item in response['items']], ['succeeded', 'uncertain', 'not_submitted'])
        self.assertEqual(response['pendingTargets'], items[1:2])
        copies = ['loan-copy:' + digest(item['barcode']) for item in items]
        self.assertEqual(self.bridge.rows[self.id]['resourceKeys'], copies)
        self.assertEqual(self.bridge.rows[self.id]['result']['pendingResourceKeys'], copies[1:2])
        conflicts = self.request('member/operations/conflicts', {'loans': [{'barcode': item['barcode']} for item in items]})
        self.assertEqual(conflicts['items'][0]['pendingTargets'], items[1:2])
        lookup = {'loans': [{k: item[k] for k in ('barcode', 'loanDate')} for item in items]}
        self.assertEqual(self.request('member/operations/conflicts', lookup), conflicts)
        self.assertEqual(self.bridge.lists[-1]['resourceKeysByGroup']['loans'],
                         sorted('loan-cycle:' + digest([item['barcode'], item['loanDate']]) for item in items))
        self.assertEqual(self.bridge.lists[-1]['loanBarcodeKeys'], sorted(copies))
        self.fake.loans[1].update(loandate=20300103, renewnum=1)
        self.assertTrue(self.status()['uncertain'])
        self.fake.loans[1]['loandate'] = LOAN['loandate']
        status = self.status()
        self.assertEqual([item['state'] for item in status['items']], ['succeeded', 'succeeded', 'not_submitted'])
        self.assertFalse(status['uncertain'])
        self.assertEqual(status['pendingTargets'], [])
        self.assertEqual(self.fake.count('/reader/renew'), 2)

    def _return_fixture(self, count=2):
        self.client = self.fake.client(cover_hosts=COVER_HOSTS)
        self.fake.loans = [{**LOAN, 'barcode': f'FS-TEST-{num}', 'bibrecno': 101, 'volInfo': f'2:{num}',
                            'publish': BOOK['publish'], 'isbn': BOOK['isbn']} for num in range(1, count + 1)]
        self.receiver = {'name': '样例书库管理员', 'phone': '075700000000', 'mobile': None,
                         'fullAddress': '样例图书馆', 'warehouseCode': None}
        library = {'libid': A, 'libname': '测试智能立库', 'status': '1', 'pickcontacts': self.receiver['name'],
                   'pickcontactsphone': self.receiver['phone'], 'pickaddress': self.receiver['fullAddress']}
        self.fake.overrides['/library/queryAll'] = lambda _: envelope([library, {**library, 'libid': B, 'status': '0'}])
        self.slots = [{'startTime': '00:00:00', 'endTime': '01:00:00'},
                      {'startTime': '09:00:00', 'endTime': '10:00:00'}]

        def pickup(call):
            self.assertEqual(set(call.body), {'libraryCode', 'sendAddress', 'sendPhone', 'sender'})
            self.assertEqual(call.body['libraryCode'], A)
            self.sender = {'name': call.body['sender'], 'phone': None, 'mobile': call.body['sendPhone'],
                           'fullAddress': call.body['sendAddress'], 'warehouseCode': None}
            return envelope({'pickupSliceTimes': [{'dateKey': '2030-01-03', 'pickupSliceTimes': self.slots}],
                             'sendContact': self.sender, 'receiverContact': self.receiver})

        self.fake.overrides['/order/jdPreCheck'] = pickup
        self.fake.overrides['/order/insert/123'] = lambda _: envelope(None)
        items = list(map(loan_key, self.request('member/loans')['items']))
        address_id = str(ADDRESS['recno'])
        options = self.request('returns/options', {'addressId': address_id, 'libraryCode': A})
        return {'items': items, 'addressId': address_id, 'libraryCode': A, 'couponId': '88',
                'pickupStartTime': '2030-01-03 09:00:00', 'pickupEndTime': '2030-01-03 10:00:00',
                'deliveryRevision': options['deliveryRevision']}

    def test_full_renew_and_return_batches_fit_the_40_key_bridge_limit(self):
        self.fake.loans = [{**LOAN, 'barcode': f'FS-R{n:02}'} for n in range(40)]
        items = list(map(loan_key, self.request('member/loans')['items']))
        self.fake.overrides['/reader/renew'] = lambda _: envelope(None)
        renewed = self.write('loans/renew', items=items)
        self.assertEqual([row['state'] for row in renewed['items']], ['succeeded'] * 40)
        self.assertEqual(self.fake.count('/reader/renew'), 40)
        self.assertEqual(self.bridge.rows[self.id]['resourceKeys'], ['loan-copy:' + digest(i['barcode']) for i in items])
        self.id = str(uuid.uuid4())
        body = self._return_fixture(count=20)
        self.assertEqual(self.write('loans/return', **body), {'ok': True})
        self.assertEqual([i['barcode'] for i in self.fake.calls[-1].body[0]['list']], [i['barcode'] for i in body['items']])
        keys = [key for i in body['items'] for key in (
            'loan-copy:' + digest(i['barcode']), 'return-copy:' + digest([i['barcode'], i['loanDate']]))]
        self.assertEqual(len(keys), 40)
        self.assertEqual(self.bridge.rows[self.id]['resourceKeys'], keys)

    def test_returns_preview_and_submit_selected_copies_using_the_captured_contract(self):
        body = self._return_fixture()
        context = self.request('returns/context', {'items': body['items']})
        self.assertEqual([row['barcode'] for row in context['items']], [item['barcode'] for item in body['items']])
        self.assertEqual(context['items'][0]['publisher'], BOOK['publish'])
        self.assertEqual([row['code'] for row in context['libraries']], [A])
        self.assertNotIn(PRIVATE, json.dumps(context))
        options = self.request('returns/options', {'addressId': body['addressId'], 'libraryCode': A})
        self.assertEqual(options['days'], [{'date': '2030-01-03', 'slots': [
            {'startTime': body['pickupStartTime'], 'endTime': body['pickupEndTime']},
        ]}])
        self.assertEqual([row['id'] for row in options['coupons']], ['88'])
        self.assertEqual(self.fake.count('/order/insert/123'), 0)

        self.assertEqual(self.write('loans/return', **body), {'ok': True})
        call = self.fake.calls[-1]
        payload, = call.body
        self.assertEqual((call.path, call.method), ('/order/insert/123', 'POST'))
        self.assertEqual(payload, {
            'type': '2', 'cardNo': READER['cardNo'], 'coupon': '1', 'couponrecno': 88, 'libraryCode': A,
            'sender': ADDRESS['name'], 'sendPhone': ADDRESS['phone'], 'sendAddress': self.sender['fullAddress'],
            'sendContact': self.sender, 'receiverContact': self.receiver, 'pickupStartTime': body['pickupStartTime'],
            'pickupEndTime': body['pickupEndTime'], 'list': [
                {'barcode': row['barcode'], 'bibRecno': 101, 'volinfo': row['volInfo'], 'title': row['title'],
                 'author': row['author'], 'imageurl': row['imageurl'], 'publish': row['publish'], 'isbn': row['isbn']}
                for row in self.fake.loans],
        })
        self.assertTrue(all(call.query == {'libid': [A]} for call in self.fake.calls if call.path == '/reader/queryMyCoupons'))
        self.assertEqual(self.status()['state'], 'succeeded')
        self.assertEqual(self.write('loans/return', **body), {'ok': True})
        self.assertEqual(self.fake.count('/order/insert/123'), 1)
        self.assertEqual(self.fake.count('/reader/deleteCart'), 0)

    def test_returns_reject_missing_loans_changes_and_ineligible_coupons_before_dispatch(self):
        body = self._return_fixture()
        coupon = {**COUPON_BASE, 'couponrecno': 88, 'rdrrecno': 456, 'total': 1, 'surplus': 1,
                  'type': '3', 'paymentamount': '0.00'}
        for edits in ({'paymentamount': '0.01'}, {'paymentamount': False}, {'type': '1'},
                      {'libid': B}, {'surplus': 0}, {'enddate': 20300102, 'begdate': 20300101}):
            with self.subTest(edits=edits):
                self.fake.overrides['/reader/queryMyCoupons'] = lambda _: envelope([coupon | edits])
                self.id = str(uuid.uuid4())
                with self.assertRaises(LibraryError) as error:
                    self.write('loans/return', **body)
                self.assertEqual(error.exception.code, 'RETURN_COUPON_UNAVAILABLE')
        self.fake.overrides['/reader/queryMyCoupons'] = lambda _: envelope([coupon])
        for edits, code in (({'deliveryRevision': 'a' * 64}, 'RETURN_DELIVERY_CHANGED'),
                            ({'pickupStartTime': '2030-01-03 08:59:00'}, 'RETURN_SLOT_UNAVAILABLE'),
                            ({'items': [body['items'][0] | {'barcode': 'UNOWNED-LOAN'}]}, 'RETURN_LOANS_CHANGED')):
            with self.subTest(code=code):
                self.id = str(uuid.uuid4())
                with self.assertRaises(LibraryError) as error:
                    self.write('loans/return', **(body | edits))
                self.assertEqual(error.exception.code, code)
        self.assertEqual(self.fake.count('/order/insert/123'), 0)
        self.assertEqual(self.bridge.dispatch_checks, 0)

    def test_return_response_loss_stays_pending_even_when_a_loan_changes(self):
        body = self._return_fixture()

        def timeout(_):
            raise TimeoutError

        self.fake.overrides['/order/insert/123'] = timeout
        self.pending('loans/return', **body)
        keys = [key for i in body['items'] for key in (
            'loan-copy:' + digest(i['barcode']), 'return-copy:' + digest([i['barcode'], i['loanDate']]))]
        self.assertEqual(self.bridge.rows[self.id]['result']['pendingResourceKeys'], keys)
        self.fake.loans.clear()
        status = self.status()
        self.assertTrue(status['uncertain'])
        self.assertEqual(status['pendingTargets'], body['items'])
        self.assertIn('还回单', status['message'])
        self.pending('loans/return', **body)
        self.assertEqual(self.fake.count('/order/insert/123'), 1)

    def test_pickup_starting_during_history_or_dispatch_check_is_never_sent(self):
        body = self._return_fixture()
        self.slots.append({'startTime': '00:31:00', 'endTime': '01:00:00'})
        body.update(pickupStartTime='2030-01-03 00:31:00', pickupEndTime='2030-01-03 01:00:00')
        start = datetime.fromisoformat('2030-01-03T00:31:00+08:00').timestamp()
        for delay in ('history', 'dispatch'):
            with self.subTest(delay=delay):
                self.client.now = lambda: start - 1
                identifier = str(uuid.uuid4())

                def history(_):
                    if delay == 'history':
                        self.client.now = lambda: start
                    return envelope(page([], 1, 10))

                def bridge(action, payload):
                    result = self.bridge(action, payload)
                    if delay == 'dispatch' and action == 'operation.check-dispatch':
                        self.client.now = lambda: start
                    return result

                self.fake.overrides['/order/queryOrders'] = history
                with self.assertRaises(LibraryError) as error:
                    handle(bridge, self.client, 'binding/3/member/loans/return', 'POST',
                           {**body, 'operationId': identifier})
                self.assertEqual(error.exception.code, 'RETURN_SLOT_UNAVAILABLE')
                self.assertEqual(self.bridge.rows[identifier]['state'], 'failed')
                self.assertEqual(self.fake.count('/order/insert/123'), 0)

    def test_return_order_lookup_checks_all_relevant_pages_and_rejects_incomplete_history(self):
        targets = [{'barcode': 'FS-1', 'loanDate': '2029-12-01'}]
        since = '2030-01-02 08:00:00'
        def order(n, barcode):
            return {'recno': n, 'rdrrecno': '456', 'type': '2', 'status': '2', 'couponrecno': 88, 'libid': A,
                    'createtime': since, 'list': [{'orderrecno': n, 'orderdetailsrecno': 1, 'bibrecno': 101, 'barcode': barcode}]}

        view = self.fake.view()
        rows = [order(n, 'OTHER') for n in range(1, 11)] + [order(11, 'FS-1')]
        def history(call):
            n = call.body['pageNum']
            return envelope(page(rows[(n-1)*10:n*10], n, 10, total=11, pages=2, more=n == 1))
        self.fake.overrides['/order/queryOrders'] = history
        self.assertEqual([item['id'] for item in matching_orders(view, targets, since)], ['11'])
        for last in (rows[0], order(11, ''), order(11, 'FS-1') | {'rdrrecno': 789}):
            rows[-1] = last
            with self.assertRaises(LibraryError):
                matching_orders(view, targets, since)
        rows.pop()
        with self.assertRaises(LibraryError):
            matching_orders(view, targets, since)

    def test_rebooking_rechecks_cancelled_and_competing_pickups_before_any_insert(self):
        body = self._return_fixture()
        def bridge(action, payload):
            response = self.bridge(action, payload)
            if action == 'operation.begin':
                response['operation']['baseline']['cancelledReturnIds'] = ['77']
            return response

        def order(id_, status, stamp):
            return {'recno': id_, 'rdrrecno': 456, 'type': '2', 'status': status, 'createtime': stamp, 'libid': A,
                    'list': [{'orderrecno': id_, 'orderdetailsrecno': n + 1, 'bibrecno': 101, 'barcode': target['barcode']}
                             for n, target in enumerate(body['items'])]}
        cancelled = order(77, '2', '2030-01-02 15:00:00')
        # Another client placed this order one second before the replacement receipt's creation.
        competitor = order(78, '8', '2030-01-03 00:29:59')
        def write():
            return handle(bridge, self.client, 'binding/3/member/loans/return', 'POST', {**body, 'operationId': str(uuid.uuid4())})
        for rows in ([], [competitor, cancelled], None):
            def read(_):
                if rows is None:
                    raise TimeoutError
                return envelope(page(rows, 1, 10))
            self.fake.overrides['/order/queryOrders'] = read
            with self.assertRaises(LibraryError) as blocked:
                write()
            self.assertEqual(blocked.exception.code, 'RETURN_ALREADY_BOOKED')
            self.assertEqual(self.fake.count('/order/insert/123'), 0)
        self.fake.overrides['/order/queryOrders'] = lambda _: envelope(page([cancelled], 1, 10))
        self.assertEqual(write(), {'ok': True})
        self.assertEqual(self.fake.count('/order/insert/123'), 1)

    def test_original_cart_row_readded_reused_and_incomplete_lists(self):
        target = selection()
        original = {**BOOK, 'volinfo': target['volume'], 'deleteId': 701}
        self.fake.cart = [original]
        request = self.cart_remove_input(target)
        self.fake.overrides['/reader/deleteCart'] = lambda _: envelope(None)
        self.pending('cart/remove', **request)
        row = self.bridge.rows[self.id]
        self.assertEqual(row['baseline']['targets'], [target])
        self.assertEqual(row['result']['originalIds'], [701])
        self.assertEqual(row['resourceKeys'], ['volume:' + digest(['101', '2:1'])])
        self.assertEqual(self.status()['pendingTargets'], [target])
        for malformed in (None, [{'readerId': 999, 'libraryCode': A, 'list': []}],
                          [{'readerId': 123, 'libraryCode': A}], [{'readerId': 123, 'libraryCode': A, 'list': [{}]}]):
            self.fake.overrides['/reader/queryCart/123'] = lambda _, raw=malformed: envelope(raw)
            self.assertEqual(self.status()['state'], 'uncertain')
        del self.fake.overrides['/reader/queryCart/123']
        # The captured ID is still in use, even though the original tuple is gone.
        self.fake.cart = [{**original, 'libraryCode': B, 'volinfo': '2:2'}]
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.cart = [{**original, 'deleteId': 999}]
        self.assertEqual(self.status()['state'], 'succeeded')
        self.assertEqual(self.bridge.rows[self.id]['result']['pendingResourceKeys'], [])
        calls = len(self.fake.calls)
        self.assertEqual(self.status()['pendingTargets'], [])
        self.assertEqual(len(self.fake.calls), calls)
        self.write('cart/remove', **request)
        self.assertEqual(self.fake.count('/reader/deleteCart'), 1)
        self.assertEqual([item['deleteId'] for item in self.fake.cart], [999])

    def test_batch_only_rechecks_dispatched_volume_and_preserves_readback_ids(self):
        ref = self.request('catalog/find', {})['items'][0]['catalogRef']
        actions = [selection(volume=volume) for volume in ('2:1', '2:2', TEXT_VOLUME)]
        body = {'items': [{**item, 'catalogRef': ref} for item in actions]}
        def add(call):
            if call.body['volinfo'] == '2:1':
                self.fake.add_cart(call)
            return envelope(None)
        self.fake.overrides['/reader/addToCart/123'] = add
        response = self.write('cart/add', **body)
        self.assertTrue(response['failed']['uncertain'])
        self.assertEqual(self.status()['state'], 'partially_succeeded')
        row = self.bridge.rows[self.id]
        self.assertEqual(row['result']['batch'][0], {'state': 'added', 'deleteId': 601})
        self.assertEqual(row['result']['pendingResourceKeys'], ['volume:' + digest(['101', '2:2'])])
        self.assertNotIn(ref, json.dumps(row))
        self.fake.cart = [{**BOOK, 'volinfo': '2:2', 'deleteId': 702, 'libraryCode': B}]
        self.assertEqual(self.status()['pendingTargets'], [actions[1]])
        self.fake.cart[0]['libraryCode'] = A
        self.fake.cart.append({**BOOK, 'volinfo': '2:2', 'deleteId': 703})
        self.assertTrue(self.status()['uncertain'])
        self.fake.cart.pop()
        verified = self.status()
        self.assertEqual(verified['state'], 'partially_succeeded')
        self.assertFalse(verified['uncertain'])
        self.assertEqual(verified['added'], actions[:2])
        self.assertEqual(verified['notSubmitted'], actions[2:])
        self.assertEqual(verified['pendingTargets'], [])
        self.assertEqual(self.bridge.rows[self.id]['result']['batch'][1]['deleteId'], 702)
        self.assertEqual(self.write('cart/add', **body)['added'], actions[:2])
        self.assertEqual(self.fake.count('/reader/addToCart/123'), 2)

    def test_immediate_removal_readback_keeps_a_readded_copy(self):
        target = selection()
        self.fake.cart = [{**BOOK, 'volinfo': target['volume'], 'deleteId': 701}]
        def replace(call):
            self.assertEqual(call.body, [701])
            self.fake.cart[0]['deleteId'] = 901
            return envelope(None)
        self.fake.overrides['/reader/deleteCart'] = replace
        response = self.write('cart/remove', **self.cart_remove_input(target))
        self.assertEqual(response['state']['cart'], [target])
        self.assertEqual(self.status()['state'], 'succeeded')
        self.assertEqual(self.fake.count('/reader/deleteCart'), 1)

    def test_cart_row_reference_survives_renewal_but_not_a_replacement_or_scope_change(self):
        target = selection(volume=TEXT_VOLUME, record='000101')
        row = {**BOOK, 'recno': target['recordId'], 'volinfo': TEXT_VOLUME, 'deleteId': 701}
        self.fake.cart = [row]
        original = self.cart_remove_input(target)
        self.assertRegex(original['rowRef'], r'^[A-Za-z0-9_-]{43}$')
        self.assertNotIn('deleteId', json.dumps(self.request('member/cart')))
        self.bridge.session['token'] = jwt(jti='renewal')
        self.fake.cart = [{**row, 'deleteId': '701', 'canLoanCount': 1, 'title': '更新的标题'}]
        self.assertEqual(self.cart_remove_input(target), original)
        with patch.dict(self.bridge.session, referenceKey='another-child-credential'):
            self.assertNotEqual(self.cart_remove_input(target), original)
            with self.assertRaises(LibraryError) as foreign:
                self.write('cart/remove', **original)
            self.assertEqual(foreign.exception.code, 'CART_ROW_CHANGED')
        self.fake.cart = [{**row, 'deleteId': 702}]
        self.id = str(uuid.uuid4())
        with self.assertRaises(LibraryError) as stale:
            self.write('cart/remove', **original)
        self.assertEqual((stale.exception.code, self.status()['state']), ('CART_ROW_CHANGED', 'failed'))
        self.assertEqual(self.fake.count('/reader/deleteCart'), 0)
        replacement = self.cart_remove_input(target)
        self.assertNotEqual(replacement, original)
        self.id = str(uuid.uuid4())
        self.write('cart/remove', **replacement)
        self.assertEqual([call.body for call in self.fake.calls if call.path == '/reader/deleteCart'], [[702]])

    def test_same_tuple_rows_remove_only_the_displayed_membership(self):
        target = selection()
        row = {**BOOK, 'volinfo': target['volume'], 'deleteId': 701}
        self.fake.cart = [row, {**row, 'deleteId': 702}]
        first, second = self.request('member/cart')['items']
        self.assertNotEqual(first['rowRef'], second['rowRef'])
        self.assertTrue(first['disabledReason'] and second['disabledReason'])
        self.fake.cart.reverse()
        request = {**target, 'rowRef': first['rowRef']}
        self.write('cart/remove', **request)
        self.write('cart/remove', **request)
        self.assertEqual(self.bridge.rows[self.id]['result']['originalIds'], [701])
        self.assertEqual(self.fake.count('/reader/deleteCart'), 1)
        remaining, = self.request('member/cart')['items']
        self.assertEqual(remaining['rowRef'], second['rowRef'])
        self.assertNotIn('disabledReason', remaining)
        with self.assertRaises(BridgeError) as conflict:
            self.write('cart/remove', **target, rowRef=second['rowRef'])
        self.assertEqual(conflict.exception.code, 'OPERATION_CONFLICT')

    def test_cart_reference_cannot_follow_an_id_to_a_different_library_or_volume(self):
        target = selection()
        row = {**BOOK, 'volinfo': target['volume'], 'deleteId': 701}
        self.fake.cart = [row]
        original = self.cart_remove_input(target)
        for changed in (selection(lib=B), selection(volume='2:2'), selection(record='00101')):
            with self.subTest(target=changed):
                self.id = str(uuid.uuid4())
                self.fake.cart = [{**row, 'recno': changed['recordId'], 'libraryCode': changed['libraryCode'],
                                   'volinfo': changed['volume']}]
                with self.assertRaises(LibraryError) as reused:
                    self.write('cart/remove', **original)
                self.assertEqual(reused.exception.code, 'CART_ROW_CHANGED')
                self.id = str(uuid.uuid4())
                with self.assertRaises(LibraryError) as mismatch:
                    self.write('cart/remove', **changed, rowRef=original['rowRef'])
                self.assertEqual(mismatch.exception.code, 'CART_ROW_CHANGED')
        self.fake.cart.append(row)
        with self.assertRaises(LibraryError) as ambiguous:
            self.request('member/cart')
        self.assertEqual(ambiguous.exception.code, 'UPSTREAM_FORMAT')
        self.id = str(uuid.uuid4())
        with self.assertRaises(LibraryError) as ambiguous:
            self.write('cart/remove', **original)
        self.assertEqual(ambiguous.exception.code, 'UPSTREAM_FORMAT')
        self.fake.cart.clear()
        self.id = str(uuid.uuid4())
        self.assertTrue(self.write('cart/remove', **original)['alreadyAbsent'])
        self.assertEqual(self.fake.count('/reader/deleteCart'), 0)

    def test_legacy_removal_requires_absence_and_replays_the_original_receipt(self):
        target = selection()
        self.fake.cart = [{**BOOK, 'volinfo': target['volume'], 'deleteId': 702}]
        with self.assertRaises(LibraryError) as problem:
            self.write('cart/remove', **target)
        self.assertEqual((problem.exception.code, self.status()['state']), ('CART_ROW_CHANGED', 'failed'))
        self.id = str(uuid.uuid4())
        self.bridge.rows[self.id] = {
            'operationId': self.id, 'kind': 'library-member', 'stageVersion': 2,
            'canonicalRequest': {'path': 'member/cart/remove', 'digest': digest([self.id, target])},
            'baseline': {'targets': [target], 'receiptOwner': 'fixture-owner'}, 'leaseActive': False,
            'state': 'uncertain', 'result': {'originalIds': [701]},
        }
        self.assertEqual(self.status()['state'], 'succeeded')
        self.assertTrue(self.write('cart/remove', **target)['ok'])
        self.assertEqual([row['deleteId'] for row in self.fake.cart], [702])
        self.fake.cart.clear()
        self.id = str(uuid.uuid4())
        self.assertTrue(self.write('cart/remove', **target)['alreadyAbsent'])
        self.fake.overrides['/reader/queryCart/123'] = lambda _: envelope({'list': [], 'total': 1})
        self.id = str(uuid.uuid4())
        with self.assertRaises(LibraryError) as incomplete:
            self.write('cart/remove', **target)
        self.assertEqual(incomplete.exception.code, 'UPSTREAM_FORMAT')
        self.assertEqual(self.fake.count('/reader/deleteCart'), 0)

    def test_favorite_wrapper_owner_checked_before_display_dispatch_and_reconciliation(self):
        target = {'recordId': '101'}
        book = {**BOOK, 'deleteId': 80}
        self.fake.favorites = [book]
        self.fake.overrides['/reader/deleteCollect/80'] = lambda _: envelope(None)
        self.pending('favorites/remove', **target)
        pending_id = self.id
        for rows in ([], [book], [{**book, 'readerId': 123}]):
            with self.subTest(rows=len(rows)):
                self.fake.overrides['/reader/queryCollect/123'] = lambda _, rows=rows: envelope({'readerId': 999, 'list': rows})
                with self.assertRaises(LibraryError) as foreign:
                    self.request('member/favorites')
                self.assertEqual(foreign.exception.code, 'UPSTREAM_FORMAT')
                self.id = str(uuid.uuid4())
                with self.assertRaises(LibraryError) as foreign:
                    self.write('favorites/remove', **target)
                self.assertEqual(foreign.exception.code, 'UPSTREAM_FORMAT')
                self.id = pending_id
                self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.overrides['/reader/queryCollect/123'] = lambda _: envelope({'readerId': '123', 'list': []})
        self.assertEqual(self.status()['state'], 'succeeded')
        self.assertEqual(self.fake.count('/reader/deleteCollect/80'), 1)

    def test_guard_rejection_after_confirmed_item_releases_all_batch_keys(self):
        self.bridge.expire_on_check = 2
        ref = self.request('catalog/find', {})['items'][0]['catalogRef']
        actions = [selection(volume=volume) for volume in ('2:1', '2:2', TEXT_VOLUME)]
        body = {'items': [{**action, 'catalogRef': ref} for action in actions]}
        response = self.write('cart/add', **body)
        self.assertEqual(response['failed']['code'], 'CART_NOT_SUBMITTED')
        result = self.status()
        self.assertEqual((result['state'], result['uncertain']), ('partially_succeeded', False))
        self.assertEqual((result['added'], result['notSubmitted']), (actions[:1], actions[1:]))
        self.assertEqual(self.bridge.rows[self.id]['result']['pendingResourceKeys'], [])
        self.assertEqual(self.bridge.rows[self.id]['result']['batch'][0], {'state': 'added', 'deleteId': 601})
        self.assertEqual(self.write('cart/add', **body)['notSubmitted'], actions[1:])
        self.assertEqual(self.fake.count('/reader/addToCart/123'), 1)
        self.assertEqual(self.bridge.dispatch_checks, 2)

    def test_final_guard_rejects_a_single_write_before_transport(self):
        self.bridge.expire_on_check = 1
        for _ in range(2):
            with self.assertRaises(LibraryError) as stopped:
                self.write('addresses/remove', id='905')
            self.assertEqual(stopped.exception.code, 'OPERATION_STOPPED')
            self.assertFalse(stopped.exception.uncertain)
        result = self.status()
        self.assertEqual((result['state'], result['uncertain'], result['pendingTargets']), ('failed', False, []))
        self.assertIn('未发送', result['message'])
        self.assertEqual(self.bridge.rows[self.id]['result']['pendingResourceKeys'], [])
        self.assertEqual(self.bridge.dispatch_checks, 1)
        self.assertEqual(self.fake.count('/readeraddress/delete'), 0)

    def test_lost_batch_finish_uses_durable_progress_and_waits_for_real_lease(self):
        ref = self.request('catalog/find', {})['items'][0]['catalogRef']
        actions = [selection(volume='2:1'), selection(volume='2:2')]
        real_bridge = self.bridge
        def lost_finish(action, payload):
            if action == 'operation.finish' and payload['stage'] == 'complete':
                raise OSError('simulated worker disconnect')
            return real_bridge(action, payload)
        with patch.object(self, 'bridge', lost_finish):
            self.pending('cart/add', items=[{**item, 'catalogRef': ref} for item in actions])
        self.assertEqual(self.bridge.rows[self.id]['state'], 'dispatching')
        self.assertEqual(self.bridge.rows[self.id]['result']['batch'][1]['deleteId'], 602)
        self.fake.cart = []
        calls = len(self.fake.calls)
        self.assertEqual(self.status()['state'], 'dispatching')
        self.assertEqual(len(self.fake.calls), calls)
        self.bridge.rows[self.id]['leaseActive'] = False
        status = self.status()
        self.assertEqual((status['state'], status['added']), ('succeeded', actions))
        self.assertEqual(self.fake.count('/reader/addToCart/123'), 2)

    def test_duplicate_survives_failed_readback_and_a_lost_finish(self):
        ref = self.request('catalog/find', {})['items'][0]['catalogRef']
        first, duplicate, third = (selection(volume=volume) for volume in ('2:1', '2:2', TEXT_VOLUME))
        body = {'items': [{**item, 'catalogRef': ref} for item in (first, duplicate, third)]}
        def add(call):
            self.fake.add_cart(call)
            if call.body['volinfo'] == duplicate['volume']:
                self.fake.overrides['/reader/queryCart/123'] = lambda _: envelope(None)
                return envelope(None, code=0, success=False, message='书车中已存在 ' + PRIVATE)
            return envelope(None)
        self.fake.overrides['/reader/addToCart/123'] = add
        bridge = self.bridge
        def lose_finish(action, payload):
            if action == 'operation.finish':
                raise OSError('simulated lost finish')
            return bridge(action, payload)
        with patch.object(self, 'bridge', lose_finish):
            self.pending('cart/add', **body)
        row = bridge.rows[self.id]
        self.assertEqual(row['stage'], 'cart-duplicate')
        self.assertEqual(row['result']['batch'][1]['upstreamCode'], 'CART_DUPLICATE')
        self.assertNotIn(PRIVATE, json.dumps(row['result']))
        row['leaseActive'] = False
        self.assertEqual(self.status()['pendingTargets'], [duplicate])
        del self.fake.overrides['/reader/queryCart/123']
        recovered = self.status()
        self.assertEqual((recovered['added'], recovered['alreadyPresent'], recovered['notSubmitted']),
                         ([first], [duplicate], [third]))
        self.assertEqual(recovered['pendingTargets'], [])
        self.assertEqual(row['result']['batch'][1], {'state': 'alreadyPresent', 'deleteId': 602})
        self.assertEqual(self.write('cart/add', **body)['alreadyPresent'], [duplicate])
        self.assertEqual(self.fake.count('/reader/addToCart/123'), 2)

    def test_duplicate_with_delayed_row_remains_already_present(self):
        ref = self.request('catalog/find', {})['items'][0]['catalogRef']
        self.fake.overrides['/reader/addToCart/123'] = lambda _: envelope(None, code=0, success=False, message='书车中已存在')
        body = {'items': [selection(catalogRef=ref)]}
        self.assertTrue(self.write('cart/add', **body)['failed']['uncertain'])
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.cart = [{**BOOK, 'volinfo': '2:1', 'deleteId': 710}]
        result = self.status()
        self.assertEqual((result['state'], result['alreadyPresent'], result['added']), ('succeeded', [selection()], []))
        self.assertEqual(self.write('cart/add', **body)['added'], [])
        self.assertEqual(self.fake.count('/reader/addToCart/123'), 1)

    def test_same_volume_at_two_libraries_before_add_is_a_conflict_in_both_directions(self):
        ref = self.request('catalog/find', {})['items'][0]['catalogRef']
        self.fake.cart = [{**BOOK, 'libraryCode': lib, 'volinfo': '2:1', 'deleteId': row_id}
                          for lib, row_id in ((A, 701), (B, 702))]
        for library, other in ((A, B), (B, A)):
            with self.subTest(library=library):
                self.id = str(uuid.uuid4())
                response = self.write('cart/add', items=[selection(lib=library, catalogRef=ref)])
                self.assertEqual(response['conflicts'], [{'action': selection(lib=library), 'existing': selection(lib=other)}])
                self.assertEqual((response['alreadyPresent'], response['added']), ([], []))
                self.assertEqual((self.status()['state'], self.status()['pendingTargets']), ('failed', []))
        self.assertEqual(self.bridge.dispatch_checks, 0)
        self.assertEqual(self.fake.count('/reader/addToCart/123'), 0)

    def test_favorite_add_requires_unique_membership_and_remove_requires_complete_list(self):
        ref = self.request('catalog/find', {})['items'][0]['catalogRef']
        self.fake.overrides['/reader/addToCollect/123'] = lambda _: envelope(None)
        self.pending('favorites/add', recordId='101', libraryCode=A, catalogRef=ref)
        self.assertEqual(self.bridge.rows[self.id]['resourceKeys'], ['favorite:' + digest('101')])
        self.fake.favorites = [{**BOOK}]
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.favorites[0]['deleteId'] = 80
        self.assertEqual(self.status()['state'], 'succeeded')

        self.id = str(uuid.uuid4())
        self.fake.overrides['/reader/deleteCollect/80'] = lambda _: envelope(None)
        self.pending('favorites/remove', recordId='101')
        self.fake.overrides['/reader/queryCollect/123'] = lambda _: envelope({'list': [], 'total': 1})
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.overrides['/reader/queryCollect/123'] = lambda _: envelope(None)
        self.assertEqual(self.status()['state'], 'uncertain')
        del self.fake.overrides['/reader/queryCollect/123']
        self.fake.favorites = []
        self.assertEqual(self.status()['state'], 'succeeded')
        self.assertEqual(self.fake.count('/reader/deleteCollect/80'), 1)

    def test_address_create_proves_new_id_unique_full_values_and_keeps_pii_out_of_receipt(self):
        original = self.request('member/addresses')['items'][0]
        fields = {key: value for key, value in original.items() if key != 'id'}
        fields.update(detail='测试新地址八号', isDefault=True)
        self.fake.overrides['/readeraddress/insert'] = lambda _: envelope(None)
        self.pending('addresses/save', input=fields)
        receipt = self.bridge.rows[self.id]
        self.assertEqual(receipt['resourceKeys'], ['address-new:' + digest('new'), 'address-default:' + digest('default')])
        stored = json.dumps([receipt['canonicalRequest'], receipt['baseline'], receipt['result']], ensure_ascii=False)
        for private_value in (fields['name'], fields['detail'], fields['phone'], fields['town'], PRIVATE):
            self.assertNotIn(private_value, stored)
        matching = {**ADDRESS, 'address': fields['detail'], 'type': 1}
        self.fake.addresses = [matching]  # Editing the original address to match is insufficient.
        self.assertEqual(self.status()['state'], 'uncertain')
        self.assertNotIn('savedAddressId', self.status())
        self.fake.addresses = [ADDRESS, {**matching, 'recno': 910}, {**matching, 'recno': 911}]
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.addresses.pop()
        self.fake.addresses[-1]['town'] = '另一镇'
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.addresses[-1]['town'] = fields['town']
        result = self.status()
        self.assertEqual((result['state'], result['savedAddressId']), ('succeeded', '910'))
        self.assertEqual(self.fake.count('/readeraddress/insert'), 1)

    def test_immediate_and_delayed_create_identify_the_same_new_row_amid_unrelated_changes(self):
        fields = dict(self.request('member/addresses')['items'][0])
        del fields['id']
        for delayed in (False, True):
            with self.subTest(delayed=delayed):
                self.id = str(uuid.uuid4())
                self.fake.addresses = [dict(ADDRESS), {**ADDRESS, 'recno': 906, 'address': '随后删除的地址'}]
                after = [dict(ADDRESS), {**ADDRESS, 'recno': 980, 'address': '另一新增地址'}, {**ADDRESS, 'recno': 912}]
                def insert(_):
                    if not delayed:
                        self.fake.addresses = after
                    return envelope(None)
                self.fake.overrides['/readeraddress/insert'] = insert
                if delayed:
                    self.pending('addresses/save', input=fields)
                    self.assertNotIn('savedAddressId', self.status())
                    self.fake.addresses = after
                    response = self.status()
                else:
                    response = self.write('addresses/save', input=fields)
                self.assertEqual(response['savedAddressId'], '912')
                self.assertEqual(self.status()['savedAddressId'], '912')
                proof = self.bridge.rows[self.id]['result']
                self.assertEqual(proof['previousAddressIdDigests'], sorted(digest([self.id, id_]) for id_ in ('905', '906')))
                self.assertNotIn('previousAddressIdsDigest', proof)
                # A later identical address cannot replace the one identified by this operation.
                self.fake.addresses = [{**ADDRESS, 'recno': 913}]
                replay = self.write('addresses/save', input=fields)
                self.assertEqual(([row['id'] for row in replay['items']], replay['savedAddressId']), (['913'], '912'))
        self.assertEqual(self.fake.count('/readeraddress/insert'), 2)

    def test_previous_aggregate_address_proof_requires_the_original_set(self):
        self.fake.addresses.append({**ADDRESS, 'recno': 906})
        fields = dict(self.request('member/addresses')['items'][0], detail='整组旧摘要地址')
        del fields['id']
        self.fake.overrides['/readeraddress/insert'] = lambda _: envelope(None)
        self.pending('addresses/save', input=fields)
        proof = self.bridge.rows[self.id]['result']
        del proof['previousAddressIdDigests']
        proof['previousAddressIdsDigest'] = digest(['905', '906'])
        new = {**ADDRESS, 'recno': 910, 'address': fields['detail']}
        self.fake.addresses = [new, ADDRESS]
        self.assertNotIn('savedAddressId', self.status())
        self.fake.addresses.append({**ADDRESS, 'recno': 909})
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.addresses[-1]['recno'] = 906
        self.assertEqual(self.status()['savedAddressId'], '910')
        self.assertEqual(self.fake.count('/readeraddress/insert'), 1)

    def test_already_default_requires_exactly_one_default_before_reporting_success(self):
        self.fake.addresses = [{**ADDRESS, 'type': 1}, {**ADDRESS, 'recno': 906, 'type': 1}]
        with self.assertRaises(LibraryError) as error:
            self.write('addresses/default', id='905')
        self.assertEqual(error.exception.code, 'UPSTREAM_FORMAT')
        self.assertEqual(self.status()['state'], 'failed')
        self.fake.addresses[1]['type'] = 0
        self.id = str(uuid.uuid4())
        self.assertTrue(self.write('addresses/default', id='905')['ok'])
        self.assertEqual(self.status()['state'], 'succeeded')
        self.assertEqual(self.bridge.dispatch_checks, 0)
        self.assertEqual(self.fake.count('/readeraddress/update'), 0)

    def test_address_default_edit_and_remove_verify_only_the_original_target(self):
        self.fake.overrides['/readeraddress/update'] = lambda _: envelope(None)
        self.pending('addresses/default', id='905')
        self.assertEqual(self.bridge.rows[self.id]['resourceKeys'], ['address-id:' + digest('905'), 'address-default:' + digest('default')])
        self.fake.addresses[0]['type'] = 1
        self.fake.addresses.append({**ADDRESS, 'type': 1, 'recno': 906})
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.addresses.pop()
        self.assertEqual(self.status()['state'], 'succeeded')
        self.id = str(uuid.uuid4())
        original = self.request('member/addresses')['items'][0]
        edit = {key: value for key, value in original.items() if key != 'id'}
        edit['detail'] = '测试更新一号'
        self.pending('addresses/save', id='905', input=edit)
        self.fake.addresses[0]['address'] = edit['detail']
        self.fake.addresses[0]['phone'] = '13011112222'
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.addresses[0]['phone'] = edit['phone']
        self.assertEqual(self.status()['savedAddressId'], '905')
        self.id = str(uuid.uuid4())
        self.fake.overrides['/readeraddress/delete'] = lambda _: envelope(None)
        self.pending('addresses/remove', id='905')
        self.fake.addresses = [{**ADDRESS, 'rdrrecno': 999}]
        self.assertEqual(self.status()['state'], 'uncertain')
        self.fake.addresses = [{**ADDRESS, 'recno': 907}]
        self.assertEqual(self.status()['state'], 'succeeded')
        self.assertEqual(self.fake.count('/readeraddress/update'), 2)
        self.assertEqual(self.fake.count('/readeraddress/delete'), 1)

    def test_legacy_receipt_cannot_infer_removal_and_foreign_kind_never_reads_upstream(self):
        row = self.bridge.rows[self.id] = {'operationId': self.id, 'kind': 'library-member',
                                           'canonicalRequest': {'path': 'member/cart/remove'},
                                           'baseline': {}, 'result': {}, 'state': 'uncertain'}
        status = self.status()
        self.assertNotIn('pendingTargets', status)
        self.assertEqual(status['state'], 'uncertain')
        row['kind'] = 'library-order'
        with self.assertRaises(LibraryError) as problem:
            self.status()
        self.assertEqual(problem.exception.code, 'OPERATION_NOT_FOUND')
        self.assertEqual(self.fake.calls, [])

    def test_legacy_partial_receipt_can_verify_its_one_documented_attempt(self):
        first, second, third = (selection(volume=volume) for volume in ('2:1', '2:2', TEXT_VOLUME))
        self.bridge.rows[self.id] = {
            'operationId': self.id, 'kind': 'library-member', 'canonicalRequest': {'path': 'member/cart/add'},
            'baseline': {'receiptOwner': 'fixture-owner'}, 'stageVersion': 3, 'state': 'partially_succeeded', 'leaseActive': False,
            'result': {'added': [first], 'alreadyPresent': [], 'conflicts': [], 'notSubmitted': [third],
                       'failed': {'action': second, 'code': 'ACTION_UNCONFIRMED', 'uncertain': True}},
        }
        route = 'member/operations/conflicts'
        self.assertEqual(self.request(route, {'cart': [first, third]}), {'items': []})
        found = self.request(route, {'cart': [dict(second, libraryCode=B)]})['items']
        self.assertEqual([(item['operationId'], item['pendingTargets']) for item in found], [(self.id, [second])])
        self.assertEqual(self.status()['pendingTargets'], [second])
        self.fake.cart = [{**BOOK, 'deleteId': 909, 'volinfo': second['volume']}]
        verified = self.status()
        self.assertFalse(verified['uncertain'])
        self.assertEqual((verified['added'], verified['notSubmitted']), ([first, second], [third]))
        self.assertEqual(self.bridge.rows[self.id]['result']['reconciledDeleteId'], 909)
        self.assertEqual(self.fake.count('/reader/addToCart/123'), 0)
        self.assertEqual(self.request(route, {'cart': [second]}), {'items': []})

    def test_incomplete_or_contradictory_legacy_batch_stays_scoped_to_the_category(self):
        target, other = selection(), selection(volume='2:2')
        self.fake.cart = [{**BOOK, 'deleteId': 909, 'volinfo': target['volume']}]
        row = self.bridge.rows[self.id] = {
            'operationId': self.id, 'kind': 'library-member', 'canonicalRequest': {'path': 'member/cart/add'},
            'baseline': {'receiptOwner': 'fixture-owner'}, 'state': 'partially_succeeded',
        }
        complete = {'added': [], 'alreadyPresent': [], 'conflicts': [], 'notSubmitted': [],
                    'failed': {'action': target, 'uncertain': True}}
        invalid = [{key: value for key, value in complete.items() if key != missing} for missing in complete]
        for item in (target, dict(target, libraryCode=B), dict(other, recordId=101), None):
            for key in ('added', 'alreadyPresent', 'notSubmitted'):
                invalid.append({**complete, key: [item]})
            invalid.append({**complete, 'conflicts': [{'action': item, 'existing': other}]})
        invalid.extend(({**complete, 'conflicts': [None]}, {**complete, 'failed': 'unknown'},
                        {**complete, 'failed': {'action': dict(target, volume='?'), 'uncertain': True}}))
        route = 'member/operations/conflicts'
        for outcome in invalid:
            with self.subTest(outcome=outcome):
                row['result'] = outcome
                status = self.status()
                self.assertTrue(status['uncertain'])
                self.assertNotIn('pendingTargets', status)
                found = self.request(route, {'cart': [other]})['items']
                self.assertEqual([item['operationId'] for item in found], [self.id])
                self.assertNotIn('pendingTargets', found[0])
                self.assertEqual(self.request(route, {'favorites': [{'recordId': '101'}]}), {'items': []})
        self.assertEqual(self.fake.calls, [])
        row['result'] = {**complete, 'failed': {'action': target, 'uncertain': False}}
        self.assertEqual((self.status()['uncertain'], self.status()['pendingTargets']), (False, []))
        self.assertEqual(self.request(route, {'cart': [target]}), {'items': []})

    def test_competing_status_checks_observe_the_winning_revision(self):
        self.fake.cart = [{**BOOK, 'volinfo': '2:1', 'deleteId': 701}]
        self.fake.overrides['/reader/deleteCart'] = lambda _: envelope(None)
        self.pending('cart/remove', **self.cart_remove_input(selection()))
        self.fake.cart = []
        real_bridge = self.bridge
        def racing_finish(action, payload):
            result = real_bridge(action, payload)
            if action == 'operation.finish':
                raise BridgeError('REVISION_CONFLICT', '另一项查询已核对。')
            return result
        with patch.object(self, 'bridge', racing_finish):
            self.assertEqual(self.status()['state'], 'succeeded')
        self.assertEqual(self.fake.count('/reader/deleteCart'), 1)

    def test_conflict_lookup_returns_only_matching_unresolved_public_handles(self):
        self.fake.cart = [{**BOOK, 'volinfo': '2:1', 'deleteId': 701}]
        self.fake.overrides['/reader/deleteCart'] = lambda _: envelope(None)
        self.pending('cart/remove', **self.cart_remove_input(selection()))
        original = self.bridge.rows[self.id]
        for state, kind, owner in [('succeeded', 'library-member', 'fixture-owner'),
                                   ('uncertain', 'library-order', 'fixture-owner'),
                                   ('uncertain', 'library-member', 'previous-card')]:
            identifier = str(uuid.uuid4())
            self.bridge.rows[identifier] = {**deepcopy(original), 'operationId': identifier, 'kind': kind,
                                            'state': state, 'baseline': {**original['baseline'], 'receiptOwner': owner}}
        route = 'member/operations/conflicts'
        reads = len(self.fake.calls)
        self.assertEqual(self.bridge.lists, [])
        result = self.request(route, {'cart': [selection(lib=B)]})['items']
        self.assertEqual(self.bridge.lists, [{'kind': 'library-member',
                                              'resourceKeysByGroup': {'cart': ['volume:' + digest(['101', '2:1'])]}}])
        self.assertEqual([item['operationId'] for item in result], [self.id])
        self.assertEqual(set(result[0]), {'operationId', 'state', 'path', 'message', 'uncertain', 'pendingTargets'})
        self.assertEqual(result[0]['pendingTargets'], [selection()])
        self.assertEqual(self.request(route, {'cart': [selection(volume='2:2')]}), {'items': []})
        self.assertEqual(self.request(route, {'favorites': [{'recordId': '101'}]}), {'items': []})
        self.assertEqual(len(self.fake.calls), reads)
        for body in ({'childId': 'other', 'cart': [selection()]}, {'addresses': [{'id': '11', 'phone': PRIVATE}]}, {}):
            with self.assertRaises(LibraryError):
                self.request(route, body)
        self.assertEqual(len(self.bridge.lists), 3)

    def test_conflict_lookup_includes_an_unidentified_legacy_target_only_for_its_family(self):
        self.bridge.rows[self.id] = {
            'operationId': self.id, 'kind': 'library-member', 'state': 'uncertain',
            'canonicalRequest': {'path': 'member/addresses/save'}, 'baseline': {'receiptOwner': 'fixture-owner'},
            'result': {},
        }
        route = 'member/operations/conflicts'
        self.assertEqual(self.request(route, {'cart': [selection()]}), {'items': []})
        items = self.request(route, {'cart': [selection()], 'addresses': [{'id': '11'}]})['items']
        self.assertEqual(self.bridge.lists[-1]['resourceKeysByGroup'], {
            'cart': ['volume:' + digest(['101', '2:1'])], 'addresses': ['address-id:' + digest('11')],
        })
        self.assertEqual([item['operationId'] for item in items], [self.id])
        self.assertNotIn('pendingTargets', items[0])
        self.assertEqual(self.fake.calls, [])


if __name__ == '__main__':
    unittest.main()
