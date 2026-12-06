"""Finite five-word challenges. Each immutable word fits its own private record."""
from __future__ import annotations

import json
import re
import unicodedata
from itertools import combinations
from random import SystemRandom
from uuid import uuid4

from lele_growth.child_service import require
from lele_growth.plugins import private_store

from .domain_items import ITEM, public_item, valid

CHALLENGE = 'english-challenge'
SNAPSHOT = 'english-challenge-word'
CURRENT = 'english-current'
SIZE = 5
rng = SystemRandom()


def active(cur, scope):
    pointer = private_store.get(cur, scope, CURRENT, 'challenge')
    key = pointer and pointer['payload'].get('id')
    if not isinstance(key, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,511}', key):
        return None
    row = private_store.get(cur, scope, CHALLENGE, key)
    return row['payload'] if row and row['payload'].get('id') == key else None


def complete_state(state):
    if not isinstance(state, dict) or not isinstance(state.get('id'), str):
        return False
    ids, questions, answers = (state.get(k) for k in ('wordIds', 'questions', 'answers'))
    phase, index = state.get('phase'), state.get('index')
    if not (isinstance(ids, list) and len(ids) == SIZE and all(isinstance(i, str) for i in ids)
            and len(set(ids)) == SIZE and isinstance(questions, list) and len(questions) == SIZE
            and isinstance(answers, list) and type(index) is int):
        return False
    targets = []
    for i, q in enumerate(questions):
        if not isinstance(q, dict):
            return False
        choices, target = q.get('choices'), q.get('target')
        if not (isinstance(choices, list) and 2 <= len(choices) <= SIZE and all(c in ids for c in choices)
                and len(set(choices)) == len(choices) and target in choices
                and (i >= len(answers) or answers[i] in choices)):
            return False
        targets.append(target)
    return (set(targets) == set(ids) and
            ((phase == 'learn' and 0 <= index < SIZE and not answers)
             or (phase == 'quiz' and 0 <= index < SIZE and len(answers) == index)
             or (phase == 'result' and index in (SIZE - 1, SIZE) and len(answers) == SIZE)))


def matches_snapshot(word, expected):
    return (isinstance(word, dict) and word.get('id') == expected and word.get('kind') == 'word'
            and isinstance(word.get('source'), str) and isinstance(word.get('content'), dict)
            and isinstance(word.get('media'), dict) and isinstance(word.get('tasks'), list)
            and all(isinstance(t, dict) and 'key' in t and 'state' in t for t in word['tasks']))


def expand(cur, scope, state):
    if not complete_state(state):
        return None
    pairs = [(f"{state['id']}:{index}", f"{state['id']}:{word_id}") for index, word_id in enumerate(state['wordIds'])]
    cur.execute("""SELECT record_id,payload FROM lele.plugin_private_records
                   WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=ANY(%s)
                     AND (expires_at IS NULL OR expires_at>now())""",
                (scope['child_id'], scope['plugin_id'], SNAPSHOT, [key for pair in pairs for key in pair]))
    rows = dict(cur.fetchall())
    words = []
    for expected, pair in zip(state['wordIds'], pairs):
        matches = [rows[k] for k in pair if matches_snapshot(rows.get(k), expected)]
        if not matches or (len(matches) == 2 and matches[0] != matches[1]):
            return None
        words.append(matches[0])
    result = {key: value for key, value in state.items() if key != 'wordIds'}
    result['words'] = words
    return result if len(json.dumps(result)) <= 1024 * 1024 - 16384 else None


def glosses(value):
    value = unicodedata.normalize('NFKC', value).casefold()
    return frozenset(' '.join(part.split()) for part in re.split(r'[,;/、；，]', value) if part.strip())


def candidates(cur, scope):
    # Read only clue text when matching. Full materials are loaded for five winners.
    cur.execute("""
        SELECT record_id, jsonb_path_query_array(payload, '$.content.senses[*].zh')
        FROM lele.plugin_private_records
        WHERE child_id=%s AND plugin_id=%s AND collection=%s
          AND payload->>'kind'='word' AND payload->>'paused'='false'
          AND nullif(btrim(payload #>> '{content,senses,0,zh}'), '') IS NOT NULL
        ORDER BY CASE payload->>'mark' WHEN '重点练习' THEN 0 WHEN '待学习' THEN 1 ELSE 2 END, random()
    """, (scope['child_id'], scope['plugin_id'], ITEM))
    pool = []
    for key, meanings in cur.fetchall():
        primary = glosses(meanings[0])
        if primary:
            pool.append((key, primary, primary.union(*(glosses(m) for m in meanings[1:]))))
    return pool


def options(target, group):
    return [key for key, _, senses in group if key != target[0] and target[1].isdisjoint(senses)]


