"""Persisted generation with real PostgreSQL, credential vault and isolated object storage."""
import base64
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime, timezone
import json
from pathlib import Path
import secrets
import socket
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import uuid

from lele_growth.child_service import ApiError
from lele_growth.english_learning import domain_items, generation, media, model_settings, providers
from lele_growth.object_storage import ObjectStorage
from lele_growth.plugins import private_store
from lele_growth.plugins.credential_vault import CredentialVault
from lele_growth.plugins.policy import active_context
from tests.backend.test_plugin_lifecycle import PluginDatabaseCase

FIXTURES = Path(__file__).resolve().parents[1] / 'fixtures'
IMAGE = (FIXTURES / 'child-avatar-500.png').read_bytes()
SPEECH = (FIXTURES / 'english-learning-tone.mp3').read_bytes()
BAT = {'ipaUK': '/bæt/', 'ipaUS': '/bæt/', 'senses': [
    {'pos': 'n.', 'zh': '蝙蝠', 'example': 'A bat flies.', 'translation': '一只蝙蝠在飞。'},
    {'pos': 'n.', 'zh': '球棒', 'example': 'He has a bat.', 'translation': '他有一根球棒。'}]}
DIALOGUE = {'scene': 'A child holds a blue bag.', 'turns': [
    {'role': 'A', 'en': 'What color is the bag?', 'zh': '书包是什么颜色？'},
    {'role': 'B', 'en': 'It is blue.', 'zh': '它是蓝色的。'}]}


def op():
    return str(uuid.uuid4())


