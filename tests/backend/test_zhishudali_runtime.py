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
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from psycopg.types.json import Jsonb

from deploy.zhishudali_binding import configure as configure_binding
from deploy.zhishudali_receipts import _digest as legacy_digest, import_receipts
from deploy.plugin_runtime import PluginRuntimeService
from lele_growth.child_service import ApiError
from lele_growth.plugins import library_orders, library_sessions
from lele_growth.plugins.catalog import register_release
from lele_growth.plugins.credential_vault import CredentialVault
from lele_growth.plugins.policy import active_context
from lele_growth.plugins.private_bridge import PluginBridge
from lele_growth.plugins.private_store import purge_expired_library_quotes
from tests.backend.test_plugin_runtime import DatabaseFixture

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'plugins/zhishudali/backend'), str(ROOT / 'packages/plugin-sdk-python/src')]
from lele_plugin_sdk.bridge import BridgeError
from zhishudali import handle
from zhishudali import return_booking
from zhishudali.auth import stamp
from zhishudali.journal import Journal, digest
from zhishudali.member_writes import MemberProgress, _resource_keys
from zhishudali.upstream import LibraryError
from zhishudali.upstream.loans import RENEW_LOANS, RETURN_LOANS, loan_key
from zhishudali.upstream.values import COVER_HOSTS, safe_cover

LIB_A, LIB_B = 'FS001FG001', 'FS001FG053'
def membership(record, membership_id, volume='1:1'):
    return {'recno': record, 'deleteId': membership_id, 'volinfo': volume, 'title': '虚构馆藏', 'author': '测试作者',
            'publish': '测试出版社', 'canLoanCount': 2, 'allCount': 3}


