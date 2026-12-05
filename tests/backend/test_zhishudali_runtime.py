"""Synthetic upstream, real plugin policy, credential vault and order receipts."""

import base64
import json
import secrets
import sys
import tempfile
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from psycopg.types.json import Jsonb

from deploy.zhishudali_binding import configure as configure_binding
from deploy.zhishudali_receipts import _digest as legacy_digest, import_receipts
from lele_growth.child_service import ApiError
from lele_growth.plugins import library_sessions
from lele_growth.plugins.catalog import register_release
from lele_growth.plugins.credential_vault import CredentialVault
from lele_growth.plugins.policy import active_context
from lele_growth.plugins.private_bridge import PluginBridge
from tests.backend.test_plugin_runtime import DatabaseFixture

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'plugins/zhishudali/backend'), str(ROOT / 'packages/plugin-sdk-python/src')]
from lele_plugin_sdk.bridge import BridgeError
from zhishudali import handle
from zhishudali.auth import renew, stamp
from zhishudali.journal import Journal, digest
from zhishudali.upstream import LibraryError
from zhishudali.upstream.values import COVER_HOSTS, safe_cover

LIB_A, LIB_B = 'FS001FG001', 'FS001FG053'
def membership(record, membership_id, volume='1:1'):
    return {'recno': record, 'deleteId': membership_id, 'volinfo': volume, 'title': '虚构馆藏', 'author': '测试作者',
            'publish': '测试出版社', 'canLoanCount': 2, 'allCount': 3}


class Library:
    def __init__(self, reader_id):
        self.reader_id = reader_id
        self.binding = {'readerId': reader_id, 'openid': f'fixture-openid-{reader_id}'}
        self.card = 'test-card'
        self.after_insert = lambda: None
        self.before_write = None
        self._http = SimpleNamespace(budget=lambda _: nullcontext())
        self.cover_hosts = COVER_HOSTS
        self.orders, self.removals = [], []
        self.renewals = 0
        self.offline = self.submit_unknown = self.cleanup_fails = False
        self.cart_memberships = [
            {'readerId': reader_id, 'libraryCode': LIB_A, 'libraryName': '预借书库', 'list': [membership(101, 701), membership(103, 703)]},
            {'readerId': reader_id, 'libraryCode': LIB_B, 'libraryName': '智能立库', 'list': [membership(102, 702, '套装:第一册')]},
        ]
        self.address_detail = '隔离样例地址一号'

    def captcha(self):
        return 'data:image/png;base64,test'

    def identity(self, token='fixture.jwt.signed'):
        return {'token': token, 'readerId': self.reader_id, 'readerNo': '501', 'maskedAccount': '****1234',
                'expiresAt': (datetime.now(timezone.utc) + timedelta(minutes=55)).isoformat(),
                'receiptOwner': legacy_digest([self.reader_id, '501', self.card])}

    def login(self, binding, username, password, code):
        assert binding == self.binding and username == self.card and password != 'test-password' and code == 'ABCDE'
        return self.identity()

    def renew(self, binding, token):
        self.renewals += 1
        return self.identity(token='renewed.jwt.signed')

    def reader(self, binding, token):
        if self.offline:
            raise LibraryError('UPSTREAM_NETWORK', '图书馆暂时离线。')
        assert binding == self.binding
        return {'id': self.reader_id, 'readerNo': '501', 'cardNo': self.card, 'openId': self.binding['openid']}

    def _session(self, token):
        assert token in ('fixture.jwt.signed', 'renewed.jwt.signed')
        return SimpleNamespace(reader_id=self.reader_id, reader_no='501', card_no=self.card, openid=self.binding['openid'])

    def favorites(self, token, reader_id):
        assert reader_id == self.reader_id
        return []

    def catalog_reader(self, binding, token):
        return self.reader(binding, token)

    def member_info(self, token, openid):
        return {'recno': 501, 'cardNo': self.card, 'status': 'n'}

    def cart(self, token, reader_id):
        assert reader_id == self.reader_id
        return self.cart_memberships

    def addresses(self, token, reader_no):
        return [{'recno': 11, 'rdrrecno': reader_no, 'type': '1', 'name': '样例收件人', 'phone': '13900000123',
                 'province': '广东省', 'city': '佛山市', 'area': '禅城区', 'address': self.address_detail}]

    def coupons_mine(self, token, reader_no):
        rows = [(31, LIB_A, 0), (32, LIB_B, '0.00'), (33, LIB_A, 1), (34, LIB_A, False)]
        return [{'couponrecno': key, 'rdrrecno': reader_no, 'title': '测试券', 'libid': library, 'libname': '测试书库',
                 'begdate': 20200101, 'enddate': 20991231, 'type': '3', 'paymentamount': money, 'total': 2, 'surplus': 1}
                for key, library, money in rows]

    def insert_order(self, token, reader_id, groups):
        self.before_write()
        self.orders.append((reader_id, groups))
        self.after_insert()
        if self.submit_unknown:
            raise LibraryError('ACTION_UNCONFIRMED', '模拟响应丢失。', uncertain=True)

    def remove_cart(self, token, ids):
        self.before_write()
        self.removals.append(ids)
        if self.cleanup_fails:
            raise LibraryError('ACTION_UNCONFIRMED', '模拟清理响应丢失。', uncertain=True)
        for group in self.cart_memberships:
            group['list'] = [item for item in group['list'] if item['deleteId'] not in ids]