class ProviderTests(unittest.TestCase):
    def test_provider_roots_public_https_and_numeric_dns_results(self):
        self.assertEqual(providers.validated_url('https://API.Example.com:443/a/v1/'), 'https://api.example.com/a/v1')
        for url in ('http://api.example.com', 'https://localhost', 'https://127.0.0.1', 'https://[::1]/v1', 'https://[fec0::1]/v1',
                    'https://[::ffff:127.0.0.1]/v1', 'https://169.254.169.254', 'https://100.64.1.1',
                    'https://username@api.example.com', 'https://api.example.com/v1?k=x',
                    'https://api.example.com/v1/../private', 'https://api.example.com/v1%2fprivate'):
            with self.subTest(url=url), self.assertRaises(ApiError):
                providers.validated_url(url)
        public = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8', 443))
        for family, endpoint in (
            (socket.AF_INET, ('127.0.0.1', 443)),
            (socket.AF_INET, ('198.18.1.96', 443)),
            (socket.AF_INET6, ('2001:2::b1', 443, 0, 0)),
        ):
            results = [public, (family, socket.SOCK_STREAM, 6, '', endpoint)]
            with (self.subTest(endpoint=endpoint),
                  patch.object(socket, 'getaddrinfo', return_value=results),
                  patch.object(socket, 'socket') as connect):
                with self.assertRaises(ApiError) as caught:
                    providers._request('https://api.example.com/v1/chat/completions', time.monotonic()+2, 1024,
                                       params={}, api_key='fixture')
                self.assertEqual(caught.exception.kind, 'english_provider_dns')
                connect.assert_not_called()

    def test_transport_pins_resolution_and_refuses_redirect_before_reading(self):
        from unittest.mock import MagicMock
        tls, context = MagicMock(), MagicMock()
        context.wrap_socket.return_value = tls
        address = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8', 443))
        with (patch.object(socket, 'getaddrinfo', return_value=[address]) as lookup,
              patch.object(socket, 'socket') as raw,
              patch.object(providers.ssl, 'create_default_context', return_value=context),
              patch.object(providers.http.client, 'HTTPSConnection') as factory):
            http = factory.return_value
            response = http.getresponse.return_value.__enter__.return_value
            response.status = 302
            with self.assertRaises(ApiError) as caught:
                providers._request('https://api.example.com/v1/chat/completions', time.monotonic()+2, 1024,
                                   params={}, api_key='fixture')
            self.assertEqual(caught.exception.kind, 'english_provider_http')
            self.assertEqual(lookup.call_count, 1)
            raw.return_value.connect.assert_called_once_with(('8.8.8.8', 443))
            context.wrap_socket.assert_called_once_with(raw.return_value, server_hostname='api.example.com')
            self.assertIs(http.sock, tls)
            self.assertEqual(http.request.call_count, 1)
            response.read.assert_not_called()

    def test_temporary_image_download_is_unauthenticated_and_size_is_bounded(self):
        config = dict(baseUrl='https://provider.example/v1', model='custom-image', apiKey='private-key',
                      ratio='3:2', style='watercolor')
        result = json.dumps({'data': [{'url': 'https://cdn.example/photo?a=b'}]}).encode()
        with patch.object(providers, '_request', side_effect=[(result, 'application/json'), (IMAGE, 'image/png')]) as req:
            picture, mime = providers.image(config, 'red pencil', 123)
            checked = providers.inspect_image(picture, mime, max_bytes=providers.MAX_MEDIA)
            self.assertEqual(checked.width * 2, checked.height * 3)
        first, second = req.call_args_list
        self.assertEqual(first.kwargs['api_key'], 'private-key')
        self.assertEqual(first.kwargs['params']['size'], '1536x1024')
        self.assertEqual(second.args, ('https://cdn.example/photo?a=b', 123, providers.MAX_MEDIA))
        self.assertFalse(second.kwargs)

    def test_bat_preview_rejects_missing_noun_and_adapters_keep_different_sense_ipa(self):
        with patch.object(providers, 'chat', return_value={**BAT, 'senses': BAT['senses'][:1]}), self.assertRaises(ApiError):
            providers.lesson({}, {'kind':'word','source':'bat'}, 123)
        lesson = deepcopy(BAT)
        lesson.update(ipaUK='/liːd/', ipaUS='/liːd/')
        lesson['senses'][0]['ipaUK'] = '/liːd/'
        lesson['senses'][1].update(ipaUK='/lɛd/', ipaUS='/lɛd/')
        with patch.object(providers, 'chat', return_value=lesson):
            content = providers.lesson({}, {'kind':'word','source':'lead'}, 123)
        self.assertNotIn('ipaUK', content['senses'][0])
        self.assertEqual(content['senses'][1]['ipaUK'], '/lɛd/')
        material = generation._material(dict(content=content, source='lead'), 'uk-1')
        self.assertEqual(material['ipa'], '/lɛd/')
        self.assertEqual(material['accent'], 'British English')

    def test_upstream_cannot_reflect_credentials_in_a_preview_or_pass_them_to_a_cdn(self):
        config = dict(baseUrl='https://provider.example/v1', apiKey='sample-private-token', model='custom',
                      ratio='1:1', style='watercolor')
        output = json.dumps({'choices': [{'message': {'content': json.dumps({'greeting': config['apiKey']})}}]})
        with patch.object(providers, '_request', return_value=(output.encode(), 'application/json')):
            with self.assertRaises(ApiError) as error:
                providers.chat(config, 'Give a greeting', {}, 100)
            self.assertNotIn(config['apiKey'], str(error.exception))
        image = json.dumps({'data': [{'url': 'https://cdn.example/a?t=' + config['apiKey']}]})
        with patch.object(providers, '_request', return_value=(image.encode(), 'application/json')) as network:
            with self.assertRaises(ApiError):
                providers.image(config, 'a red pencil', 100)
            self.assertEqual(network.call_count, 1)

    def test_questions_filter_unsuitable_generated_prompts(self):
        response = {'questions': [{'prompt':'Which animal is a bat?', 'answer':'bat'},
                                  {'prompt':'What flies at night?', 'answer':'a bird'},
                                  {'prompt':'What flying mammal rests upside down?', 'answer':'bat'}]}
        with patch.object(providers, 'chat', return_value=response):
            result = providers.questions({}, {'kind':'word', 'source':'bat', 'content':BAT}, 0)
        self.assertEqual(result, response['questions'][-1:])


