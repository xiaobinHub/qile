"""Adapter for durable member writes and browser-safe recovery summaries."""

from lele_plugin_sdk.bridge import BridgeError

from .journal import digest, operation_id
from .upstream import LibraryError


def _items(rows):
    return [{key: row[key] for key in ('recordId', 'libraryCode', 'volume') if key in row} for row in rows]


def write(client, view, journal, path, body):
    identifier = operation_id(body.get('operationId'))
    fields = {key: value for key, value in body.items() if key != 'operationId'}
    canonical = {'path': path, 'digest': digest([identifier, fields])}
    admitted = journal.begin(identifier, 'library-member', canonical, ['member:' + digest(identifier)])
    operation = admitted['operation']
    if not admitted['mayExecute']:
        return _replay(view, operation)
    client.before_write = lambda: journal.guard(operation)
    try:
        result = view.write(path, fields)
    except (LibraryError, BridgeError) as error:
        uncertain = isinstance(error, LibraryError) and error.uncertain
        if isinstance(error, BridgeError):
            uncertain = operation['state'] == 'dispatching'
        try:
            journal.update(operation, 'operation.finish', state='uncertain' if uncertain else 'failed', stage='complete',
                           result={'code': error.code, 'message': str(error)})
        except (BridgeError, OSError):
            uncertain = operation['state'] == 'dispatching'
        if uncertain:
            problem = LibraryError('ACTION_UNCONFIRMED', '操作结果待核对，请刷新相应列表。', uncertain=True)
            problem.operation_id = identifier
            raise problem from None
        raise

    batch_failure = result.get('failed') if path == 'member/cart/add' else None
    result_summary = _batch_summary(result) if path == 'member/cart/add' else {}
    if batch_failure:
        result_summary['failed'] = {'code': batch_failure.get('code'), 'message': batch_failure['message'],
                                    'uncertain': bool(batch_failure.get('uncertain')), 'action': _items([batch_failure['action']])[0]}
    state = ('partially_succeeded' if result.get('added') else 'uncertain' if batch_failure.get('uncertain') else 'failed') if batch_failure else 'succeeded'
    try:
        journal.update(operation, 'operation.finish', state=state, stage='complete', result=result_summary)
    except (BridgeError, OSError):
        problem = LibraryError('ACTION_UNCONFIRMED', '操作已处理，保存回执时遇到异常，请刷新相应列表。', uncertain=True)
        problem.operation_id = identifier
        raise problem from None
    return result


def _batch_summary(result):
    return {'added': _items(result.get('added', [])), 'alreadyPresent': _items(result.get('alreadyPresent', [])),
            'notSubmitted': _items(result.get('notSubmitted', [])),
            'conflicts': [{'action': _items([conflict['action']])[0], 'existing': _items([conflict['existing']])[0]}
                          for conflict in result.get('conflicts', [])]}


def _replay(view, operation):
    path = operation['canonicalRequest']['path']
    result = operation.get('result') or {}
    if path == 'member/cart/add' and 'added' in result:
        return {**result, 'state': view.read('member/state', {})}
    if operation['state'] == 'succeeded':
        return view.read('member/addresses', {}) if path.startswith('member/addresses/') else {'ok': True, 'state': view.read('member/state', {})}
    problem = LibraryError(result.get('code', 'ACTION_UNCONFIRMED'), result.get('message', '操作结果待核对，请刷新相应列表。'),
                           uncertain=operation['state'] not in ('failed', 'cancelled'))
    problem.operation_id = operation['operationId']
    raise problem


def status(journal, identifier):
    return _status(journal.get(identifier))


def close_unstarted(journal, identifier, path):
    return _status(journal.close_member(identifier, path))


def _status(operation):
    if operation['kind'] != 'library-member':
        raise LibraryError('OPERATION_NOT_FOUND', '找不到本次操作回执。')
    result = operation.get('result') or {}
    failure = result.get('failed') or {}
    return {'operationId': operation['operationId'], 'state': operation['state'],
            'message': result.get('message') or failure.get('message'),
            'uncertain': operation['state'] == 'uncertain' or bool(failure.get('uncertain'))}