class Library:
    def __init__(self, reader_id):
        self.reader_id = reader_id
        self.binding = {'readerId': reader_id}
        self.card = 'test-card'
        self.after_insert = lambda: None
        self.before_write = None
        self._http = SimpleNamespace(budget=lambda _: nullcontext())
        self.cover_hosts = COVER_HOSTS
        self.orders, self.removals = [], []
        self.reader_status = 'n'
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
                'readerType': 'TEST_TYPE', 'readerStatus': self.reader_status,
                'expiresAt': (datetime.now(timezone.utc) + timedelta(minutes=55)).isoformat(),
                'receiptOwner': legacy_digest([self.reader_id, '501', self.card])}

    def login(self, username, password, code):
        assert username == self.card and password != 'test-password' and code == 'ABCDE'
        return self.identity()

    def session_binding(self):
        data = self.identity()
        return {key: data[key] for key in ('readerId', 'readerNo', 'readerType', 'readerStatus', 'receiptOwner')}

    def reader(self, binding, token):
        if self.offline:
            raise LibraryError('UPSTREAM_NETWORK', '图书馆暂时离线。')
        assert binding == self.session_binding()
        return {'id': self.reader_id, 'readerNo': '501', 'cardNo': self.card, 'status': binding['readerStatus']}

    def _session(self, token):
        assert token == 'fixture.jwt.signed'
        return SimpleNamespace(reader_id=self.reader_id, reader_no='501', card_no=self.card)

    def favorites(self, token, reader_id):
        assert reader_id == self.reader_id
        return []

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

    @staticmethod
    def now():
        return datetime.now(timezone.utc).timestamp()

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

    def call(self, action, payload, *, context=None):
        try:
            return self.bridge.handle(context or self.context_data, action, payload)['data']
        except ApiError as error:
            raise BridgeError(error.kind, error.error) from None

    def request(self, path, body=None):
        if not path.startswith(('auth/', 'binding/')):
            revision = self.call('library.get', {})['bindingRevision']
            path = f'binding/{revision}/{path}'
        return handle(self.call, self.client, path, 'GET' if body is None else 'POST', body or {})

    def login_request(self):
        active = self.request('auth/status')
        revision = {'bindingRevision': active['bindingRevision']}
        challenge = self.request('auth/captcha', revision)
        return revision | {'challengeId': challenge['challengeId'], 'username': self.client.card, 'password': 'test-password', 'code': 'ABCDE'}

    def login(self):
        request = self.login_request()
        return request, self.request('auth/login', request)

    def remove_fixture_binding(self):
        self.sql("DELETE FROM lele.plugin_private_records WHERE child_id=%s AND plugin_id=%s AND collection=%s",
                 (self.child_id, self.plugin_id, library_sessions.BINDING))

    def cart_row(self, item):
        row, = [entry for entry in self.request('member/cart')['items']
                if (entry['book']['recordId'], entry['book']['libCode'], entry['volume'])
                == (item['recordId'], item['libraryCode'], item['volume'])]
        return {**item, 'rowRef': row['rowRef']}

    def sibling_context(self):
        sibling = str(uuid.uuid4())

        def configure(cur):
            cur.execute("INSERT INTO lele.children(id,name,owner_id) VALUES (%s,'另一个测试儿童',%s)", (sibling, self.user_id))
            cur.execute('INSERT INTO lele.memberships(child_id,user_id,membership_version) VALUES(%s,%s,%s)',
                        (sibling, self.user_id, str(uuid.uuid4())))
            cur.execute('INSERT INTO lele.child_plugins(child_id,plugin_id,installed,enabled) VALUES(%s,%s,true,true)',
                        (sibling, self.plugin_id))
            current = active_context(cur, self.plugin_id, sibling)
            library_sessions.configure(cur, current, self.client.binding)
            return current

        return self.service.transaction(configure)

    def reading(self, action, body=None, context=None):
        signed = self.gateway.signer.issue(context or self.context(), actor=self.user_id, ttl=60)
        return handle(partial(self.call, context=signed), self.client, 'reading/' + action, 'POST', body or {})

    def reading_book(self, **changes):
        from tests.backend.test_media_storage import png, data_url
        from lele_growth.object_storage import ObjectStorage
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(self.service.media, 'objects',
            ObjectStorage({'provider': 'test-filesystem', 'root': str(Path(folder).resolve())})))
        return dict(id=uuid.uuid4().hex, revision=0, source='manual', date='2025-12-30', title='一本书',
                    isbn='9787501611935', words=35000, wordSource='manual', cover=data_url(png())) | changes

    def test_reading_requires_all_five_fields_before_upload(self):
        book = self.reading_book()
        with patch.object(self.service.media, 'stage') as stage:
            for field in ('title', 'isbn', 'date', 'words', 'cover'):
                for value in (None, '  ', ''):
                    with self.subTest(field=field, value=value), self.assertRaises(LibraryError):
                        self.reading('save', book | {field: value})
                with self.subTest(missing=field), self.assertRaises(LibraryError):
                    self.reading('save', {k: v for k, v in book.items() if k != field})
            for words in (-1, 0, 3.5, '1万', True, 1000000000):
                with self.subTest(words=words), self.assertRaises(LibraryError):
                    self.reading('save', book | {'words': words})
            stage.assert_not_called()
        self.assertEqual(self.reading('list')['items'], [])

    def test_reading_without_a_card_versions_and_child_scope(self):
        self.remove_fixture_binding()
        book = self.reading_book()
        self.assertEqual(self.reading('list')['items'], [])
        saved = self.reading('save', book)['item']
        self.assertEqual(saved['words'], 35000)
        self.assertEqual(self.reading('save', book)['item'], saved)
        self.assertEqual(self.reading('list', context=self.sibling_context())['items'], [])
        for changes in ({'title': ''}, {'date': '2999-01-01'}, {'date': '2025-02-29'}, {'words': 0},
                        {'words': True}, {'isbn': '9787501611939'}, {'cover': 'http://127.0.0.1/x.jpg'},
                        {'cover': 'https://img.xiaohuasheng.cn/1/Book/test.jpg'},
                        {'pages': 159, 'words': 300000, 'wordSource': 'web'}):
            with self.subTest(changes=changes), self.assertRaises(LibraryError):
                self.reading('save', saved | changes)
        with self.assertRaises(BridgeError) as duplicate:
            self.reading('save', book | {'id': uuid.uuid4().hex})
        self.assertEqual(duplicate.exception.code, 'BOOK_EXISTS')
        updated = self.reading('save', saved | {'words': 59000, 'wordSource': 'manual', 'date': '2024-11-11'})['item']
        self.assertEqual(self.reading('list')['items'], [updated])
        self.assertEqual(updated['revision'], 2)
        with self.assertRaises(BridgeError):
            self.reading('delete', saved)
        self.assertTrue(self.reading('delete', updated)['deleted'])
        self.assertEqual(self.reading('list')['items'], [])
        with self.assertRaises(BridgeError):
            self.reading('save', book)

    def test_reading_cover_can_retry_after_cleanup_without_reviving_deleted_upload(self):
        from lele_growth.media_migration import _cleanup
        from lele_growth.storage import StoreError
        from tests.backend.test_media_storage import data_url, png

        original = self.reading('save', self.reading_book())['item']
        edit = original | {'cover': data_url(png('blue'))}
        objects = self.service.media.objects
        with patch.object(objects, 'put', side_effect=StoreError(503, '短暂故障')), self.assertRaises(BridgeError):
            self.reading('save', edit)
        self.sql("UPDATE lele.media_assets SET created_at=now()-interval '25 hours' WHERE child_id=%s AND state='failed'",
                 (self.child_id,))

        delete = objects.delete

        def while_cleaning(key):
            with self.assertRaisesRegex(BridgeError, '图片正在清理'):
                self.reading('save', edit)
            delete(key)

        with patch.object(objects, 'delete', side_effect=while_cleaning) as cleanup:
            _cleanup(self.service, apply=True)
            cleanup.assert_called_once()

        put = objects.put

        def while_uploading(key, image):
            with self.assertRaisesRegex(BridgeError, '封面正在上传'):
                self.reading('save', edit)
            put(key, image)

        with patch.object(objects, 'put', side_effect=while_uploading) as upload:
            saved = self.reading('save', edit)['item']
            self.assertEqual(self.reading('save', edit)['item'], saved)
            upload.assert_called_once()
        self.assertEqual(saved['revision'], 2)
        self.assertNotEqual(saved['cover'], original['cover'])
        self.assertEqual(self.reading('list')['items'], [saved])
        rows = self.sql('SELECT state, upload_id FROM lele.media_assets WHERE child_id=%s', (self.child_id,))
        self.assertCountEqual([state for state, _ in rows], ['attached', 'attached', 'deleted'])
        self.assertEqual(len({uid for _, uid in rows}), 3)

    def test_reading_concurrent_entry_and_separate_volumes(self):
        cover = self.reading_book()['cover']

        def submit(code):
            try:
                return self.reading('save', dict(id=uuid.uuid4().hex, revision=0, source='isbn', isbn=code,
                    title='图书', volume='上册', date='2025-02-01', cover=cover, words=32000, wordSource='verified'))['item']
            except BridgeError as error:
                return error.code
        with ThreadPoolExecutor(max_workers=2) as pool:
            result = list(pool.map(submit, ['0-8044-2957-x', '9780804429573']))
        self.assertIn('BOOK_EXISTS', result)
        book, = self.reading('list')['items']
        self.assertEqual(book['isbn'], '9780804429573')
        with self.assertRaises(BridgeError) as empty_volume:
            self.reading('save', book | {'id': uuid.uuid4().hex, 'revision': 0, 'cover': cover, 'volume': ''})
        self.assertEqual(empty_volume.exception.code, 'BOOK_VOLUME_REQUIRED')
        self.reading('save', book | {'id': uuid.uuid4().hex, 'revision': 0, 'cover': cover, 'volume': '下册'})
        with self.assertRaises(BridgeError):
            self.reading('save', book | {'volume': ''})
        self.assertEqual(len(self.reading('list')['items']), 2)
        with patch('lele_growth.plugins.library_reading.PAGE', 1):
            page = self.reading('list')
            self.assertEqual(page['next'], 1)
            next_page = {'start': page['next'], 'revision': page['revision']}
            self.assertNotEqual(page['items'], self.reading('list', next_page)['items'])
            self.reading('delete', book)
            with self.assertRaises(BridgeError):
                self.reading('list', next_page)

    def test_reading_legacy_pending_words_require_confirmation_when_edited(self):
        book = self.reading_book(title='宇宙与地球', isbn='9787541065538', pages=159,
                                 words=300000, wordSource='verified')
        saved = self.reading('save', book)['item']
        # Recreate an incomplete record from 1.1.2, without weakening the new save contract.
        self.sql("""UPDATE lele.plugin_private_records SET payload=(payload - 'imageAssetId') || %s
                    WHERE child_id=%s AND collection='reading-books' AND record_id=%s""",
                 (Jsonb(dict(isbn='', words=None, pendingWords=300000, wordSource='web')),
                  self.child_id, saved['id']))
        item, = self.reading('list')['items']
        self.assertIsNone(item['words'])
        self.assertEqual(item['pendingWords'], 300000)
        self.assertEqual(item['cover'], '')
        with self.assertRaises(BridgeError) as similar:
            self.reading('save', book | {'id': uuid.uuid4().hex})
        self.assertEqual(similar.exception.code, 'BOOK_SIMILAR')
        complete = item | {'isbn': book['isbn'], 'cover': book['cover']}
        for changes in ({}, {'words': 300000, 'wordSource': 'verified'},
                        {'words': 300000, 'pendingWords': None}):
            with self.subTest(changes=changes), self.assertRaises(LibraryError):
                self.reading('save', complete | changes)
        confirmed = self.reading('save', complete | {'words': 300000, 'wordSource': 'verified', 'pendingWords': None})
        self.assertEqual(confirmed['item']['words'], 300000)
        self.assertEqual(confirmed['item']['date'], book['date'])

    def reading_member(self):
        from lele_growth.child_service import USER_COLUMNS
        member = str(uuid.uuid4())
        self.sql(f"INSERT INTO lele.users({USER_COLUMNS}) VALUES(%s,%s,'成员','parent','active',false,'unused')",
                 (member, 'member-' + member))
        self.sql('INSERT INTO lele.memberships(child_id,user_id,membership_version) VALUES(%s,%s,%s)',
                 (self.child_id, member, str(uuid.uuid4())))
        return member, self.gateway.signer.issue(self.context(), actor=member)

    def test_reading_bridge_rechecks_child_membership_and_denies_direct_record_writes(self):
        member, context = self.reading_member()
        self.assertEqual(self.call('reading.list', {}, context=context)['items'], [])
        book = self.reading_book()
        for collection in ('reading-books', 'reading-index'):
            with self.assertRaises(BridgeError):
                self.call('private.put', {'collection': collection, 'recordId': book['id'], 'payload': book},
                          context=context)
        self.sql('DELETE FROM lele.memberships WHERE user_id=%s AND child_id=%s', (member, self.child_id))
        with self.assertRaises(BridgeError) as caught:
            handle(partial(self.call, context=context), self.client, 'reading/save', 'POST', book)
        self.assertEqual(caught.exception.code, 'membership_revoked')

    def test_reading_cover_revoked_during_object_write_is_not_attached(self):
        from lele_growth.object_storage import ObjectStorage
        member, context = self.reading_member()
        book = self.reading_book(title='上传中撤权')
        with tempfile.TemporaryDirectory() as folder:
            objects = ObjectStorage({'provider': 'test-filesystem', 'root': str(Path(folder).resolve())})
            put = objects.put

            def revoke_after_put(key, image):
                put(key, image)
                self.sql('DELETE FROM lele.memberships WHERE user_id=%s AND child_id=%s', (member, self.child_id))

            with patch.object(self.service.media, 'objects', objects), patch.object(objects, 'put', side_effect=revoke_after_put):
                with self.assertRaises(BridgeError) as caught:
                    handle(partial(self.call, context=context), self.client, 'reading/save', 'POST', book)
            self.assertEqual(caught.exception.code, 'membership_revoked')
            self.assertEqual(self.reading('list')['items'], [])
            self.assertEqual(self.sql('SELECT state FROM lele.media_assets WHERE child_id=%s', (self.child_id,)),
                             [('failed',)])

    def test_reading_cover_asset_ownership_and_retry(self):
        from tests.backend.test_media_storage import png, data_url
        from lele_growth.object_storage import ObjectStorage
        from lele_growth.storage import StoreError
        raw = png()
        new = self.reading_book(title='封面测试')
        with tempfile.TemporaryDirectory() as folder, patch.object(self.service.media, 'objects',
                ObjectStorage({'provider':'test-filesystem', 'root':str(Path(folder).resolve())})) as objects:
            with patch.object(objects, 'put', side_effect=StoreError(503, '模拟上传中断')), self.assertRaises(BridgeError):
                self.reading('save', new)
            self.assertFalse(self.reading('list')['items'])
            saved = self.reading('save', new)['item']
            self.assertTrue(saved['cover'].startswith(f'/api/children/{self.child_id}/assets/'))
            self.assertEqual(self.reading('save', new)['item'], saved)
            asset = saved['cover'].split('/')[-1]
            key, state = self.sql('SELECT object_key,state FROM lele.media_assets WHERE id=%s', (asset,))[0]
            self.assertIn(f'/children/{self.child_id}/images/', key)
            self.assertEqual(state, 'attached')
            self.assertEqual(self.service.media.read_asset(self.child_id, asset, self.token).content, raw)
            payload, = self.sql("SELECT payload FROM lele.plugin_private_records WHERE child_id=%s AND collection='reading-books'", (self.child_id,))[0]
            self.assertEqual(payload['imageAssetId'], asset)
            self.assertNotIn('cover', payload)
            self.assertNotIn('base64', json.dumps(payload))
            sibling = self.sibling_context()
            with self.assertRaises(ApiError):
                self.service.media.read_asset(sibling['child_id'], asset, self.token)
            with self.assertRaises(BridgeError):
                self.reading('save', new | {'cover': saved['cover']}, sibling)
            updated = self.reading('save', saved | {'date':'2025-01-01'})['item']
            self.assertEqual(updated['cover'],saved['cover'])
            with self.assertRaises(LibraryError):
                self.reading('save', updated | {'cover': ''})
            self.assertEqual(self.reading('list')['items'], [updated])
            with patch('zhishudali.bibliography._fetch', return_value=raw) as fetched:
                ordered = dict(new, source='order', title='借阅单', isbn='9787556236572', id=uuid.uuid4().hex, recordId='120',
                               bindingRevision=self.call('library.get', {})['bindingRevision'],
                               cover='https://img1.doubanio.com/mpic/test.jpg')
                another = self.reading('save', ordered)['item']
                self.assertTrue(another['cover'].startswith('/api/children/'))
                self.assertEqual(fetched.call_args.args[:2], ('img1.doubanio.com', '/mpic/test.jpg'))
                self.assertEqual(len(list(Path(folder).rglob('*.png'))), 1)
            with self.assertRaises(BridgeError):
                self.reading('save', dict(ordered, cover=data_url(raw), bindingRevision=-1, id=uuid.uuid4().hex))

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
        self.request('member/cart/remove', {**self.cart_row(target), 'operationId': fresh})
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
        target = self.cart_row(self.selection['items'][0])
        start = threading.Barrier(2)

        def delete():
            start.wait(timeout=5)
            try:
                self.request(path, {**target, 'operationId': identifier})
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

    def test_direct_login_through_vault_and_business_requests_uses_only_the_issued_token(self):
        from tests.backend.test_zhishudali_upstream import FakeLibrary, LOGIN_PROFILE, envelope, jwt

        library = FakeLibrary()
        client = library.client()
        token = jwt(jti="login-only")
        library.overrides['/reader/login'] = lambda _: envelope({'token': token, 'data': LOGIN_PROFILE})
        revision = {'bindingRevision': self.request('auth/status')['bindingRevision']}
        challenge = handle(self.call, client, 'auth/captcha', 'POST', revision)
        self.assertEqual(set(challenge), {'challengeId', 'image'})
        login = revision | {'username': LOGIN_PROFILE['cardNo'], 'password': 'test-password', 'code': 'ABCDE',
                            'challengeId': challenge['challengeId'], 'rememberLogin': True}
        connected = handle(self.call, client, 'auth/login', 'POST', login)
        self.assertEqual(connected['status'], 'connected')
        self.assertNotIn(token, json.dumps(connected))
        self.assertEqual(self.call('library.get', {})['token'], token)
        self.assertEqual([call.path for call in library.calls], ['/captchaImage', '/reader/login'])
        self.assertNotIn('token', library.calls[-1].headers)
        self.assertEqual(library.calls[-1].body, {'username': login['username'], 'code': 'ABCDE',
                                                'password': library_sessions._password(login['password'])})
        prefix = f"binding/{connected['bindingRevision']}/"
        for path in ('member/loans', 'member/cart', 'member/favorites', 'member/coupons', 'checkout/context'):
            handle(self.call, client, prefix + path, 'GET', {})
        self.assertTrue(all(call.headers.get('token') == token for call in library.calls[2:]))
        self.assertFalse({'/reader/insertOrQuery', '/reader/queryByOpenid', '/reader/getUserInfo'} &
                         {call.path for call in library.calls})

        denied = lambda _: envelope(None, code=401, success=False)
        library.overrides['/reader/queryCart'] = denied
        with self.assertRaises(LibraryError) as caught:
            handle(self.call, client, prefix + 'member/cart', 'GET', {})
        self.assertEqual(caught.exception.code, 'UPSTREAM_ACCESS_DENIED')
        self.assertEqual(self.request('auth/status')['status'], 'connected')
        library.overrides['/message/queryUnRead'] = denied
        with self.assertRaises(LibraryError) as caught:
            handle(self.call, client, prefix + 'member/cart', 'GET', {})
        self.assertEqual(caught.exception.code, 'RECONNECT_REQUIRED')
        self.assertEqual(self.request('auth/status')['status'], 'reconnect_required')
        refreshed = handle(self.call, client, 'auth/captcha', 'POST', {'bindingRevision': connected['bindingRevision']})
        self.assertEqual(refreshed['rememberedUsername'], login['username'])

    def test_remembered_login_saves_only_after_success_and_refills_for_the_owner(self):
        request = self.login_request() | {'rememberLogin': True}
        records = lambda: self.sql('SELECT payload FROM lele.plugin_private_records WHERE child_id=%s AND collection=%s',
                                   (self.child_id, library_sessions.REMEMBERED))
        with patch.object(self.client, 'login', side_effect=LibraryError('LOGIN_CAPTCHA_REJECTED', '验证码不正确。')):
            with self.assertRaises(LibraryError):
                self.request('auth/login', request)
        self.assertEqual(records(), [])
        self.sql('UPDATE lele.plugin_private_records SET expires_at=now() WHERE child_id=%s AND collection=%s',
                 (self.child_id, library_sessions.CHALLENGE))
        request = self.login_request() | {'rememberLogin': True}
        connected = self.request('auth/login', request)
        encoded = library_sessions._password(request['password'])
        stored, = records()
        for value in (request['username'], request['password'], encoded):
            self.assertNotIn(value, json.dumps(stored))
            self.assertNotIn(value, json.dumps(connected))

        self.sql("UPDATE lele.plugin_credentials SET expires_at=now()-interval '1 second' WHERE child_id=%s", (self.child_id,))
        self.assertEqual(self.request('auth/status')['status'], 'reconnect_required')
        captcha = self.request('auth/captcha', {'bindingRevision': connected['bindingRevision']})
        self.assertEqual(captcha['rememberedUsername'], request['username'])
        self.assertNotIn(request['password'], json.dumps(captcha))
        self.assertNotIn(encoded, json.dumps(captcha))
        self.assertNotIn('rememberedUsername', self.call('library.get', {}))
        reveal = {'bindingRevision': connected['bindingRevision'], 'username': request['username']}
        self.assertEqual(self.request('auth/reveal-password', reveal), {'password': request['password']})
        with self.assertRaises(BridgeError) as caught:
            self.request('auth/reveal-password', reveal | {'username': 'different-card'})
        self.assertEqual(caught.exception.code, 'SAVED_LOGIN_UNAVAILABLE')
        with self.assertRaises(BridgeError) as caught:
            self.request('auth/reveal-password', reveal | {'bindingRevision': connected['bindingRevision'] - 1})
        self.assertEqual(caught.exception.code, 'BINDING_CHANGED')
        next_login = request | {'challengeId': captcha['challengeId'], 'bindingRevision': connected['bindingRevision'],
                                'useSavedPassword': True}
        next_login.pop('password')
        with patch.object(self.client, 'login', wraps=self.client.login) as upstream:
            with self.assertRaises(BridgeError) as caught:
                self.request('auth/login', next_login | {'username': 'different-card'})
            self.assertEqual(caught.exception.code, 'SAVED_LOGIN_UNAVAILABLE')
            upstream.assert_not_called()
            connected = self.request('auth/login', next_login)
            self.assertEqual(upstream.call_args.args[1], encoded)

        disconnected = self.request('auth/disconnect', {'bindingRevision': connected['bindingRevision']})
        revision = {'bindingRevision': disconnected['bindingRevision']}
        next_captcha = self.request('auth/captcha', revision)
        self.assertEqual(next_captcha['rememberedUsername'], request['username'])
        self.request('auth/forget-login', revision)
        self.assertEqual(records(), [])
        with self.assertRaises(BridgeError) as caught:
            self.request('auth/reveal-password', reveal | revision)
        self.assertEqual(caught.exception.code, 'SAVED_LOGIN_UNAVAILABLE')
        with self.assertRaises(BridgeError) as caught:
            self.request('auth/login', next_login | revision | {'challengeId': next_captcha['challengeId']})
        self.assertEqual(caught.exception.code, 'SAVED_LOGIN_UNAVAILABLE')

    def test_remembered_login_is_private_and_replaced_only_after_success(self):
        request = self.login_request() | {'rememberLogin': True}
        self.request('auth/login', request)
        request = self.login_request() | {'rememberLogin': True,
                                          'password': 'replacement-fixture-password'}
        replacement = library_sessions._password(request['password'])
        with patch.object(self.client, 'login', wraps=self.client.login) as upstream:
            self.request('auth/login', request)
            self.assertEqual(upstream.call_args.args[1], replacement)
        request = self.login_request() | {'rememberLogin': True,
                                          'useSavedPassword': True}
        request.pop('password')
        with patch.object(self.client, 'login', wraps=self.client.login) as upstream:
            self.request('auth/login', request)
            self.assertEqual(upstream.call_args.args[1], replacement)
        with self.assertRaises(BridgeError) as caught:
            self.call('private.get', {'collection': library_sessions.REMEMBERED, 'recordId': self.user_id})
        self.assertEqual(caught.exception.code, 'plugin_capability_denied')

        sibling = self.sibling_context()
        sibling_context = self.context_data | sibling
        sibling_status = self.call('library.get', {}, context=sibling_context)
        sibling_captcha = self.call('library.challenge', {'bindingRevision': sibling_status['bindingRevision']}, context=sibling_context)
        self.assertNotIn('rememberedUsername', sibling_captcha)
        with self.assertRaises(BridgeError) as caught:
            self.call('library.reveal-password', {'bindingRevision': sibling_status['bindingRevision'],
                                                 'username': request['username']}, context=sibling_context)
        self.assertEqual(caught.exception.code, 'SAVED_LOGIN_UNAVAILABLE')
        self.assertTrue(configure_binding(self.service, self.child_id, {'readerId': '123'}, apply=True)['applied'])
        self.assertEqual(self.sql('SELECT 1 FROM lele.plugin_private_records WHERE child_id=%s AND collection=%s',
                                  (self.child_id, library_sessions.REMEMBERED)), [])

    def test_first_login_connects_without_binding_and_never_exposes_the_private_identity(self):
        self.remove_fixture_binding()
        self.assertFalse(self.request('auth/status')['configured'])
        request, connected = self.login()
        self.assertTrue(connected['configured'])
        self.assertEqual(connected['status'], 'connected')
        self.assertEqual(connected['bindingRevision'], request['bindingRevision'] + 1)
        for field in ('openid', 'wechatUnbound', 'readerId', 'readerNo', 'readerStatus', 'token', 'receiptOwner'):
            self.assertNotIn(field, connected)
        self.assertEqual(self.call('library.get', {})['binding'], self.client.session_binding())
        self.request('auth/disconnect', {'bindingRevision': connected['bindingRevision']})
        _, reconnected = self.login()
        self.assertEqual(reconnected['status'], 'connected')

    def test_login_cannot_override_token_profile_or_binding_with_browser_fields(self):
        request = self.login_request() | {'openid': 'ignored', 'readerStatus': 'n', 'token': 'untrusted'}
        self.client.reader_status = 'restricted'
        with patch.object(self.client, 'login', wraps=self.client.login) as upstream:
            self.request('auth/login', request)
        self.assertEqual(upstream.call_args.kwargs, {})
        self.assertEqual(len(upstream.call_args.args), 3)
        private = self.call('library.get', {})
        self.assertEqual(private['binding'], self.client.session_binding())
        self.assertEqual(private['token'], self.client.identity()['token'])
        self.assertNotIn('openid', json.dumps(private).lower())
        with self.assertRaises(LibraryError) as caught:
            self.request('checkout/context')
        self.assertEqual(caught.exception.code, 'ORDER_READER_BLOCKED')
        self.assertEqual(self.client.orders, [])

    def test_rejected_first_login_preserves_unbound_state_and_consumes_challenge(self):
        self.remove_fixture_binding()
        request = self.login_request()
        with patch.object(self.client, 'login', side_effect=LibraryError('LOGIN_CREDENTIALS_REJECTED', '证号或密码不正确。')):
            with self.assertRaises(LibraryError) as caught:
                self.request('auth/login', request)
        self.assertEqual(caught.exception.code, 'LOGIN_CREDENTIALS_REJECTED')
        self.assertFalse(self.request('auth/status')['configured'])
        with self.assertRaises(BridgeError) as caught:
            self.request('auth/login', request)
        self.assertEqual(caught.exception.code, 'CAPTCHA_EXPIRED')

    def test_upgrade_requires_new_login_and_preserves_only_the_owners_remembered_credentials(self):
        request = self.login_request() | {'rememberLogin': True}
        connected = self.request('auth/login', request)
        prior = self.call('library.get', {})
        legacy = self.client.binding | {'openid': 'fixture-legacy-openid', 'prefillOpenid': 'fixture-legacy-prefill'}
        self.sql('UPDATE lele.plugin_private_records SET payload=%s WHERE child_id=%s AND collection=%s',
                 (Jsonb(legacy), self.child_id, library_sessions.BINDING))
        self.sql("UPDATE lele.plugin_private_records SET payload=jsonb_set(payload, '{binding}', %s) "
                 "WHERE child_id=%s AND collection=%s", (Jsonb(legacy), self.child_id, library_sessions.REMEMBERED))
        self.sql("UPDATE lele.plugin_private_records SET payload=payload-'readerStatus' "
                 "WHERE child_id=%s AND collection=%s", (self.child_id, library_sessions.SESSIONS))
        imported = {'readerId': self.client.reader_id, 'openid': 'legacy-operator-export'}
        for binding in (self.client.binding, imported):
            self.assertFalse(configure_binding(self.service, self.child_id, binding, apply=True)['change'])
        session = self.call('library.get', {})
        self.assertEqual(session['status'], 'reconnect_required')
        self.assertNotIn('token', session)
        with self.assertRaises(LibraryError) as denied:
            self.request('member/cart')
        self.assertEqual(denied.exception.code, 'RECONNECT_REQUIRED')
        revision = {'bindingRevision': connected['bindingRevision']}
        captcha = self.request('auth/captcha', revision)
        self.assertEqual(set(captcha), {'image', 'challengeId', 'rememberedUsername'})
        self.assertEqual(captcha['rememberedUsername'], self.client.card)
        self.request('auth/login', revision | {'username': self.client.card, 'code': 'ABCDE',
                     'challengeId': captcha['challengeId'], 'rememberLogin': True, 'useSavedPassword': True})
        active = self.call('library.get', {})
        self.assertNotEqual(active['credentialId'], prior['credentialId'])
        self.assertEqual(active['receiptOwner'], prior['receiptOwner'])
        self.assertEqual(active['binding'], self.client.session_binding())
        records = self.sql('SELECT payload FROM lele.plugin_private_records WHERE child_id=%s AND collection IN (%s, %s)',
                           (self.child_id, library_sessions.BINDING, library_sessions.REMEMBERED))
        self.assertEqual(len(records), 2)
        self.assertNotIn('openid', json.dumps(records).lower())
        fresh = self.request('auth/captcha', {'bindingRevision': active['bindingRevision']})
        self.assertEqual(fresh['rememberedUsername'], self.client.card)

    def test_login_timeout_consumes_only_the_challenge_and_allows_a_fresh_retry(self):
        self.request('auth/login', self.login_request() | {'rememberLogin': True})
        before = self.call('library.get', {})
        revision = {'bindingRevision': before['bindingRevision']}
        challenge = self.request('auth/captcha', revision)
        request = revision | {'challengeId': challenge['challengeId'], 'username': self.client.card,
                              'rememberLogin': True, 'useSavedPassword': True, 'code': 'FGHIJ'}
        timeout = LibraryError('LOGIN_TIMEOUT', '图书馆登录服务响应超时，请稍后再试。', uncertain=True)
        with patch.object(self.client, 'login', side_effect=timeout) as upstream:
            with self.assertRaises(LibraryError) as caught:
                self.request('auth/login', request)
            self.assertEqual(caught.exception.code, 'LOGIN_TIMEOUT')
            self.assertEqual(self.call('library.get', {}), before)
            with self.assertRaises(BridgeError) as expired:
                self.request('auth/login', request)
            self.assertEqual(expired.exception.code, 'CAPTCHA_EXPIRED')
            upstream.assert_called_once()
        self.sql('UPDATE lele.plugin_private_records SET expires_at=now() WHERE child_id=%s AND collection=%s',
                 (self.child_id, library_sessions.CHALLENGE))
        fresh = self.request('auth/captcha', revision)
        self.assertEqual(fresh['rememberedUsername'], self.client.card)
        self.assertNotEqual(fresh['challengeId'], challenge['challengeId'])
        retry = self.request('auth/login', request | {'challengeId': fresh['challengeId'], 'code': 'ABCDE'})
        self.assertEqual(retry['status'], 'connected')

    def test_rejected_replacement_preserves_current_session(self):
        self.login()
        before = self.call('library.get', {})
        request = self.login_request()
        with patch.object(self.client, 'login', side_effect=LibraryError('LOGIN_SESSION_INVALID', '登录凭据不一致。')):
            with self.assertRaises(LibraryError):
                self.request('auth/login', request)
        self.assertEqual(self.call('library.get', {}), before)

    def test_incomplete_profile_cannot_replace_current_session(self):
        self.login()
        before = self.call('library.get', {})
        request = self.login_request()
        with patch.object(self.client, 'login', return_value=self.client.identity() | {'readerStatus': None}):
            with self.assertRaises(BridgeError) as caught:
                self.request('auth/login', request)
        self.assertEqual(caught.exception.code, 'UPSTREAM_FORMAT')
        self.assertEqual(self.call('library.get', {}), before)

    def test_operator_binding_supersedes_a_first_login_in_progress(self):
        self.remove_fixture_binding()
        request = self.login_request()
        operator_binding = {'readerId': '123'}
        login = self.client.login

        def complete_after_import(*args, **kwargs):
            identity = login(*args, **kwargs)
            self.assertTrue(configure_binding(self.service, self.child_id, operator_binding, apply=True)['applied'])
            return identity

        with patch.object(self.client, 'login', side_effect=complete_after_import):
            with self.assertRaises(BridgeError) as caught:
                self.request('auth/login', request)
        self.assertEqual(caught.exception.code, 'BINDING_CHANGED')
        self.assertFalse(configure_binding(self.service, self.child_id, operator_binding)['change'])
        self.assertTrue(self.request('auth/status')['configured'])
        self.assertEqual(self.request('auth/status')['status'], 'unbound')
        self.assertEqual(self.sql("SELECT state FROM lele.plugin_credentials WHERE child_id=%s", (self.child_id,)), [])

    def test_members_share_connection_while_only_owner_can_replace_it(self):
        request = self.login_request() | {'rememberLogin': True}
        self.request('auth/login', request)
        member = str(uuid.uuid4())
        self.sql("INSERT INTO lele.users(id,login_name,nickname,password_hash,role,status) VALUES(%s,%s,'成员','unused','parent','active')",
                 (member, 'member-' + member))
        self.sql('INSERT INTO lele.memberships(child_id,user_id,membership_version) VALUES(%s,%s,%s)',
                 (self.child_id, member, str(uuid.uuid4())))
        self.context_data['actorId'] = member
        active = self.request('auth/status')
        self.assertEqual(active['status'], 'connected')
        self.assertFalse(active['canManageConnection'])
        self.assertNotIn('openid', json.dumps(active).lower())
        self.assertNotIn('rememberedUsername', active)
        for path in ('auth/captcha', 'auth/forget-login', 'auth/login', 'auth/reveal-password'):
            with self.assertRaises(BridgeError) as caught:
                self.request(path, request | {'bindingRevision': active['bindingRevision']})
            self.assertEqual(caught.exception.code, 'OWNER_REQUIRED')
        self.sql('DELETE FROM lele.memberships WHERE child_id=%s AND user_id=%s', (self.child_id, member))
        with self.assertRaises(BridgeError):
            self.request('auth/status')

    def test_reads_use_the_current_token_until_it_expires(self):
        self.login()
        self.sql("UPDATE lele.plugin_credentials SET expires_at=now()+interval '5 minutes' WHERE child_id=%s", (self.child_id,))
        before = self.call('library.get', {})
        self.assertEqual(len(self.request('checkout/context')['cart']), 3)
        self.assertEqual(self.call('library.get', {}), before)
        self.assertEqual(self.call('library.refresh.begin', stamp(before)), {'acquired': False})
        self.sql("UPDATE lele.plugin_credentials SET expires_at=now()-interval '1 second' WHERE child_id=%s", (self.child_id,))
        with self.assertRaises(LibraryError) as caught:
            self.request('member/cart')
        self.assertEqual(caught.exception.code, 'RECONNECT_REQUIRED')
        self.assertEqual(self.request('auth/status')['status'], 'reconnect_required')

    def test_upstream_token_expiry_prompts_login_without_retrying_the_request(self):
        self.login()
        with patch.object(self.client, 'cart', side_effect=LibraryError('AUTH_EXPIRED', '模拟馆方会话失效。')) as cart:
            with self.assertRaises(LibraryError) as caught:
                self.request('member/cart')
            cart.assert_called_once()
        self.assertEqual(caught.exception.code, 'RECONNECT_REQUIRED')
        self.assertEqual(self.request('auth/status')['status'], 'reconnect_required')

    def test_new_release_does_not_schedule_the_old_renewal_job(self):
        self.login()
        self.assertEqual(self.data['tasks'], [])
        context = self.context_data
        identifier = str(uuid.uuid4())
        self.sql('''INSERT INTO lele.plugin_jobs(id,plugin_id,child_id,task_id,occurrence_key,due_at,status,
lease_until,attempt,generation,config_revision,release_epoch,release_id)
VALUES(%s,%s,%s,'renew-session',%s,now(),'running',now()+interval '1 minute',1,%s,%s,%s,%s)''',
                 (identifier, self.plugin_id, self.child_id, identifier, context['generation'], context['configRevision'],
                  context['releaseEpoch'], context['releaseId']))
        job = context | {'actorId': None, 'jobId': identifier, 'jobAttempt': 1}
        with self.assertRaises(ApiError):
            self.bridge.handle(job, 'library.get', {})

    def test_a_late_expiry_does_not_revoke_a_new_login(self):
        self.login()
        original = self.call('library.get', {})

        def switch_while_reading(*_):
            self.client = Library('9101')
            self.login()
            raise LibraryError('AUTH_EXPIRED', '模拟旧会话的延迟响应。')

        with patch.object(self.client, 'cart', side_effect=switch_while_reading):
            with self.assertRaises(BridgeError) as caught:
                self.request('member/cart')
        self.assertEqual(caught.exception.code, 'BINDING_CHANGED')
        current = self.call('library.get', {})
        self.assertEqual(current['status'], 'connected')
        self.assertEqual(current['binding'], self.client.session_binding())
        self.assertNotEqual(current['receiptOwner'], original['receiptOwner'])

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

    def test_member_readback_releases_only_its_original_cart_membership(self):
        self.login()
        a, b = self.selection['items']
        quotes = [self.request('checkout/prepare', self.selection | {'items': [item], 'coupons': [coupon]})['quote']['id']
                  for item, coupon in zip((a, b), self.selection['coupons'])]
        operation_id = str(uuid.uuid4())
        shown = self.cart_row(a)
        original_cart = self.client.cart

        def fail_read_after_removal(token, reader_id):
            if self.client.removals:
                raise LibraryError('UPSTREAM_NETWORK', '模拟借书车回读失败。')
            return original_cart(token, reader_id)

        with patch.object(self.client, 'cart', side_effect=fail_read_after_removal):
            with self.assertRaises(LibraryError) as lost:
                self.request('member/cart/remove', shown | {'operationId': operation_id})
        self.assertEqual(lost.exception.code, 'ACTION_UNCONFIRMED')
        self.client.cart_memberships[0]['list'].append(membership(101, 901))
        # A new tab with empty sessionStorage still obeys the durable per-target fence.
        discover = 'member/operations/conflicts'
        self.assertEqual(self.request(discover, {'cart': [b]})['items'], [])
        with patch.dict(self.context_data, self.sibling_context()):
            self.login()
            self.assertEqual(self.request(discover, {'cart': [a]})['items'], [])
            with self.assertRaises(BridgeError) as forbidden:
                self.request('member/operations/' + operation_id)
            self.assertEqual(forbidden.exception.code, 'RESOURCE_FORBIDDEN')
        found = self.request(discover, {'cart': [a], 'addresses': [{'id': '11'}]})['items']
        self.assertEqual([row['operationId'] for row in found], [operation_id])
        self.assertEqual([{key: item[key] for key in a} for item in found[0]['pendingTargets']], [a])
        with self.assertRaises(LibraryError) as blocked:
            self.request('checkout/submit', {'id': quotes[0]})
        self.assertEqual(blocked.exception.code, 'MEMBER_TARGET_PENDING')
        self.assertTrue(self.request('member/favorites/remove', {'recordId': a['recordId'], 'operationId': str(uuid.uuid4())})['ok'])
        self.assertEqual(self.request('checkout/submit', {'id': quotes[1]})['status'], 'submitted')
        self.assertEqual(self.request('member/operations/' + operation_id)['state'], 'succeeded')
        self.assertEqual(self.request('member/operations/' + operation_id)['state'], 'succeeded')
        self.assertEqual(self.request(discover, {'cart': [a]})['items'], [])
        self.assertEqual([row['deleteId'] for row in self.client.cart_memberships[0]['list']], [703, 901])
        self.assertEqual(self.client.removals, [[701], [702]])

    def test_member_lookup_waits_for_the_original_execution_lease_to_end(self):
        self.login()
        identifier = str(uuid.uuid4())
        first, second = [self.cart_row(item) for item in self.selection['items']]
        update = Journal.update

        def lose_finish(journal, operation, action, **fields):
            if action == 'operation.finish':
                raise OSError('simulate a lost journal finish')
            return update(journal, operation, action, **fields)

        with patch.object(Journal, 'update', lose_finish), self.assertRaises(LibraryError):
            self.request('member/cart/remove', first | {'operationId': identifier})
        self.context_data['scopeToken'] = uuid.uuid4().hex
        path = 'member/operations/' + identifier
        self.assertEqual(self.request(path)['state'], 'dispatching')
        with self.assertRaises(BridgeError) as busy:
            self.request('member/cart/remove', second | {'operationId': str(uuid.uuid4())})
        self.assertEqual(busy.exception.code, 'OPERATION_IN_PROGRESS')
        self.sql("UPDATE lele.plugin_external_leases SET lease_until=now()-interval '1 second' WHERE operation_id=%s", (identifier,))
        self.assertEqual(self.request(path)['state'], 'succeeded')
        self.assertEqual(self.client.removals, [[701]])

    def test_late_delete_from_an_old_tab_cannot_remove_the_readded_row(self):
        self.login()
        item = self.selection['items'][0]
        old_row = self.cart_row(item)
        self.request('member/cart/remove', old_row | {'operationId': str(uuid.uuid4())})
        self.client.cart_memberships[0]['list'].append(membership(101, 901))
        for stale in (old_row, item):
            with self.assertRaises(LibraryError) as changed:
                self.request('member/cart/remove', stale | {'operationId': str(uuid.uuid4())})
            self.assertEqual(changed.exception.code, 'CART_ROW_CHANGED')
        fresh_row = self.cart_row(item)
        self.assertNotEqual(old_row['rowRef'], fresh_row['rowRef'])
        self.assertEqual(self.client.removals, [[701]])
        self.request('member/cart/remove', fresh_row | {'operationId': str(uuid.uuid4())})
        self.assertEqual(self.client.removals, [[701], [901]])

    def test_coupon_claim_reconciles_a_lost_response_without_sending_again(self):
        self.login()
        rows = self.client.coupons_mine('', '501')
        available = [rows[0] | {'recno': 31, 'total': 20, 'available': 3, 'limitnum': 3}]
        identifier = str(uuid.uuid4())
        selection = {'id': '31', 'operationId': identifier}
        writes = []

        def lose_claim_response(token, coupon_id):
            self.client._session(token)
            self.client.before_write()
            writes.append(coupon_id)
            raise LibraryError('ACTION_UNCONFIRMED', '模拟领券响应丢失。', uncertain=True)

        with patch.object(self.client, 'available_coupons', return_value=available, create=True), \
                patch.object(self.client, 'claim_coupon', side_effect=lose_claim_response, create=True):
            with self.assertRaises(LibraryError) as missing:
                self.request('member/coupons/claim', selection | {'id': '32', 'operationId': str(uuid.uuid4())})
            self.assertEqual(missing.exception.code, 'COUPON_UNAVAILABLE')
            self.assertEqual(writes, [])

            with self.assertRaises(LibraryError) as lost:
                self.request('member/coupons/claim', selection)
            self.assertEqual((lost.exception.code, lost.exception.operation_id), ('ACTION_UNCONFIRMED', identifier))
            path = f'member/operations/{identifier}'
            self.assertEqual(self.request(path)['state'], 'uncertain')
            conflicts = self.request('member/operations/conflicts', {'coupons': [{'id': '31'}, {'id': '32'}]})['items']
            self.assertEqual([(item['operationId'], item['pendingTargets']) for item in conflicts],
                             [(identifier, [{'id': '31'}])])
            with self.assertRaises(BridgeError) as blocked:
                self.request('member/coupons/claim', selection | {'operationId': str(uuid.uuid4())})
            self.assertEqual(blocked.exception.code, 'MEMBER_TARGET_PENDING')
            self.assertEqual(writes, ['31'])

            after = [rows[0] | {'total': 3, 'surplus': 2}, *rows[1:]]
            with patch.object(self.client, 'coupons_mine', return_value=after):
                self.assertEqual(self.request(path)['state'], 'succeeded')
                self.assertEqual(self.request('member/coupons/claim', selection), {'ok': True})
                with self.assertRaises(LibraryError) as limit:
                    self.request('member/coupons/claim', selection | {'operationId': str(uuid.uuid4())})
                self.assertEqual(limit.exception.code, 'COUPON_UNAVAILABLE')
            self.assertEqual(writes, ['31'])

        closed = self.request('member/operations/close-if-unstarted', {
            'operationId': str(uuid.uuid4()), 'path': 'member/coupons/claim',
        })
        self.assertEqual(closed['state'], 'cancelled')

    def test_loan_renewal_fences_only_the_copy_with_an_uncertain_submission(self):
        self.login()
        rows = [dict(barcode=f'FS100{num}', readerRecno='501', loandate=20261201, retudate=20261231,
                     renewnum=0, status='c', title='测试借阅书') for num in (1, 2)]
        path = 'member/loans/renew'
        writes = []

        def renew(token, barcode):
            self.client._session(token)
            self.client.before_write()
            writes.append(barcode)
            if barcode == rows[0]['barcode']:
                raise LibraryError('ACTION_UNCONFIRMED', '模拟续借响应丢失。', uncertain=True)

        with patch.object(self.client, 'loan_page', create=True, side_effect=lambda *_: {'list': rows, 'total': len(rows)}), \
                patch.object(self.client, 'renew_loan', create=True, side_effect=renew):
            first, second = map(loan_key, self.request('member/loans')['items'])
            identifier = str(uuid.uuid4())
            body = {'operationId': identifier, 'items': [first, second]}
            result = self.request(path, body)
            self.assertEqual([item['state'] for item in result['items']], ['uncertain', 'not_submitted'])
            lookup = {'loans': [{'barcode': first['barcode']}]}
            self.assertEqual(self.request('member/operations/conflicts', lookup)['items'][0]['operationId'], identifier)
            with self.assertRaises(BridgeError) as blocked:
                self.request(path, {'operationId': str(uuid.uuid4()), 'items': [first]})
            self.assertEqual(blocked.exception.code, 'MEMBER_TARGET_PENDING')
            self.assertEqual(self.request(path, {'operationId': str(uuid.uuid4()), 'items': [second]})['items'][0]['state'], 'succeeded')
            rows[0].update(renewnum=1, retudate=20270131)
            status = self.request(f'member/operations/{identifier}')
            self.assertFalse(status['uncertain'])
            self.assertEqual(status['pendingTargets'], [])
            self.assertEqual(self.request('member/operations/conflicts', lookup)['items'], [])
            self.assertEqual([item['state'] for item in self.request(path, body)['items']], ['succeeded', 'not_submitted'])
            self.assertEqual(writes, [first['barcode'], second['barcode']])

    def test_loan_fence_storage_and_lookup_across_worker_versions_at_batch_limits(self):
        self.login()
        journal = Journal(self.call, self.call('library.get', {}), float('inf'))

        def begin(path, items):
            identifier = str(uuid.uuid4())
            return journal.begin(identifier, 'library-member', {'path': path, 'digest': digest([identifier, items])},
                                 _resource_keys(path, items), baseline={'targets': items})['operation']

        for path, count in ((RENEW_LOANS, 40), (RETURN_LOANS, 20)):
            with self.subTest(path=path):
                items = [dict(barcode=f'B{count}-{n}', loanDate='2030-01-01', dueDate='2030-02-01', renewCount=0)
                         for n in range(count)]
                operation = begin(path, items)
                progress = MemberProgress(journal, operation, items)
                if path == RENEW_LOANS:
                    progress.result['renewals'][0] = {'state': 'succeeded'}
                    progress.result['renewals'][1] = {'state': 'uncertain'}
                progress.guard()
                progress.finish('uncertain')
                pending = items[1:2] if path == RENEW_LOANS else items
                copies = ['loan-copy:' + digest(item['barcode']) for item in items]
                stored, = self.sql("""SELECT resource_keys,result->'pendingResourceKeys'
FROM lele.plugin_external_operations WHERE operation_id=%s""", (operation['operationId'],))
                self.assertEqual(len(stored[0]), 40)
                self.assertTrue(set(copies).issubset(stored[0]))
                self.assertEqual(stored[1], copies[1:2] if path == RENEW_LOANS else stored[0])

                # Exactly the operation.list envelope emitted by the 1.0.83 worker.
                def old_lookup(keys):
                    return self.call('operation.list', {'kind': 'library-member', 'resourceKeysByGroup': {'loans': keys}})['operations']

                self.assertEqual([r['operationId'] for r in old_lookup(copies)], [operation['operationId']])
                if path == RENEW_LOANS:
                    self.assertEqual(old_lookup([copies[0], *copies[2:]]), [])
                lookup = [{'barcode': item['barcode'], 'loanDate': item['loanDate']} for item in items]
                results = self.request('member/operations/conflicts', {'loans': lookup})['items']
                self.assertEqual([r['pendingTargets'] for r in results], [pending])
                other_cycle = [item | {'loanDate': '2030-03-01'} for item in items]
                self.assertEqual(self.request('member/operations/conflicts', {
                    'loans': [item | {'loanDate': '2030-03-01'} for item in lookup]})['items'], [])
                with self.assertRaises(BridgeError) as blocked:
                    begin(RENEW_LOANS, pending[:1])
                self.assertEqual(blocked.exception.code, 'MEMBER_TARGET_PENDING')
                admitted = begin(path, other_cycle)
                journal.update(admitted, 'operation.finish', state='cancelled', result={})
                if path == RENEW_LOANS:
                    admitted = begin(RENEW_LOANS, [items[0], *items[2:]])
                    journal.update(admitted, 'operation.finish', state='cancelled', result={})

    def test_return_admission_blocks_parallel_replays_and_later_resubmission_of_the_same_loan(self):
        self.login()
        journal = Journal(self.call, self.call('library.get', {}), float('inf'))
        loan = {'barcode': 'FS-TEST-COPY', 'loanDate': '2030-01-01', 'dueDate': '2030-02-01', 'renewCount': 0}
        renewed = loan | {'dueDate': '2030-03-01', 'renewCount': 1}

        def begin(path, target, identifier=None):
            identifier = identifier or str(uuid.uuid4())
            return journal.begin(identifier, 'library-member', {'path': path, 'digest': digest([identifier, target])},
                                 _resource_keys(path, [target]), baseline={'targets': [target]})

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(begin, RETURN_LOANS, loan) for _ in range(2)]
            admitted = [future.result()['operation'] for future in futures if future.exception() is None]
            rejected = [future.exception().code for future in futures if future.exception() is not None]
        operation, = admitted
        self.assertEqual(rejected, ['OPERATION_IN_PROGRESS'])
        self.assertFalse(begin(RETURN_LOANS, loan, operation['operationId'])['mayExecute'])
        journal.guard(operation)
        journal.update(operation, 'operation.finish', stage='complete', state='succeeded', result={'pendingResourceKeys': []})
        with self.assertRaises(BridgeError) as duplicate:
            begin(RETURN_LOANS, renewed)
        self.assertEqual(duplicate.exception.code, 'RETURN_ALREADY_BOOKED')

        future_loan = renewed | {'loanDate': '2030-04-01', 'dueDate': '2030-05-01', 'renewCount': 0}
        new_operation = begin(RETURN_LOANS, future_loan)['operation']
        journal.guard(new_operation)
        journal.update(new_operation, 'operation.finish', stage='complete', state='uncertain',
                       result={'pendingResourceKeys': _resource_keys(RETURN_LOANS, [future_loan])})
        for path in (RETURN_LOANS, RENEW_LOANS):
            with self.subTest(path=path), self.assertRaises(BridgeError) as pending:
                begin(path, future_loan)
            self.assertEqual(pending.exception.code, 'MEMBER_TARGET_PENDING')
        lookup = self.request('member/operations/conflicts', {'loans': [{'barcode': loan['barcode']}]})
        self.assertEqual(lookup['items'][0]['operationId'], new_operation['operationId'])
        later = future_loan | {'loanDate': '2030-06-01'}
        for cycle_only in (False, True):
            if cycle_only:
                # Also accept receipts written by the initial 1.13 implementation.
                cycle = digest([loan['barcode'], future_loan['loanDate']])
                old_keys = ['loan-cycle:' + cycle, 'return-copy:' + cycle]
                self.sql("""UPDATE lele.plugin_external_operations SET resource_keys=%s,
result=jsonb_set(result,'{pendingResourceKeys}',%s) WHERE operation_id=%s""",
                         (Jsonb(old_keys), Jsonb(old_keys), new_operation['operationId']))
            for target, expected in ((future_loan, 1), (later, 0)):
                lookup = {'loans': [{k: target[k] for k in ('barcode', 'loanDate')}]}
                self.assertEqual(len(self.request('member/operations/conflicts', lookup)['items']), expected)
            with self.assertRaises(BridgeError) as pending:
                begin(RETURN_LOANS, future_loan)
            self.assertEqual(pending.exception.code, 'MEMBER_TARGET_PENDING')
            for path in (RETURN_LOANS, RENEW_LOANS):
                admitted = begin(path, later)['operation']
                journal.update(admitted, 'operation.finish', state='cancelled', result={})

    def test_cancelled_return_is_linked_to_one_receipt_and_admits_one_replacement(self):
        self.login()
        journal = Journal(self.call, self.call('library.get', {}), float('inf'))
        view = SimpleNamespace(client=self.client, readerNo='501', token=journal.session['token'])
        targets = [dict(barcode=code, loanDate='2020-01-01', dueDate='2030-01-01', renewCount=0) for code in ('FS-1', 'FS-2')]
        delivery = {'libraryCode': LIB_A, 'couponId': '31'}

        def begin(items, identifier=None):
            identifier = identifier or str(uuid.uuid4())
            canonical = {'path': RETURN_LOANS, 'digest': digest([identifier, items])}
            return return_booking.begin(view, journal, identifier, canonical, _resource_keys(RETURN_LOANS, items),
                                        {'targets': items}, delivery)

        first = begin(targets)['operation']
        journal.guard(first)
        journal.update(first, 'operation.finish', stage='complete', state='succeeded', result={'pendingResourceKeys': []})
        stamp = datetime.fromisoformat(first['createdAt']).astimezone(timezone(timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S')

        def order(id_, status):
            return {'recno': id_, 'rdrrecno': '501', 'type': '2', 'status': status, 'libid': LIB_A, 'couponrecno': 31,
                    'createtime': stamp, 'list': [{'orderrecno': id_, 'orderdetailsrecno': n + 1, 'bibrecno': 100 + n,
                                                   'barcode': item['barcode']} for n, item in enumerate(targets)]}

        history = []
        def read_history(*_):
            return {'pageNum': 1, 'pageSize': 10, 'pages': 1, 'total': len(history), 'hasNextPage': False, 'list': history}

        self.client.order_history = read_history
        subset = targets[:1]
        history[:] = [order(77, '2')]
        # With no pre-dispatch snapshot, this second also contains time before the receipt existed.
        with self.assertRaises(LibraryError):
            begin(subset)
        self.sql("UPDATE lele.plugin_external_operations SET created_at=created_at-interval '1 second' WHERE operation_id=%s",
                 (first['operationId'],))
        first_second = datetime.fromisoformat(stamp) - timedelta(seconds=1)
        boundary = order(78, '2') | {'createtime': first_second.strftime('%Y-%m-%d %H:%M:%S')}
        for rows in ([], [order(77, '2'), boundary], [order(77, '2'), order(78, '2')], [order(77, '2') | {'couponrecno': 99}],
                     [order(77, '2') | {'rdrrecno': '999'}], [order(77, '2') | {'list': order(77, '2')['list'][:1]}]):
            history[:] = rows
            with self.assertRaises(LibraryError) as ambiguous:
                begin(subset)
            self.assertEqual(ambiguous.exception.code, 'RETURN_ALREADY_BOOKED')
            self.assertNotIn('officialReturnOrder', journal.get(first['operationId'])['baseline'])
        history[:] = [order(77, '8')]
        with self.assertRaises(LibraryError) as active:
            begin(subset)
        self.assertEqual(active.exception.code, 'RETURN_ALREADY_BOOKED')
        self.assertEqual(journal.get(first['operationId'])['baseline']['officialReturnOrder'], {'id': '77', 'status': '8'})
        history[0]['status'] = '2'
        with patch.object(self.client, 'order_history', side_effect=TimeoutError), self.assertRaises(LibraryError):
            begin(subset)
        self.assertEqual(journal.get(first['operationId'])['baseline']['officialReturnOrder']['status'], '8')

        barrier = threading.Barrier(2)
        def concurrent_read(*args):
            barrier.wait(timeout=10)
            return read_history(*args)

        with patch.object(self.client, 'order_history', side_effect=concurrent_read), ThreadPoolExecutor(max_workers=2) as pool:
            attempts = [pool.submit(begin, subset) for _ in range(2)]
            admitted, = [f.result()['operation'] for f in attempts if f.exception() is None]
            self.assertEqual([f.exception().code for f in attempts if f.exception()], ['OPERATION_IN_PROGRESS'])
        self.assertEqual(admitted['baseline']['cancelledReturnIds'], ['77'])
        original = journal.get(first['operationId'])
        self.assertEqual((original['state'], original['result'], original['baseline']['officialReturnOrder']),
                         ('succeeded', {'pendingResourceKeys': []}, {'id': '77', 'status': '2'}))
        self.assertFalse(begin(targets, first['operationId'])['mayExecute'])
        verified = return_booking.matching_orders(view, subset, '2020-01-01 00:00:00')
        admitted.update(journal.update(admitted, 'operation.mark-dispatch', stage='dispatch', returnOrders=verified))
        journal.guard(admitted)
        journal.update(admitted, 'operation.finish', stage='complete', state='succeeded', result={'pendingResourceKeys': []})
        with self.assertRaises(LibraryError):
            begin(subset)  # The old cancelled order cannot release the replacement.
        remaining = begin(targets[1:])
        self.assertTrue(remaining['mayExecute'])
        self.assertEqual(remaining['operation']['baseline']['cancelledReturnIds'], ['77'])

    def test_cancel_then_rebook_through_the_return_checkout(self):
        self.login()
        local_tz = timezone(timedelta(hours=8))
        now = datetime.now(local_tz)
        day = (now + timedelta(days=1)).date().isoformat()
        barcode = 'RETURN-CHECKOUT'
        loan = {'barcode': barcode, 'readerRecno': 501, 'bibrecno': 101, 'title': '测试借阅', 'volInfo': '1:1',
                'loandate': int((now - timedelta(days=3)).strftime('%Y%m%d')), 'retudate': int(now.strftime('%Y%m%d')),
                'renewnum': 0, 'status': 'c'}
        self.client.loan_page = lambda *_: {'list': [loan], 'total': 1}
        self.client.libraries = lambda _: [{'status': '1', 'libid': LIB_A, 'libname': '测试书库', 'pickcontacts': '管理员',
                                            'pickcontactsphone': '075700000000', 'pickaddress': '测试馆址'}]
        coupons = self.client.coupons_mine('fixture', '501')
        self.client.coupons_mine = lambda *_, library_code: [row for row in coupons if row['libid'] == library_code]
        self.client.pickup_options = lambda _, delivery: {
            'sendContact': {'name': delivery['sender'], 'phone': delivery['sendPhone'], 'fullAddress': delivery['sendAddress']},
            'receiverContact': {'name': '管理员', 'phone': '075700000000', 'fullAddress': '测试馆址'},
            'pickupSliceTimes': [{'dateKey': day, 'pickupSliceTimes': [{'startTime': '09:00:00', 'endTime': '10:00:00'}]}],
        }
        orders = []
        self.client.order_history = lambda *_: {'pageNum': 1, 'pageSize': 10, 'pages': 1, 'total': len(orders),
                                                'hasNextPage': False, 'list': orders}
        def inserted():
            id_ = len(orders) + 1
            orders.insert(0, {'recno': id_, 'type': '2', 'status': '8', 'libid': LIB_A, 'rdrrecno': 501, 'couponrecno': 31,
                              'createtime': datetime.now(local_tz).strftime('%Y-%m-%d %H:%M:%S'),
                              'list': [{'orderrecno': id_, 'orderdetailsrecno': 1, 'bibrecno': 101, 'barcode': barcode}]})
        self.client.after_insert = inserted
        items = [loan_key(self.request('member/loans')['items'][0])]
        self.request('returns/context', {'items': items})
        delivery = {'addressId': '11', 'libraryCode': LIB_A}
        quote = self.request('returns/options', delivery)
        body = {**delivery, 'items': items, 'couponId': '31', 'deliveryRevision': quote['deliveryRevision'],
                'pickupStartTime': day + ' 09:00:00', 'pickupEndTime': day + ' 10:00:00'}
        def submit():
            return self.request(RETURN_LOANS, {**body, 'operationId': str(uuid.uuid4())})
        self.assertEqual(submit(), {'ok': True})
        with self.assertRaises(LibraryError) as pending:
            submit()
        self.assertEqual(pending.exception.code, 'RETURN_ALREADY_BOOKED')
        orders[0]['status'] = '2'
        history = self.client.order_history
        reads = 0
        def late_duplicate(*args):
            nonlocal reads
            reads += 1
            snapshot = history(*args)
            if reads == 2:
                duplicate = orders[0] | {'recno': 99, 'list': [orders[0]['list'][0] | {'orderrecno': 99}]}
                return snapshot | {'total': 2, 'list': [*orders, duplicate]}
            return snapshot
        with patch.object(self.client, 'order_history', side_effect=late_duplicate), self.assertRaises(LibraryError) as ambiguous:
            submit()
        self.assertEqual(ambiguous.exception.code, 'RETURN_ALREADY_BOOKED')
        self.assertEqual(len(self.client.orders), 1)
        self.assertEqual(submit(), {'ok': True})
        with self.assertRaises(LibraryError):
            submit()
        self.assertEqual(len(self.client.orders), 2)

    def test_final_member_dispatch_check_refuses_without_locking_the_unsent_item(self):
        self.login()
        item = self.cart_row(self.selection['items'][0])
        identifier = str(uuid.uuid4())
        guard = Journal.guard

        def expire_before_check(journal, operation):
            self.sql("UPDATE lele.plugin_external_leases SET lease_until=now() WHERE operation_id=%s", (identifier,))
            return guard(journal, operation)

        with patch.object(Journal, 'guard', expire_before_check), self.assertRaises(LibraryError) as stopped:
            self.request('member/cart/remove', item | {'operationId': identifier})
        self.assertEqual(stopped.exception.code, 'OPERATION_STOPPED')
        self.assertEqual(self.client.removals, [])
        self.assertEqual(self.request('member/operations/' + identifier)['state'], 'failed')
        self.assertEqual(self.request('member/operations/conflicts', {'cart': [self.selection['items'][0]]})['items'], [])
        self.request('member/cart/remove', item | {'operationId': str(uuid.uuid4())})
        self.assertEqual(self.client.removals, [[701]])

    def test_legacy_partial_batch_blocks_only_its_one_unconfirmed_volume(self):
        self.login()
        journal = Journal(self.call, self.call('library.get', {}), float('inf'))
        first, pending = self.selection['items']
        untouched = dict(first, recordId='103')
        identifier = str(uuid.uuid4())
        op = journal.begin(identifier, 'library-member', {'path': 'member/cart/add', 'digest': digest(identifier)},
                           ['member:' + digest(identifier)])['operation']
        journal.guard(op)
        outcome = {'added': [first], 'alreadyPresent': [], 'notSubmitted': [untouched], 'conflicts': [],
                   'failed': {'action': pending, 'uncertain': True, 'message': '回包丢失'}}
        journal.update(op, 'operation.finish', stage='complete', state='partially_succeeded', result=outcome)
        discover = 'member/operations/conflicts'
        self.assertEqual(self.request(discover, {'cart': [first, untouched]})['items'], [])
        found = self.request(discover, {'cart': [pending]})['items']
        self.assertEqual([(row['operationId'], row['pendingTargets']) for row in found], [(identifier, [pending])])
        for index, (item, coupon) in enumerate(zip((first, pending), self.selection['coupons'])):
            quote = self.request('checkout/prepare', self.selection | {'items': [item], 'coupons': [coupon]})['quote']
            if index == 0:
                self.assertEqual(self.request('checkout/submit', {'id': quote['id']})['status'], 'submitted')
            else:
                with self.assertRaises(LibraryError) as blocked:
                    self.request('checkout/submit', {'id': quote['id']})
                self.assertEqual(blocked.exception.code, 'MEMBER_TARGET_PENDING')
        self.assertEqual(len(self.client.orders), 1)

    def test_forty_long_volume_labels_fit_the_receipt_byte_budget(self):
        self.login()
        journal = Journal(self.call, self.call('library.get', {}), float('inf'))
        targets = [{'recordId': f'{i:012}', 'libraryCode': 'L' * 40, 'volume': '📘' * 156 + f'{i:04}'} for i in range(40)]
        keys = ['volume:' + digest([item['recordId'], item['volume']]) for item in targets]
        baseline = {'targets': targets}
        canonical = {'path': 'member/cart/add', 'digest': digest(targets)}
        with self.assertRaises(BridgeError) as oversized:
            journal.begin(str(uuid.uuid4()), 'library-member', canonical, keys, baseline={'data': '甲' * 12000})
        self.assertEqual(oversized.exception.code, 'VALIDATION_ERROR')
        result = journal.begin(str(uuid.uuid4()), 'library-member', canonical, keys, baseline=baseline)
        self.assertTrue(result['mayExecute'])
        self.assertEqual(result['operation']['baseline']['targets'], targets)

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
        self.assertEqual(self.request('checkout/submit', {'id': quote['id']}), pending)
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
        self.assertEqual(self.request('checkout/submit', {'id': quote['id']})['status'], 'uncertain')
        self.client.cart_memberships[0]['list'].pop(0)
        self.client.cart_memberships[1]['list'].append(membership(101, 801))
        shifted = self.selection | {'items': [original['items'][0] | {'libraryCode': LIB_B}], 'coupons': self.selection['coupons'][1:]}
        with self.assertRaises(LibraryError) as conflict:
            self.request('checkout/prepare', shifted)
        self.assertEqual(conflict.exception.code, 'ORDER_SELECTION_CONFLICT')
        self.assertEqual(len(self.client.orders), 1)

    def test_partial_overlap_at_prepare_and_submit_preserves_the_other_book(self):
        self.login()
        first, second = (self.selection | {'items': [item], 'coupons': [coupon]}
                         for item, coupon in zip(self.selection['items'], self.selection['coupons']))
        self.client.cart_memberships[0]['list'][0]['title'] = '原订单图书'
        combined = self.request('checkout/prepare', self.selection)['quote']
        original = self.request('checkout/prepare', first)['quote']
        self.client.cleanup_fails = True
        self.assertEqual(self.request('checkout/submit', {'id': original['id']})['cleanup'], 'pending')
        for path, body in [('checkout/prepare', self.selection), ('checkout/submit', {'id': combined['id']})]:
            with self.subTest(path=path), self.assertRaises(LibraryError) as conflict:
                self.request(path, body)
            self.assertEqual(conflict.exception.code, 'ORDER_SELECTION_CONFLICT')
            self.assertIn('原订单图书' if path.endswith('prepare') else '101', str(conflict.exception))
        self.assertEqual(len(self.client.orders), 1)
        remaining = self.request('checkout/prepare', second)['quote']
        self.assertEqual(self.request('checkout/submit', {'id': remaining['id']})['count'], 1)
        self.assertEqual([groups[0]['list'][0]['bibRecno'] for _, groups in self.client.orders], ['101', '102'])

    def test_only_the_same_delivery_coupon_and_cart_memberships_share_a_receipt(self):
        self.login()
        first = self.request('checkout/prepare', self.selection)['quote']
        self.client.cleanup_fails = True
        receipt = self.request('checkout/submit', {'id': first['id']})
        reversed_selection = self.selection | {'items': self.selection['items'][::-1], 'coupons': self.selection['coupons'][::-1]}
        self.assertEqual(self.request('checkout/prepare', reversed_selection), {'receipt': receipt})
        with patch.object(self.client, 'address_detail', '另一个有效地址'):
            with self.assertRaises(LibraryError) as changed:
                self.request('checkout/prepare', self.selection)
            self.assertEqual(changed.exception.code, 'ORDER_SELECTION_CONFLICT')
        coupons = self.client.coupons_mine('', '501')
        with patch.object(self.client, 'coupons_mine', return_value=coupons + [coupons[0] | {'couponrecno': 35}]):
            with self.assertRaises(LibraryError) as changed:
                self.request('checkout/prepare', self.selection | {'coupons': [
                    {'libraryCode': LIB_A, 'couponId': '35'}, self.selection['coupons'][1]]})
            self.assertEqual(changed.exception.code, 'ORDER_SELECTION_CONFLICT')
        self.client.cart_memberships[0]['list'][0]['deleteId'] = 901
        self.client.cart_memberships[1]['list'][0]['deleteId'] = 902
        fresh = self.request('checkout/prepare', self.selection)['quote']
        self.client.cleanup_fails = False
        self.assertEqual(self.request('checkout/cleanup', {'id': first['id']})['cleanup'], 'done')
        self.assertEqual(self.request('checkout/submit', {'id': fresh['id']})['status'], 'submitted')
        self.assertEqual(len(self.client.orders), 2)

    def test_competing_tabs_recover_an_equivalent_quote_and_reject_a_partial_match(self):
        _, session = self.login()
        single = self.selection | {'items': self.selection['items'][:1], 'coupons': self.selection['coupons'][:1]}
        first, equivalent, combined = (self.request('checkout/prepare', body)['quote']['id']
                                       for body in (single, single, self.selection))
        entered, release = threading.Event(), threading.Event()

        def pause_after_dispatch():
            entered.set()
            if not release.wait(10):
                raise TimeoutError('test did not release the upstream response')
            raise LibraryError('UPSTREAM_REJECTED', '模拟馆方明确拒绝原单。')

        other = self.context_data | {'scopeToken': uuid.uuid4().hex}
        call = partial(self.call, context=other)
        path = f'binding/{session["bindingRevision"]}/checkout/submit'
        self.client.after_insert = pause_after_dispatch
        with ThreadPoolExecutor(max_workers=1) as pool:
            sending = pool.submit(self.request, 'checkout/submit', {'id': first})
            try:
                self.assertTrue(entered.wait(5))
                self.assertEqual(handle(call, self.client, path, 'POST', {'id': equivalent})['id'], first)
                with self.assertRaises(LibraryError) as wrong:
                    handle(call, self.client, path, 'POST', {'id': combined})
                self.assertEqual(wrong.exception.code, 'ORDER_SELECTION_CONFLICT')
            finally:
                release.set()
            done = sending.result(timeout=5)
        self.assertEqual(self.request('checkout/status/' + equivalent), done)
        self.assertEqual(done['status'], 'rejected')
        closed = self.request('checkout/status/' + combined)
        self.assertEqual(closed['status'], 'rejected')
        self.assertIn('101', closed['message'])
        self.assertEqual(self.request('checkout/submit', {'id': combined}), closed)
        self.assertEqual(len(self.client.orders), 1)

    def test_other_child_with_same_reader_gets_a_conflict_without_receipt_details(self):
        self.login()
        identifier = self.request('checkout/prepare', self.selection)['quote']['id']
        self.client.submit_unknown = True
        self.request('checkout/submit', {'id': identifier})
        with patch.dict(self.context_data, self.sibling_context()):
            self.login()
            with self.assertRaises(LibraryError) as conflict:
                self.request('checkout/prepare', self.selection)
            self.assertEqual(conflict.exception.code, 'ORDER_SELECTION_CONFLICT')
            self.assertNotIn(identifier, str(conflict.exception))
            self.assertEqual(self.request('checkout/receipts')['items'], [])
            with self.assertRaises(BridgeError) as denied:
                self.request('checkout/status/' + identifier)
            self.assertEqual(denied.exception.code, 'RESOURCE_FORBIDDEN')
        self.assertEqual(len(self.client.orders), 1)

    def test_record_ids_keep_leading_zeroes_through_submission(self):
        self.login()
        rows = self.client.cart_memberships[0]['list']
        rows.extend([membership('000101', 801), membership('001234567890', 802)])
        items = [self.selection['items'][0] | {'recordId': key} for key in ('000101', '101', '001234567890')]
        selection = self.selection | {'items': items, 'coupons': self.selection['coupons'][:1]}
        self.assertIn('000101', [item['book']['recordId'] for item in self.request('checkout/context')['cart']])
        for invalid in ('', 'a101', '1234567890123', '１２３'):
            with self.subTest(invalid=invalid), self.assertRaises(LibraryError) as caught:
                self.request('checkout/prepare', selection | {'items': [items[0] | {'recordId': invalid}]})
            self.assertEqual(caught.exception.code, 'VALIDATION_ERROR')
        quote = self.request('checkout/prepare', selection)['quote']
        self.assertEqual(self.request('checkout/submit', {'id': quote['id']})['count'], 3)
        self.assertEqual([item['bibRecno'] for item in self.client.orders[0][1][0]['list']],
                         ['000101', '101', '001234567890'])

    def expire_quote(self, identifier):
        self.sql("""UPDATE lele.plugin_private_records SET expires_at=now()-interval '1 minute'
WHERE child_id=%s AND plugin_id=%s AND collection='checkout-quote' AND record_id=%s""",
                 (self.child_id, self.plugin_id, identifier))

    def test_unrecorded_legacy_quote_alias_never_certifies_an_uncertain_order_as_unsent(self):
        self.login()
        a, b = (self.selection | {'items': [item], 'coupons': [coupon]}
                for item, coupon in zip(self.selection['items'], self.selection['coupons']))

        def legacy_quote(body):
            fresh = self.request('checkout/prepare', body)['quote']['id']
            identifier = str(uuid.uuid4())
            self.sql("""UPDATE lele.plugin_private_records SET record_id=%s,payload=payload-'intentDigest'-'resourceKeys'
WHERE child_id=%s AND plugin_id=%s AND collection='checkout-quote' AND record_id=%s""",
                     (identifier, self.child_id, self.plugin_id, fresh))
            return identifier

        original, orphan, disjoint = legacy_quote(a), legacy_quote(self.selection), legacy_quote(b)
        modern = self.request('checkout/prepare', b)['quote']['id']
        self.client.submit_unknown = True
        receipt = self.request('checkout/submit', {'id': original})
        for identifier in (orphan, disjoint, modern):
            self.expire_quote(identifier)
        self.assertEqual(self.request('checkout/status/' + orphan)['status'], 'uncertain')
        self.assertEqual(self.request('checkout/status/' + disjoint)['status'], 'rejected')
        self.service.transaction(purge_expired_library_quotes)
        self.assertEqual(self.request('checkout/status/' + orphan)['status'], 'uncertain')
        self.assertEqual(self.request('checkout/submit', {'id': orphan})['status'], 'uncertain')
        self.assertEqual(self.request('checkout/status/' + disjoint)['status'], 'rejected')
        self.assertEqual(self.request('checkout/status/' + modern)['status'], 'rejected')
        self.assertEqual(self.request('checkout/status/' + original), receipt)
        self.assertEqual(len(self.client.orders), 1)

    def test_prepared_quote_replay_agrees_with_status_and_only_live_quotes_can_match(self):
        _, session = self.login()
        for expiry in ('lease', 'quote'):
            with self.subTest(expiry=expiry):
                identifier = self.request('checkout/prepare', self.selection)['quote']['id']
                snapshot = self.call('private.get', {'collection': 'checkout-quote', 'recordId': identifier})['record']['payload']
                journal = Journal(self.call, self.call('library.get', {}), float('inf'))
                op = journal.begin(identifier, 'library-order', {'digest': snapshot['digest']},
                                   snapshot['resourceKeys'], baseline={'items': snapshot['items']})['operation']
                if expiry == 'lease':
                    self.sql("UPDATE lele.plugin_external_leases SET lease_until=now()-interval '1 second' WHERE operation_id=%s",
                             (identifier,))
                else:
                    self.expire_quote(identifier)
                fresh = self.request('checkout/prepare', self.selection)
                self.assertIn('quote', fresh)
                self.client.offline = True
                try:
                    replay = self.request('checkout/submit', {'id': identifier})
                    self.assertEqual(replay['status'], 'rejected')
                    self.assertEqual(self.request('checkout/status/' + identifier), replay)
                finally:
                    self.client.offline = False
                with self.assertRaises(BridgeError):
                    journal.guard(op)
        self.assertEqual(self.client.orders, [])

    def test_status_serializes_with_admission_after_quote_was_read(self):
        self.login()
        identifier = self.request('checkout/prepare', self.selection)['quote']['id']
        path = 'checkout/status/' + identifier
        self.assertEqual(self.request(path)['status'], 'processing')
        reached, proceed = threading.Event(), threading.Event()
        begin = Journal.begin

        def delayed(journal, *args, **kwargs):
            reached.set()
            if not proceed.wait(10):
                raise TimeoutError('test did not release admission')
            return begin(journal, *args, **kwargs)

        with patch.object(Journal, 'begin', delayed), ThreadPoolExecutor(max_workers=1) as pool:
            late = pool.submit(self.request, 'checkout/submit', {'id': identifier})
            try:
                self.assertTrue(reached.wait(5))
                self.expire_quote(identifier)
                before = self.request(path)
                self.assertEqual(before['status'], 'rejected')
                self.assertIn('本次借阅未提交', before['message'])
                self.service.transaction(purge_expired_library_quotes)
                self.assertEqual(self.request(path), before)
            finally:
                proceed.set()
            with self.assertRaises(BridgeError) as denied:
                late.result(timeout=5)
        self.assertEqual(denied.exception.code, 'ORDER_QUOTE_EXPIRED')
        self.assertEqual(self.client.orders, [])

    def test_expiring_prepared_match_does_not_consume_a_fresh_confirmation(self):
        self.login()
        first, second = [self.request('checkout/prepare', self.selection)['quote']['id'] for _ in range(2)]
        snapshot = self.call('private.get', {'collection': 'checkout-quote', 'recordId': first})['record']['payload']
        journal = Journal(self.call, self.call('library.get', {}), float('inf'))
        journal.begin(first, 'library-order', {'digest': snapshot['digest']}, snapshot['resourceKeys'],
                      baseline={'items': snapshot['items']})
        match = library_orders.match

        def expire_after_match(cur, *args):
            order, conflicts = match(cur, *args)
            self.assertEqual(str(order['operation_id']), first)
            cur.execute("UPDATE lele.plugin_external_leases SET lease_until=now() WHERE operation_id=%s", (first,))
            return order, conflicts

        with patch.object(library_orders, 'match', expire_after_match):
            receipt = self.request('checkout/submit', {'id': second})
        self.assertEqual((receipt['id'], receipt['status']), (second, 'submitted'))
        self.assertEqual(self.request('checkout/status/' + first)['status'], 'rejected')
        self.assertEqual(len(self.client.orders), 1)

    def test_periodic_purge_is_bounded_and_only_removes_expired_library_quotes(self):
        self.login()
        ids = [self.request('checkout/prepare', self.selection)['quote']['id'] for _ in range(5)]
        self.client.submit_unknown = True
        receipt = self.request('checkout/submit', {'id': ids[0]})
        for identifier in ids[:-1]:
            self.expire_quote(identifier)
        protected = self.plugin_id
        other_plugin = self.sql('SELECT plugin_id FROM lele.child_plugins WHERE child_id=%s AND plugin_id<>%s LIMIT 1',
                                (self.child_id, protected))[0][0]
        for plugin, collection in [(other_plugin, 'checkout-quote'), (protected, 'other-collection')]:
            self.sql("""INSERT INTO lele.plugin_private_records(child_id,plugin_id,collection,record_id,payload,expires_at)
VALUES(%s,%s,%s,'keep','{}',now()-interval '1 hour')""", (self.child_id, plugin, collection))
        self.assertEqual(self.service.transaction(lambda cur: purge_expired_library_quotes(cur, 2)), 2)
        self.service.transaction(purge_expired_library_quotes)
        self.assertEqual(self.service.transaction(purge_expired_library_quotes), 0)
        self.assertEqual(self.sql("""SELECT record_id FROM lele.plugin_private_records WHERE child_id=%s
AND plugin_id=%s AND collection='checkout-quote'""", (self.child_id, protected)), [(ids[-1],)])
        self.assertEqual(self.sql("SELECT count(*) FROM lele.plugin_private_records WHERE child_id=%s AND record_id='keep'",
                                  (self.child_id,)), [(2,)])
        self.assertEqual(self.request('checkout/status/' + ids[0]), receipt)
        self.assertEqual(self.request('checkout/status/' + ids[-1])['status'], 'processing')

    def test_purge_skips_a_quote_locked_by_an_admission(self):
        self.login()
        identifier = self.request('checkout/prepare', self.selection)['quote']['id']
        self.expire_quote(identifier)

        def with_lock(cur):
            cur.execute("""SELECT 1 FROM lele.plugin_private_records WHERE child_id=%s
AND plugin_id=%s AND collection='checkout-quote' AND record_id=%s FOR SHARE""",
                        (self.child_id, self.plugin_id, identifier))
            def purge(other):
                other.execute("SET LOCAL statement_timeout='2s'")
                purge_expired_library_quotes(other)
            self.service.transaction(purge)
            cur.execute("""SELECT 1 FROM lele.plugin_private_records WHERE child_id=%s
AND plugin_id=%s AND collection='checkout-quote' AND record_id=%s""", (self.child_id, self.plugin_id, identifier))
            self.assertEqual(cur.fetchone(), (1,))

        self.service.transaction(with_lock)
        self.assertGreaterEqual(self.service.transaction(purge_expired_library_quotes), 1)

    def test_two_quotes_for_the_same_books_resolve_to_the_original_receipt(self):
        self.login()
        first = self.request('checkout/prepare', self.selection)['quote']
        second = self.request('checkout/prepare', self.selection)['quote']
        self.client.submit_unknown = True
        pending = self.request('checkout/submit', {'id': first['id']})
        self.assertEqual(self.request('checkout/submit', {'id': second['id']}), pending)
        self.expire_quote(second['id'])
        self.service.transaction(purge_expired_library_quotes)
        self.assertEqual(self.request('checkout/status/' + second['id']), pending)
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
        from deploy.zhishudali_receipts import _items
        from zhishudali.upstream.values import valid_volume

        for volume in ('1:1', '套装:第一册', '00001995', '书' * 160, '01', '书' * 161,
                       ' 123', '1: 2', '1:2:3', '1|2', '1\x002', 'ab\ud800'):
            with self.subTest(volume=volume):
                key = ['000101', LIB_A, volume]
                source_item = {'deleteId': 701, 'key': json.dumps(key)}
                if valid_volume(volume):
                    self.assertEqual(_items([source_item]), [{'deleteId': 701, 'key': key}])
                else:
                    with self.assertRaises(ApiError):
                        _items([source_item])

        self.login()
        self.client.cart_memberships[0]['list'][0].update(recno='000101', volinfo='00001995')
        self.selection['items'][0].update(recordId='000101', volume='00001995')
        self.assertFalse(configure_binding(self.service, self.child_id, self.client.binding)['change'])
        identifier = str(uuid.uuid4())
        source = {'readerId': self.client.reader_id, 'readerNo': '501', 'cardNo': 'test-card'}
        with tempfile.TemporaryDirectory(prefix='zhishudali-receipts-') as folder:
            path = Path(folder) / (identifier + '.json')
            path.write_text(json.dumps({'id': identifier, 'owner': legacy_digest(list(source.values())), 'status': 'submitted',
                                        'createdAt': datetime.now(timezone.utc).isoformat(), 'cleanup': 'pending', 'amount': 0, 'count': 1,
                                        'items': [{'deleteId': 701, 'key': json.dumps(['000101', LIB_A, '00001995'])}]}))
            path.chmod(0o600)
            preview = import_receipts(self.service, self.child_id, Path(folder), source)
            self.assertEqual(preview, {'toImport': 1, 'alreadyImported': 0, 'conflicts': 0, 'applied': False})
            self.assertEqual(self.request('checkout/receipts')['items'], [])
            self.assertEqual(import_receipts(self.service, self.child_id, Path(folder), source, apply=True)['toImport'], 1)
            self.assertEqual(self.request('checkout/status/' + identifier)['cleanup'], 'pending')
            with self.assertRaises(LibraryError) as conflict:
                self.request('checkout/prepare', self.selection)
            self.assertEqual(conflict.exception.code, 'ORDER_SELECTION_CONFLICT')
            done = self.request('checkout/cleanup', {'id': identifier})
            self.assertEqual(done['cleanup'], 'done')
            self.assertEqual(import_receipts(self.service, self.child_id, Path(folder), source, apply=True)['alreadyImported'], 1)
            self.assertEqual(self.request('checkout/status/' + identifier), done)
        self.assertEqual(self.client.orders, [])
        self.assertEqual(self.client.removals, [[701]])


class QuoteMaintenanceTests(unittest.TestCase):
    def test_idle_runtime_schedules_bounded_cleanup_without_checkout_traffic(self):
        runtime = Mock()
        runtime.enabled = set()
        runtime.stopped.is_set.side_effect = [False, False, False, True]
        runtime._stage.side_effect = lambda _name, action: action()
        now = [100.0]
        def tick(_seconds):
            now[0] += 30
        runtime.stopped.wait.side_effect = tick
        with patch('deploy.plugin_runtime.time.monotonic', side_effect=lambda: now[0]):
            PluginRuntimeService._loop(runtime)
        self.assertEqual([call.args for call in runtime.service.transaction.call_args_list],
                         [(purge_expired_library_quotes,), (purge_expired_library_quotes,)])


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
