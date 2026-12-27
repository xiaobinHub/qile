"""No external requests. The transport, bridge and worker use the same normaliser."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import os
from threading import Event
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs
from uuid import uuid4

import httpx

from lele_growth.child_service import ApiError
from lele_growth.english_learning import dictionary, domain, youdao
from lele_growth.plugins import private_store
from lele_growth.plugins.catalog import register_release
from lele_growth.plugins.policy import active_context
from tests.backend.test_plugin_lifecycle import PluginDatabaseCase
from tests.backend.test_plugin_manifest import manifest


def sample(word, section='core'):
    """Synthetic fixtures for installed browser tests as well as ordinary unit tests."""
    if word == 'appple':
        return dict(input=word, typos={'typo': [{'word': 'apple'}, {'word': 'ample'}]})
    speech = word.replace(' ', '+')
    simple = {'return-phrase': word, 'speech': speech}
    data = {'simple': {'query': word, 'word': [simple]}, 'le': 'en', 'input': word}
    if section == 'more':
        data['ee'] = {'word': {'return-phrase': {'l': {'i': word}},
                               'trs': [{'pos': 'n.', 'tr': [{'l': {'i': 'a place for learning'}}]}]}}
        data['syno'] = {'word': word, 'synos': [{'syno': {'pos': 'n.', 'ws': [{'w': 'academy'}], 'tran': '近义示例'}}]}
        data['individual'] = {'return-phrase': word,
                              'idiomatic': [{'colloc': {'en': word + ' time', 'zh': '搭配示例'}}]}
        data['special'] = {'entries': [{'entry': [{'major': '计算机', 'trs': [{'tr': {'nat': '专业释义示例'}}]}]}]}
        data['web_trans'] = {'web-translation': [{'key': word, 'trans': [{'value': '网络释义示例'}]}]}
        return data
    if ' ' in word:
        data['ec'] = {'word': [{'return-phrase': {'l': {'i': word}}, 'trs': [{'tr': [{'l': {
            'i': ['查阅'], 'sentence': [{'en': 'Look up words.', 'zh': '查单词。'}]}}]}]}]}
        return data
    simple.update(ukphone='skuːl', usphone='skuːl', ukspeech=speech + '&type=1', usspeech=speech + '&type=2')
    if word == 'orange':
        # Both British variants apply to both parts of speech. The US entry has one reading.
        simple.update(ukphone='ˈɒrɪndʒ; ˈɒrəndʒ', usphone='ˈɔːrɪndʒ')
        data['individual'] = {'return-phrase': word, 'trs': [
            {'pos': 'adj.', 'tran': '橙色的'}, {'pos': 'n.', 'tran': '橙，柑，橘；橙汁，橘汁'}]}
        simple['multiPhone'] = {'uk': [
            {'phone': ipa, 'speech': f'orange&phonetic={ipa}&type=1', 'pos': ['n', 'adj']}
            for ipa in simple['ukphone'].split('; ')]}
        data['ec'] = {'word': {'return-phrase': word, 'trs': [
            {'pos': 'n.', 'tran': '橙子；橙色'}, {'pos': 'adj.', 'tran': '橙色的'}]}}
        data['blng_sents_part'] = {'sentence-pair': [{'sentence': 'An orange.', 'sentence-translation': '一个橙子。'}]}
        return data
    if word == 'man':
        simple.update(ukphone='mæn', usphone='mæn')
        data['individual'] = {'return-phrase': word, 'trs': [
            {'pos': 'n.', 'tran': '成年男子，男人'}, {'pos': 'int.', 'tran': '喂，嘿'}]}
        data['ec'] = {'word': {'return-phrase': word, 'trs': [
            {'pos': 'n.', 'tran': '成年男子，男人；人类;（不论性别的）人；（男性；成年）工人'},
            {'pos': 'v.', 'tran': '负责，操控（某物）'}]}}
        data['expand_ec'] = {'return-phrase': word, 'word': [
            {'pos': 'n.', 'wfs': [{'name': '复数', 'value': 'men'}], 'transList': [
                {'trans': '成年男子，男人', 'content': {'sents': [{'en': 'A young man.', 'zh': '一个年轻男子。'}]}},
                {'trans': '人类'}, {'trans': '棋子'}]}]}
        data['phrs'] = {'word': word, 'phrs': [{'headword': {'l': {'i': 'young man'}}, 'translation': '青年'}]}
        return data
    multi = {
        'classroom': ('ˈklɑːsruːm; ˈklɑːsrʊm', 'ˈklæsruːm; ˈklæsrʊm'),
        'bass': ('beɪs; bæs', 'beɪs; bæs'),
        'wind': ('wɪnd; waɪnd', 'wɪnd; waɪnd'),
        'record': ('ˈrekɔːd; rɪˈkɔːd', 'ˈrekərd; rɪˈkɔːrd'),
    }
    if word in multi:
        simple['multiPhone'] = {}
        for code, loc in enumerate(('uk', 'us'), 1):
            label = simple[loc + 'phone'] = multi[word][code - 1]
            variants = [{'phone': ipa, 'speech': f'{word}&phonetic={ipa}&type={code}',
                         'pos': ['v' if word == 'record' and index else 'n']}
                        for index, ipa in enumerate(label.split('; '))]
            # The variant arrays may be ordered differently from each other and from the header.
            simple['multiPhone'][loc] = variants[::-1] if loc == 'us' and word != 'classroom' else variants
    if word == 'classroom':
        data['ec'] = {'word': {'return-phrase': word, 'trs': [{'pos': 'n.', 'tran': '教室，课堂（教学环境）'}]}}
        return data
    example = dict(sentOrig='Our school has a big library.', sentTrans='我们学校有一座很大的图书馆。',
                   sentSpeech='Our school has a big library.', source='测试例句')
    group = [{'pos': 'n.', 'wfs': [{'name': '复数', 'value': 'schools'}],
              'transList': [{'trans': '学校', 'content': {'sents': [example, example]}},
                            {'trans': '上学，上课时间', 'content': {'sents': [
                                dict(sentOrig='School starts at eight.', sentTrans='八点开始上课。')]}},
                            *[{'trans': '测试义项 ' + str(i)} for i in range(3, 14)]]},
             {'pos': 'v.', 'transList': [{'trans': '教育'}]}, {'pos': 'adj.', 'transList': [{'trans': '学校的'}]}]
    if word == 'school':
        data['individual'] = {'return-phrase': word, 'trs': [
            {'pos': 'n.', 'tran': '学校；学院，系；学业，上课'}]}
        data['ec'] = {'word': {'return-phrase': word, 'trs': [
            {'pos': 'n.', 'tran': '学校，学院；上学时间'}, {'pos': 'v.', 'tran': '教育，训练'}]}}
        data['ec']['exam_type'] = ['初中', '高中', 'CET4', 'CET6']
        group[0]['transList'][0]['content']['examType'] = [{'zh': '考研'}]
    elif word == 'bass':
        group = [{'pos': 'n.', 'transList': [{'trans': text} for text in ('低音', '鲈鱼', '椴树')]}]
    elif word == 'wind':
        group = [{'pos': 'n.', 'transList': [{'trans': '风'}, {'trans': '弯曲，转弯'}]}]
    elif word == 'record':
        group = [{'pos': pos, 'transList': [{'trans': text, 'content': {'sents': [{'en': en, 'zh': zh}]}}]}
                 for pos, text, en, zh in [('n.', '记录', 'Keep a record.', '留下记录。'),
                                          ('v.', '录制', 'Record a song.', '录制一首歌。'),
                                          ('adj.', '创纪录的', 'Record sales.', '创纪录的销量。')]]
    data['expand_ec'] = {'return-phrase': word, 'word': group}
    data['phrs'] = {'word': word, 'phrs': [{'phr': {'headword': {'l': {'i': 'in school'}},
                                                   'trs': [{'tr': {'l': {'i': '在求学'}}}]}}]}
    return data


def fake_fetch(word, section, deadline):
    return youdao.parse(sample(word, section), word, section)


class DictionaryParserTests(unittest.TestCase):
    def test_learning_glosses_match_headword_group_by_pos_and_retain_full_dictionary(self):
        raw = sample('school')
        raw['individual']['trs'] += [{'pos': 'v.', 'tran': '教育'}, {'pos': 'v.', 'tran': '训练'},
                                     {'pos': 'v.', 'tran': '训练'}, {'pos': 'v.', 'tran': '  '}]
        result = youdao.parse(raw, 'School', 'core')
        self.assertEqual(result['commonSource'], 'individual')
        self.assertEqual(result['commonMeanings'], [dict(pos='n.', zh='学校；学院，系；学业，上课'),
                                                    dict(pos='v.', zh='教育；训练')])
        raw['individual']['return-phrase'] = 'schooling'
        fallback = youdao.parse(raw, 'school', 'core')
        self.assertEqual(fallback['commonSource'], 'fallback')
        self.assertEqual(fallback['commonMeanings'][0], dict(pos='n.', zh='学校，学院'))
        for field in ('summaries', 'senses', 'examples', 'phones', 'readings'):
            self.assertEqual(result[field], fallback[field])
        phrase = sample('look up')
        phrase['ec']['word'][0]['trs'][0]['tr'][0]['l']['i'] = ['查阅，查找：在书中寻找信息。', '向上看']
        self.assertEqual(youdao.parse(phrase, 'look up', 'core')['commonMeanings'],
                         [dict(pos='', zh='查阅，查找')])

    def test_same_sense_keeps_all_original_pronunciations_for_storage(self):
        data = fake_fetch('classroom', 'core', 0)
        self.assertEqual(data['readings'], [])
        self.assertEqual(len(data['senses']), 1)
        self.assertEqual([p['ipa'] for p in data['headwordPhones']],
                         ['ˈklɑːsruːm; ˈklɑːsrʊm', 'ˈklæsruːm; ˈklæsrʊm'])
        self.assertEqual([p['voice'] for p in data['headwordPhones']],
                         [dict(audio='classroom', type=code, phonetic='') for code in ('1', '2')])
        self.assertEqual([p['locale'] for p in data['phones']], ['uk', 'uk', 'us', 'us'])
        for phone in data['phones']:
            self.assertEqual(phone['pos'], ['n'])
            self.assertEqual(phone['voice']['phonetic'], phone['ipa'])

    def test_ordinary_nested_phrase_and_object_summary(self):
        raw = sample('school')
        data = youdao.parse(raw, 'School', 'core')
        self.assertEqual(len(data['senses']), 15)
        self.assertEqual(len(data['examples']), 2)
        self.assertEqual(data['senses'][0]['examples'], [0])
        self.assertTrue(data['examples'][0]['playable'])
        self.assertEqual([p['voice']['type'] for p in data['phones']], ['1', '2'])
        self.assertEqual(data['forms'], [dict(name='复数', value='schools')])
        self.assertEqual(data['phrases'], [dict(en='in school', zh='在求学')])
        phrase = sample('look up')
        phrase.update(typos={'typo': [{'word': 'lookup'}]})
        data = youdao.parse(phrase, 'LOOK   UP', 'core')
        self.assertEqual(data['state'], 'matched')
        self.assertEqual([p['ipa'] for p in data['phones']], ['', ''])
        self.assertEqual(data['examples'][0]['zh'], '查单词。')
        raw = {'ec': {'word': {'return-phrase': 'bat', 'trs': [{'pos': 'n.', 'tran': '<英>球棒'}]}}}
        self.assertEqual(youdao.parse(raw, 'bat', 'core')['senses'][0]['zh'], '<英>球棒')

    def test_never_bind_variants_by_index_or_invent_missing_voices(self):
        result = fake_fetch('bass', 'core', 0)
        self.assertEqual([p['ipa'] for p in result['headwordPhones']], ['beɪs; bæs', 'beɪs; bæs'])
        self.assertEqual(len(result['readings']), 2)
        for group, ipa in zip(result['readings'], ['beɪs', 'bæs']):
            self.assertEqual([result['phones'][i]['voice']['phonetic'] for i in group['phones']], [ipa, ipa])
        self.assertEqual(result['readings'][1]['senses'], [1])
        self.assertEqual(fake_fetch('wind', 'core', 0)['readings'], [])
        raw = sample('record')
        raw['simple']['word'][0]['multiPhone']['uk'][0]['speech'] = 'https://invalid.example/'
        raw['simple']['word'][0]['usspeech'] = 'record&type=1'
        data = youdao.parse(raw, 'record', 'core')
        self.assertIsNone(data['phones'][0]['voice'])
        self.assertIsNone(data['headwordPhones'][1]['voice'])
        self.assertEqual(data['headwordPhones'][0]['voice'], dict(audio='record', type='1', phonetic=''))
        raw = {'simple': {'word': [{'return-phrase': 'bet', 'ukphone': 'bet', 'ukspeech': 'bat&type=1'}]}}
        data = youdao.parse(raw, 'bet', 'core')
        self.assertEqual(data['state'], 'partial')
        self.assertEqual(len(data['phones']), 1)
        self.assertIsNone(data['phones'][0]['voice'])

    def test_mismatch_business_error_and_unknown_are_not_typos(self):
        raw = sample('appple')
        self.assertEqual(youdao.parse(raw, 'appple', 'core')['suggestions'], ['apple', 'ample'])
        for obj in ({}, [], dict(code=40), dict(raw, le='fr'), dict(raw, input='hello'),
                    dict(raw, ec={'word': {'return-phrase': 'apple'}}), dict(raw, simple='invalid')):
            with self.subTest(obj=obj), self.assertRaises(youdao.InvalidResponse):
                youdao.parse(obj, 'appple', 'core')
        raw = sample('school', 'more')
        raw['syno'] = {'word': 'stool', 'synos': [{'syno': {'ws': [{'w': 'other'}]}}]}
        self.assertEqual([v['title'] for v in youdao.parse(raw, 'school', 'more')['sections']], ['英英释义'])

    def test_more_sections_put_word_links_before_glosses(self):
        raw = sample('school', 'more')
        raw['anto'] = {'word': 'school', 'antos': [{'anto': {'ws': [{'w': 'workplace'}], 'tran': '反义示例'}}]}
        raw['rel_word'] = {'word': 'school', 'rels': [
            {'rel': {'pos': 'n.', 'words': [{'word': 'schooling', 'tran': '学校教育'}]}}]}
        raw['discriminate'] = {'return-phrase': 'school', 'data': [{'usages': [
            {'headword': 'school', 'usage': '指教育机构。'}]}]}
        self.assertEqual([v['title'] for v in youdao.parse(raw, 'school', 'more')['sections']],
                         ['同近义词', '反义词', '同根词', '易混词辨析', '英英释义'])

    def test_more_returns_no_sections_when_only_dropped_blocks_remain(self):
        raw = sample('school', 'more')
        del raw['ee'], raw['syno']
        self.assertEqual(youdao.parse(raw, 'school', 'more'), {'sections': []})

    def test_more_still_rejects_responses_whose_content_never_matches(self):
        raw = sample('school', 'more')
        raw['ee'] = {'word': {'return-phrase': {'l': {'i': 'stool'}}, 'trs': []}}
        del raw['syno'], raw['individual']
        with self.assertRaises(youdao.InvalidResponse):
            youdao.parse(raw, 'school', 'more')

    def test_transport_form_retry_budget_and_backoff(self):
        requests = []
        replies = [httpx.Response(503), httpx.Response(200, json=sample('school')),
                   httpx.Response(429, headers={'Retry-After': '10'}), httpx.Response(200, json={'code': 40})]

        def remote(request):
            requests.append(request)
            return replies.pop(0)

        client = httpx.Client
        self.enterContext(patch.object(dictionary, '_resume_at', 0))
        self.enterContext(patch.object(dictionary, '_invalid_count', 0))
        self.enterContext(patch.object(httpx, 'Client', lambda **kw: client(transport=httpx.MockTransport(remote), **kw)))
        self.assertEqual(dictionary.lookup(('test',), 'school', 'core')['state'], 'matched')
        self.assertEqual(len(requests), 2)
        self.assertEqual(str(requests[0].url), 'https://dict.youdao.com/jsonapi')
        form = parse_qs(requests[0].content.decode())
        self.assertEqual(set(form), {'q', 'le', 'jsonversion', 'doctype', 'dicts'})
        requested = json.loads(form['dicts'][0])
        self.assertEqual(int(requested['count']), len(requested['dicts'][0]))
        self.assertIn('individual', requested['dicts'][0])
        for _ in range(2):
            with self.assertRaises(ApiError):
                dictionary.lookup(('test',), 'school', 'core')
        self.assertEqual(len(requests), 3)
        self.assertGreater(dictionary._resume_at, time.monotonic() + 8)
        dictionary._resume_at = 0
        with self.assertRaises(ApiError):
            dictionary.lookup(('test',), 'school', 'core')
        self.assertEqual(dictionary._resume_at, float('inf'))

    def test_coalesce_only_identical_inflight_requests(self):
        started, release = Event(), Event()
        def delayed(*args):
            started.set()
            self.assertTrue(release.wait(3))
            return fake_fetch(*args)
        with patch.object(dictionary, '_fetch', side_effect=delayed) as fetch, ThreadPoolExecutor(3) as pool:
            first = pool.submit(dictionary.lookup, ('child', 'id', 1), 'bass', 'core')
            self.assertTrue(started.wait(2))
            second = pool.submit(dictionary.lookup, ('child', 'id', 1), 'bass', 'core')
            other = pool.submit(dictionary.lookup, ('second', 'id', 1), 'bass', 'core')
            time.sleep(.05)
            release.set()
            self.assertEqual(first.result(), second.result())
            other.result()
            self.assertEqual(fetch.call_count, 2)

    def test_list_display_compact_gloss(self):
        school = fake_fetch('school', 'core', 0)
        self.assertEqual(dictionary.list_display(school),
                         {'gloss': 'n. 学校；学院，系；学业，上课'})
        self.assertEqual(dictionary.list_display({}), {'gloss': ''})
        # 词性为空时只留中文；多词性用全角分号连接
        self.assertEqual(dictionary.list_display(
            {'commonMeanings': [{'pos': '', 'zh': '查阅，查找'}, {'pos': 'v.', 'zh': '喝，饮'}]})['gloss'],
            '查阅，查找；v. 喝，饮')


class DictionaryStorageTests(PluginDatabaseCase):
    def register(self):
        spec = dict(manifest(self.plugin_id), capabilities=['plugin.private-state'],
                    platformApi={'major': 1, 'minMinor': dictionary.DICTIONARY_MINOR})
        self.service.transaction(lambda cur: register_release(cur, spec, artifact_sha256='a'*64,
                                                             source_commit='test', activate=True))

    def setUp(self):
        super().setUp()
        self.enterContext(patch.object(dictionary, 'PLUGIN', self.plugin_id))
        self.enterContext(patch.dict(os.environ, LELE_YOUDAO_LIVE_ONLY='0', LELE_YOUDAO_DISABLED='0'))
        self.fetch = self.enterContext(patch.object(dictionary, '_fetch', side_effect=fake_fetch))
        self.publish()
        self.install()

    def transact(self, fn, child=None):
        return self.service.transaction(lambda cur: fn(cur, dict(
            active_context(cur, self.plugin_id, (child or self.a)['id']), actorId='owner')))

    def invoke(self, op, **fields):
        return domain.handle(self.transact, 'wordbook-' + op, dict(operationId=str(uuid4()), **fields))

    def add(self):
        payload = dict(operationId=str(uuid4()), entries=['school', 'SCHOOL'])
        for _ in range(2):
            result = domain.handle(self.transact, 'wordbook-import', payload)
            self.assertEqual(result['created'], 1)
        word, = domain.handle(self.transact, 'wordbook', {})['words']
        return dict(id=word['id'], version=word['version'], section='core')

    def test_auto_save_no_expiry_edit_delete_and_child_isolation(self):
        body = self.add()
        key = body['id']
        self.fetch.assert_not_called()
        dictionary.prefetch_one(self.service)
        dictionary.prefetch_one(self.service)
        self.assertEqual(self.fetch.call_count, 1)
        saved = self.transact(lambda cur, scope: private_store.get(cur, scope, dictionary.CACHE['core'], key))
        self.assertIsNone(saved['expiresAt'])
        self.assertEqual(saved['payload']['data']['phones'][0]['voice']['audio'], 'school')
        self.invoke('mastery', id=key, canWrite=True)
        self.invoke('print', ids=[key])
        self.assertEqual(dictionary.detail(self.transact, body), saved['payload']['data'])
        self.assertEqual(self.fetch.call_count, 1)
        self.install(child=self.b)
        self.assert_kind('english_record_not_found', lambda: dictionary.detail(lambda fn: self.transact(fn, self.b), body))
        self.assert_kind('VALIDATION_ERROR', lambda: dictionary.detail(self.transact, dict(body, q='bat')))
        self.assertTrue(dictionary.detail(self.transact, dict(body, section='more'))['sections'])
        self.assertEqual(self.fetch.call_count, 2)
        self.invoke('edit', id=key, version=1, source='bass')
        self.assert_kind('english_version_conflict', lambda: dictionary.detail(self.transact, body))
        dictionary.prefetch_one(self.service)
        self.assertEqual(len(dictionary.detail(self.transact, dict(body, version=2))['readings']), 2)
        self.assertEqual(self.fetch.call_count, 3)
        self.invoke('delete', id=key, version=2)
        for collection in [*dictionary.CACHE.values(), dictionary.QUEUE]:
            self.assertIsNone(self.transact(lambda cur, scope: private_store.get(cur, scope, collection, key)))

    def test_network_outside_transaction_revision_fence_and_no_negative_cache(self):
        body = self.add()
        def during_fetch(*args):
            self.invoke('edit', id=body['id'], version=1, source='appple')
            return fake_fetch(*args)
        self.fetch.side_effect = during_fetch
        self.assert_kind('english_version_conflict', lambda: dictionary.detail(self.transact, body))
        self.fetch.side_effect = fake_fetch
        for _ in range(2):
            self.assertEqual(dictionary.detail(self.transact, dict(body, version=2))['state'], 'suggestions')
        self.assertEqual(self.fetch.call_count, 3)
        self.action('disable')
        dictionary.prefetch_one(self.service)
        self.assertEqual(self.fetch.call_count, 3)

    def test_large_entries_and_live_only(self):
        body = self.add()
        large = deepcopy(fake_fetch('school', 'core', 0))
        large['senses'][0]['zh'] = '词义' * 12000
        self.fetch.side_effect = lambda *a: large
        for _ in range(2):
            self.assertEqual(dictionary.detail(self.transact, body), large)
        self.assertEqual(self.fetch.call_count, 1)
        self.fetch.side_effect = fake_fetch
        with patch.dict(os.environ, LELE_YOUDAO_LIVE_ONLY='1'):
            self.assertNotEqual(dictionary.detail(self.transact, body), large)
        self.assertEqual(dictionary.detail(self.transact, body), large)
        self.invoke('delete', id=body['id'], version=1)
        self.assertIsNone(self.transact(lambda c, s: private_store.get(c, s, dictionary.CACHE['core'], body['id'] + ':0')))

    def test_legacy_entry_retries_enrichment_without_losing_content(self):
        body = self.add()
        old = fake_fetch('school', 'core', 0)
        old.pop('commonMeanings')
        old.pop('commonSource')
        old['senses'][0]['zh'] = '保留旧版完整释义'
        self.transact(lambda cur, scope: private_store.put(cur, scope, dictionary.CACHE['core'],
                                                           body['id'], dict(version=body['version'], data=old)))
        self.fetch.side_effect = dictionary._unavailable()
        temporary = dictionary.detail(self.transact, body)
        self.assertEqual(temporary['commonSource'], 'fallback')
        self.assertEqual(temporary['senses'], old['senses'])
        self.assertEqual(dictionary.detail(self.transact, body), temporary)
        self.assertEqual(self.fetch.call_count, 1)
        self.fetch.side_effect = fake_fetch
        with patch.dict(dictionary._retry_upgrade, {}, clear=True):
            upgraded = dictionary.detail(self.transact, body)
        self.assertEqual(upgraded, dict(old, commonSource='individual', commonMeanings=[
            dict(pos='n.', zh='学校；学院，系；学业，上课')]))
        self.assertEqual(dictionary.detail(self.transact, body), upgraded)
        self.assertEqual(self.fetch.call_count, 2)

    def test_format_refresh_is_per_section_and_only_when_needed(self):
        body = self.add()
        more = dict(body, section='more')
        original = dictionary.detail(self.transact, body)
        extra = dictionary.detail(self.transact, more)
        collection = dictionary.CACHE['core']
        def stored():
            return self.transact(lambda cur, scope: private_store.get(cur, scope, collection, body['id']))
        cached = stored()
        for _ in range(3):
            self.assertEqual(dictionary.detail(self.transact, body), original)
        self.assertEqual(stored()['revision'], cached['revision'])
        self.assertEqual(self.fetch.call_count, 2)
        for malformed in ({'commonMeanings': []}, {'commonMeanings': [{'pos': 'n.'}]},
                          {'senses': None}, {'readings': [{'phones': [999], 'senses': [0]}]}):
            payload = dict(cached['payload'], data=dict(original, **malformed))
            self.transact(lambda cur, scope: private_store.put(cur, scope, collection, body['id'], payload))
            self.fetch.reset_mock()
            for _ in range(2):
                self.assertEqual(dictionary.detail(self.transact, body), original)
            self.assertEqual(self.fetch.call_count, 1)
        self.fetch.reset_mock()
        with patch.dict(dictionary.CACHE_FORMAT, {collection: 3}):
            for _ in range(2):
                self.assertEqual(dictionary.detail(self.transact, more), extra)
                self.assertEqual(dictionary.detail(self.transact, body), original)
            self.assertEqual(stored()['payload']['formatVersion'], 3)
            self.assertEqual(self.fetch.call_count, 1)

    def test_stale_more_cache_refetches_with_new_layout(self):
        body = self.add()
        dictionary.prefetch_one(self.service)
        self.fetch.reset_mock()
        stale = {'sections': [{'title': '专业释义', 'items': [{'label': '计算机', 'text': '专业释义示例'}]},
                              {'title': '网络释义', 'items': [{'label': 'school', 'text': '网络释义示例'}]}]}
        self.transact(lambda cur, scope: private_store.put(
            cur, scope, dictionary.CACHE['more'], body['id'],
            dict(version=body['version'], formatVersion=2, data=stale)))
        fresh = dictionary.detail(self.transact, dict(body, section='more'))
        self.assertEqual(self.fetch.call_count, 1)
        self.assertEqual([v['title'] for v in fresh['sections']], ['同近义词', '英英释义'])
        saved = self.transact(lambda cur, scope: private_store.get(cur, scope, dictionary.CACHE['more'], body['id']))
        self.assertEqual(saved['payload']['formatVersion'], 3)

    def test_wordbook_exposes_gloss_from_cache(self):
        body = self.add()                      # school，导入后进预取队列
        dictionary.prefetch_one(self.service)  # 写入缓存（fake_fetch）
        row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertNotIn('phonetic', row)
        self.assertEqual(row['gloss'], 'n. 学校；学院，系；学业，上课')

    def test_chunked_entry_still_exposes_brief(self):
        body = self.add()
        large = deepcopy(fake_fetch('school', 'core', 0))
        large['senses'][0]['zh'] = '词义' * 12000     # 触发分块存储
        self.fetch.side_effect = lambda *a: large
        dictionary.prefetch_one(self.service)
        self.assertIsNotNone(self.transact(lambda c, s: private_store.get(
            c, s, dictionary.CACHE['core'], body['id'] + ':0')))
        self.fetch.side_effect = fake_fetch
        row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertEqual(row['gloss'], 'n. 学校；学院，系；学业，上课')

    def test_long_common_meanings_only_shorten_the_list_projection(self):
        body = self.add()
        large = fake_fetch('school', 'core', 0)
        large['commonMeanings'] = [{'pos': 'n.', 'zh': '词义' * 12000}]
        self.fetch.side_effect = lambda *args: large
        dictionary.prefetch_one(self.service)
        def stored():
            return self.transact(lambda c, s: private_store.get(c, s, dictionary.CACHE['core'], body['id']))
        saved = stored()
        self.assertGreater(saved['payload']['parts'], 1)
        row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertEqual(row['gloss'], saved['payload']['brief']['gloss'])
        self.assertEqual(len(row['gloss']), 384)
        self.assertTrue(row['gloss'].endswith('…'))
        self.assertEqual(dictionary.detail(self.transact, body), large)
        self.assertEqual(stored()['revision'], saved['revision'])
        self.assertEqual(self.fetch.call_count, 1)

    def test_byte_page_only_queues_returned_words_and_cursor_always_advances(self):
        domain.handle(self.transact, 'import', dict(kind='word', entries=['one', 'two', 'three'],
                                                   operationId=str(uuid4())))
        with patch.object(domain, 'PAGE_BYTES', 490):
            cursor = ''
            seen = []
            for _ in range(3):
                page = domain.handle(self.transact, 'wordbook', {'cursor': cursor})
                word, = page['words']
                seen.append(word['source'])
                cursor = page['nextCursor']
                self.assertEqual(cursor, word['id'] if len(seen) < 3 else None)
                self.assertLessEqual(len(json.dumps(page)), domain.PAGE_BYTES)
                count = self.transact(lambda c, s: c.execute('''SELECT count(*) FROM lele.plugin_private_records
                    WHERE child_id=%s AND plugin_id=%s AND collection=%s''',
                    (s['child_id'], s['plugin_id'], dictionary.QUEUE)).fetchone()[0])
                self.assertEqual(count, len(seen))
        self.assertCountEqual(seen, ['one', 'two', 'three'])

    def test_legacy_record_derives_gloss(self):
        # 旧版导入（domain 'import'，与打包测试 legacy_import 同路径，不进预取队列）
        domain.handle(self.transact, 'import', {'kind': 'word', 'entries': ['classroom'],
                                               'operationId': str(uuid4())})
        word, = domain.handle(self.transact, 'wordbook', {})['words']
        old = fake_fetch('classroom', 'core', 0)
        old.pop('headwordPhones')                    # 1.0.42 形态：无 brief、无 headwordPhones
        self.transact(lambda c, s: private_store.put(
            c, s, dictionary.CACHE['core'], word['id'],
            {'version': word['version'], 'formatVersion': 2, 'data': old}))
        row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertEqual(row['gloss'], 'n. 教室，课堂（教学环境）')

    def test_wordbook_backfills_legacy_words_once(self):
        # 旧版导入（与打包测试 legacy_import 同路径）：无预取票据、无缓存
        domain.handle(self.transact, 'import', {'kind': 'word', 'entries': ['school'],
                                               'operationId': str(uuid4())})
        row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertEqual(row['gloss'], '')           # 未缓存留空
        self.assertEqual(row['glossPollAfter'], 5)
        self.assertEqual(self.fetch.call_count, 0)   # 列表只读，不查词
        dictionary.prefetch_one(self.service)        # 回填票据被预取消费
        self.assertEqual(self.fetch.call_count, 1)
        row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertEqual(row['gloss'], 'n. 学校；学院，系；学业，上课')
        self.assertNotIn('glossPollAfter', row)

    def make_due(self, key):
        self.transact(lambda c, s: c.execute('''UPDATE lele.plugin_private_records SET expires_at=now()
            WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=%s''',
            (s['child_id'], s['plugin_id'], dictionary.QUEUE, key)))

    def test_failed_prefetch_survives_refresh_and_retries_when_due(self):
        body = self.add()
        self.fetch.side_effect = dictionary._unavailable()
        for _ in range(3):
            dictionary.prefetch_one(self.service)
            row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertEqual(self.fetch.call_count, 1)
        self.assertTrue(30 <= row['glossPollAfter'] <= 35)
        self.make_due(body['id'])
        self.fetch.side_effect = fake_fetch
        dictionary.prefetch_one(self.service)
        row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertEqual(self.fetch.call_count, 2)
        self.assertTrue(row['gloss'])
        self.assertNotIn('glossPollAfter', row)
        self.assertIsNone(self.transact(lambda c, s: private_store.get(
            c, s, dictionary.QUEUE, body['id'], include_expired=True)))

    def test_failed_prefetch_budget_stops_polling_but_allows_manual_lookup(self):
        body = self.add()
        self.fetch.side_effect = dictionary._unavailable()
        for delay in (30, 60, 120):
            dictionary.prefetch_one(self.service)
            row, = domain.handle(self.transact, 'wordbook', {})['words']
            self.assertTrue(delay <= row['glossPollAfter'] <= delay + 5)
            self.make_due(body['id'])
        for _ in range(3):
            dictionary.prefetch_one(self.service)
            row, = domain.handle(self.transact, 'wordbook', {})['words']
            self.assertNotIn('glossPollAfter', row)
        self.assertEqual(self.fetch.call_count, 4)
        self.fetch.side_effect = fake_fetch
        self.assertEqual(dictionary.detail(self.transact, body)['state'], 'matched')
        self.assertEqual(self.fetch.call_count, 5)

    def test_disabled_lookup_and_provider_pauses_do_not_drive_fast_polling(self):
        self.add()
        def word():
            return domain.handle(self.transact, 'wordbook', {})['words'][0]
        for flag in ('LELE_YOUDAO_DISABLED', 'LELE_YOUDAO_LIVE_ONLY'):
            with patch.dict(os.environ, {flag: '1'}):
                self.assertNotIn('glossPollAfter', word())
                dictionary.prefetch_one(self.service)
        with patch.object(dictionary, '_resume_at', float('inf')):
            self.assertNotIn('glossPollAfter', word())
            dictionary.prefetch_one(self.service)
        with patch.object(dictionary, '_resume_at', time.monotonic() + 60):
            self.assertTrue(60 <= word()['glossPollAfter'] <= 65)
            dictionary.prefetch_one(self.service)
        self.fetch.assert_not_called()
        dictionary.prefetch_one(self.service)
        self.assertTrue(word()['gloss'])

    def test_prefetch_failure_does_not_delay_an_intervening_edit(self):
        body = self.add()
        def edit_during_fetch(*args):
            self.invoke('edit', id=body['id'], version=1, source='bass')
            raise dictionary._unavailable()
        self.fetch.side_effect = edit_during_fetch
        dictionary.prefetch_one(self.service)
        self.fetch.side_effect = fake_fetch
        dictionary.prefetch_one(self.service)
        self.assertEqual([call.args[0] for call in self.fetch.call_args_list], ['school', 'bass'])
        row, = domain.handle(self.transact, 'wordbook', {})['words']
        self.assertTrue(row['gloss'])

    def test_attempted_without_data_ticket_blocks_re_enqueue(self):
        domain.handle(self.transact, 'import', {'kind': 'word', 'entries': ['appple'],
                                               'operationId': str(uuid4())})
        word, = domain.handle(self.transact, 'wordbook', {})['words']
        dictionary.prefetch_one(self.service)                        # 查无结果：不缓存，票据标记已尝试
        self.assertEqual(self.fetch.call_count, 1)
        self.assertIsNone(self.transact(lambda c, s: private_store.get(
            c, s, dictionary.CACHE['core'], word['id'])))
        row, = domain.handle(self.transact, 'wordbook', {})['words']  # 再开列表
        self.assertNotIn('glossPollAfter', row)
        dictionary.prefetch_one(self.service)
        self.assertEqual(self.fetch.call_count, 1)                    # 不再重查

    def test_non_parent_read_enqueues_nothing(self):
        domain.handle(self.transact, 'import', {'kind': 'word', 'entries': ['school'],
                                               'operationId': str(uuid4())})
        def admin_transact(fn):
            return self.service.transaction(lambda cur: fn(cur, dict(
                active_context(cur, self.plugin_id, self.a['id']), actorId='admin')))
        rows = domain.handle(admin_transact, 'wordbook', {})['words']  # admin 的 require_parent 不通过
        for row in rows:
            self.assertNotIn('glossPollAfter', row)
            self.assertIsNone(self.transact(lambda c, s: private_store.get(
                c, s, dictionary.QUEUE, row['id'], include_expired=True)))  # 不产生回填票据
        dictionary.prefetch_one(self.service)
        self.assertEqual(self.fetch.call_count, 0)                    # 非家长查看不产生查词
