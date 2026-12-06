"""Generated media ingestion through a disposable database, object root and FastAPI app."""
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from uuid import uuid4
import wave
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from lele_growth.accounts_app import create_app
from lele_growth.child_service import ApiError
from lele_growth.english_learning import media
from lele_growth.media_migration import cleanup_service
from lele_growth.media_types import inspect_image, MAX_IMAGE_BYTES
from lele_growth.object_storage import ObjectStorage
from lele_growth.plugins import private_store
from lele_growth.plugins.policy import active_context
from lele_growth.storage import StoreError
from tests.backend import test_plugin_lifecycle as lifecycle
from tests.backend.test_media_storage import png

FIXTURES = Path(__file__).resolve().parents[1] / 'fixtures'
MP3 = (FIXTURES / 'english-learning-tone.mp3').read_bytes()


def wav_bytes(frames=1600):
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(b'\x00\x01' * frames)
    return stream.getvalue()


class ValidationTests(unittest.TestCase):
    def test_audio_content_and_limits(self):
        self.assertEqual(media.speech_file(wav_bytes(), 'audio/wav').duration_ms, 100)
        self.assertAlmostEqual(media.speech_file(MP3, 'audio/mpeg').duration_ms, 160, delta=40)
        for data, mime in [(b'ID3' + bytes(300), 'audio/mpeg'), (MP3[:24], 'audio/mpeg'), (MP3[:-1], 'audio/mpeg'),
                           (wav_bytes(), 'audio/mpeg'), (MP3, 'audio/wav'),
                           (wav_bytes()[:-1], 'audio/wav'), (wav_bytes(16000 * 121), 'audio/wav')]:
            with self.subTest(mime=mime, length=len(data)), self.assertRaises(ApiError):
                media.speech_file(data, mime)
        for data, kind, mime in [(b'<svg/>', 'image', 'image/png'), (png(), 'image', 'image/jpeg'),
                                 (bytes(media.MAX_BYTES+1), 'audio', 'audio/wav')]:
            with self.assertRaises((ApiError, StoreError)):
                media.store_generated(None, 'unused', kind, data, mime)

    def test_oss_short_reads_consume_to_eof_and_close(self):
        class ShortRead(io.BytesIO):
            def read(self, amount):
                return super().read(min(amount, 7))
        objects = ObjectStorage(None)
        objects.config = {'provider': 'oss'}
        objects.bucket = Mock()
        speech = media.speech_file(MP3, 'audio/mpeg')
        objects.bucket.get_object.return_value = ShortRead(MP3)
        objects.put('test', speech, max_bytes=len(MP3))
        objects.bucket.put_object.assert_called_once_with('test', MP3, headers={
            'Content-Type': 'audio/mpeg', 'x-oss-object-acl': 'private',
            'x-oss-meta-sha256': speech.sha256, 'Cache-Control': 'private, no-store'})
        for content in (MP3, MP3 + b'x'):
            stream = ShortRead(content)
            objects.bucket.get_object.return_value = stream
            if content == MP3:
                self.assertEqual(objects.get('test', hashlib.sha256(MP3).hexdigest(), max_bytes=len(MP3)), MP3)
            else:
                with self.assertRaises(StoreError):
                    objects.get('test', hashlib.sha256(MP3).hexdigest(), max_bytes=len(MP3))
            self.assertTrue(stream.closed)