class GenerationTests(PluginDatabaseCase):
    def setUp(self):
        super().setUp()
        self.plugin_id = 'english-learning'
        if not self.service.transaction(lambda cur: cur.execute(
                'SELECT 1 FROM lele.plugin_catalog WHERE id=%s', (self.plugin_id,)).fetchone()):
            self.register()
            self.publish()
        self.install()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        key_path = Path(folder.name) / 'vault'
        key_path.write_text('test:' + base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())
        key_path.chmod(0o600)
        self.vault = CredentialVault(key_path)
        self.objects = ObjectStorage({'provider': 'test-filesystem', 'root': str(Path(folder.name).resolve())})
        self.enterContext(patch.object(self.service.media, 'objects', self.objects))
        self.transacting = threading.local()

    def transact(self, fn):
        def run(cur):
            self.transacting.open = True
            try:
                return fn(cur, active_context(cur, self.plugin_id, self.a['id']))
            finally:
                self.transacting.open = False
        return self.service.transaction(run)

    def invoke(self, action, **body):
        return generation.handle(self.transact, action, body, self.service, self.vault)

    def save(self, config, revision=0):
        return self.invoke('settings-save', config=config, expectedRevision=revision, operationId=op())

    def insert(self, kind='word', source='bat', **fields):
        item = {**domain_items.new_item(kind, source), **fields}
        self.transact(lambda cur, current: private_store.put(cur, current, generation.ITEM, item['id'], item))
        return item['id']

    def item(self, identifier):
        return self.transact(lambda cur, current: private_store.get(cur, current, generation.ITEM, identifier)['payload'])

    def has_work(self):
        return self.transact(lambda cur, current: generation.has_work(cur, current, datetime.now(timezone.utc)))

    def record(self, identifier, mutate):
        def update(cur, current):
            row = private_store.get(cur, current, generation.ITEM, identifier)
            mutate(row['payload'])
            private_store.put(cur, current, generation.ITEM, identifier, row['payload'], expected_revision=row['revision'])
        self.transact(update)

    def actual_protocol(self, url, deadline, limit, *, params, api_key):
        self.assertFalse(getattr(self.transacting, 'open', False))
        self.assertGreater(deadline, time.monotonic())
        if url.endswith('/audio/speech'):
            self.assertEqual(params['response_format'], 'mp3')
            return SPEECH, 'audio/mpeg'
        if url.endswith('/images/generations'):
            self.assertNotIn('response_format', params)
            return json.dumps({'data': [{'b64_json': base64.b64encode(IMAGE).decode()}]}).encode(), 'application/json'
        self.assertTrue(url.endswith('/chat/completions'))
        self.assertEqual(params['response_format'], {'type': 'json_object'})
        prompt = params['messages'][0]['content']
        material = json.loads(params['messages'][1]['content'])
        if 'greeting' in prompt:
            result = {'greeting':'Welcome to class!'}
        elif 'Return questions' in prompt:
            if 'turns' in material['lesson']:
                result = {'questions': [{'prompt': 'What color is the bag?', 'answer': 'It is blue.'}]}
            else:
                result = {'questions': [{'prompt': 'What animal sleeps upside down?', 'answer': material['source']}]}
        elif 'ipaUK' in prompt:
            result = BAT
        else:
            result = DIALOGUE
        return json.dumps({'choices': [{'message': {'content': json.dumps(result)}}]}).encode(), 'application/json'

    def test_encrypted_scoped_settings_idempotence_and_credential_destination_changes(self):
        self.assertEqual(self.invoke('settings')['revision'], 0)
        config = {'general': {'apiKey': 'private-general'}, 'speech': {'baseUrl': 'https://tts.example/v1',
                  'inherit': False, 'apiKey': 'private-speech', 'model': 'voice-model'}}
        body = dict(expectedRevision=0, config=config, operationId=op())
        result = self.invoke('settings-save', **body)
        self.assertEqual(self.invoke('settings-save', **body), result)
        self.assertTrue(result['config']['general']['hasKey'])
        self.assertNotIn('private-', json.dumps(result))
        rows = self.transact(lambda cur, current: cur.execute(
            'SELECT payload FROM lele.plugin_private_records WHERE child_id=%s', (current['child_id'],)).fetchall())
        self.assertNotIn('private-', json.dumps(rows))
        with self.assertRaises(ApiError):
            self.save({'text':{'model':'stale'}}, 0)
        with self.assertRaises(ApiError):
            self.invoke('settings-save', **{**body, 'config':{'text':{'model':'changed'}}})
        def connect(kind):
            return self.transact(lambda cur, current: model_settings.connection(
                model_settings.read(cur, current)[0], kind, current, self.vault))
        self.assertEqual(connect('image')['apiKey'], 'private-general')
        self.assertEqual(connect('speech')['apiKey'], 'private-speech')
        result = self.save({'speech': {'baseUrl': 'https://other.example/v1'}}, 1)
        self.assertFalse(result['config']['speech']['hasKey'])
        with self.assertRaises(ApiError):
            connect('speech')
        self.save({'general': {'baseUrl': 'https://api.openai.com/other-tenant'}}, 2)
        with self.assertRaises(ApiError):
            connect('text')

    def test_all_four_previews_are_real_adapter_results_and_media_has_child_urls(self):
        self.save({'general':{'apiKey':'key'}})
        with patch.object(providers, '_request', side_effect=self.actual_protocol) as call:
            for kind in model_settings.DEFAULT:
                body = {'kind':kind, 'operationId':op()}
                reply = self.invoke('settings-test', **body)
                self.assertEqual(self.invoke('settings-test', **body), reply)
                preview = reply['preview']
                if kind == 'general':
                    self.assertEqual(preview['message'], 'Welcome to class!')
                if kind == 'text':
                    self.assertEqual([s['zh'] for s in preview['senses']], ['蝙蝠','球棒'])
                if kind in ('image', 'speech'):
                    urls = [preview['imageUrl']] if kind == 'image' else preview['audioUrls']
                    for url in urls:
                        self.assertTrue(url.startswith('/api/children/' + self.a['id'] + '/'))
                        raw, _ = media.read_generated(self.service, self.a['id'], url.rsplit('/',1)[1], self.sessions['owner'][0])
                        self.assertEqual(raw, IMAGE if kind == 'image' else SPEECH)
            self.assertEqual(call.call_count, 5)
            self.assertEqual([c.kwargs['params']['voice'] for c in call.call_args_list[-2:]], ['alloy','nova'])

    def test_scheduler_wakes_on_revision_and_publishes_partial_steps(self):
        self.assertFalse(self.has_work())
        identifier = self.insert()
        self.assertTrue(self.has_work())
        self.assertEqual(self.invoke('generate')['counts'], {'unconfigured':1})
        self.assertFalse(self.has_work())
        self.save({'general':{'apiKey':'key'}})
        self.assertTrue(self.has_work())
        with (patch.object(providers, '_request', side_effect=self.actual_protocol) as network,
              patch.object(generation, 'BATCH', 1)):
            self.assertEqual(self.invoke('generate')['counts'], {'ready':1})
            item = self.item(identifier)
            self.assertEqual(item['content'], BAT)
            self.assertEqual(item['media'], {})
            self.assertEqual({t['key'] for t in item['tasks']},
                             {'text','questions','uk','us','image-0','image-1','example-0','example-1'})
            self.assertEqual(network.call_count, 1)
        with patch.object(providers, '_request', side_effect=self.actual_protocol):
            self.assertEqual(self.invoke('generate')['counts'], {'ready':7})
        self.assertFalse(self.has_work())
        item = self.item(identifier)
        self.assertEqual(len(item['media']), 6)
        self.assertEqual(item['content']['questions'][0]['answer'], 'bat')
        self.assertTrue(all(t['state'] == 'ready' for t in item['tasks']))

    def test_storage_retry_reuses_multiple_chunks_after_version_advance_and_key_removal(self):
        self.save({'general':{'apiKey':'key'}})
        identifier = self.insert(content=deepcopy(BAT), tasks=[domain_items.task('text','ready'), domain_items.task('image-0')],
                                 media={'image-0':'/old'})
        with (patch.object(providers, '_request', side_effect=self.actual_protocol) as network,
              patch.object(self.objects, 'put', side_effect=RuntimeError('private exception'))):
            self.assertEqual(self.invoke('generate')['counts'], {'failed':1})
        self.assertEqual(network.call_count, 1)
        failed = self.item(identifier)
        self.assertEqual(failed['media']['image-0'], '/old')
        self.assertGreater(failed['_staged']['image-0']['chunks'], 1)
        self.assertNotIn('private exception', str(failed))
        self.save({'general':{'apiKey':''}}, 1)
        self.record(identifier, lambda item: domain_items.change_task(item, 'image-0', retry=True))
        with patch.object(providers, '_request') as network:
            self.assertEqual(self.invoke('generate')['counts'], {'ready':1})
            network.assert_not_called()
        saved = self.item(identifier)
        self.assertTrue(saved['media']['image-0'].startswith('/api/children/'))
        self.assertFalse(saved['_staged'])
        count = self.transact(lambda cur, current: cur.execute('SELECT count(*) FROM lele.plugin_private_records '
            'WHERE child_id=%s AND collection=%s', (current['child_id'],generation.STAGING)).fetchone()[0])
        self.assertEqual(count, 0)

    def test_metadata_checkpoint_survives_attach_failure(self):
        self.save({'general':{'apiKey':'key'}})
        identifier = self.insert(content=deepcopy(BAT), tasks=[domain_items.task('text','ready'), domain_items.task('us')])
        with (patch.object(providers, '_request', side_effect=self.actual_protocol),
              patch.object(media,'attach_generated',side_effect=RuntimeError('simulate interruption'))):
            self.assertEqual(self.invoke('generate')['counts'], {'failed':1})
        self.assertIn('metadata', self.item(identifier)['_staged']['us'])
        self.record(identifier, lambda item: domain_items.change_task(item, 'us', retry=True))
        with patch.object(media, 'store_generated') as store, patch.object(providers,'_request') as net:
            self.assertEqual(self.invoke('generate')['counts'], {'ready':1})
            net.assert_not_called()
            store.assert_not_called()

    def test_live_lease_then_reclaim_and_edit_reject_both_old_results(self):
        self.assertLess(generation.STEP_SECONDS, generation.LEASE_SECONDS)
        self.assertLess(generation.JOB_SECONDS, 225)
        self.assertLessEqual(generation.PREVIEW_SECONDS, 35)
        self.save({'general':{'apiKey':'key'}})
        identifier = self.insert()
        def claim():
            return self.transact(lambda cur, current: generation._claim(cur, current, self.vault))
        old = claim()
        self.assertFalse(self.has_work())
        self.assertIsNone(claim())
        self.record(identifier, lambda item: item['tasks'][0].update(leaseUntil=0))
        self.assertTrue(self.has_work())
        new = claim()
        self.assertNotEqual(old['token'], new['token'])
        self.assertFalse(generation._update(self.transact, old, generation._text_done(old, BAT)))
        self.record(identifier, lambda item: domain_items.edit(item, {'version':1,'source':'kite'}, 'kite'))
        self.assertFalse(generation._update(self.transact, new, generation._text_done(new, BAT)))
        self.assertEqual(self.item(identifier)['content'], {})
        self.assertTrue(self.has_work())

    def test_variant_is_separate_and_derivatives_use_its_new_scene_and_roles(self):
        self.save({'general':{'apiKey':'key'}})
        original = self.insert('dialogue', 'What color is the pencil? It is red.', tasks=[domain_items.task('text','ready')])
        variant = self.insert('dialogue', self.item(original)['source'], variantOf=original)
        with patch.object(providers, '_request', side_effect=self.actual_protocol) as network:
            reply = self.invoke('generate')
        self.assertEqual(reply['counts'], {'ready':5})
        requests = [c.kwargs['params'] for c in network.call_args_list]
        self.assertIn('variation', requests[0]['messages'][0]['content'])
        self.assertTrue(any('blue bag' in p.get('prompt','') for p in requests))
        self.assertTrue(any(p.get('input') == 'It is blue.' and p.get('voice') == 'nova' for p in requests))
        self.assertIn('blue', self.item(variant)['source'])
        self.assertIn('red', self.item(original)['source'])

    def test_concurrent_job_and_edit_during_upload_fence_the_late_object(self):
        self.save({'general': {'apiKey': 'key'}})
        identifier = self.insert(content=deepcopy(BAT), tasks=[
            domain_items.task('text', 'ready'), domain_items.task('image-0')], media={'image-0': '/previous'})
        reached_storage, proceed = threading.Event(), threading.Event()
        store = media.store_generated

        def waiting_store(*args):
            reached_storage.set()
            if not proceed.wait(5):
                raise RuntimeError('test did not release upload')
            return store(*args)

        with (patch.object(media, 'store_generated', side_effect=waiting_store),
              patch.object(providers, '_request', side_effect=self.actual_protocol) as network,
              patch.object(generation, 'BATCH', 1), ThreadPoolExecutor(max_workers=1) as pool):
            running = pool.submit(self.invoke, 'generate')
            try:
                self.assertTrue(reached_storage.wait(3))
                item = self.item(identifier)
                self.assertEqual(item['tasks'][1]['state'], 'saving')
                self.assertEqual(item['media']['image-0'], '/previous')
                self.assertFalse(self.has_work())
                self.assertEqual(self.invoke('generate')['processed'], 0)
                self.record(identifier, lambda item: domain_items.edit(item, {'version': 1, 'source': 'kite'}, 'kite'))
            finally:
                proceed.set()
            self.assertEqual(running.result(5)['counts'], {'stale': 1})
            self.assertEqual(network.call_count, 1)
            self.assertFalse(self.item(identifier)['media'])

    def test_settings_test_budget_includes_blocking_storage(self):
        self.save({'general': {'apiKey': 'key'}})
        started, resume = threading.Event(), threading.Event()

        def hanging_storage(*args):
            started.set()
            resume.wait(3)
            return {'id': 'late'}

        with (patch.object(media, 'store_generated', side_effect=hanging_storage),
              patch.object(providers, '_request', side_effect=self.actual_protocol),
              patch.object(media, 'attach_generated') as attach, patch.object(generation, 'PREVIEW_SECONDS', 0.3)):
            before = time.monotonic()
            try:
                with self.assertRaises(ApiError) as caught:
                    self.invoke('settings-test', operationId=op(), kind='image')
                self.assertEqual(caught.exception.kind, 'english_media_save')
                self.assertTrue(started.is_set())
                self.assertLess(time.monotonic() - before, 2.5)
                attach.assert_not_called()
            finally:
                resume.set()

    def test_generated_heteronym_adds_audio_only_for_differing_pronunciations(self):
        self.save({'general': {'apiKey': 'key'}})
        identifier = self.insert(source='lead')
        lead = {'ipaUK': '/liːd/', 'ipaUS': '/liːd/', 'senses': [
            {'pos': 'v.', 'zh': '带领', 'example': 'I lead the way.', 'translation': '我带路。'},
            {'pos': 'n.', 'zh': '铅', 'example': 'Lead is a metal.', 'translation': '铅是一种金属。',
             'ipaUK': '/lɛd/', 'ipaUS': '/lɛd/'}]}
        with patch.object(providers, 'lesson', return_value=lead), patch.object(generation, 'BATCH', 1):
            self.invoke('generate')
        keys = {t['key'] for t in self.item(identifier)['tasks']}
        self.assertTrue({'uk', 'us', 'uk-1', 'us-1'} <= keys)
        self.assertFalse({'uk-0', 'us-0'} & keys)
        # Drive one specific pronunciation through its real speech request.
        self.record(identifier, lambda item: item.update(tasks=[
            domain_items.task('text', 'ready'), domain_items.task('uk-1')]))
        with patch.object(providers, '_request', side_effect=self.actual_protocol) as net:
            self.assertEqual(self.invoke('generate')['counts'], {'ready': 1})
            request = net.call_args.kwargs['params']
            self.assertIn('British English', request['instructions'])
            self.assertIn('/lɛd/', request['instructions'])
            self.assertEqual(request['input'], 'lead')

    def test_full_size_legacy_item_records_failure_and_next_card_finishes_in_same_batch(self):
        self.save({'general': {'apiKey': 'key'}})
        full = domain_items.new_item('word', 'legacy')
        full['content']['senses'] = [
            {'pos': 'n.', 'zh': '含义', 'example': 'x' * 1000, 'translation': ''} for _ in range(32)]
        remaining = private_store.MAX_RECORD_BYTES - len(json.dumps(full, ensure_ascii=False).encode())
        for sense in full['content']['senses']:
            length = min(remaining, 1200)
            sense['translation'] = 'y' * length
            remaining -= length
        self.assertEqual(remaining, 0)
        self.assertEqual(len(json.dumps(full, ensure_ascii=False).encode()), private_store.MAX_RECORD_BYTES)
        self.transact(lambda cur, scope: private_store.put(cur, scope, generation.ITEM, full['id'], full))
        normal = self.insert()
        with patch.object(generation, 'BATCH', 2), patch.object(providers, 'lesson', return_value=BAT) as model:
            self.assertEqual(self.invoke('generate')['counts'], {'failed': 1, 'ready': 1})
        self.assertEqual(model.call_count, 1)
        quarantined = self.item(full['id'])
        self.assertEqual(quarantined['content'], full['content'])
        self.assertEqual(quarantined['tasks'], [{'key': 'text', 'state': 'failed'}])
        reason = self.transact(lambda cur, scope: private_store.get(cur, scope, generation.FAILURES, full['id'] + ':text'))
        self.assertIn('空间不足', reason['payload']['detail'])
        self.assertEqual(self.item(normal)['content'], BAT)

    def test_text_replacement_keeps_previous_content_until_success_and_reuses_matching_assets(self):
        self.save({'general': {'apiKey': 'key'}})
        original = deepcopy(BAT)
        original['questions'] = [{'prompt': 'What animal flies at night?', 'answer': 'bat'}]
        tasks = [domain_items.task('text', 'ready'),
                 *(domain_items.task(k, 'ready') for k in domain_items.dependencies('word', original))]
        urls = {t['key']: '/asset/' + t['key'] for t in tasks if t['key'] not in ('text', 'questions')}
        identifier = self.insert(content=original, tasks=tasks, media=urls, mark='重点练习', printed=3, practiced=2)
        self.record(identifier, lambda item: domain_items.change_task(item, 'text', retry=False))
        with patch.object(providers, 'lesson', side_effect=providers.malformed()):
            self.assertEqual(self.invoke('generate')['counts'], {'failed': 1})
        failed = self.item(identifier)
        self.assertEqual((failed['content'], failed['media']), (original, urls))
        self.record(identifier, lambda item: domain_items.change_task(item, 'text', retry=True))
        changed = deepcopy(BAT)
        changed['senses'].reverse()
        changed['senses'][0]['example'] = 'This bat is made of wood.'
        with patch.object(generation, 'BATCH', 1), patch.object(providers, 'lesson', return_value=changed):
            self.assertEqual(self.invoke('generate')['counts'], {'ready': 1})
        saved = self.item(identifier)
        self.assertEqual(saved['content'], changed)
        self.assertEqual(saved['media'], {'uk': urls['uk'], 'us': urls['us'], 'image-0': urls['image-1'],
                                         'image-1': urls['image-0'], 'example-1': urls['example-0']})
        self.assertEqual({t['key'] for t in saved['tasks'] if t['state'] == 'queued'}, {'questions', 'example-0'})
        self.assertEqual((saved['mark'], saved['printed'], saved['practiced']), ('重点练习', 3, 2))
        self.assertGreater(saved['version'], failed['version'])

    def test_text_regeneration_preserves_identical_questions_and_live_matching_sibling(self):
        self.save({'general': {'apiKey': 'key'}})
        original = deepcopy(BAT)
        original['questions'] = [{'prompt': 'Which mammal can fly?', 'answer': 'bat'}]
        tasks = [domain_items.task('text', 'ready'),
                 *(domain_items.task(k, 'queued' if k == 'uk' else 'ready')
                   for k in domain_items.dependencies('word', original))]
        identifier = self.insert(content=original, tasks=tasks)
        sibling = self.transact(lambda cur, current: generation._claim(cur, current, self.vault))
        self.record(identifier, lambda item: domain_items.change_task(item, 'text', retry=False))
        changed = deepcopy(BAT)
        changed['ipaUS'] = '/ˈbæt/'
        with patch.object(generation, 'BATCH', 1), patch.object(providers, 'lesson', return_value=changed):
            self.assertEqual(self.invoke('generate')['counts'], {'ready': 1})
        saved = self.item(identifier)
        self.assertEqual(saved['content']['questions'], original['questions'])
        self.assertEqual(next(t for t in saved['tasks'] if t['key'] == 'uk')['lease'], sibling['token'])
        self.assertTrue(generation._update(self.transact, sibling, lambda c, s, i, t: generation._state(t, 'ready')))

    def test_both_preview_voices_resume_from_checkpoints_after_second_upload_fails(self):
        self.save({'general': {'apiKey': 'key'}})
        body = {'kind': 'speech', 'operationId': op()}
        original_store = media.store_generated
        stored = []
        def fail_second(*args):
            stored.append(args[2])
            if len(stored) == 2:
                raise RuntimeError('test object store unavailable')
            return original_store(*args)
        with (patch.object(media, 'store_generated', side_effect=fail_second),
              patch.object(providers, '_request', side_effect=self.actual_protocol) as paid):
            with self.assertRaises(ApiError):
                self.invoke('settings-test', **body)
            row = self.transact(lambda cur, current: private_store.get(cur, current, generation.TESTS, body['operationId']))
            self.assertIn('metadata', row['payload']['parts']['A'])
            self.assertGreater(row['payload']['parts']['B']['chunks'], 0)
            reply = self.invoke('settings-test', **body)
            self.assertEqual(self.invoke('settings-test', **body), reply)
            self.assertEqual([c.kwargs['params']['voice'] for c in paid.call_args_list], ['alloy', 'nova'])
            self.assertEqual(len(reply['preview']['audioUrls']), 2)
            self.assertEqual(stored, ['speech', 'speech', 'speech'])

    def test_same_id_skips_paid_first_voice_if_second_provider_call_fails(self):
        self.save({'general': {'apiKey': 'key'}})
        body = {'kind': 'speech', 'operationId': op()}
        with patch.object(providers, 'speech', side_effect=[(SPEECH, 'audio/mpeg'), providers.malformed(),
                                                            (SPEECH, 'audio/mpeg')]) as paid:
            with self.assertRaises(ApiError):
                self.invoke('settings-test', **body)
            result = self.invoke('settings-test', **body)
            self.assertEqual([call.args[2] for call in paid.call_args_list], ['A', 'B', 'B'])
            self.assertEqual(len(result['preview']['audioUrls']), 2)

    def test_preview_requires_valid_uuid_before_provider_or_storage_access(self):
        with patch.object(providers, '_request') as model, patch.object(media, 'store_generated') as store:
            for fields in ({}, {'operationId': 'invalid'}, {'operationId': 7}, {'operationId': None}):
                with self.subTest(fields=fields), self.assertRaises(ApiError) as caught:
                    self.invoke('settings-test', kind='speech', **fields)
                self.assertEqual(caught.exception.kind, 'english_operation_id')
            model.assert_not_called()
            store.assert_not_called()