def select_round(pool):
    if len(pool) < SIZE:
        return pool
    first = pool[:SIZE]
    if all(options(target, first) for target in first):
        return first
    # A usable set contains a cycle: each question needs one other word as
    # a valid answer alternative. Extend a short cycle with words that can
    # use its members. Five words can also comprise two independent cycles.
    alternatives = choice_masks(pool)
    small_groups = set()
    best = set()
    for seed in range(len(pool)):
        group = shortest_cycle(seed, alternatives)
        if not group:
            continue
        members = sum(1 << i for i in group)
        while len(group) < SIZE:
            next_word = next((i for i, mask in enumerate(alternatives)
                              if i not in group and mask & members), None)
            if next_word is None:
                break
            group.add(next_word)
            members |= 1 << next_word
        if len(group) == SIZE:
            return [pool[i] for i in sorted(group)]
        # The complete set that can lead into this cycle has at most four
        # words. Enumerate its usable subsets to combine with another cycle.
        for length in range(2, len(group) + 1):
            for subset in combinations(group, length):
                mask = sum(1 << i for i in subset)
                if all(alternatives[i] & mask for i in subset):
                    small_groups.add(frozenset(subset))
    for left in small_groups:
        if len(left) > len(best):
            best = left
        for right in small_groups:
            joined = left | right
            if len(joined) == SIZE:
                return [pool[i] for i in sorted(joined)]
            if len(best) < len(joined) < SIZE:
                best = joined
    return [pool[i] for i in sorted(best)]


def choice_masks(pool):
    # The book is quota-bounded. A bit per word avoids an N x N Python list.
    senses = {}
    for i, (_, _, meanings) in enumerate(pool):
        for meaning in meanings:
            senses[meaning] = senses.get(meaning, 0) | (1 << i)
    all_words = (1 << len(pool)) - 1
    masks = []
    for _, primary, _ in pool:
        safe = all_words
        for clue in primary:
            safe &= ~senses[clue]
        masks.append(safe)
    return masks


def shortest_cycle(seed, masks):
    # Search only as deep as a five-word round and retain one shortest path.
    paths = {seed: (seed,)}
    seen = 1 << seed
    for _ in range(SIZE):
        following = {}
        for current, path in paths.items():
            choices = masks[current]
            if choices & (1 << seed):
                return set(path)
            fresh = choices & ~seen
            seen |= fresh
            while fresh:
                bit = fresh & -fresh
                index = bit.bit_length() - 1
                following[index] = (*path, index)
                fresh ^= bit
        paths = following
        if not paths:
            break
    return set()


def start(cur, scope):
    state = active(cur, scope)
    if state and state.get('phase') != 'result' and expand(cur, scope, state) is not None:
        return state
    pool = candidates(cur, scope)
    while True:
        group = select_round(pool)
        require(len(group) == SIZE, 409, f'还差 {SIZE - len(group)} 个可用于出题的单词。', 'english_challenge_shortage')
        words = [public_item(private_store.get(cur, scope, ITEM, key)['payload']) for key, _, _ in group]
        # Legacy values can occupy much more wire space after ASCII escaping.
        # 5 x 198 KiB leaves room for questions, progress and both SDK envelopes.
        oversized = {word['id'] for word in words if len(json.dumps(word)) > 198 * 1024}
        if not oversized:
            break
        pool = [candidate for candidate in pool if candidate[0] not in oversized]
    ids = [word['id'] for word in words]
    questions = []
    for word, target in zip(words, group):
        others = options(target, group)
        choices = rng.sample(others, min(3, len(others))) + [target[0]]
        rng.shuffle(choices)
        question = {'target': target[0], 'choices': choices}
        # Edited materials and older cards may have free-response exercises.
        # Only reuse a prompt whose answer is this round's exact selectable word.
        source = word['source'].casefold()
        prompts = [q['prompt'] for q in word['content'].get('questions', [])
                   if q['answer'].strip().casefold() == source and 0 < len(q['prompt'].strip()) <= 240
                   and not re.search(r'(?<!\w)' + re.escape(source) + r'(?!\w)', q['prompt'].casefold())]
        if prompts:
            question['prompt'] = rng.choice(prompts)
        questions.append(question)
    rng.shuffle(questions)
    state = {'id': str(uuid4()), 'phase': 'learn', 'index': 0, 'wordIds': ids,
             'questions': questions, 'answers': []}
    for index, word in enumerate(words):
        private_store.put(cur, scope, SNAPSHOT, f"{state['id']}:{index}", word, expected_revision=0)
    private_store.put(cur, scope, CHALLENGE, state['id'], state, expected_revision=0)
    private_store.put(cur, scope, CURRENT, 'challenge', {'id': state['id']})
    return state


def step(cur, scope, body):
    phase, index = body.get('phase'), body.get('index')
    valid(phase in ('learn', 'quiz') and type(index) is int and 0 <= index < SIZE)
    state = active(cur, scope)
    require(state and (state.get('id'), state.get('phase'), state.get('index')) == (body.get('id'), phase, index)
            and expand(cur, scope, state) is not None,
            409, '本轮挑战进度已更新，请刷新。', 'english_challenge_conflict')
    if phase == 'learn':
        valid('answer' not in body)
        if index == SIZE - 1:
            state.update(phase='quiz', index=0)
        else:
            state['index'] += 1
    else:
        answer = body.get('answer')
        valid(answer in state['questions'][index]['choices'], '请选择这一题的一个选项。')
        state['answers'].append(answer)
        state['index'] += 1
        if state['index'] == SIZE:
            state['phase'] = 'result'
    private_store.put(cur, scope, CHALLENGE, state['id'], state)
    return state