class GeneratedMediaTests(lifecycle.PluginDatabaseCase):
    @classmethod
    def setUpClass(cls):
        if not lifecycle.CONFIG:
            raise unittest.SkipTest('Set LELE_TEST_CONFIG for isolated PostgreSQL')
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cfg = json.loads(Path(lifecycle.CONFIG).read_text())
        cfg['object_storage'] = {'provider': 'test-filesystem', 'root': str(Path(temp.name) / 'objects')}
        isolated = Path(temp.name) / 'config.json'
        isolated.write_text(json.dumps(cfg))
        with patch.object(lifecycle, 'CONFIG', str(isolated)):
            super().setUpClass()
        cls.app = create_app(cls.path, 'parent')

    def setUp(self):
        super().setUp()
        self.plugin_id = media.PLUGIN
        if not self.service.transaction(lambda cur: cur.execute(
            'SELECT 1 FROM lele.plugin_catalog WHERE id=%s', (media.PLUGIN,)).fetchone()):
            self.register()
            self.publish()
        self.install()
        self.child = self.a['id']
        self.objects = self.service.media.objects
        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)

    def get(self, url, actor='owner', **options):
        self.client.cookies.clear()
        if actor:
            self.client.cookies.set('lele_parent', self.sessions[actor][0])
        return self.client.get(url, **options)

    def store(self, raw, mime, kind='image'):
        return json.loads(json.dumps(media.store_generated(self.service, self.child, kind, raw, mime)))

    def attach(self, metadata, child=None):
        return self.service.transaction(lambda cur: media.attach_generated(
            cur, active_context(cur, media.PLUGIN, child or self.child), metadata))

    def age(self):
        self.service.transaction(lambda cur: cur.execute("""UPDATE lele.plugin_private_records
            SET updated_at=now()-interval '25 hours' WHERE plugin_id=%s AND child_id=%s AND collection=%s""",
            (media.PLUGIN, self.child, media.COLLECTION)))

    def test_verified_ingestion_binary_http_and_host_limits(self):
        # Actual library-sized PNG, above the host's 180 KiB upload limit.
        picture = (FIXTURES / 'child-avatar-500.png').read_bytes()
        self.assertGreater(len(picture), MAX_IMAGE_BYTES)
        with self.assertRaises(StoreError):
            inspect_image(picture, 'image/png')
        old_url = f'/api/children/{self.child}/assets'
        self.assertEqual(self.client.post(old_url, content=picture, headers={'Content-Type': 'image/png'}).status_code, 413)

        for data, mime, kind in ((picture, 'image/png', 'image'), (MP3, 'audio/mpeg', 'audio'),
                                 (wav_bytes(110000), 'audio/wav', 'speech')):
            with self.subTest(mime=mime):
                meta = self.store(data, mime, kind)
                self.assertEqual(meta['sha256'], hashlib.sha256(data).hexdigest())
                self.assertEqual(self.objects._path(meta['objectKey']).read_bytes(), data)
                self.assertEqual(self.get(media.asset_url(self.child, meta['id'])).status_code, 404)
                self.assertEqual(self.store(data, mime, kind), meta)
                url = self.attach(meta)
                self.assertEqual(self.attach(meta), url)
                full = self.get(url, 'member')
                self.assertEqual((full.status_code, full.content, full.headers['content-type']), (200, data, mime))
                self.assertEqual(full.headers['x-content-type-options'], 'nosniff')
                self.assertEqual(full.headers['cache-control'], 'private, no-store')
                partial = self.get(url, headers={'Range': 'bytes=0-1'})
                self.assertEqual((partial.status_code, partial.content), (206, data[:2]))
                self.assertEqual(partial.headers['content-range'], f'bytes 0-1/{len(data)}')
                self.assertEqual(self.get(url, headers={'Range': 'bytes=999999999-'}).status_code, 416)

    def test_scoped_auth_and_recheck_after_object_io(self):
        meta = self.store(MP3, 'audio/mpeg', 'speech')
        url = self.attach(meta)
        self.assertEqual(self.get(url, None).status_code, 401)
        self.assertEqual(self.get(url, 'outsider').status_code, 403)
        self.assertEqual(self.get(url, 'admin').status_code, 401)
        self.install(child=self.b)
        self.assertEqual(self.get(url.replace(self.child, self.b['id'])).status_code, 404)
        other = media.store_generated(self.service, self.b['id'], 'audio', MP3, 'audio/mpeg')
        self.assertNotEqual(other['id'], meta['id'])
        self.assertNotEqual(other['objectKey'], meta['objectKey'])
        self.assertEqual(self.get(f"/api/children/{self.child}/assets/{meta['id']}").status_code, 404)
        with self.assertRaises(ApiError):
            self.attach(meta, child=self.b['id'])
        with self.assertRaises(ApiError):
            self.attach({**meta, 'mime': 'image/png'})
        objects = self.app.state.service.media.objects
        original = objects.get
        def revoke(*args, **kwargs):
            data = original(*args, **kwargs)
            self.service.transaction(lambda cur: cur.execute(
                "DELETE FROM lele.memberships WHERE child_id=%s AND user_id='member'", (self.child,)))
            return data
        with patch.object(objects, 'get', side_effect=revoke):
            self.assertEqual(self.get(url, 'member').status_code, 403)
        self.action('disable')
        with patch.object(objects, 'get', side_effect=AssertionError('read while disabled')):
            self.assertEqual(self.get(url).status_code, 409)
        self.action('enable')
        self.service.transaction(lambda cur: cur.execute('UPDATE lele.children SET archived=true WHERE id=%s', (self.child,)))
        self.assertEqual(self.get(url).status_code, 409)

    def test_failed_readback_recovery_and_transactional_attach(self):
        data = png()
        def fail_verification(*args, **kwargs):
            # A second connection can take both the child and intent row while
            # the original call is still verifying a completed PUT.
            def lock_rows(cur):
                cur.execute('SELECT id FROM lele.children WHERE id=%s FOR UPDATE NOWAIT', (self.child,))
                cur.execute('SELECT record_id FROM lele.plugin_private_records WHERE child_id=%s FOR UPDATE NOWAIT', (self.child,))
            self.service.transaction(lock_rows)
            return b'wrong'
        with patch.object(self.objects, 'get', side_effect=fail_verification), self.assertRaises(StoreError):
            self.store(data, 'image/png')
        def row(cur):
            return cur.execute("""SELECT payload FROM lele.plugin_private_records
                WHERE child_id=%s AND plugin_id=%s AND collection=%s""", (self.child, media.PLUGIN, media.COLLECTION)).fetchone()[0]
        stale = self.service.transaction(row)
        self.assertEqual(stale['state'], 'uploading')
        self.assertEqual(self.objects._path(stale['file']['objectKey']).read_bytes(), data)
        with self.assertRaises(ApiError):
            self.attach(stale['file'])
        with patch.object(self.objects, 'put', side_effect=AssertionError('repeated verified PUT')):
            meta = self.store(data, 'image/png')
        self.assertEqual(meta, stale['file'])
        def rollback(cur):
            media.attach_generated(cur, active_context(cur, media.PLUGIN, self.child), meta)
            raise RuntimeError('item version lost')
        with self.assertRaises(RuntimeError):
            self.service.transaction(rollback)
        self.assertEqual(self.service.transaction(row)['state'], 'staged')
        url = self.attach(meta)
        self.objects._path(meta['objectKey']).write_bytes(data + b'x')
        self.assertEqual(self.get(url).status_code, 503)
        self.assertEqual(self.store(data, 'image/png'), meta)
        self.assertEqual(self.get(url).content, data)

    def test_cleanup_references_and_retry_separate_from_host_images(self):
        data = png()
        host_file = inspect_image(data)
        host_key = self.objects.key(self.child, host_file)
        token, csrf, _ = self.sessions['owner']
        gift = self.service.media.upload(self.child, data, 'image/png', str(uuid4()), self.a['membershipVersion'],
                                         token, csrf, self.service.config['parent_origin'])
        old = self.store(data, 'image/png')
        staged = self.store(png('green'), 'image/png')
        frozen = self.store(MP3, 'audio/mpeg', 'audio')
        waiting = self.store(wav_bytes(), 'audio/wav', 'speech')
        old_url = self.attach(old)
        frozen_url = self.attach(frozen)

        def save(cur):
            current = active_context(cur, media.PLUGIN, self.child)
            private_store.put(cur, current, 'english-challenge-word', 'snapshot', {'words': [{'media': {'uk': frozen_url}}]})
            private_store.put(cur, current, 'english-item', 'recover', {'_staged': {'turn-0': {'sha256': waiting['sha256']}}})
            until = cur.execute("SELECT now()-interval '1 minute'").fetchone()[0]
            private_store.put(cur, current, 'english-model-tests', 'expired', {'preview': {'imageUrl': old_url}}, expires_at=until)
            with self.assertRaises(ApiError):
                private_store.put(cur, current, media.COLLECTION, 'test', {'state': 'attached'})
        self.service.transaction(save)
        self.age()
        fresh = self.store(png('yellow'), 'image/png')
        clean = lambda apply: cleanup_service(self.service, apply=apply)['englishMedia']
        self.assertEqual(clean(False), 2)
        self.assertTrue(self.objects._path(staged['objectKey']).is_file())
        def interrupt(key):
            with self.assertRaises(ApiError):
                self.attach(old)
            raise StoreError(503, 'test cleanup interruption')
        with patch.object(self.objects, 'delete', side_effect=interrupt), self.assertRaises(StoreError):
            clean(True)
        self.assertEqual(clean(True), 2)
        self.assertEqual(clean(True), 0)
        for meta in (old, staged):
            self.assertFalse(self.objects._path(meta['objectKey']).exists())
        for meta in (fresh, waiting, frozen):
            self.assertTrue(self.objects._path(meta['objectKey']).is_file())
        self.assertEqual(self.objects.get(host_key, host_file.sha256), data)
        self.assertEqual(self.get(gift['imageUrl']).content, data)
        self.assertEqual(self.get(frozen_url).content, MP3)
