"""Child-scoped provider connections, vault envelopes and settings save receipts."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import json
import re
import uuid

from lele_growth.child_service import ApiError, require
from lele_growth.plugins import private_store
from .providers import validated_url

COLLECTION = 'english-model-settings'
RECEIPTS = 'english-settings-save'
DEFAULT = {
    'general': {'baseUrl': 'https://api.openai.com/v1', 'model': 'gpt-4o-mini'},
    'text': {'inherit': True, 'baseUrl': '', 'model': ''},
    'image': {'inherit': True, 'baseUrl': '', 'model': 'gpt-image-1', 'style': '儿童绘本', 'ratio': '1:1'},
    'speech': {'inherit': True, 'baseUrl': '', 'model': 'gpt-4o-mini-tts', 'voiceA': 'alloy', 'voiceB': 'nova',
               'accent': 'American English', 'speed': 1.0},
}


def operation_id(payload):
    try:
        return str(uuid.UUID(payload['operationId']))
    except (KeyError, AttributeError, ValueError, TypeError):
        raise ApiError(400, '请提供有效的操作编号。', 'english_operation_id') from None


def read(cur, current):
    row = private_store.get(cur, current, COLLECTION, 'current')
    if row:
        return row['payload'], row['revision']
    return {'config': deepcopy(DEFAULT), 'keys': {}}, 0


def public(state, revision):
    config = deepcopy(state['config'])
    for name, section in config.items():
        section['hasKey'] = name in state['keys']
    return {'config': config, 'revision': revision}


def vault_scope(current, name, url):
    # Bind to the precise API root as different tenants can share a hostname.
    root = hashlib.sha256(url.encode()).hexdigest()
    return {'provider': 'english-openai', 'child_id': current['child_id'], 'plugin_id': current['plugin_id'],
            'credential_id': f'{name}-{root}'}


def validate(condition):
    require(condition, 400, '模型配置格式不正确。', 'english_settings_invalid')


def update_section(state, name, change, current, vault):
    section = state['config'][name]
    validate(isinstance(change, dict) and set(change) <= set(DEFAULT[name]) | {'apiKey', 'hasKey'})
    old_url = section['baseUrl']
    for field, value in change.items():
        if field in ('apiKey', 'hasKey'):
            continue
        if field == 'inherit':
            validate(type(value) is bool)
        elif field == 'speed':
            validate(type(value) in (float, int) and 0.25 <= value <= 4)
        else:
            validate(isinstance(value, str) and len(value) <= (512 if field == 'baseUrl' else 160)
                     and all(ord(ch) >= 32 for ch in value))
            value = value.strip()
            if field == 'baseUrl' and value:
                value = validated_url(value)
            if field == 'ratio':
                validate(value in ('1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'))
        section[field] = value

    url = section['baseUrl']
    if url != old_url:
        state['keys'].pop(name, None)
    if 'apiKey' in change:
        token = change['apiKey']
        validate(isinstance(token, str) and (not token or re.fullmatch(r'[!-~]{1,2048}', token)))
        if token:
            validate(bool(url))
            require(vault is not None, 503, '凭据库未配置。', 'plugin_vault_unavailable')
            key_id, nonce, ciphertext = vault.encrypt(**vault_scope(current, name, url), token=token)
            state['keys'][name] = dict(key_id=key_id, nonce=nonce, ciphertext=ciphertext)
        else:
            state['keys'].pop(name, None)


def save(cur, current, payload, vault):
    identifier = operation_id(payload)
    request_hash = hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    receipt = private_store.get(cur, current, RECEIPTS, identifier)
    if receipt:
        require(receipt['payload']['hash'] == request_hash, 409, '操作编号已用于其他配置。', 'english_operation_conflict')
        return receipt['payload']['result']
    state, revision = read(cur, current)
    require(type(payload.get('expectedRevision')) is int and revision == payload['expectedRevision'],
            409, '配置已改变，请刷新后重试。', 'english_revision_conflict')
    config = payload.get('config')
    validate(isinstance(config, dict) and config and set(config) <= set(DEFAULT))
    for name, change in config.items():
        update_section(state, name, change, current, vault)
    stored = private_store.put(cur, current, COLLECTION, 'current', state, expected_revision=revision)
    result = public(state, stored['revision'])
    private_store.put(cur, current, RECEIPTS, identifier, {'hash': request_hash, 'result': result},
                      expires_at=datetime.now(timezone.utc) + timedelta(days=7))
    return result


def connection(state, name, current, vault):
    config = state['config']
    section = config[name]
    source = 'general' if section.get('inherit') else name
    url = config[source]['baseUrl']
    model = section['model'] or (config['general']['model'] if name == 'text' and source == 'general' else '')
    envelope = state['keys'].get(source)
    require(url and model and envelope, 409, '请先配置此能力的模型、连接和密钥。', 'english_unconfigured')
    require(vault is not None, 503, '凭据库未配置。', 'plugin_vault_unavailable')
    token = vault.decrypt(**vault_scope(current, source, url), **envelope)
    return {**section, 'baseUrl': validated_url(url), 'model': model, 'apiKey': token}
