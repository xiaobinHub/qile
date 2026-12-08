"""Durable operation admission and replay handling through the host."""

import hashlib
import json
import time
import uuid

from lele_plugin_sdk.bridge import BridgeError

from .auth import stamp
from .upstream import LibraryError


def digest(value):
    try:
        return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'),
                                         allow_nan=False).encode()).hexdigest()
    except (TypeError, ValueError, UnicodeError):
        raise LibraryError('VALIDATION_ERROR', '请求内容不正确。') from None


def operation_id(value):
    try:
        return str(uuid.UUID(value))
    except (AttributeError, TypeError, ValueError):
        raise LibraryError('VALIDATION_ERROR', '操作标识不正确。') from None


class Journal:
    def __init__(self, call, session, deadline):
        self.call, self.session, self.deadline = call, session, deadline

    def get(self, identifier, *, optional=False):
        try:
            return self.call('operation.get', {'operationId': operation_id(identifier)})
        except BridgeError as error:
            if optional and error.code == 'OPERATION_NOT_FOUND':
                return None
            raise

    def close_member(self, identifier, path):
        return self.call('operation.close-member', {'operationId': operation_id(identifier), 'path': path,
                                                    **stamp(self.session)})['operation']

    def member_conflicts(self, receipt_keys, loans):
        groups = {group: sorted(keys) for group, keys in receipt_keys.items()}
        lookup = {'kind': 'library-member', 'resourceKeysByGroup': groups}
        if loans:
            # Barcode aliases can match undated receipts. Only an undated query is a wildcard.
            lookup['loanBarcodeKeys'] = groups['loans']
            groups['loans'] = sorted({
                'loan-cycle:' + digest([item['barcode'], item['loanDate']]) if 'loanDate' in item
                else 'loan-copy:' + digest(item['barcode']) for item in loans
            })
        return self.call('operation.list', lookup)['operations']

    def begin(self, identifier, kind, canonical, keys, *, baseline=None, return_review=None):
        if time.monotonic() >= self.deadline:
            raise LibraryError('REQUEST_TIMEOUT', '本次请求已超时，请重新核对。')
        return self.call('operation.begin', {'operationId': identifier, 'kind': kind, 'canonicalRequest': canonical,
                                             'resourceKeys': keys, 'baseline': baseline or {}, **stamp(self.session),
                                             **({'returnReview': return_review} if return_review is not None else {})})

    def update(self, operation, action, **fields):
        data = self.call(action, {'operationId': operation['operationId'], 'canonicalRequest': operation['canonicalRequest'],
                                  'expectedStageVersion': operation['stageVersion'], **stamp(self.session), **fields})
        return data['operation']

    def guard(self, operation):
        if time.monotonic() >= self.deadline:
            raise LibraryError('REQUEST_TIMEOUT', '本次请求已超时，请核对已提交项目。')
        if operation['state'] == 'prepared':
            operation.update(self.update(operation, 'operation.mark-dispatch', stage='dispatch'))
        else:
            self.call('operation.check-dispatch', {'operationId': operation['operationId']})
