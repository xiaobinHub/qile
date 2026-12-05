"""Learning material and generation-task transitions on an english-item payload."""
from __future__ import annotations

import json
import re
import unicodedata
from uuid import uuid4

from lele_growth.child_service import require
from lele_growth.plugins.private_store import MAX_RECORD_BYTES

ITEM = 'english-item'
MAX_ITEMS = 2000
MAX_BATCH = 100
WORD_MARKS = ('待学习', '学习中', '重点练习', '已学会')
DIALOGUE_MARKS = ('待练习', '重点练习', '已学会')
PUBLIC_FIELDS = ('id', 'kind', 'source', 'mark', 'paused', 'version', 'content', 'media',
                 'tasks', 'printed', 'practiced')


def valid(condition, message='提交的学习内容不正确。'):
    require(condition, 400, message, 'VALIDATION_ERROR')


def clean_text(value, limit, *, multiline=False, allow_empty=False):
    valid(isinstance(value, str))
    trimmed = value.strip()
    value = value if multiline else trimmed
    valid(len(value) <= limit and (trimmed or allow_empty))
    valid(all(unicodedata.category(c) not in ('Cc', 'Cs') or
              (multiline and c in '\r\n\t') for c in value))
    return value


def format_dialogue_text(value):
    return '\n'.join(line for line in value.splitlines() if line.strip())


def source_text(kind, value):
    value = clean_text(value, 100 if kind == 'word' else 4000, multiline=kind == 'dialogue')
    if kind == 'word':
        valid(bool(re.search('[A-Za-z]', value)) and
              bool(re.fullmatch(r"[A-Za-z0-9 .’'‐‑-]+", value)), '请输入英文单词或词组。')
        return ' '.join(value.split())
    return format_dialogue_text(value)


def source_key(value):
    return ' '.join(value.lower().split())


def task(key, state='queued'):
    return {'key': key, 'state': state}


def new_item(kind, source, *, generate=True):
    return {'id': str(uuid4()), 'kind': kind, 'source': source,
            'mark': '待学习' if kind == 'word' else '待练习', 'paused': False, 'version': 1,
            'content': {}, 'media': {}, 'tasks': [task('text')] if generate else [],
            'printed': 0, 'practiced': 0}


def public_item(item):
    # A worker may keep claim tokens or provider bookkeeping alongside public tasks.
    result = {field: item[field] for field in PUBLIC_FIELDS}
    result.update({k: item[k] for k in ('batchId', 'createdAt', 'lastResult', 'lastPracticedAt') if k in item})
    result['tasks'] = [{field: row[field] for field in ('key', 'state', 'detail') if field in row}
                       for row in item['tasks']]
    return result


def checked_content(kind, patch):
    valid(isinstance(patch, dict) and patch)
    allowed = ('ipaUK', 'ipaUS', 'senses', 'questions') if kind == 'word' else ('turns', 'scene', 'questions')
    valid(patch.keys() <= set(allowed))
    row_fields = {'senses': ('pos', 'zh', 'example', 'translation'),
                  'turns': ('role', 'en', 'zh'), 'questions': ('prompt', 'answer')}
    content = {}
    for key, value in patch.items():
        if key in row_fields:
            valid(isinstance(value, list) and len(value) <= 32 and (value or key == 'questions'))
            fields = set(row_fields[key])
            optional = {'ipaUK', 'ipaUS'} if key == 'senses' else set()
            required_text = {'senses': {'zh'}, 'turns': {'role', 'en'}, 'questions': fields}[key]
            content[key] = []
            for row in value:
                valid(isinstance(row, dict) and fields <= row.keys() <= fields | optional)
                content[key].append({name: clean_text(text, 1200, allow_empty=name not in required_text)
                                     for name, text in row.items()})
        else:
            content[key] = clean_text(value, 2000 if key == 'scene' else 128, allow_empty=key != 'scene')
    return content


def dependencies(kind, content):
    """Inputs that determine each generated asset. A changed input invalidates its key."""
    if kind == 'word':
        inputs = {'uk': content.get('ipaUK'), 'us': content.get('ipaUS')}
        question_inputs = []
        for i, sense in enumerate(content['senses']):
            question_inputs.append({k: v for k, v in sense.items() if k not in ('ipaUK', 'ipaUS')})
            inputs[f'image-{i}'] = (sense['pos'], sense['zh'])
            if sense['example']:
                inputs[f'example-{i}'] = sense['example']
            for accent, field in (('uk', 'ipaUK'), ('us', 'ipaUS')):
                if sense.get(field) and sense[field] != content.get(field):
                    inputs[f'{accent}-{i}'] = sense[field]
    else:
        inputs = {'image': (content.get('scene'), content['turns'])}
        question_inputs = inputs['image']
        for i, turn in enumerate(content['turns']):
            inputs[f'turn-{i}'] = (turn['role'], turn['en'])
    inputs['questions'] = question_inputs
    return inputs


