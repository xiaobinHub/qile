"""Installed English learning acceptance using a disposable PostgreSQL database.

Set ENGLISH_LEARNING_PACKAGE and LELE_TEST_CONFIG. ENGLISH_LEARNING_BROWSER=1
also exercises the installed parent frontend.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

import uvicorn
from fastapi.testclient import TestClient
from httpx import HTTPStatusError

from deploy.plugin_runtime import create_app as runtime_app
from lele_growth.accounts_app import create_app as parent_app
from lele_growth.english_learning import dictionary, domain
from lele_growth.plugins import private_store
from lele_growth.plugins.catalog import register_release
from lele_growth.plugins.deployment import inspect_package, prepare_release
from lele_growth.plugins.policy import active_context
from lele_growth.plugins.supervisor import socket_root
from tests.backend.test_english_dictionary import fake_fetch
from tests.backend.test_plugin_lifecycle import PluginDatabaseCase

ROOT = Path(__file__).resolve().parents[2]


@contextmanager
def serve(app, **transport):
    server = uvicorn.Server(uvicorn.Config(app, lifespan='off', log_level='error', **transport))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 10
        while not server.started and thread.is_alive() and time.monotonic() < deadline:
            time.sleep(0.025)
        if not server.started:
            raise RuntimeError('Local test service did not start')
        yield
    finally:
        server.should_exit = True
        thread.join(10)


@unittest.skipUnless(os.getenv('ENGLISH_LEARNING_PACKAGE'), 'Requires a built English plugin archive')
class PackagedEnglishTests(PluginDatabaseCase):
    def test_installed_learning_keeps_existing_records_and_creates_no_generation_jobs(self):
        package = inspect_package(os.environ['ENGLISH_LEARNING_PACKAGE'])
        manifest = package['manifest']
        self.plugin_id = manifest['id']
        self.assertEqual(self.plugin_id, 'english-learning')
        self.assertEqual(manifest['tasks'], [])
        self.assertEqual(manifest['capabilities'], ['plugin.private-state'])
        root = Path(self.temp.name) / 'installed'
        scratch = self.enterContext(tempfile.TemporaryDirectory(prefix='el-sdk-', dir='/tmp'))
        self.enterContext(patch.dict(os.environ, LELE_PLUGIN_ROOT=str(root), LELE_PLUGIN_SOCKET_ROOT=scratch))
        prepare_release(package, root)
        release = self.service.transaction(lambda cur: register_release(
            cur, manifest, artifact_sha256=package['sha256'], source_commit=package['descriptor']['sourceCommit'],
            config_schema=package['configSchema'], activate=True))
        self.publish()
        self.assertTrue(self.install()['effectiveEnabled'])
        child = self.a['id']

        def transact(callback):
            return self.service.transaction(lambda cur: callback(cur, active_context(cur, self.plugin_id, child)))

        def legacy_import(kind, entries):
            batch = domain.handle(transact, 'import', {'kind': kind, 'entries': entries, 'operationId': str(uuid4())})
            return transact(lambda cur, scope: private_store.get(
                cur, scope, domain.BATCH, batch['batchId'])['payload']['createdIds'][0])

        bat = legacy_import('word', ['bat'])
        dialogue = legacy_import('dialogue', ["What color is it? It's red."])
        domain.handle(transact, 'mark', {'id':bat, 'mark':'已学会', 'operationId':str(uuid4())})
        domain.handle(transact, 'edit', {'id':dialogue, 'version':1, 'operationId':str(uuid4()),
            'content':{'turns':[
                {'role':'A', 'en':'What color is it?', 'zh':'它是什么颜色？'},
                {'role':'B', 'en':"It's red.", 'zh':'它是红色的。'},
            ]}})
        legacy = transact(lambda cur, scope: private_store.get(cur, scope, domain.ITEM, dialogue))
        legacy['payload']['source'] = "\r\n\t\r\nWhat color is it? It's red.\r\n"
        legacy = transact(lambda cur, scope: private_store.put(
            cur, scope, domain.ITEM, dialogue, legacy['payload'], expected_revision=legacy['revision']))
        edited_sentence = ('  Mrs Friendly: I packed my notebook.\nMr Very Friendly：I’ll bring the pencils.\n'
                           'We can read by the window.\nThe library opens after breakfast.\n'
                           'Remember to bring your library card.\nSee you there.  ')
        pasted_sentence = '\r\n\t\r\n' + edited_sentence.replace('\n', '\r\n\u3000\r\n', 1) + '\r\n \r\n'
        self.enterContext(patch.object(domain, 'WORD_BOOK_PAGE_SIZE', 2))

        app = runtime_app(self.path, root)
        runtime = app.state.runtime
        self.addCleanup(runtime.close)
        self.enterContext(serve(app, uds=str(socket_root(root) / 'control.sock')))
        origin = self.service.config['parent_origin']
        client = self.enterContext(TestClient(parent_app(self.path), base_url=origin))

        def request(route, body=None, actor='owner'):
            token, csrf, _ = self.sessions[actor]
            response = client.request('GET' if body is None else 'POST',
                f'/api/children/{child}/plugins/english-learning/runtime/{route}',
                json=body, headers={'cookie': f'lele_parent={token}', 'origin': origin,
                    'x-csrf-token': csrf, 'x-plugin-release': release['release_id'],
                    'x-plugin-frontend-api': '1.1'})
            response.raise_for_status()
            return response.json()

        saved_word, = request('wordbook', actor='member')['data']['words']
        self.assertEqual(saved_word.pop('importOrder')['index'], 0)
        self.assertEqual(saved_word, {'id':bat, 'source':'bat', 'mark':'会写', 'version':1,
                                     'printed':0, 'gloss':'', 'glossPollAfter':5})
        existing_sentence, = request('sentences', actor='member')['data']['sentences']
        self.assertEqual((existing_sentence['id'], existing_sentence['source'], existing_sentence['mark']),
                         (dialogue, "What color is it? It's red.", '待练习'))
        self.assertTrue(request('sentence-edit', {'operationId':str(uuid4()), 'id':dialogue,
            'version':existing_sentence['version'], 'source':'\n' + existing_sentence['source'] + '\n'})['ok'])
        unchanged_material = transact(lambda cur, scope: private_store.get(cur, scope, domain.ITEM, dialogue))
        self.assertEqual(unchanged_material['payload'], legacy['payload'])
        legacy = unchanged_material
        self.assertFalse(request('sentence-import', {'operationId':str(uuid4()), 'source':'\r\n\t \r\n\u3000'})['ok'])
        with self.assertRaises(HTTPStatusError) as rejected:
            request('wordbook', actor='outsider')
        self.assertEqual(rejected.exception.response.status_code, 403)
        with self.assertRaises(HTTPStatusError):
            request('sentences', actor='outsider')
        with self.assertRaises(HTTPStatusError) as rejected:
            request('sentence-practice', {'operationId':str(uuid4()), 'id':dialogue}, actor='outsider')
        self.assertEqual(rejected.exception.response.status_code, 403)
        with self.assertRaises(HTTPStatusError):
            request('wordbook-delete', {'operationId':str(uuid4()), 'id':bat, 'version':1}, actor='outsider')
        with self.assertRaises(HTTPStatusError):
            request('wordbook-mark', {'operationId':str(uuid4()), 'id':bat, 'mark':'会读'}, actor='outsider')
        with self.assertRaises(HTTPStatusError) as rejected:
            request('wordbook-print', {'operationId':str(uuid4()), 'ids':[bat]}, actor='outsider')
        self.assertEqual(rejected.exception.response.status_code, 403)
        for action in ('settings', 'library', 'settings-test', 'challenge-start', 'print', 'variant'):
            self.assertEqual(request(action, None if action in ('settings', 'library') else {})['error']['code'],
                             'invalid_route')
        mark = {'operationId':str(uuid4()), 'id':dialogue, 'mark':'已学会'}
        self.assertFalse(request('wordbook-mark', {**mark, 'mark':'会读'})['ok'])
        self.assertFalse(request('sentence-mark', {**mark, 'id':bat})['ok'])
        self.assertFalse(request('sentence-mark', {**mark, 'mark':'学习中'})['ok'])
        self.assertFalse(request('sentence-practice', {'operationId':str(uuid4()), 'id':bat})['ok'])
        self.assertFalse(request('wordbook-mark', {**mark, 'id':bat})['ok'])
        self.assertEqual(request('wordbook-mastery', {
            'operationId':str(uuid4()), 'id':bat, 'canRead':True})['error']['code'], 'invalid_route')

        if os.getenv('ENGLISH_LEARNING_BROWSER') == '1':
            # A very long translation must not change row heights when 中文翻译 toggles.
            long_gloss = ('n. 蝙蝠；球棒，球拍；击球手，击球员；[马球] 球棒；[纺织] 棉卷，毛卷；[俚语] 姑娘，女人；'
                          '[口语] 一段路程；[口语] 一阵（工作或活动）；v. 用球棒击球；[口语] 轮到击球；'
                          '详细讨论，详细审议；[法律] 判决，裁定；vi. 眨眼，眯眼；轻拍，轻击')
            data = fake_fetch('bat', 'core', 0)
            data['commonMeanings'] = [{'pos': 'n.', 'zh': long_gloss}]
            transact(lambda cur, scope: private_store.put(
                cur, scope, dictionary.CACHE['core'], bat,
                {'version': 1, 'formatVersion': 2, 'data': data}))
            parent = parent_app(self.path)
            with socket.socket() as port_probe:
                port_probe.bind(('127.0.0.1', 0))
                port = port_probe.getsockname()[1]
            browser_origin = f'http://127.0.0.1:{port}'
            parent.state.service.config['parent_origin'] = browser_origin
            with serve(parent, host='127.0.0.1', port=port):
                subprocess.run(['node', 'tests/browser/english_learning_acceptance.cjs'], cwd=ROOT,
                    input=json.dumps({'origin':browser_origin,'child':child,'cookie':self.sessions['owner'][0],
                                      'pastedSentence':pasted_sentence, 'editedSentence':edited_sentence}),
                    text=True, check=True, timeout=90)
            # Drop the scaffolding again so the scheduler below refetches bat as usual.
            record = transact(lambda cur, scope: private_store.get(
                cur, scope, dictionary.CACHE['core'], bat))
            transact(lambda cur, scope: private_store.delete(
                cur, scope, dictionary.CACHE['core'], bat, expected_revision=record['revision']))
        else:
            body = {'operationId':str(uuid4()), 'entries':['BAT','green apple','red pencil','GREEN APPLE']}
            first = request('wordbook-import', body)
            self.assertEqual(first, request('wordbook-import', body))
            self.assertEqual((first['data']['created'], first['data']['existing']), (2, 2))
            batch = transact(lambda cur, scope: private_store.get(
                cur, scope, domain.BATCH, first['data']['batchId']))
            green_apple, red_pencil = batch['payload']['createdIds']
            for identifier, status in [(green_apple, '会写'), (red_pencil, '会读')]:
                self.assertTrue(request('wordbook-mark', {
                    'operationId':str(uuid4()), 'id':identifier, 'mark':status})['ok'])
            saved = {'operationId':str(uuid4()), 'source':pasted_sentence}
            first = request('sentence-import', saved)
            self.assertEqual(first, request('sentence-import', saved))
            self.assertEqual(first['data']['created'], 1)
            sentences = request('sentences')['data']['sentences']
            sentence = next(item for item in sentences if item['source'] == edited_sentence)
            self.assertTrue(request('sentence-mark', {**mark, 'id':sentence['id'],
                'operationId':str(uuid4())})['ok'])

        first_page = request('wordbook')['data']
        next_page = request('wordbook', {'cursor':first_page['nextCursor']})['data']
        self.assertIsNone(next_page['nextCursor'])
        words = {word['source']:word for word in first_page['words'] + next_page['words']}
        self.assertEqual(set(words), {'bat', 'green apple', 'red pencil'})
        self.assertEqual({source: word['mark'] for source, word in words.items()},
                         {'bat': '会写', 'green apple': '会写', 'red pencil': '会读'})
        if os.getenv('ENGLISH_LEARNING_BROWSER') == '1':
            self.assertEqual({source: word['printed'] for source, word in words.items()},
                             {'bat': 0, 'green apple': 2, 'red pencil': 2})
        for word in ('green apple', 'red pencil'):
            saved = transact(lambda cur, scope: private_store.get(cur, scope, domain.ITEM, words[word]['id']))
            self.assertEqual(saved['payload']['tasks'], [])
        self.assertEqual(legacy, transact(lambda cur, scope: private_store.get(cur, scope, domain.ITEM, dialogue)))
        sentences = request('sentences')['data']['sentences']
        self.assertCountEqual([item['source'] for item in sentences], ["What color is it? It's red.", edited_sentence])
        sentence = next(item for item in sentences if item['source'] == edited_sentence)
        self.assertEqual(sentence['mark'], '已学会')
        if os.getenv('ENGLISH_LEARNING_BROWSER') == '1':
            self.assertEqual(sentence['practiced'], 2)
            self.assertIsNotNone(sentence['lastPracticedAt'])
        duplicate = request('sentence-import', {'operationId':str(uuid4()), 'source':' '.join(edited_sentence.split())})
        self.assertEqual((duplicate['data']['created'], duplicate['data']['existing']), (0, 1))
        saved = transact(lambda cur, scope: private_store.get(cur, scope, domain.ITEM, sentence['id']))
        self.assertEqual(saved['payload']['source'], edited_sentence)
        self.assertEqual(saved['payload']['tasks'], [])
        self.assertEqual(runtime.scheduler.schedule_due(), 0)
        self.assertFalse(runtime.scheduler.run_one(self.plugin_id))
        lookup = {'id': bat, 'version': 1, 'section': 'core'}
        with self.assertRaises(HTTPStatusError):
            request('wordbook-detail', lookup, actor='outsider')
        self.assertFalse(request('wordbook-detail', {**lookup, 'source': 'other'})['ok'])
        self.assertFalse(request('wordbook-detail', {**lookup, 'id': dialogue})['ok'])

        # The real scheduler only sees committed new/changed words. Never use the network here.
        with patch.object(dictionary, '_fetch', side_effect=fake_fetch) as fetch:
            runtime.start()
            try:
                deadline = time.monotonic() + 9
                while time.monotonic() < deadline:
                    cached = transact(lambda cur, scope: [private_store.get(
                        cur, scope, dictionary.CACHE['core'], word['id']) for word in words.values()])
                    if sum(bool(record) for record in cached) == 3:
                        break
                    time.sleep(.1)
            finally:
                runtime.stopped.set()
                runtime.thread.join(3)
                if runtime.dictionary_lookup:
                    runtime.dictionary_lookup.result(timeout=7)
            self.assertCountEqual([call.args[0] for call in fetch.call_args_list],
                                  ['bat', 'green apple', 'red pencil'])
            self.assertIsNotNone(transact(lambda cur, scope: private_store.get(
                cur, scope, dictionary.CACHE['core'], bat)))
            saved = words['green apple']
            entry = request('wordbook-detail', dict(id=saved['id'], version=saved['version'], section='core'),
                            actor='member')
            self.assertEqual(entry['data']['state'], 'matched')
            self.assertEqual(fetch.call_count, 3)

        if os.getenv('ENGLISH_LEARNING_BROWSER') == '1' or os.getenv('ENGLISH_DICTIONARY_BROWSER') == '1':
            live = os.getenv('ENGLISH_DICTIONARY_LIVE') == '1'
            if not live:
                self.enterContext(patch.object(dictionary, '_fetch', side_effect=fake_fetch))
            self.enterContext(patch.object(domain, 'WORD_BOOK_PAGE_SIZE', 250))
            samples = ['record', 'school', 'classroom', 'bass', 'read', 'wind', 'lead', 'close', 'bank',
                       'tomato', 'yellow', 'orange', 'man', 'look up', 'play basketball', 'appple']
            request('wordbook-import', {'operationId': str(uuid4()), 'entries': samples})
            if not live:
                # Exercise a persisted 1.0.42 entry without explicit headword fields.
                classroom = next(w for w in request('wordbook')['data']['words'] if w['source'] == 'classroom')
                old = fake_fetch('classroom', 'core', 0)
                old.pop('headwordPhones')
                transact(lambda cur, scope: private_store.put(
                    cur, scope, dictionary.CACHE['core'], classroom['id'],
                    {'version': classroom['version'], 'formatVersion': 2, 'data': old}))
                # Let the worker fill the list columns before the browser reads them.
                for _ in range(24):
                    dictionary.prefetch_one(self.service)
            parent = parent_app(self.path)
            with socket.socket() as port_probe:
                port_probe.bind(('127.0.0.1', 0))
                port = port_probe.getsockname()[1]
            browser_origin = f'http://127.0.0.1:{port}'
            parent.state.service.config['parent_origin'] = browser_origin
            with serve(parent, host='127.0.0.1', port=port):
                subprocess.run(['node', 'tests/browser/english_dictionary_acceptance.cjs'], cwd=ROOT,
                    input=json.dumps({'origin': browser_origin, 'child': child, 'cookie': self.sessions['owner'][0],
                                      'live': live}), text=True, check=True, timeout=100)

        self.check_large_wordbook(request, transact, legacy_import)

    def check_large_wordbook(self, request, transact, legacy_import):
        # Non-BMP characters cost 12 bytes each on the actual ASCII-escaped worker wire.
        # Even after shortening the gloss, this page must split before the row limit.
        sources = [f'oversize {i}' for i in range(250)]
        for offset in range(0, len(sources), 100):
            legacy_import('word', sources[offset:offset + 100])
        gloss = '𠮷' * 800
        def seed(cur, scope):
            cur.execute("""SELECT record_id FROM lele.plugin_private_records
                WHERE child_id=%s AND plugin_id=%s AND collection=%s AND payload->>'source'=ANY(%s)""",
                (scope['child_id'], scope['plugin_id'], domain.ITEM, sources))
            keys = [key for key, in cur.fetchall()]
            data = fake_fetch('school', 'core', 0)
            data['commonMeanings'] = [{'pos': '', 'zh': gloss}]
            for index, key in enumerate(keys):
                payload = dict(version=1, formatVersion=2, data=data)
                if index % 2:
                    payload['brief'] = {'gloss': gloss}
                private_store.put(cur, scope, dictionary.CACHE['core'], key, payload)
            return keys
        keys = transact(seed)
        self.assertEqual(len(keys), 250)
        with patch.object(domain, 'WORD_BOOK_PAGE_SIZE', 250):
            first = request('wordbook')['data']
            self.assertLess(len(first['words']), 250)
            self.assertEqual(first['nextCursor'], first['words'][-1]['id'])
            second = request('wordbook', {'cursor': first['nextCursor']})['data']
        self.assertIsNone(second['nextCursor'])
        rows = [w for w in first['words'] + second['words'] if w['source'].startswith('oversize ')]
        self.assertCountEqual([w['id'] for w in rows], keys)
        self.assertEqual({w['gloss'] for w in rows}, {gloss[:383] + '…'})
        detail = request('wordbook-detail', dict(id=keys[0], version=1, section='core'))['data']
        self.assertEqual(detail['commonMeanings'][0]['zh'], gloss)
