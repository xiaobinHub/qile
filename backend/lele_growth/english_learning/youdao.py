"""Normalise the public dictionary's unsigned JSON responses. No remote HTML or URLs."""
import html
import re
from urllib.parse import parse_qs, unquote_plus

from .domain_items import source_key

SECTIONS = {
    'core': ('simple', 'ec', 'expand_ec', 'blng_sents_part', 'phrs', 'typos', 'individual'),
    'more': ('ee', 'syno', 'rel_word', 'etym', 'special', 'discriminate', 'web_trans', 'collins', 'individual'),
}
POS = re.compile(r'^(n|v|vt|vi|adj|adv|prep|conj|pron|num|art|aux|int|interj|det|abbr|modal|phr)\.\s*(.+)$', re.S)
EMPHASIS = re.compile(r'</?(?:b|em|strong|i)>', re.I)


class InvalidResponse(ValueError):
    pass


def get(value, *path):
    for key in path:
        if not isinstance(value, dict):
            return None
        value = value.get(key)
    return value


def values(value):
    return value if isinstance(value, list) else [value] if value is not None else []


def rows(value, *path):
    return [v for v in values(get(value, *path)) if isinstance(v, dict)]


def clean(value):
    if not isinstance(value, str):
        return ''
    return EMPHASIS.sub('', html.unescape(value)).replace('\x00', '').strip()


def join(*parts):
    return ' · '.join(p for p in map(clean, parts) if p)


def head(row, key='return-phrase'):
    v = get(row, key)
    return source_key(clean(v) or clean(get(v, 'l', 'i')))


def speech(value, query, accent, phone, variant):
    """Only accept a reference for this spelling, regional voice and IPA."""
    if not value or not isinstance(value, str):
        return None
    raw, _, tail = value.partition('&')
    audio = unquote_plus(raw)
    if source_key(audio) != query or len(audio) > 100 or len(tail) > 512:
        return None
    params = parse_qs(tail, keep_blank_values=True)
    if params.keys() - {'phonetic', 'type', 'le'} or params.get('type', [accent]) != [accent]:
        return None
    if (variant or 'phonetic' in params) and (not phone or params.get('phonetic') != [phone]):
        return None
    return {'audio': audio, 'type': accent, 'phonetic': phone if 'phonetic' in params else ''}


def pronunciations(query, entries):
    """Keep the website's headword IPA and audio separate from sense-specific readings."""
    headwords, result = [], []
    for locale, accent in [('uk', '1'), ('us', '2')]:
        ipa, voice = '', None
        for word in entries:
            ref = word.get(locale + 'speech')
            if not ref and not any(word.get(k) for k in ('ukspeech', 'usspeech', 'ukphone', 'usphone', 'multiPhone')):
                ref = word.get('speech')
            label = clean(word.get(locale + 'phone'))
            ipa = ipa or label
            voice = voice or speech(ref, query, accent, label, False)
        options = [r for w in entries for r in rows(w, 'multiPhone', locale)]
        unique = {}
        for item in options:
            phone = clean(item.get('phone'))
            ref = speech(item.get('speech'), query, accent, phone, True)
            if phone or ref:
                pos = [clean(p).rstrip('.') for p in values(item.get('pos')) if clean(p)]
                if phone not in unique or ref and not unique[phone]['voice']:
                    unique[phone] = {'locale': locale, 'ipa': phone, 'pos': pos, 'voice': ref}
        if ipa or voice:
            headword = dict(locale=locale, ipa=ipa, pos=[], voice=voice)
            headwords.append(headword)
            if not unique:
                result.append(headword)
        result.extend(unique.values())
    return headwords, result