# The worker also checks this budget before publishing generated text/questions.
# Leave space for resource URLs, claim tokens, stage metadata and failure messages.
MATERIAL_HEADROOM = 16 * 1024


def validate_material_size(item):
    stable = {k: v for k, v in item.items() if k != '_staged'}
    stable['tasks'] = [task(t['key'], 'ready') for t in item['tasks']]
    size = len(json.dumps(stable, ensure_ascii=False, allow_nan=False).encode())
    require(size <= MAX_RECORD_BYTES - MATERIAL_HEADROOM, 400,
            '学习材料过长，请缩短原文、义项、例句或对话。', 'english_material_too_large')


def publish_material(item, content, source, *, supplied_questions=False, reset=False):
    old = item['content']
    kind = item['kind']
    material = 'senses' if kind == 'word' else 'turns'
    valid(content.get(material), '请先填写词义或对话内容。')
    old_inputs = dependencies(kind, old) if old.get(material) and not reset else {}
    inputs = dependencies(kind, content)
    changed = {key for key in inputs if key not in old_inputs or inputs[key] != old_inputs[key]}
    if source != item['source']:
        changed.add('questions')

    if supplied_questions:
        changed.add('questions')
    elif 'questions' in changed:
        content.pop('questions', None)
    elif 'questions' in old:
        content['questions'] = old['questions']

    old_tasks = {t['key']: t for t in item['tasks']}
    version = item['version']
    if content != old or source != item['source']:
        item['version'] += 1
    tasks = [task('text', 'ready')]
    for key in inputs:
        if key == 'questions' and supplied_questions and content.get('questions'):
            entry = task(key, 'ready')
        elif key in changed or key not in old_tasks:
            entry = task(key)
        else:
            entry = old_tasks[key]
            if version != item['version'] and entry['state'] in ('running', 'saving'):
                entry.setdefault('leaseVersion', version)
        tasks.append(entry)
    item['media'] = {k: v for k, v in item['media'].items() if k in inputs and k not in changed}
    item.update(content=content, tasks=tasks, source=source)
    validate_material_size(item)
    return {key for key in item.get('_staged', {}) if key not in inputs or key in changed}


def replace_generated_text(item, content):
    """Atomically publish a successful text result and return obsolete stage keys."""
    source = item['source']
    if item.get('variantOf'):
        source = '\n'.join(turn['en'] for turn in content['turns'])
    return publish_material(item, dict(content), source, supplied_questions='questions' in content)


def check_version(item, body):
    valid(type(body.get('version')) is int)
    require(body['version'] == item['version'], 409, '条目已更新，请刷新后再操作。', 'english_version_conflict')


def edit(item, body, source, *, generate=True):
    check_version(item, body)
    valid('source' in body or 'content' in body)
    patch = checked_content(item['kind'], body['content']) if 'content' in body else {}
    source_changed = source != item['source']
    old = {} if source_changed else item['content']
    content = {**old, **patch}
    if ('turns' in patch and patch['turns'] != old.get('turns')
            and content.get('scene') == old.get('scene')):
        content.pop('scene', None)
    if not source_changed and content == old:
        return set()
    if source_changed and not patch:
        item.update(source=source, content={}, media={}, tasks=[task('text')] if generate else [],
                    version=item['version'] + 1)
        validate_material_size(item)
        return set(item.get('_staged', {}))
    return publish_material(item, content, source, reset=source_changed,
                            supplied_questions='questions' in patch and patch['questions'] != old.get('questions'))


def change_task(item, key, *, retry):
    valid(isinstance(key, str))
    entry = next((t for t in item['tasks'] if t['key'] == key), None)
    valid(entry is not None, '此条目没有该生成项。')
    if retry:
        if entry['state'] in ('ready', 'queued', 'running', 'saving'):
            return
        valid(entry['state'] in ('failed', 'unconfigured'))
    # The old material stays readable until a successful replacement commits.
    # Removing only this token fences a late completion without revoking siblings.
    entry.clear()
    entry.update(task(key))
