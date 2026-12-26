"""Private worker entry point for the word book and sentence practice."""
from lele_plugin_sdk.bridge import BridgeClient, BridgeError

READS = {'wordbook', 'sentences'}
WRITES = {
    'wordbook-import', 'wordbook-mark', 'wordbook-mastery', 'wordbook-edit', 'wordbook-delete',
    'wordbook-print',
    'sentence-import', 'sentence-mark', 'sentence-edit', 'sentence-delete', 'sentence-practice',
}


def health():
    return {'ok': True}


def handle_request(context, path, method, body):
    read = path in READS and (method == 'GET' or method == 'POST' and set(body) == {'cursor'})
    if path == 'wordbook-detail':
        read = method == 'POST' and set(body) == {'id', 'version', 'section'}
    if not (read or method == 'POST' and path in WRITES):
        return {'ok': False, 'error': {'code': 'invalid_route', 'message': '学习操作不存在。'}}
    try:
        data = BridgeClient().call(context, 'english.' + path, body)
    except BridgeError as error:
        return {'ok': False, 'error': {'code': error.code, 'message': str(error)}}
    return {'ok': True, 'data': data}