def reading_groups(query, phones, senses):
    """Link only unambiguous labels. Local corrections require the exact returned IPA."""
    if all(sum(p['locale'] == loc for p in phones) <= 1 for loc in ('uk', 'us')):
        return []
    # Each accent is resolved separately. Never zip the provider's UK and US arrays.
    groups = []
    used = set()

    def attach(title, numbers, match, local=False):
        candidates = [i for i, p in enumerate(phones) if match(p)]
        if not candidates or not numbers and not local:
            return
        if any(sum(phones[i]['locale'] == loc for i in candidates) > 1 for loc in ('uk', 'us')):
            return
        groups.append(dict(title=title, phones=candidates, senses=numbers, reviewed=local))
        used.update(numbers)

    def select(test):
        return [i for i, s in enumerate(senses) if i not in used and test(s['pos'].rstrip('.'), s['zh'])]

    if query == 'bass':
        attach('低音、低音乐器', select(lambda pos, zh: '低音' in zh and '鲈' not in zh),
               lambda p: p['ipa'] == 'beɪs', True)
        attach('鲈鱼', select(lambda pos, zh: '鲈鱼' in zh and '低音' not in zh),
               lambda p: p['ipa'] == 'bæs', True)
    elif query == 'read':
        attach('原形、现在式和名词', select(lambda pos, zh: pos in ('n', 'v') and '过去' not in zh),
               lambda p: p['ipa'] == 'riːd', True)
        attach('过去式、过去分词和形容词', select(lambda pos, zh: pos == 'adj' or '过去式' in zh or '过去分词' in zh),
               lambda p: p['ipa'] == 'red', True)
    else:
        for pos in dict.fromkeys(s['pos'].rstrip('.') for s in senses):
            if not pos:
                continue
            if query == 'record' and pos == 'adj':
                attach('形容词', select(lambda x, zh: x == pos and '创纪录' in zh),
                       lambda p: p['ipa'] in ('ˈrekɔːd', 'ˈrekərd'), True)
            else:
                attach('', select(lambda x, zh: x == pos), lambda p: pos in p['pos'])
    return groups


def summaries(word):
    for row in rows(word, 'trs'):
        if clean(row.get('tran')):
            yield clean(row.get('pos')), clean(row['tran']), rows(row, 'sentence')
        for tr in rows(row, 'tr'):
            for v in values(get(tr, 'l', 'i')):
                text = clean(v)
                m = POS.match(text)
                if text.startswith('【名】'):
                    yield '【名】', text[3:].strip(), rows(tr, 'l', 'sentence')
                elif text:
                    yield (m[1] + '.' if m else ''), (m[2] if m else text), rows(tr, 'l', 'sentence')


def common_meanings(individual, query, briefs, senses):
    """Prefer the exact headword's learning dictionary, keeping one line per part of speech."""
    groups = {}
    if head(individual) == query:
        for pos, zh, _ in summaries(individual):
            text = ' '.join(zh.split())
            if text and text not in groups.setdefault(pos, []):
                groups[pos].append(text)
    if groups:
        return dict(commonSource='individual', commonMeanings=[
            dict(pos=pos, zh='；'.join(parts)) for pos, parts in groups.items()])
    return fallback_meanings(briefs, senses)


def fallback_meanings(briefs, senses):
    # Phrases often have only a definition followed by a colon and an explanation.
    # Select whole glosses, leaving all original data intact for the detail view.
    groups = {}
    for row in [*briefs, *senses]:
        pos = row['pos']
        if pos in groups or pos == '【名】':
            continue
        text = re.split(r'[；;：:\n]', row['zh'], maxsplit=1)[0].strip()
        if text:
            groups[pos] = text
        if len(groups) == 3:
            break
    if not groups and (briefs or senses):
        row = (briefs or senses)[0]
        groups[row['pos']] = row['zh']
    return dict(commonSource='fallback', commonMeanings=[
        dict(pos=pos, zh=zh) for pos, zh in groups.items()])


def examples_from(raw):
    for row in raw:
        en = clean(row.get('sentOrig') or row.get('sentence') or row.get('en'))
        zh = clean(row.get('sentTrans') or row.get('sentence-translation') or row.get('zh'))
        if not en or not zh:
            continue
        ref = clean(row.get('sentSpeech') or row.get('sentence-speech'))
        playable = len(en) <= 600 and (ref == en or unquote_plus(ref.removesuffix('&le=eng')) == en)
        yield dict(en=en, zh=zh, source=clean(row.get('source') or row.get('type')), playable=playable)