class LibraryRuntimeTests(DatabaseFixture):
    def setUp(self):
        super().setUp()
        self.plugin_id = 'zhishudali'
        self.client = Library(str(100000 + uuid.UUID(self.child_id).int % (10 ** 10)))
        self.data = json.loads((ROOT / 'plugins/zhishudali/plugin.json').read_text())
        schema = json.loads((ROOT / 'plugins/zhishudali/schemas/config.json').read_text())

        def register(cur):
            release = register_release(cur, self.data, artifact_sha256='c' * 64, source_commit='test', config_schema=schema, activate=True)
            cur.execute("UPDATE lele.plugin_catalog SET publication_status='published' WHERE id=%s", (self.plugin_id,))
            cur.execute('INSERT INTO lele.child_plugins(child_id,plugin_id,installed,enabled) VALUES(%s,%s,true,true)', (self.child_id, self.plugin_id))
            cur.execute('INSERT INTO lele.child_plugin_configs(child_id,plugin_id,config) VALUES(%s,%s,%s)', (self.child_id, self.plugin_id, Jsonb({})))
            library_sessions.configure(cur, active_context(cur, self.plugin_id, self.child_id), self.client.binding)
            return release['release_id']

        self.release_id = self.service.transaction(register)
        folder = tempfile.TemporaryDirectory(prefix='zhishudali-vault-')
        self.addCleanup(folder.cleanup)
        key = Path(folder.name) / 'vault'
        key.write_text('test:' + base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())
        key.chmod(0o600)
        self.bridge = PluginBridge(self.service, CredentialVault(key))
        self.context_data = self.context() | {'actorId': self.user_id, 'scopeToken': uuid.uuid4().hex}
        self.selection = {'items': [{'recordId': '101', 'libraryCode': LIB_A, 'volume': '1:1'},
                                    {'recordId': '102', 'libraryCode': LIB_B, 'volume': '套装:第一册'}],
                          'addressId': '11', 'coupons': [{'libraryCode': LIB_A, 'couponId': '31'}, {'libraryCode': LIB_B, 'couponId': '32'}]}

    def call(self, action, payload):
        try:
            return self.bridge.handle(self.context_data, action, payload)['data']
        except ApiError as error:
            raise BridgeError(error.kind, error.error) from None

    def request(self, path, body=None):
        if not path.startswith(('auth/', 'binding/')):
            revision = self.call('library.get', {})['bindingRevision']
            path = f'binding/{revision}/{path}'
        return handle(self.call, self.client, path, 'GET' if body is None else 'POST', body or {})

    def login(self):
        active = self.request('auth/status')
        revision = {'bindingRevision': active['bindingRevision']}
        challenge = self.request('auth/captcha', revision)
        request = revision | {'challengeId': challenge['challengeId'], 'username': self.client.card, 'password': 'test-password', 'code': 'ABCDE'}
        return request, self.request('auth/login', request)

    def test_old_member_id_is_closed_atomically_and_never_applied_to_another_book(self):
        self.login()
        target = self.selection['items'][0]
        identifier = str(uuid.uuid4())
        status = f'member/operations/{identifier}'
        close = {'operationId': identifier, 'path': 'member/cart/remove'}

        with self.assertRaises(BridgeError) as missing:
            self.request(status)
        self.assertEqual(missing.exception.code, 'OPERATION_NOT_FOUND')
        self.assertEqual(self.request('member/operations/close-if-unstarted', close)['state'], 'cancelled')
        self.assertEqual(self.request(status)['state'], 'cancelled')
        self.assertEqual(self.request('member/operations/close-if-unstarted', close)['state'], 'cancelled')
        for item in self.selection['items']:
            with self.assertRaises(LibraryError) as late:
                self.request('member/cart/remove', {**item, 'operationId': identifier})
            self.assertEqual(late.exception.code, 'OPERATION_CANCELLED')
        self.assertEqual(self.client.removals, [])
        with self.assertRaises(BridgeError) as forbidden:
            self.request('member/operations/close-if-unstarted', {**close, 'path': 'member/favorites/remove'})
        self.assertEqual(forbidden.exception.code, 'RESOURCE_FORBIDDEN')

        fresh = str(uuid.uuid4())
        self.request('member/cart/remove', {**target, 'operationId': fresh})
        self.assertEqual(self.request(f'member/operations/{fresh}')['state'], 'succeeded')
        self.assertEqual(self.request('member/operations/close-if-unstarted', {**close, 'operationId': fresh})['state'], 'succeeded')
        self.assertEqual(self.client.removals, [[701]])

    def test_member_close_respects_active_preparation_and_dispatch(self):
        self.login()
        session = self.call('library.get', {})
        journal = Journal(self.call, session, float('inf'))
        target = self.selection['items'][0]
        path = 'member/cart/remove'

        def start():
            identifier = str(uuid.uuid4())
            return journal.begin(identifier, 'library-member', {'path': path, 'digest': digest([identifier, target])},
                                 ['member:' + digest(identifier)])['operation']

        prepared = start()
        close = {'operationId': prepared['operationId'], 'path': path}
        self.assertEqual(self.request('member/operations/close-if-unstarted', close)['state'], 'prepared')
        self.sql("UPDATE lele.plugin_external_leases SET lease_until=now()-interval '1 second' WHERE operation_id=%s",
                 (prepared['operationId'],))
        self.assertEqual(self.request('member/operations/close-if-unstarted', close)['state'], 'cancelled')
        with self.assertRaises(BridgeError):
            journal.guard(prepared)

        started = start()
        journal.guard(started)
        next_close = {**close, 'operationId': started['operationId']}
        self.assertEqual(self.request('member/operations/close-if-unstarted', next_close)['state'], 'dispatching')
        journal.update(started, 'operation.finish', state='uncertain', stage='complete',
                       result={'message': '模拟馆方结果未确认'})
        self.assertEqual(self.request('member/operations/close-if-unstarted', next_close)['state'], 'uncertain')

    def test_member_close_and_delete_compete_for_the_same_operation(self):
        self.login()
        identifier = str(uuid.uuid4())
        path = 'member/cart/remove'
        start = threading.Barrier(2)

        def delete():
            start.wait(timeout=5)
            try:
                self.request(path, {**self.selection['items'][0], 'operationId': identifier})
                return 'succeeded'
            except LibraryError as error:
                self.assertEqual(error.code, 'OPERATION_CANCELLED')
                return 'cancelled'

        def close():
            start.wait(timeout=5)
            return self.request('member/operations/close-if-unstarted', {'operationId': identifier, 'path': path})

        with ThreadPoolExecutor(max_workers=2) as pool:
            deleting, closing = pool.submit(delete), pool.submit(close)
            state = deleting.result(timeout=10)
            self.assertIn(closing.result(timeout=10)['state'], ('prepared', 'dispatching', state))
        self.assertEqual(self.request(f'member/operations/{identifier}')['state'], state)
        self.assertEqual(self.client.removals, [[701]] if state == 'succeeded' else [])

    def test_owner_session_is_encrypted_and_old_challenge_cannot_be_reused(self):
        request, active = self.login()
        self.assertEqual(active['status'], 'connected')
        self.assertNotIn('token', active)
        self.assertNotIn('binding', active)
        with self.assertRaises(BridgeError):
            self.request('auth/login', request)
        ciphertext = self.sql("SELECT ciphertext FROM lele.plugin_credentials WHERE child_id=%s AND provider='foshan-library'", (self.child_id,))
        self.assertEqual(len(ciphertext), 1)
        self.assertNotIn('fixture.jwt.signed', ciphertext[0][0])
        self.assertEqual(self.call('library.get', {})['token'], 'fixture.jwt.signed')
        with self.assertRaises(BridgeError):
            self.call('private.get', {'collection': 'library-binding', 'recordId': 'current'})
        self.assertEqual(self.request('auth/disconnect', {'bindingRevision': active['bindingRevision']})['status'], 'unbound')

    def test_captcha_precedes_binding_validation_and_imported_reader_can_sign_in(self):
        self.sql("DELETE FROM lele.plugin_private_records WHERE child_id=%s AND plugin_id=%s AND collection=%s",
                 (self.child_id, self.plugin_id, library_sessions.BINDING))
        stopped = self.request('auth/status')
        self.assertFalse(stopped['configured'])
        revision = {'bindingRevision': stopped['bindingRevision']}
        captcha = self.request('auth/captcha', revision)
        self.assertTrue(captcha['image'].startswith('data:image/png;base64,'))
        with patch.object(self.client, 'login', wraps=self.client.login) as upstream:
            with self.assertRaises(BridgeError) as caught:
                self.request('auth/login', revision | {'challengeId': captcha['challengeId'],
                             'username': self.client.card, 'password': 'test-password', 'code': 'ABCDE'})
            self.assertEqual(caught.exception.code, 'LOGIN_BINDING_REQUIRED')
            upstream.assert_not_called()

        self.assertTrue(configure_binding(self.service, self.child_id, self.client.binding, apply=True)['applied'])
        _, connected = self.login()
        self.assertTrue(connected['configured'])
        self.assertEqual(connected['status'], 'connected')

    def test_members_share_connection_while_only_owner_can_replace_it(self):
        self.login()
        member = str(uuid.uuid4())
        self.sql("INSERT INTO lele.users(id,login_name,nickname,password_hash,role,status) VALUES(%s,%s,'成员','unused','parent','active')",
                 (member, 'member-' + member))
        self.sql('INSERT INTO lele.memberships(child_id,user_id,membership_version) VALUES(%s,%s,%s)',
                 (self.child_id, member, str(uuid.uuid4())))
        self.context_data['actorId'] = member
        active = self.request('auth/status')
        self.assertEqual(active['status'], 'connected')
        self.assertFalse(active['canManageConnection'])
        with self.assertRaises(BridgeError) as caught:
            self.request('auth/captcha', {'bindingRevision': active['bindingRevision']})
        self.assertEqual(caught.exception.code, 'OWNER_REQUIRED')
        self.sql('DELETE FROM lele.memberships WHERE child_id=%s AND user_id=%s', (self.child_id, member))
        with self.assertRaises(BridgeError):
            self.request('auth/status')

    def test_renewal_updates_only_the_current_credential_generation(self):
        self.login()
        self.sql("UPDATE lele.plugin_credentials SET expires_at=now()+interval '5 minutes' WHERE child_id=%s", (self.child_id,))
        before = self.call('library.get', {})
        self.request('checkout/receipts')
        self.assertEqual(self.client.renewals, 0)
        self.request('checkout/context')
        after = self.call('library.get', {})
        self.assertEqual((self.client.renewals, after['credentialRevision']), (1, before['credentialRevision'] + 1))
        self.assertEqual(after['referenceKey'], before['referenceKey'])
        with self.assertRaises(BridgeError) as caught:
            self.call('library.invalidate', stamp(before))
        self.assertEqual(caught.exception.code, 'BINDING_CHANGED')
        self.assertEqual(self.call('library.get', {})['token'], 'renewed.jwt.signed')

    def test_forced_renewal_can_replace_a_credential_with_equal_expiry(self):
        self.login()
        previous = self.call('library.get', {})
        self.client.renew = lambda *args: self.client.identity(token='renewed.jwt.signed') | {'expiresAt': previous['expiresAt']}
        current = renew(self.call, self.client, previous, force=True)
        self.assertEqual(current['expiresAt'], previous['expiresAt'])
        self.assertEqual(current['token'], 'renewed.jwt.signed')
        self.assertEqual(current['credentialRevision'], previous['credentialRevision'] + 1)

    def test_only_the_live_renew_session_job_can_access_the_library_session(self):
        self.login()
        context = self.context_data
        identifier = str(uuid.uuid4())
        self.sql('''INSERT INTO lele.plugin_jobs(id,plugin_id,child_id,task_id,occurrence_key,due_at,status,
lease_until,attempt,generation,config_revision,release_epoch,release_id)
VALUES(%s,%s,%s,'renew-session',%s,now(),'running',now()+interval '1 minute',1,%s,%s,%s,%s)''',
                 (identifier, self.plugin_id, self.child_id, identifier, context['generation'], context['configRevision'],
                  context['releaseEpoch'], context['releaseId']))
        job = context | {'actorId': None, 'jobId': identifier, 'jobAttempt': 1}
        self.assertEqual(self.bridge.handle(job, 'library.get', {})['data']['status'], 'connected')
        with self.assertRaises(ApiError):
            self.bridge.handle(job, 'operation.list', {})
        self.sql("UPDATE lele.plugin_jobs SET cancel_requested=true WHERE id=%s", (identifier,))
        with self.assertRaises(ApiError):
            self.bridge.handle(job, 'library.get', {})

    def test_a_concurrent_read_joins_the_renewal_and_uses_the_new_credential(self):
        self.login()
        self.sql("UPDATE lele.plugin_credentials SET expires_at=now()+interval '5 minutes' WHERE child_id=%s", (self.child_id,))
        started, release = threading.Event(), threading.Event()
        original_reader = self.client.reader

        def renew(binding, token):
            self.client.renewals += 1
            started.set()
            if not release.wait(timeout=5):
                raise AssertionError('Fixture renewal did not release')
            return self.client.identity(token='renewed.jwt.signed')

        def reader(binding, token):
            self.assertEqual(token, 'renewed.jwt.signed')
            return original_reader(binding, token)

        self.client.renew, self.client.reader = renew, reader
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.request, 'checkout/context')
            self.assertTrue(started.wait(timeout=5))
            second = pool.submit(self.request, 'checkout/context')
            try:
                self.assertTrue(self.call('library.get', {})['renewalPending'])
            finally:
                release.set()
            self.assertEqual(len(first.result(timeout=5)['cart']), 3)
            self.assertEqual(len(second.result(timeout=5)['cart']), 3)
        self.assertEqual(self.client.renewals, 1)

    def test_quote_revalidates_address_and_only_returns_usable_zero_cost_coupons(self):
        self.login()
        context = self.request('checkout/context')
        self.assertEqual([coupon['id'] for coupon in context['coupons']], ['31', '32'])
        quote = self.request('checkout/prepare', self.selection)['quote']
        self.client.address_detail = '切换后的样例地址'
        with self.assertRaises(LibraryError) as caught:
            self.request('checkout/submit', {'id': quote['id']})
        self.assertEqual(caught.exception.code, 'ORDER_CHANGED')
        self.assertEqual(self.client.orders, [])

    def test_quote_refuses_duplicate_cart_ids_even_on_unselected_items(self):
        self.login()
        self.client.cart_memberships[0]['list'][1]['deleteId'] = 701
        with self.assertRaises(LibraryError) as caught:
            self.request('checkout/prepare', self.selection)
        self.assertEqual(caught.exception.code, 'UPSTREAM_FORMAT')
        self.assertEqual(self.client.orders, [])

    def test_success_persists_before_cleanup_and_retry_never_sends_another_order(self):
        self.login()
        quote = self.request('checkout/prepare', self.selection)['quote']
        self.client.cleanup_fails = True
        pending = self.request('checkout/submit', {'id': quote['id']})
        self.assertEqual((pending['status'], pending['cleanup']), ('submitted', 'pending'))
        self.assertEqual(len(self.client.orders), 1)
        groups = self.client.orders[0][1]
        self.assertEqual([group['needMoney'] for group in groups], [0, 0])
        self.assertEqual(groups[1]['list'][0]['volinfo'], '套装:第一册')
        self.assertEqual(self.request('checkout/submit', {'id': quote['id']}), pending)
        self.client.cleanup_fails = False
        done = self.request('checkout/cleanup', {'id': quote['id']})
        self.assertEqual((done['status'], done['cleanup']), ('submitted', 'done'))
        self.assertEqual(self.client.removals, [[701, 702], [701, 702]])
        self.assertEqual([item['deleteId'] for item in self.client.cart_memberships[0]['list']], [703])
        self.assertEqual(len(self.client.orders), 1)
        stored = repr(self.sql('SELECT sanitized_request,baseline,result FROM lele.plugin_external_operations WHERE child_id=%s', (self.child_id,)))
        self.assertNotIn(self.client.address_detail, stored)
        self.assertNotIn('test-card', stored)

    def test_lost_submit_is_recoverable_offline_and_protects_a_fresh_confirmation(self):
        self.login()
        quote = self.request('checkout/prepare', self.selection)['quote']
        self.client.submit_unknown = True
        pending = self.request('checkout/submit', {'id': quote['id']})
        self.assertEqual(pending['status'], 'uncertain')
        self.client.offline = True
        self.assertEqual(self.request('checkout/status/' + quote['id']), pending)
        self.assertEqual(self.request('checkout/receipts')['items'], [pending])
        self.client.offline = False
        self.assertEqual(self.request('checkout/prepare', self.selection), {'receipt': pending})
        self.assertEqual(self.client.removals, [])
        self.assertEqual(len(self.client.orders), 1)

    def test_an_uncertain_volume_stays_protected_after_moving_to_another_library(self):
        self.login()
        original = self.selection | {'items': self.selection['items'][:1], 'coupons': self.selection['coupons'][:1]}
        quote = self.request('checkout/prepare', original)['quote']
        self.client.submit_unknown = True
        pending = self.request('checkout/submit', {'id': quote['id']})
        self.client.cart_memberships[0]['list'].pop(0)
        self.client.cart_memberships[1]['list'].append(membership(101, 801))
        shifted = self.selection | {'items': [original['items'][0] | {'libraryCode': LIB_B}], 'coupons': self.selection['coupons'][1:]}
        self.assertEqual(self.request('checkout/prepare', shifted), {'receipt': pending})
        self.assertEqual(len(self.client.orders), 1)

    def test_two_quotes_for_the_same_books_resolve_to_the_original_receipt(self):
        self.login()
        first = self.request('checkout/prepare', self.selection)['quote']
        second = self.request('checkout/prepare', self.selection)['quote']
        self.client.submit_unknown = True
        pending = self.request('checkout/submit', {'id': first['id']})
        self.assertEqual(self.request('checkout/submit', {'id': second['id']}), pending)
        self.assertEqual(len(self.client.orders), 1)

    def test_a_confirmed_order_can_be_cleaned_after_disconnecting_during_submit(self):
        _, session = self.login()
        quote = self.request('checkout/prepare', self.selection)['quote']
        self.client.after_insert = lambda: self.request('auth/disconnect', {'bindingRevision': session['bindingRevision']})
        with self.assertRaises(BridgeError) as caught:
            self.request('checkout/submit', {'id': quote['id']})
        self.assertEqual(caught.exception.code, 'BINDING_CHANGED')
        self.assertEqual(self.client.removals, [])
        self.login()
        pending = self.request('checkout/status/' + quote['id'])
        self.assertEqual((pending['status'], pending['cleanup']), ('submitted', 'pending'))
        self.assertEqual(self.request('checkout/cleanup', {'id': quote['id']})['cleanup'], 'done')
        self.assertEqual(len(self.client.orders), 1)

    def test_disabling_during_submit_allows_only_the_already_admitted_outcome(self):
        self.login()
        quote = self.request('checkout/prepare', self.selection)['quote']

        def disable():
            self.sql("UPDATE lele.child_plugins SET enabled=false,generation=generation+1 WHERE child_id=%s AND plugin_id=%s",
                     (self.child_id, self.plugin_id))

        self.client.after_insert = disable
        with self.assertRaises(BridgeError) as denied:
            self.request('checkout/submit', {'id': quote['id']})
        self.assertEqual(denied.exception.code, 'plugin_disabled')
        self.assertEqual(self.client.removals, [])
        self.sql("UPDATE lele.child_plugins SET enabled=true,generation=generation+1 WHERE child_id=%s AND plugin_id=%s",
                 (self.child_id, self.plugin_id))
        self.context_data = self.context() | {'actorId': self.user_id, 'scopeToken': uuid.uuid4().hex}
        self.assertEqual(self.request('checkout/status/' + quote['id'])['status'], 'submitted')
        self.assertEqual(self.request('checkout/cleanup', {'id': quote['id']})['cleanup'], 'done')
        self.assertEqual(len(self.client.orders), 1)

    def test_a_changed_card_number_under_the_same_reader_id_cannot_open_or_clean_a_receipt(self):
        _, session = self.login()
        quote = self.request('checkout/prepare', self.selection)['quote']
        self.client.submit_unknown = True
        self.request('checkout/submit', {'id': quote['id']})
        self.request('auth/disconnect', {'bindingRevision': session['bindingRevision']})
        self.client.card = 'another-card'
        self.login()
        self.assertEqual(self.request('checkout/receipts')['items'], [])
        for path, body in [('checkout/status/' + quote['id'], None), ('checkout/cleanup', {'id': quote['id']})]:
            with self.subTest(path=path), self.assertRaises(BridgeError) as denied:
                self.request(path, body)
            self.assertEqual(denied.exception.code, 'RESOURCE_FORBIDDEN')
        with self.assertRaises(LibraryError) as denied:
            self.request(f'binding/{session["bindingRevision"]}/member/cart/remove',
                         {'operationId': str(uuid.uuid4()), 'recordId': '101', 'libraryCode': LIB_A, 'volume': '1:1'})
        self.assertEqual(denied.exception.code, 'BINDING_CHANGED')
        self.assertEqual(self.client.removals, [])

    def test_import_preview_and_idempotent_recovery_preserve_the_legacy_receipt(self):
        self.login()
        self.assertFalse(configure_binding(self.service, self.child_id, self.client.binding)['change'])
        identifier = str(uuid.uuid4())
        source = {'readerId': self.client.reader_id, 'readerNo': '501', 'cardNo': 'test-card'}
        with tempfile.TemporaryDirectory(prefix='zhishudali-receipts-') as folder:
            path = Path(folder) / (identifier + '.json')
            path.write_text(json.dumps({'id': identifier, 'owner': legacy_digest(list(source.values())), 'status': 'submitted',
                                        'createdAt': datetime.now(timezone.utc).isoformat(), 'cleanup': 'pending', 'amount': 0, 'count': 1,
                                        'items': [{'deleteId': 701, 'key': json.dumps(['101', LIB_A, '1:1'])}]}))
            path.chmod(0o600)
            preview = import_receipts(self.service, self.child_id, Path(folder), source)
            self.assertEqual(preview, {'toImport': 1, 'alreadyImported': 0, 'conflicts': 0, 'applied': False})
            self.assertEqual(self.request('checkout/receipts')['items'], [])
            self.assertEqual(import_receipts(self.service, self.child_id, Path(folder), source, apply=True)['toImport'], 1)
            self.assertEqual(self.request('checkout/status/' + identifier)['cleanup'], 'pending')
            done = self.request('checkout/cleanup', {'id': identifier})
            self.assertEqual(done['cleanup'], 'done')
            self.assertEqual(import_receipts(self.service, self.child_id, Path(folder), source, apply=True)['alreadyImported'], 1)
            self.assertEqual(self.request('checkout/status/' + identifier), done)
        self.assertEqual(self.client.orders, [])
        self.assertEqual(self.client.removals, [[701]])


class CoverTests(unittest.TestCase):
    def test_public_cover_urls_keep_known_book_paths_and_reject_other_urls(self):
        good = 'https://img3.doubanio.com/mpic/s130001.jpg'
        self.assertEqual(safe_cover(good, COVER_HOSTS), good)
        for invalid in ('http://img3.doubanio.com/mpic/s130001.jpg', 'https://img3.doubanio.com.example/mpic/s130001.jpg',
                        'https://img3.doubanio.com/action', 'https://img3.doubanio.com/spic/..',
                        'https://r1.wh-rfid.com/a.jpg?token=sample', 'https://s.fslib.com.cn/captchaImage',
                        'https://r1.wh-rfid.com/folder/../another.jpg'):
            self.assertEqual(safe_cover(invalid, COVER_HOSTS), '')


if __name__ == '__main__':
    unittest.main()
