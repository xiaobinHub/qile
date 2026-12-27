"""Exercise the domain and generation fences with disposable PostgreSQL records."""
import json
import time
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from unittest.mock import patch
from uuid import uuid4

from lele_growth.english_learning import domain, domain_challenges, domain_items, generation
from lele_growth.plugins import private_store
from lele_growth.plugins.policy import active_context
from tests.backend.test_plugin_lifecycle import PluginDatabaseCase


def uid():
    return str(uuid4())


def sense(meaning, example='It is here.'):
    return {'pos': 'n.', 'zh': meaning, 'example': example, 'translation': '它在这里。'}


class EnglishDomainTests(PluginDatabaseCase):
    def setUp(self):
        super().setUp()
        self.publish()
        self.install()

    def transact(self, fn, child=None, plugin=None, configure=True):
        def work(cur):
            scope = active_context(cur, plugin or self.plugin_id, (child or self.a)['id'])
            return fn(cur, {**scope, 'canConfigure': configure})
        return self.service.transaction(work)

    def run_action(self, action, op=None, **payload):
        return domain.handle(self.transact, action, dict(operationId=op or uid(), **payload))

    def library(self, **payload):
        return domain.handle(self.transact, 'library', payload)

    def items(self):
        return {i['source']: i for i in self.library()['items']}

    def add(self, *sources, kind='word', op=None):
        return self.run_action('import', op, kind=kind, entries=list(sources))

    def get(self, collection, key):
        return self.transact(lambda cur, scope: private_store.get(cur, scope, collection, key))

    def put(self, collection, key, value):
        return self.transact(lambda cur, scope: private_store.put(cur, scope, collection, key, value))

    def test_import_batches_replay_scope_validation_and_quota_under_contention(self):
        op = uid()
        with ThreadPoolExecutor(2) as executor:
            attempts = [executor.submit(self.add, ' Bat ', 'bat', 'Kite', op=op) for _ in range(2)]
            self.assertEqual([f.result() for f in attempts], [{'batchId': op, 'created': 2, 'existing': 1}] * 2)
        items = self.items()
        self.assertEqual(set(items), {'Bat', 'Kite'})
        bat = items['Bat']
        self.assertEqual((bat['version'], bat['content'], bat['media'], bat['tasks']),
                         (1, {}, {}, [{'key': 'text', 'state': 'queued'}]))
        self.assertEqual(bat['batchId'], op)
        self.assertEqual(self.get(domain.BATCH, op)['payload']['createdAt'], bat['createdAt'])
        self.run_action('mark', id=bat['id'], mark='已学会')
        self.assertEqual(self.add('bat')['existing'], 1)
        self.assertEqual(self.items()['Bat']['mark'], '已学会')
        self.assert_kind('english_operation_conflict', lambda: self.add('owl', op=op))
        self.assert_kind('VALIDATION_ERROR', lambda: self.add('owl', '  '))
        self.assert_kind('VALIDATION_ERROR', lambda: self.add('owl', op='invalid'))
        self.assert_kind('VALIDATION_ERROR', lambda: self.run_action('mark', id=bat['id'], paused='true'))
        self.assert_kind('VALIDATION_ERROR', lambda: self.library(cursor='bad'))
        self.assertTrue(self.library()['canConfigure'])
        self.assertFalse(domain.handle(lambda fn: self.transact(fn, configure=False), 'library', {})['canConfigure'])
        with patch.object(domain, 'MAX_ITEMS', 3), ThreadPoolExecutor(2) as executor:
            attempts = [executor.submit(self.add, word) for word in ('fox', 'hen')]
            outcomes = [f.exception() for f in attempts]
            self.assertEqual([e.kind for e in outcomes if e], ['english_item_quota'])
        self.assertEqual(len(self.items()), 3)
        self.install(child=self.b)
        other = lambda fn: self.transact(fn, child=self.b)
        self.assertEqual(domain.handle(other, 'library', {})['items'], [])
        self.assert_kind('english_record_not_found', lambda: domain.handle(other, 'mark',
                         {'operationId': uid(), 'id': bat['id'], 'paused': True}))
        self.assertEqual(domain.handle(other, 'import', {'operationId': op, 'kind': 'word',
                         'entries': ['one']})['created'], 1)
        # A second installation on the same child cannot see the first plugin's rows.
        self.plugin_id = 'test-' + uid()[:8]
        self.register()
        self.publish()
        self.install()
        self.assertEqual(self.library()['items'], [])

    def test_wordbook_keeps_separate_reading_and_writing_changes(self):
        self.add('apple', 'bat')
        apple, bat = (self.items()[source]['id'] for source in ('apple', 'bat'))
        self.run_action('mark', id=apple, mark='学习中')
        self.run_action('mark', id=bat, mark='已学会')

        def skills():
            return {word['source']: (word['canRead'], word['canWrite']) for word in
                    domain.handle(self.transact, 'wordbook', {})['words']}

        self.assertEqual(skills(), {'apple': (False, False), 'bat': (True, True)})
        op = uid()
        with ThreadPoolExecutor(2) as executor:
            read = executor.submit(self.run_action, 'wordbook-mastery', op, id=apple, canRead=True)
            write = executor.submit(self.run_action, 'wordbook-mastery', id=apple, canWrite=True)
            self.assertEqual([read.result(), write.result()], [{'id':apple}, {'id':apple}])
        self.assertEqual(skills()['apple'], (True, True))
        self.run_action('wordbook-mastery', id=apple, canRead=False)
        self.run_action('wordbook-mastery', op, id=apple, canRead=True)
        self.run_action('wordbook-mastery', id=bat, canWrite=False)
        self.assertEqual(skills(), {'apple': (False, True), 'bat': (True, False)})

    def test_wordbook_status_projects_legacy_records_and_saves_one_choice(self):
        self.add('apple', 'bat', 'crow', 'duck', 'eagle', 'fox')
        ids = {source: item['id'] for source, item in self.items().items()}
        self.run_action('wordbook-mark', id=ids['bat'], mark='重点练习')
        self.run_action('wordbook-mark', id=ids['crow'], mark='已学会')
        self.run_action('wordbook-mastery', id=ids['duck'], canRead=True, canWrite=True)
        self.run_action('wordbook-mastery', id=ids['eagle'], canRead=True)
        self.run_action('wordbook-mastery', id=ids['fox'], canWrite=True)

        def transact(callback):
            def work(cur, scope):
                manifest = {**scope['manifest'], 'platformApi': {'major': 1, 'minMinor': 16}}
                return callback(cur, {**scope, 'manifest': manifest})
            return self.transact(work)

        def words():
            return {word['source']: word for word in domain.handle(transact, 'wordbook', {})['words']}

        ids_before = {key: self.get(domain.ITEM, key) for key in ids.values()}
        self.assertEqual({source: word['mark'] for source, word in words().items()},
                         {'apple': '生词', 'bat': '学习中', 'crow': '会写', 'duck': '会写',
                          'eagle': '会读', 'fox': '会写'})
        self.assertEqual({key: self.get(domain.ITEM, key) for key in ids.values()}, ids_before)
        added = domain.handle(transact, 'wordbook-import', {'operationId': uid(), 'entries': ['Gull', 'CROW']})
        self.assertEqual((added['created'], added['existing']), (1, 1))
        loaded = words()
        self.assertEqual(loaded['Gull']['mark'], '生词')
        self.assertEqual(loaded['crow']['mark'], '会写')
        key = loaded['Gull']['id']
        for mark in ('会写', '会读', '学习中', '生词'):
            saved = domain.handle(transact, 'wordbook-mark', {'operationId': uid(), 'id': key, 'mark': mark})
            word = words()['Gull']
            self.assertEqual((saved['id'], word['mark'], word['version']), (key, mark, 1))
            self.assertTrue({'canRead', 'canWrite'}.isdisjoint(word))
            old_view = next(w for w in domain.handle(self.transact, 'wordbook', {})['words'] if w['id'] == key)
            self.assertEqual((old_view['canRead'], old_view['canWrite']), (mark == '会读', mark == '会写'))
        self.assert_kind('VALIDATION_ERROR', lambda: domain.handle(transact, 'wordbook-mark', {
            'operationId': uid(), 'id': key, 'mark': ['会读', '会写']}))
        self.assert_kind('VALIDATION_ERROR', lambda: domain.handle(transact, 'wordbook-mastery', {
            'operationId': uid(), 'id': key, 'canRead': True, 'canWrite': True}))
        self.assertEqual(words()['Gull']['mark'], '生词')

    def test_wordbook_order_survives_pagination_continued_import_and_edits(self):
        with patch.object(domain, 'timestamp', side_effect=[
                '2026-01-01T09:00:00+00:00', '2026-01-01T10:00:00+00:00',
                '2026-01-01T11:00:00+00:00', '2026-01-01T12:00:00+00:00']):
            legacy = self.add('zebra', 'ant')['batchId']
            first = self.run_action('wordbook-import', entries=['whale', 'ant', 'bee'])
            recent = self.run_action('wordbook-import', entries=['cat'])['batchId']
            later = self.run_action('wordbook-import', entries=['bear', 'apple'],
                                    previousBatchId=first['continuationBatchId'])
        self.assertEqual((first['created'], first['existing'], later['created']), (2, 1, 2))
        zebra = self.items()['zebra']['id']
        self.run_action('wordbook-edit', id=zebra, version=1, source='zooplankton')

        words = {}
        with patch.object(domain, 'WORD_BOOK_PAGE_SIZE', 2):
            cursor = ''
            while cursor is not None:
                page = domain.handle(self.transact, 'wordbook', {'cursor': cursor})
                for word in page['words']:
                    self.assertNotIn(word['source'], words)
                    words[word['source']] = word['importOrder']
                cursor = page['nextCursor']
        self.assertEqual(words, {
            'cat': {'at': '2026-01-01T11:00:00.000000+00:00', 'batchId': recent, 'index': 0},
            **{source: {'at': '2026-01-01T10:00:00.000000+00:00', 'batchId': first['batchId'], 'index': index}
               for index, source in enumerate(['whale', 'bee', 'bear', 'apple'])},
            **{source: {'at': '2026-01-01T09:00:00.000000+00:00', 'batchId': legacy, 'index': index}
               for index, source in enumerate(['zooplankton', 'ant'])},
        })

    def test_wordbook_print_counts_large_sheets_and_replays_once(self):
        first = self.run_action('wordbook-import', entries=[f'word {index}' for index in range(100)])
        second = self.run_action('wordbook-import', entries=['extra word'])
        first_ids = self.get(domain.BATCH, first['batchId'])['payload']['createdIds']
        last_ids = self.get(domain.BATCH, second['batchId'])['payload']['createdIds']
        self.run_action('print', ids=[first_ids[0]])
        dialogue = self.add('Hello there.', kind='dialogue')
        dialogue_ids = self.get(domain.BATCH, dialogue['batchId'])['payload']['createdIds']
        ids = first_ids + last_ids + dialogue_ids + [uid()]
        op = uid()
        with ThreadPoolExecutor(2) as executor:
            retries = [executor.submit(self.run_action, 'wordbook-print', op, ids=ids) for _ in range(2)]
            self.assertEqual([result.result() for result in retries], [{'recorded': 101}] * 2)
        self.assertEqual(self.run_action('wordbook-print', ids=last_ids), {'recorded': 1})
        counts = {word['id']: word['printed'] for word in
                  domain.handle(self.transact, 'wordbook', {})['words']}
        self.assertEqual(counts, {**dict.fromkeys(first_ids, 1), first_ids[0]: 2, last_ids[0]: 2})
        self.assertEqual(self.get(domain.ITEM, dialogue_ids[0])['payload']['printed'], 0)

    def test_book_edits_and_deletions_keep_marks_and_historical_sheets(self):
        self.add('apple', 'pear')
        self.add('Hello.', kind='dialogue')
        apple, hello = (self.items()[source]['id'] for source in ('apple', 'Hello.'))
        self.run_action('wordbook-mark', id=apple, mark='学习中')
        receipt = self.run_action('print', ids=[apple])['receipt']
        self.assert_kind('english_duplicate_source', lambda: self.run_action(
            'wordbook-edit', id=apple, version=1, source=' PEAR '))
        self.assert_kind('VALIDATION_ERROR', lambda: self.run_action('wordbook-delete', id=hello, version=1))
        self.run_action('wordbook-edit', id=apple, version=1, source='green apple')
        self.assertEqual(self.items()['green apple']['mark'], '学习中')
        self.assertEqual(self.items()['green apple']['tasks'], [])
        self.assert_kind('english_version_conflict', lambda: self.run_action('wordbook-delete', id=apple, version=1))
        self.run_action('sentence-mark', id=hello, mark='已学会')
        self.run_action('sentence-edit', id=hello, version=1, source='Hello.\nHow are you?')
        self.assertEqual(self.items()['Hello.\nHow are you?']['mark'], '已学会')
        self.assertEqual(self.items()['Hello.\nHow are you?']['tasks'], [])
        delete = uid()
        self.assertEqual(self.run_action('wordbook-delete', delete, id=apple, version=2), {'id':apple})
        self.assertEqual(self.run_action('wordbook-delete', delete, id=apple, version=2), {'id':apple})
        self.run_action('sentence-delete', id=hello, version=2)
        self.assertEqual(set(self.items()), {'pear'})
        result = self.run_action('practice-print', id=receipt['id'], done=[apple])['receipt']
        self.assertEqual(result['words'], receipt['words'])
        self.assertEqual(result['done'], [apple])
        self.assertEqual(self.run_action('wordbook-import', entries=['apple'])['created'], 1)

    def test_edit_preserves_unaffected_material_and_rejects_late_generation(self):
        self.add('bat', 'kite')
        key = self.items()['bat']['id']
        senses = [sense('蝙蝠'), sense('球棒', 'Hold a bat.')]
        old_questions = [{'prompt': 'What flies?', 'answer': 'A bat.'}]
        content = {'senses': senses, 'questions': old_questions}
        self.run_action('edit', id=key, version=1, content=content)
        item = self.get(domain.ITEM, key)['payload']
        for row in item['tasks']:
            row['state'] = 'ready'
            if row['key'] not in ('text', 'questions'):
                item['media'][row['key']] = '/media/' + row['key']
        old = {'id': key, 'key': 'example-1', 'token': uid(), 'version': 2}
        entry = next(t for t in item['tasks'] if t['key'] == old['key'])
        entry.update(state='saving', lease=old['token'], leaseUntil=time.time() + 60)
        chunk = {'id': uid(), 'chunks': 1}
        self.put(generation.STAGING, chunk['id'] + ':0', {'data': 'AA=='})
        item['_staged'] = {old['key']: chunk}
        self.put(domain.ITEM, key, item)
        public = self.items()['bat']
        self.assertNotIn('_staged', public)
        self.assertNotIn('lease', next(t for t in public['tasks'] if t['key'] == old['key']))
        content = deepcopy(content)
        content['senses'][1]['example'] = 'Swing the bat.'
        self.run_action('edit', id=key, version=2, content=content)
        self.assertFalse(generation._update(self.transact, old, lambda *_: self.fail('old completion executed')))
        updated = self.items()['bat']
        self.assertEqual(updated['version'], 3)
        self.assertEqual({t['key'] for t in updated['tasks'] if t['state'] == 'queued'}, {'example-1', 'questions'})
        self.assertEqual(set(updated['media']), {'uk', 'us', 'image-0', 'image-1', 'example-0'})
        self.assertNotIn('questions', updated['content'])
        self.assertIsNone(self.get(generation.STAGING, chunk['id'] + ':0'))
        self.assert_kind('english_version_conflict', lambda: self.run_action('edit', id=key, source='cat', version=2))
        self.assert_kind('english_duplicate_source', lambda: self.run_action('edit', id=key, source='Kite', version=3))
        self.run_action('edit', id=key, source='cat', version=3)
        cat = self.items()['cat']
        self.assertEqual((cat['content'], cat['media'], cat['tasks']), ({}, {}, [{'key': 'text', 'state': 'queued'}]))

    def test_retry_reuses_failed_stage_regenerate_replaces_and_fences_inflight(self):
        self.add('fox')
        key = self.items()['fox']['id']
        self.run_action('edit', id=key, version=1, content={'senses': [sense('狐狸')]})
        item = self.get(domain.ITEM, key)['payload']
        stage = {'id': uid(), 'chunks': 1}
        self.put(generation.STAGING, stage['id'] + ':0', {'data': 'AA=='})
        item['_staged'] = {'image-0': stage}
        item['media']['image-0'] = '/media/old-image'
        for t in item['tasks']:
            if t['key'] == 'image-0':
                t.update(state='failed', detail='保存失败')
            if t['key'] == 'uk':
                t.update(state='running', lease=uid(), leaseUntil=time.time() + 60)
        self.put(domain.ITEM, key, item)
        self.run_action('retry', id=key, key='image-0')
        self.run_action('retry', id=key, key='image-0')
        after = self.get(domain.ITEM, key)['payload']
        self.assertEqual(after['version'], 2)
        self.assertEqual(after['_staged'], {'image-0': stage})
        self.assertEqual(next(t for t in after['tasks'] if t['key'] == 'uk'), next(t for t in item['tasks'] if t['key'] == 'uk'))
        image = next(t for t in after['tasks'] if t['key'] == 'image-0')
        self.assertEqual(image, {'key': 'image-0', 'state': 'queued'})
        image.update(state='saving', lease=uid(), leaseUntil=time.time()+60)
        self.put(domain.ITEM, key, after)
        self.run_action('regenerate', id=key, key='image-0')
        after = self.get(domain.ITEM, key)['payload']
        self.assertEqual(after['version'], 2)
        late = {'id':key, 'key':'image-0', 'token': image['lease'], 'version': 2}
        self.assertFalse(generation._update(self.transact, late, lambda *_: self.fail('superseded lease committed')))
        self.assertEqual(after['media']['image-0'], '/media/old-image')
        self.assertFalse(after['_staged'])
        self.assertIsNone(self.get(generation.STAGING, stage['id'] + ':0'))
        self.assert_kind('VALIDATION_ERROR', lambda: self.run_action('retry', id=key, key='example-23'))
        self.run_action('regenerate', id=key, key='text')
        reopened = self.items()['fox']
        self.assertEqual(reopened['tasks'][0], {'key': 'text', 'state': 'queued'})
        self.assertEqual(reopened['content'], item['content'])
        self.assertEqual(reopened['media'], item['media'])
        uk = next(t for t in after['tasks'] if t['key'] == 'uk')
        sibling = {'id':key, 'key':'uk', 'token': uk['lease'], 'version': 2}
        self.assertTrue(generation._update(self.transact, sibling, lambda cur, scope, item, task: task.update(state='ready')))

    def test_heteronym_edit_only_requeues_changed_accent_and_removes_inherited_audio(self):
        self.add('wind')
        key = self.items()['wind']['id']
        content = {'ipaUK': '/wɪnd/', 'ipaUS': '/wɪnd/', 'senses': [
            {**sense('风'), 'ipaUK': '/wɪnd/'},
            {**sense('缠绕'), 'ipaUK': '/waɪnd/', 'ipaUS': '/waɪnd/'}],
            'questions': [{'prompt': 'What blows?', 'answer': 'Wind.'}]}
        self.run_action('edit', id=key, version=1, content=content)
        item = self.get(domain.ITEM, key)['payload']
        keys = {t['key'] for t in item['tasks']}
        self.assertEqual(keys & {'uk-0', 'us-0', 'uk-1', 'us-1'}, {'uk-1', 'us-1'})
        for t in item['tasks']:
            t['state'] = 'ready'
            if t['key'] not in ('text', 'questions'):
                item['media'][t['key']] = '/media/' + t['key']
        self.put(domain.ITEM, key, item)
        content['senses'][1]['ipaUK'] = '/waind/'
        self.run_action('edit', id=key, version=2, content=content)
        updated = self.items()['wind']
        self.assertEqual([t['key'] for t in updated['tasks'] if t['state'] != 'ready'], ['uk-1'])
        self.assertEqual(updated['media'], {k: v for k, v in item['media'].items() if k != 'uk-1'})
        content['senses'][1]['ipaUK'] = content['ipaUK']
        self.run_action('edit', id=key, version=3, content=content)
        updated = self.items()['wind']
        self.assertNotIn('uk-1', [t['key'] for t in updated['tasks']])
        self.assertEqual(updated['media']['us-1'], '/media/us-1')
        self.assertEqual(updated['content']['questions'], content['questions'])

    def test_pasted_sentences_match_existing_text_across_unicode_whitespace(self):
        original = 'A book\u00a0on the desk.\nThe CAFÉ\u202fopens\u3000soon.'
        batch = self.run_action('sentence-import', source=original)
        card, = self.get(domain.BATCH, batch['batchId'])['payload']['createdIds']
        plain = 'a book on the desk.  The café opens soon.'
        for pasted in (original, plain, plain.replace(' ', '\t')):
            with self.subTest(pasted=pasted):
                result = self.run_action('sentence-import', source=pasted)
                self.assertEqual((result['created'], result['existing']), (0, 1))
                self.assertEqual(self.get(domain.BATCH, result['batchId'])['payload']['existingIds'], [card])
        self.assertEqual(self.get(domain.ITEM, card)['payload']['source'], original)

        second = self.run_action('sentence-import', source='A book on the shelf.')
        other, = self.get(domain.BATCH, second['batchId'])['payload']['createdIds']
        self.assert_kind('english_duplicate_source', lambda: self.run_action(
            'sentence-edit', id=other, version=1, source=plain))

    def test_dialogue_variants_and_results_remain_separate(self):
        self.add('What color is it?', kind='dialogue')
        original = self.items()['What color is it?']
        card = original['id']
        self.run_action('mark', id=card, paused=True)
        op = uid()
        variant = self.run_action('variant', op, id=card)['id']
        self.assertEqual(variant, self.run_action('variant', op, id=card)['id'])
        copy = self.get(domain.ITEM, variant)['payload']
        self.assertEqual((copy['variantOf'], copy['batchId'], copy['content'], copy['paused']), (card, op, {}, False))
        public = next(i for i in self.library()['items'] if i['id'] == variant)
        self.assertEqual(public['createdAt'], self.get(domain.BATCH, op)['payload']['createdAt'])
        result = uid()
        for _ in range(2):
            self.run_action('dialogue-result', result, id=variant, result='hinted')
        public = next(i for i in self.library()['items'] if i['id'] == variant)
        self.assertEqual((public['practiced'], public['lastResult']), (1, 'hinted'))
        self.assertEqual(public['lastPracticedAt'], self.get(domain.DIALOGUE_RESULT, result)['payload']['createdAt'])
        self.assertEqual(self.get(domain.ITEM, card)['payload']['practiced'], 0)

    def test_sentence_practice_appends_each_attempt_and_deduplicates_retries(self):
        self.add('The desk is blue.', 'The door is red.', kind='dialogue')
        card = self.items()['The desk is blue.']['id']
        self.run_action('dialogue-result', id=card, result='again')
        previous = self.items()['The desk is blue.']['lastPracticedAt']
        first, second = uid(), uid()
        with ThreadPoolExecutor(3) as executor:
            attempts = [executor.submit(self.run_action, 'sentence-practice', op, id=card)
                        for op in (first, second, first)]
            reports = [attempt.result() for attempt in attempts]
        self.assertEqual(reports[0], reports[2])
        self.assertEqual({report['practiced'] for report in reports}, {2, 3})
        for op, report in zip((first, second), reports):
            event = self.get(domain.DIALOGUE_RESULT, op)['payload']
            self.assertEqual(event, {'id': card, 'version': 1, 'createdAt': report['lastPracticedAt']})
            self.assertGreater(event['createdAt'], previous)

        latest = max(reports, key=lambda report: report['practiced'])
        cards = {item['source']: item for item in domain.handle(self.transact, 'sentences', {})['sentences']}
        self.assertEqual(cards['The desk is blue.']['mark'], '重点练习')
        self.assertEqual(cards['The desk is blue.']['practiced'], 3)
        self.assertEqual(cards['The desk is blue.']['lastPracticedAt'], latest['lastPracticedAt'])
        self.assertEqual(cards['The door is red.']['practiced'], 0)
        self.assertIsNone(cards['The door is red.']['lastPracticedAt'])

    def test_dialogue_edit_rebuilds_scene_and_only_the_changed_line_audio(self):
        self.add('What color? Red.', kind='dialogue')
        key = self.items()['What color? Red.']['id']
        content = {'turns': [{'role': 'A', 'en': 'What color?', 'zh': '什么颜色？'},
                             {'role': 'B', 'en': 'Red.', 'zh': '红色。'}],
                   'scene': 'a red bag', 'questions': [{'prompt': 'What color?', 'answer': 'Red.'}]}
        self.run_action('edit', id=key, version=1, content=content)
        original = self.get(domain.ITEM, key)['payload']
        for t in original['tasks']:
            t['state'] = 'ready'
            if t['key'] not in ('text', 'questions'):
                original['media'][t['key']] = '/media/' + t['key']
        self.put(domain.ITEM, key, original)
        content['turns'][1].update(en='Blue.', zh='蓝色。')
        self.run_action('edit', id=key, version=2, content=content)
        updated = self.items()['What color? Red.']
        self.assertNotIn('scene', updated['content'])
        self.assertNotIn('questions', updated['content'])
        self.assertEqual(updated['media'], {'turn-0': '/media/turn-0'})
        self.assertEqual({t['key'] for t in updated['tasks'] if t['state'] == 'queued'}, {'image', 'turn-1', 'questions'})
        variant = self.run_action('variant', id=key)['id']
        self.assertIn('Blue.', self.get(domain.ITEM, variant)['payload']['source'])

    def test_receipt_snapshot_corrections_concurrency_and_atomic_rollback(self):
        self.add('bat', 'kite')
        bat, kite = (self.items()[name]['id'] for name in ('bat', 'kite'))
        op = uid()
        with ThreadPoolExecutor(2) as executor:
            futures = [executor.submit(self.run_action, 'print', op, ids=[bat, kite]) for _ in range(2)]
            a, b = (f.result()['receipt'] for f in futures)
        self.assertEqual(a, b)
        self.run_action('edit', id=bat, version=1, source='owl')
        self.assertEqual(self.library()['receipts'][0]['words'][0], {'id': bat, 'word': 'bat'})
        practice = uid()
        self.run_action('practice-print', practice, id=a['id'], done=[bat])
        self.run_action('practice-print', id=a['id'], done=[kite])
        # A stale replay returns its historic response without undoing the correction.
        self.assertEqual(self.run_action('practice-print', practice, id=a['id'], done=[bat])['receipt']['done'], [bat])
        items = self.items()
        self.assertEqual((items['owl']['practiced'], items['kite']['practiced']), (0, 1))
        self.assert_kind('english_record_not_found', lambda: self.run_action('print', ids=[bat, uid()]))
        self.assert_kind('VALIDATION_ERROR', lambda: self.run_action('practice-print', id=a['id'], done=[uid()]))
        self.assertEqual(self.items()['owl']['printed'], 1)
        self.assertEqual(self.library()['receipts'][0]['done'], [kite])
        self.assertEqual(self.run_action('print', op, ids=[bat, kite])['receipt'], a)

    def test_frozen_five_with_unicode_wire_budget_overlap_and_completed_history(self):
        sources = ('bat', 'owl', 'kite', 'red', 'fox')
        self.add(*sources, 'no-material')
        self.assert_kind('english_challenge_shortage', lambda: self.run_action('challenge-start'))
        items = self.items()
        for source in sources:
            item = self.get(domain.ITEM, items[source]['id'])['payload']
            meanings = [sense(source + '义')]
            if source == 'owl':
                meanings.append(sense('鸟；bat义'))
            # Non-BMP UTF-8 expands threefold when escaped for the SDK.
            meanings[0]['translation'] = '🌍' * 15900
            item.update(content={'senses': meanings}, tasks=[{'key': 'text', 'state': 'ready'}])
            self.put(domain.ITEM, item['id'], item)
        op = uid()
        initial = self.run_action('challenge-start', op)['challenge']
        self.assertEqual(len(initial['words']), 5)
        self.assertEqual(self.run_action('challenge-start')['challenge'], initial)
        self.assertEqual(self.library()['challenge'], initial)
        self.assertLess(len(json.dumps({'ok': True, 'data': {'challenge': initial}})), 1024 * 1024)
        self.assertGreater(len(json.dumps(initial)), 900_000)
        ids = {i['id'] for i in initial['words']}
        self.assertEqual(set(q['target'] for q in initial['questions']), ids)
        for q in initial['questions']:
            self.assertIn(q['target'], q['choices'])
            self.assertTrue(set(q['choices']) <= ids)
            self.assertGreaterEqual(len(set(q['choices'])), 2)
            if q['target'] == items['bat']['id']:
                self.assertNotIn(items['owl']['id'], q['choices'])
        page = self.library()
        seen, cursor = [], None
        while True:
            self.assertLess(len(json.dumps({'ok': True, 'data': page})), 1024 * 1024)
            seen.extend(i['id'] for i in page['items'])
            cursor = page['nextCursor']
            if cursor is None:
                break
            page = self.library(cursor=cursor)
        self.assertCountEqual(seen, (i['id'] for i in items.values()))
        self.run_action('edit', id=items['bat']['id'], version=1, source='lime')
        state = initial
        stale = {'id': state['id'], 'phase': 'learn', 'index': 0}
        self.assert_kind('english_challenge_conflict', lambda: self.run_action('challenge-step', **{**stale, 'index': 1}))
        for index in range(5):
            state = self.run_action('challenge-step', id=state['id'], phase='learn', index=index)['challenge']
        self.assert_kind('english_challenge_conflict', lambda: self.run_action('challenge-step', **stale))
        self.assertEqual(self.library()['challenge'], state)
        self.assert_kind('VALIDATION_ERROR', lambda: self.run_action('challenge-step', id=state['id'], phase='quiz',
                                                                    index=0, answer=uid()))
        for index, question in enumerate(initial['questions']):
            answer = question['target'] if index else next(c for c in question['choices'] if c != question['target'])
            state = self.run_action('challenge-step', id=state['id'], phase='quiz', index=index, answer=answer)['challenge']
        self.assertEqual((state['phase'], state['index'], state['words']), ('result', 5, initial['words']))
        self.assertEqual(sum(answer == q['target'] for q, answer in zip(state['questions'], state['answers'])), 4)
        self.assertEqual(self.run_action('challenge-start', op)['challenge'], initial)
        self.assertEqual(self.library()['challenge'], state)
        self.run_action('edit', id=items['bat']['id'], version=2, content={'senses': [sense('绿柠檬')]})
        following = self.run_action('challenge-start')['challenge']
        self.assertNotEqual(following['id'], state['id'])
        self.assertEqual(self.get(domain_challenges.CHALLENGE, state['id'])['payload']['answers'], state['answers'])

    def test_library_pages_across_receipts_and_items(self):
        self.add('one', 'two')
        key = self.items()['one']['id']
        receipts = [self.run_action('print', ids=[key])['receipt']['id'] for _ in range(4)]
        with patch.object(domain, 'PAGE_SIZE', 2):
            page = self.library()
            items, found = [], []
            while True:
                items.extend(i['source'] for i in page['items'])
                found.extend(r['id'] for r in page['receipts'])
                if page['nextCursor'] is None:
                    break
                page = self.library(cursor=page['nextCursor'])
        self.assertCountEqual(items, ['one', 'two'])
        self.assertCountEqual(found, receipts)

    def test_concurrent_challenge_start_and_step_and_matching_beyond_first_page(self):
        self.add(*(f'word{i}' for i in range(domain.PAGE_SIZE + 5)))
        # Five usable words are on the second page. Only one has a distinct
        # first clue, which can serve as a distractor for all four others.
        page = self.library()
        last = self.library(cursor=page['nextCursor'])
        words = last['items']
        self.assertEqual(len(words), 5)
        for index, word in enumerate(words):
            self.run_action('edit', id=word['id'], version=1, content={'senses': [sense('果实' if index else '动物')]})
        with ThreadPoolExecutor(2) as executor:
            starts = [executor.submit(self.run_action, 'challenge-start') for _ in range(2)]
            first, second = [f.result()['challenge'] for f in starts]
            self.assertEqual(first, second)
            self.assertCountEqual((i['id'] for i in first['words']), (i['id'] for i in words))
            steps = [executor.submit(self.run_action, 'challenge-step', id=first['id'], phase='learn', index=0)
                     for _ in range(2)]
            errors = [f.exception() for f in steps]
            self.assertEqual([error.kind for error in errors if error], ['english_challenge_conflict'])
        self.assertEqual(self.library()['challenge']['index'], 1)

    def test_matching_finds_usable_subsets_when_first_five_have_no_safe_choices(self):
        # Only a pair and an independent three-way cycle have valid distractors.
        neighbors = ((), (2,), (1,), (4,), (5,), (3,))
        pool = [(i, {i}, set(range(len(neighbors))) - set(valid)) for i, valid in enumerate(neighbors)]
        group = domain_challenges.select_round(pool)
        self.assertEqual({word[0] for word in group}, {1, 2, 3, 4, 5})
        self.assertTrue(all(domain_challenges.options(word, group) for word in group))

    def test_regenerated_text_publishes_only_on_success_and_keeps_matching_claims(self):
        self.add('bat')
        key = self.items()['bat']['id']
        content = {'senses': [sense('蝙蝠')], 'questions': [{'prompt':'What flies?', 'answer':'A bat.'}]}
        self.run_action('edit', id=key, version=1, content=content)

        def set_claim(item, task_key, state='running'):
            entry = next(t for t in item['tasks'] if t['key'] == task_key)
            entry.update(state=state, lease=uid(), leaseUntil=time.time()+60)
            return {'id': key, 'key':task_key, 'token':entry['lease'], 'version':item['version']}

        item = self.get(domain.ITEM, key)['payload']
        item['media'] = {'uk':'/uk', 'example-0':'/example', 'image-0':'/image'}
        for t in item['tasks']:
            t['state'] = 'ready'
        unchanged = set_claim(item, 'uk')
        replaced = set_claim(item, 'example-0')
        self.put(domain.ITEM, key, item)
        self.run_action('regenerate', id=key, key='text')
        pending = self.get(domain.ITEM, key)['payload']
        work = set_claim(pending, 'text')
        self.put(domain.ITEM, key, pending)
        self.assertTrue(generation._update(self.transact, work, lambda c, s, i, t: generation._state(t, 'failed', '生成失败')))
        failed = self.items()['bat']
        self.assertEqual((failed['content'], failed['media'], failed['version']), (content, item['media'], 2))
        self.run_action('retry', id=key, key='text')
        pending = self.get(domain.ITEM, key)['payload']
        work = set_claim(pending, 'text')
        self.put(domain.ITEM, key, pending)
        self.assertTrue(generation._update(self.transact, work, generation._text_done(work, {'senses':[sense('蝙蝠', 'It flies.')]})))
        updated = self.items()['bat']
        self.assertEqual(updated['media'], {'uk':'/uk', 'image-0':'/image'})
        self.assertNotIn('questions', updated['content'])
        self.assertEqual(updated['version'], 3)
        self.assertEqual({t['key'] for t in updated['tasks'] if t['state'] == 'queued'}, {'questions','example-0'})
        self.assertFalse(generation._update(self.transact, replaced, lambda *_: self.fail('changed example committed')))
        self.assertTrue(generation._update(self.transact, unchanged, lambda c, s, i, t: generation._state(t,'ready')))
        # An identical regenerated lesson retains manually prepared questions.
        extra = {'questions':[{'prompt':'What flies?', 'answer':'A bat.'}]}
        self.run_action('edit', id=key, version=3, content=extra)
        self.run_action('regenerate', id=key, key='text')
        pending = self.get(domain.ITEM, key)['payload']
        work = set_claim(pending, 'text')
        self.put(domain.ITEM, key, pending)
        self.assertTrue(generation._update(self.transact, work, generation._text_done(work, {'senses':pending['content']['senses']})))
        final = self.items()['bat']
        self.assertEqual(final['version'], pending['version'])
        self.assertEqual(final['content']['questions'], extra['questions'])

    def test_receipt_checkbox_deltas_merge_over_concurrent_changes_and_replay(self):
        self.add('bat','kite','fox')
        items = self.items()
        bat, kite, fox = [items[name]['id'] for name in ('bat','kite','fox')]
        receipt = self.run_action('print', ids=[bat,kite,fox])['receipt']['id']
        self.run_action('practice-print', id=receipt, done=[fox])
        op = uid()
        with ThreadPoolExecutor(3) as executor:
            results = [executor.submit(self.run_action,'practice-print', op if changes == {bat:True} else uid(),
                                       id=receipt, changed=changes, done=[]) for changes in ({bat:True},{fox:False},{kite:True})]
            [f.result() for f in results]
        self.assertEqual(self.library()['receipts'][0]['done'], [bat,kite])
        self.assertEqual({s:i['practiced'] for s,i in self.items().items()}, {'bat':1,'kite':1,'fox':0})
        self.run_action('practice-print', id=receipt, changed={bat:False})
        self.run_action('practice-print', op, id=receipt, changed={bat:True}, done=[])
        self.assertEqual(self.run_action('practice-print', id=receipt, changed={})['receipt']['done'], [kite])
        for changes in ({uid():False}, {bat:1}, [bat]):
            self.assert_kind('VALIDATION_ERROR', lambda: self.run_action('practice-print', id=receipt, changed=changes))
        self.assertEqual(self.items()['bat']['practiced'], 0)

    def test_legacy_mixed_and_missing_challenge_snapshots(self):
        self.add('one','two','three','four','five')
        for source,item in self.items().items():
            self.run_action('edit', id=item['id'], version=1, content={'senses':[sense(source)]})
        first = self.run_action('challenge-start')['challenge']
        def migrate(cur, scope):
            for i in (0,1):
                word = first['words'][i]
                cur.execute("""UPDATE lele.plugin_private_records SET record_id=%s
                               WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=%s""",
                            (f"{first['id']}:{word['id']}", scope['child_id'], scope['plugin_id'],
                             domain_challenges.SNAPSHOT, f"{first['id']}:{i}"))
        self.transact(migrate)
        self.assertEqual(self.library()['challenge'], first)
        self.put(domain_challenges.SNAPSHOT, first['id'] + ':0', {**first['words'][0], 'source': 'conflicting snapshot'})
        self.assertIsNone(self.library()['challenge'])
        # A conflicting newer layout must not select another word in the same round.
        self.put(domain_challenges.SNAPSHOT, first['id'] + ':0', first['words'][1])
        self.assertEqual(self.run_action('challenge-start')['challenge'], first)
        self.put(domain_challenges.SNAPSHOT, first['id'] + ':2', first['words'][0])
        self.assertIsNone(self.library()['challenge'])
        self.assertEqual(len(self.library()['items']), 5)
        self.assert_kind('english_challenge_conflict', lambda: self.run_action('challenge-step', id=first['id'], phase='learn', index=0))
        second = self.run_action('challenge-start')['challenge']
        self.assertNotEqual(first['id'], second['id'])
        self.transact(lambda cur, scope: private_store.delete(cur, scope, domain_challenges.SNAPSHOT,
                      second['id'] + ':4', expected_revision=1))
        self.assertIsNone(self.library()['challenge'])
        third = self.run_action('challenge-start')['challenge']
        self.assertNotEqual(second['id'], third['id'])
        self.put(domain_challenges.CURRENT, 'challenge', {'id':uid()})
        self.assertIsNone(self.library()['challenge'])
        self.assertIsNotNone(self.run_action('challenge-start')['challenge'])

    def test_material_budget_preserves_lease_headroom_and_rolls_back_oversized_edit(self):
        self.add('bat')
        key = self.items()['bat']['id']
        # Each field is valid in isolation. UTF-8 byte length determines overall admission.
        large = [{**sense('义项'), 'translation':'🌍'*1000} for _ in range(14)]
        self.assert_kind('english_material_too_large', lambda: self.run_action(
                         'edit', id=key, version=1, content={'senses':large}))
        self.assertEqual(self.items()['bat']['version'], 1)
        self.run_action('edit', id=key, version=1, content={'senses':large[:10]})
        item = self.get(domain.ITEM, key)['payload']
        for t in item['tasks']:
            t.update(state='running', lease=uid(), leaseUntil=time.time()+60)
        self.put(domain.ITEM, key, item)
        self.assertLess(len(json.dumps(item, ensure_ascii=False).encode()), private_store.MAX_RECORD_BYTES)

    def test_generation_and_editor_share_exact_utf8_budget_and_expose_legacy_failure(self):
        item = domain_items.new_item('word', 'wind')
        item['tasks'] = [{'key': 'text', 'state': 'ready'}]
        item['content'] = {'senses': [sense('风')]}
        size = len(json.dumps(item, ensure_ascii=False).encode())
        room = private_store.MAX_RECORD_BYTES - domain_items.MATERIAL_HEADROOM - size
        item['content']['senses'][0]['translation'] += 'a' * room
        domain_items.validate_material_size(item)
        item['content']['senses'][0]['translation'] += 'a'
        self.assert_kind('english_material_too_large', lambda: domain_items.validate_material_size(item))

        item['tasks'][0]['state'] = 'failed'
        self.put(domain.ITEM, item['id'], item)
        detail = {'version': item['version'], 'key': 'text', 'detail': '教材空间不足，请缩短教材后重试。'}
        record_id = item['id'] + ':text'
        self.put(generation.FAILURES, record_id, detail)
        self.assertEqual(self.items()['wind']['tasks'][0]['detail'], detail['detail'])
        self.put(generation.FAILURES, record_id, {**detail, 'version': 100})
        self.assertNotIn('detail', self.items()['wind']['tasks'][0])