def core(d, query, echoed):
    simple, ec, extra = rows(d, 'simple', 'word'), rows(d, 'ec', 'word'), rows(d, 'expand_ec')
    simple_hits = [r for r in simple if head(r) == query]
    ec_hits = [r for r in ec if head(r) == query]
    detailed = [w for r in extra if head(r) == query for w in rows(r, 'word')]
    if not (simple_hits or ec_hits or detailed):
        if not (simple or ec or extra) and echoed and not any(d.get(k) for k in ('simple', 'ec', 'expand_ec')):
            tips = list(dict.fromkeys(clean(t['word']) for t in rows(d, 'typos', 'typo') if clean(t.get('word'))))
            if tips:
                return {'state': 'suggestions', 'suggestions': tips}
            if get(d, 'meta', 'isHasSimpleDict') == '0' and 'typos' not in d:
                return {'state': 'missing', 'suggestions': []}
        raise InvalidResponse()

    headwords, phones = pronunciations(query, simple_hits + ec_hits)
    senses, examples, forms, phrases, briefs = [], [], [], [], []
    seen = {}

    def collect(sentences):
        indices = []
        for example in examples_from(sentences):
            pair = (source_key(example['en']), example['zh'])
            if pair not in seen:
                seen[pair] = len(examples)
                examples.append(example)
            idx = seen[pair]
            examples[idx]['playable'] |= example['playable']
            examples[idx]['source'] = examples[idx]['source'] or example['source']
            if idx not in indices:
                indices.append(idx)
        return indices

    for w in detailed:
        for tr in rows(w, 'transList'):
            content = get(tr, 'content')
            if clean(tr.get('trans')):
                senses.append(dict(pos=clean(w.get('pos')) or clean(get(content, 'detailPos')),
                                   detail=clean(get(content, 'detailPos')), zh=clean(tr['trans']),
                                   examples=collect(rows(content, 'sents')),
                                   tags=[clean(t['zh']) for t in rows(content, 'examType') if clean(t.get('zh'))]))
    full_pos = {s['pos'] for s in senses}
    for word in ec_hits:
        for pos, zh, nested in summaries(word):
            refs = collect(nested)
            if pos in full_pos:
                briefs.append(dict(pos=pos, zh=zh))
            else:
                senses.append(dict(pos=pos, zh=zh, detail='', examples=refs, tags=[]))
    collect(rows(d, 'blng_sents_part', 'sentence-pair'))
    for entry in detailed + ec_hits:
        for row in rows(entry, 'wfs'):
            wf = row.get('wf', row)
            form = dict(name=clean(get(wf, 'name')), value=clean(get(wf, 'value')))
            if all(form.values()) and form not in forms:
                forms.append(form)
    if head(d.get('phrs'), 'word') == query:
        for row in rows(d, 'phrs', 'phrs'):
            p = row.get('phr', row)
            en = clean(get(p, 'headword')) or clean(get(p, 'headword', 'l', 'i'))
            zh = clean(get(p, 'translation')) or '；'.join(text for _, text, _ in summaries(p))
            if en and zh:
                phrases.append({'en': en, 'zh': zh})
    if not (headwords or phones or senses or examples or forms or phrases):
        raise InvalidResponse()
    common = common_meanings(d.get('individual'), query, briefs, senses)
    return dict(state='matched' if senses or common['commonMeanings'] else 'partial',
                **common, headwordPhones=headwords, phones=phones, senses=senses,
                examples=examples, forms=forms, phrases=phrases, summaries=briefs,
                tags=[clean(v) for v in values(get(d, 'ec', 'exam_type')) if clean(v)] if ec_hits else [],
                readings=reading_groups(query, phones, senses))


def more(d, query, echoed):
    sections = {}

    def add(title, label, text, note=''):
        if text:
            sections.setdefault(title, []).append(dict(label=clean(label), text=text, note=note))

    def matches(key, field='word'):
        return head(d.get(key), field) == query

    exact = any(head(w) == query for w in rows(d, 'simple', 'word'))
    for w in rows(d, 'ee', 'word'):
        if head(w) != query:
            continue
        for group in rows(w, 'trs'):
            for tr in rows(group, 'tr'):
                add('英英释义', group.get('pos'), clean(get(tr, 'l', 'i')),
                    join(*(r.get('i') for r in rows(tr, 'exam', 'i', 'f', 'l'))))
    for entry in rows(d, 'collins', 'collins_entries'):
        if head(entry, 'headword') == query:
            for group in rows(entry, 'entries', 'entry'):
                for row in rows(group, 'tran_entry'):
                    add('柯林斯英汉双解', get(row, 'pos_entry', 'pos_tips'), clean(row.get('tran')),
                        '\n'.join(join(s.get('eng_sent'), s.get('chn_sent')) for s in rows(row, 'exam_sents', 'sent')))
    for key, title in [('syno', '同近义词'), ('anto', '反义词')]:
        if matches(key):
            for row in rows(d, key, key + 's'):
                item = row.get(key, row)
                add(title, get(item, 'pos'), '、'.join(clean(w.get('w')) for w in rows(item, 'ws')),
                    clean(get(item, 'tran')))
    if matches('rel_word'):
        for r in rows(d, 'rel_word', 'rels'):
            rel = r.get('rel', r)
            for w in rows(rel, 'words'):
                add('同根词', get(rel, 'pos'), join(w.get('word'), w.get('tran')))
    if matches('discriminate', 'return-phrase'):
        for row in rows(d, 'discriminate', 'data'):
            for w in rows(row, 'usages'):
                add('易混词辨析', w.get('headword'), clean(w.get('usage')))
    if matches('etym'):
        for lang in ('zh', 'en'):
            for row in rows(d, 'etym', 'etyms', lang):
                add('词源', row.get('source'), clean(row.get('value')))
    if matches('individual', 'return-phrase'):
        for row in rows(d, 'individual', 'idiomatic'):
            add('常用搭配', get(row, 'colloc', 'en'), clean(get(row, 'colloc', 'zh')))
        for row in rows(d, 'individual', 'pastExamSents'):
            add('真题例句', row.get('source'), join(row.get('en'), row.get('zh')))
    if exact and echoed:
        for row in rows(d, 'special', 'entries'):
            for entry in rows(row, 'entry'):
                for tr in rows(entry, 'trs'):
                    add('专业释义', entry.get('major'), clean(get(tr, 'tr', 'nat')),
                        join(get(tr, 'tr', 'engSent'), get(tr, 'tr', 'chnSent'), get(tr, 'tr', 'docTitle')))
        for row in rows(d, 'web_trans', 'web-translation'):
            key = clean(row.get('key'))
            if key and (query == source_key(key) or query in source_key(key)):
                add('网络释义', key, '；'.join(clean(tr.get('value')) for tr in rows(row, 'trans') if clean(tr.get('value'))))
    if not sections and (not exact or any(d.get(k) for k in SECTIONS['more'])):
        raise InvalidResponse()
    return {'sections': [{'title': title, 'items': items} for title, items in sections.items()]}


def parse(d, word, section):
    query = source_key(word)
    if not isinstance(d, dict) or not query:
        raise InvalidResponse()
    if d.get('code') not in (None, 0, '0', 200, '200') or d.get('errorCode') not in (None, 0, '0'):
        raise InvalidResponse()
    inputs = [v for v in (d.get('input'), get(d, 'meta', 'input'), get(d, 'simple', 'query')) if v is not None]
    languages = [v for v in (d.get('le'), get(d, 'meta', 'le')) if v is not None]
    if any(source_key(clean(v)) != query for v in inputs) or any(clean(v).lower() != 'en' for v in languages):
        raise InvalidResponse()
    return (core if section == 'core' else more)(d, query, bool(inputs))
