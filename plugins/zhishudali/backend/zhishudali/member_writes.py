"""Receipt-backed member mutations and read-only upstream reconciliation."""

from lele_plugin_sdk.bridge import BridgeError

from . import return_booking
from .journal import digest, operation_id
from .upstream import LibraryError
from .upstream.catalog import fields, input_id
from .upstream.loans import MAX_RENEW_BATCH, RENEW_LOANS, RETURN_LOANS, loan_key, valid_loan_date
from .upstream.members import added_cart_id, membership_id, original_rows_absent
from .upstream.values import LOAN_BARCODE, MAX_CART_BATCH, READER_ID
from .upstream.view import address_values, member_targets, verified_address_id

CART_ADD = 'member/cart/add'
ADDRESS_SAVE = 'member/addresses/save'
COUPON_CLAIM = 'member/coupons/claim'
UNKNOWN = '操作结果待核对，请查询原操作。'
UNSENT = '还有图书尚未提交，请先核对借书车。'
BATCH_FIELDS = ('added', 'alreadyPresent', 'notSubmitted', 'conflicts', 'failed')


def _resource_keys(path, targets):
    keys = []
    for target in targets:
        if path.startswith('member/cart/'):
            keys.append('volume:' + digest([target['recordId'], target['volume']]))
        elif path.startswith('member/favorites/'):
            keys.append('favorite:' + digest(target['recordId']))
        elif path == COUPON_CLAIM:
            keys.append('coupon-id:' + digest(target['id']))
        elif path in (RENEW_LOANS, RETURN_LOANS):
            if target.get('loanDate'):
                cycle = digest([target['barcode'], target['loanDate']])
                keys.append('loan-cycle:' + cycle)
                if path == RETURN_LOANS:
                    keys.append('return-copy:' + cycle)
            else:  # Older clients only sent a barcode for conflict discovery.
                keys.append('loan-copy:' + digest(target['barcode']))
        else:
            keys.append('address-id:' + digest(target['id']) if 'id' in target else 'address-new:' + digest('new'))
            if target.get('setsDefault'):
                keys.append('address-default:' + digest('default'))
    return list(dict.fromkeys(keys))


def _address_digest(identifier, row):
    return digest([identifier, address_values(row)])


def _batch_summary(targets, batch):
    summary = {'added': [], 'alreadyPresent': [], 'conflicts': [], 'notSubmitted': []}
    for target, entry in zip(targets, batch, strict=True):
        state = entry['state']
        if state == 'conflict':
            summary['conflicts'].append({'action': target, 'existing': {**target, 'libraryCode': entry['libraryCode']}})
        elif state in ('failed', 'checking'):
            summary['failed'] = {'action': target, 'uncertain': state == 'checking',
                                 'code': entry.get('code', 'ACTION_UNCONFIRMED'), 'message': entry.get('message', UNKNOWN)}
        else:
            summary[state].append(target)
    if summary['notSubmitted'] and 'failed' not in summary:
        summary['failed'] = {'action': summary['notSubmitted'][0], 'uncertain': False,
                             'code': 'CART_NOT_SUBMITTED', 'message': UNSENT}
    return summary


def _batch_state(summary):
    failure = summary.get('failed')
    if not failure and not summary['conflicts']:
        return 'succeeded'
    if summary['added'] or summary['alreadyPresent']:
        return 'partially_succeeded'
    return 'uncertain' if failure and failure['uncertain'] else 'failed'


def _renewal_pending(targets, entries):
    return [target for target, entry in zip(targets, entries, strict=True) if entry['state'] == 'uncertain']


def _renewal_result(targets, entries):
    return {
        'items': [{'barcode': target['barcode'], **entry} for target, entry in zip(targets, entries, strict=True)],
        'pendingTargets': _renewal_pending(targets, entries),
    }


def _renewal_state(entries):
    states = {entry['state'] for entry in entries}
    if states == {'succeeded'}:
        return 'succeeded'
    if 'succeeded' in states:
        return 'partially_succeeded'
    return 'uncertain' if 'uncertain' in states else 'failed'


def _renew_loans(client, view, progress):
    entries = progress.result['renewals']
    with client._http.budget(30):
        current = {row['barcode']: loan_key(row) for row in view.member_rows(RENEW_LOANS)}
        for index, target in enumerate(progress.targets):
            barcode = target['barcode']
            if current.get(barcode) != target:
                entries[index] = {'state': 'failed', 'message': '借阅记录已变化，请刷新后重新选择。'}
                continue
            # The journal records this pending item immediately before the single upstream write.
            entries[index] = {'state': 'uncertain'}
            try:
                client.renew_loan(view.token, barcode)
            except LibraryError as error:
                if error.uncertain:
                    break
                if error.code in ('OPERATION_STOPPED', 'QUERY_BUSY'):
                    entries[index] = {'state': 'not_submitted', 'message': str(error)}
                    break
                entries[index] = {'state': 'failed', 'message': str(error)}
                if error.code == 'AUTH_EXPIRED':
                    raise
                if error.code in ('UPSTREAM_RATE_LIMIT', 'UPSTREAM_ACCESS_DENIED'):
                    break
            else:
                entries[index] = {'state': 'succeeded'}
    return _renewal_result(progress.targets, entries)


def _legacy_cart_item(item):
    if isinstance(item, dict):
        try:
            target = {key: item.get(key) for key in ('recordId', 'libraryCode', 'volume')}
            return member_targets('member/cart/remove', target)[0]
        except LibraryError:
            pass
    return None


def _legacy_cart_target(result):
    failure = result.get('failed')
    if not isinstance(failure, dict) or failure.get('uncertain') is not True:
        return None
    target = _legacy_cart_item(failure.get('action'))
    if target is None or not all(isinstance(result.get(key), list) for key in ('added', 'alreadyPresent', 'notSubmitted', 'conflicts')):
        return None
    accounted = result['added'] + result['alreadyPresent'] + result['notSubmitted']
    accounted.extend(item.get('action') if isinstance(item, dict) else None for item in result['conflicts'])
    for item in accounted:
        other = _legacy_cart_item(item)
        if other is None or (other['recordId'], other['volume']) == (target['recordId'], target['volume']):
            return None
    return [target]


def _pending_targets(path, targets, result, state):
    if state in ('failed', 'cancelled', 'succeeded'):
        return []
    if targets is None and result.get('pendingResourceKeys') == []:
        return []
    if path == RENEW_LOANS and targets and 'renewals' in result:
        return _renewal_pending(targets, result['renewals'])
    if path == CART_ADD:
        if targets and 'batch' in result:
            return [target for target, item in zip(targets, result['batch'], strict=True) if item['state'] == 'checking']
        failure = result.get('failed')
        if state == 'partially_succeeded' and isinstance(failure, dict) and failure.get('uncertain') is False:
            return []
        if targets is None:
            return _legacy_cart_target(result)
    return targets


class MemberProgress:
    """Only identifiers and proofs observed inside this operation's lease enter the journal."""

    def __init__(self, journal, operation, targets):
        self.journal, self.operation, self.targets = journal, operation, targets
        self.path = operation['canonicalRequest']['path']
        self.result = {}
        self.return_orders = None
        if self.path == CART_ADD:
            self.result['batch'] = [{'state': 'notSubmitted'} for _ in targets]
        if self.path == RENEW_LOANS:
            self.result['renewals'] = [{'state': 'not_submitted'} for _ in targets]

    def _save(self, action, stage, **fields):
        pending = _pending_targets(self.path, self.targets, self.result, fields.get('state', 'dispatching'))
        self.result['pendingResourceKeys'] = _resource_keys(self.path, pending)
        self.operation.update(self.journal.update(self.operation, action, stage=stage, result=self.result, **fields))

    def guard(self):
        first = self.operation['state'] == 'prepared'
        try:
            proof = {'returnOrders': self.return_orders} if first and self.return_orders is not None else {}
            self._save('operation.mark-dispatch' if first else 'operation.stage', 'dispatch', **proof)
            self.journal.guard(self.operation)
        except (BridgeError, LibraryError, OSError) as error:
            if isinstance(error, BridgeError) and error.code == 'RETURN_ALREADY_BOOKED':
                raise LibraryError(error.code, str(error)) from None
            # The transport has not been called for this item, even if mark-dispatch succeeded.
            raise LibraryError('OPERATION_STOPPED', '本次提交未发送，请重新核对后再试。') from None

    def address_expected(self, expected, before, *, creating):
        self.result['expectedAddress'] = _address_digest(self.operation['operationId'], expected)
        if creating:
            self.result['previousAddressIdDigests'] = sorted(digest([self.operation['operationId'], row['id']]) for row in before)

    def _update_batch(self, summary):
        batch = self.result['batch']
        for state in ('added', 'alreadyPresent', 'notSubmitted'):
            for target in summary.get(state, []):
                entry = batch[self.targets.index(target)]
                entry['state'] = state
                entry.pop('upstreamCode', None)
        for conflict in summary.get('conflicts', []):
            batch[self.targets.index(conflict['action'])] = {'state': 'conflict', 'libraryCode': conflict['existing']['libraryCode']}
        failure = summary.get('failed')
        if failure and failure['action'] not in summary.get('notSubmitted', []):
            entry = batch[self.targets.index(failure['action'])]
            entry.update(state='checking' if failure.get('uncertain') else 'failed', code=failure['code'], message=failure['message'])

    def cart_sending(self, action, summary):
        self._update_batch(summary)
        self.result['batch'][self.targets.index(action)] = {'state': 'checking'}

    def cart_duplicate(self, action):
        self.result['batch'][self.targets.index(action)]['upstreamCode'] = 'CART_DUPLICATE'
        self._save('operation.stage', 'cart-duplicate')

    def cart_readback(self, action, summary, row_id):
        self._update_batch(summary)
        if row_id is not None:
            self.result['batch'][self.targets.index(action)]['deleteId'] = row_id
        self._save('operation.stage', 'cart-readback')

    def finish(self, state, response=None):
        if self.path == CART_ADD and response is not None:
            self._update_batch(response)
            state = _batch_state(_batch_summary(self.targets, self.result['batch']))
        if self.path == ADDRESS_SAVE and response is not None:
            self.result['savedAddressId'] = response['savedAddressId']
        if self.path == RENEW_LOANS:
            state = _renewal_state(self.result['renewals'])
        self._save('operation.finish', 'complete', state=state)


def _pending_message(path):
    return return_booking.PENDING_MESSAGE if path == RETURN_LOANS else UNKNOWN


def _unknown(identifier, path):
    problem = LibraryError('ACTION_UNCONFIRMED', _pending_message(path), uncertain=True)
    problem.operation_id = identifier
    return problem


def write(client, view, journal, path, body):
    identifier = operation_id(body.get('operationId'))
    fields = {key: value for key, value in body.items() if key != 'operationId'}
    targets = return_booking.submit_targets(fields) if path == RETURN_LOANS else member_targets(path, fields)
    canonical = {'path': path, 'digest': digest([identifier, fields])}
    stored_targets = [{key: value for key, value in target.items() if key != 'rowRef'} for target in targets]
    keys, baseline = _resource_keys(path, targets), {'targets': stored_targets}
    if path == RETURN_LOANS:
        admitted = return_booking.begin(view, journal, identifier, canonical, keys, baseline, fields)
    else:
        admitted = journal.begin(identifier, 'library-member', canonical, keys, baseline=baseline)
    operation = admitted['operation']
    if not admitted['mayExecute']:
        return _replay(view, operation)
    progress = MemberProgress(journal, operation, targets)
    client.before_write = progress.guard
    try:
        if path == RETURN_LOANS:
            response = return_booking.submit(view, fields, progress)
        elif path == RENEW_LOANS:
            response = _renew_loans(client, view, progress)
        else:
            response = view.write(path, fields, track=progress)
    except (LibraryError, BridgeError, OSError) as error:
        dispatched = operation['state'] == 'dispatching'
        uncertain = dispatched and (not isinstance(error, LibraryError) or error.uncertain)
        message = _pending_message(path) if uncertain or isinstance(error, OSError) else str(error)
        progress.result.update(code=getattr(error, 'code', 'SERVICE_UNAVAILABLE'),
                               message=message)
        state = 'uncertain' if uncertain else 'failed'
        if dispatched and path == CART_ADD:
            state = _batch_state(_batch_summary(targets, progress.result['batch']))
            if not any(entry['state'] == 'checking' for entry in progress.result['batch']):
                progress.result.pop('code')
                progress.result.pop('message')
        try:
            progress.finish(state)
        except (BridgeError, OSError):
            raise _unknown(identifier, path) from None
        if uncertain:
            raise _unknown(identifier, path) from None
        raise
    try:
        progress.finish('succeeded', response)
    except (BridgeError, OSError):
        raise _unknown(identifier, path) from None
    return response


def _replay(view, operation):
    path = operation['canonicalRequest']['path']
    state = operation['state']
    result = operation.get('result') or {}
    if (path == RENEW_LOANS and state not in ('prepared', 'dispatching', 'cancelled')
            and 'renewals' in result and (state != 'failed' or not result.get('code'))):
        return _renewal_result(operation['baseline']['targets'], result['renewals'])
    if path == CART_ADD and state not in ('prepared', 'dispatching', 'cancelled'):
        if 'batch' in result and (state != 'failed' or not result.get('code')):
            result = _batch_summary(operation['baseline']['targets'], result['batch'])
        if 'added' in result:
            return {**{key: result[key] for key in BATCH_FIELDS if key in result}, 'state': view.read('member/state', {})}
    if state == 'succeeded':
        if path.startswith('member/addresses/'):
            return {**view.read('member/addresses', {}), **_saved_address_result(operation)}
        if path in (COUPON_CLAIM, RETURN_LOANS):
            return {'ok': True}
        return {'ok': True, 'state': view.read('member/state', {})}
    problem = LibraryError(result.get('code', 'ACTION_UNCONFIRMED'), result.get('message', _pending_message(path)),
                           uncertain=state not in ('failed', 'cancelled'))
    problem.operation_id = operation['operationId']
    raise problem


def _saved_address_result(operation):
    saved = (operation.get('result') or {}).get('savedAddressId')
    if operation['state'] == 'succeeded' and operation['canonicalRequest']['path'] == ADDRESS_SAVE and saved:
        return {'savedAddressId': saved}
    return {}


def _read_address_id(identifier, target, proof, rows):
    if not proof.get('expectedAddress'):
        return None
    previous = proof.get('previousAddressIdDigests')
    if isinstance(previous, list):
        previous = set(previous)

        def is_new(id_):
            return digest([identifier, id_]) not in previous
    else:
        # Old receipts can only prove which ID was new if the entire previous set is still present.
        def is_new(id_):
            return digest(sorted(row['id'] for row in rows if row['id'] != id_)) == proof.get('previousAddressIdsDigest')

    return verified_address_id(rows, target.get('id'), target.get('setsDefault'),
                               matches=lambda row: _address_digest(identifier, row) == proof['expectedAddress'], is_new=is_new)


def _confirmed(path, target, result, rows):
    if path == 'member/cart/remove':
        return original_rows_absent(rows, result.get('originalIds'))
    if path == COUPON_CLAIM:
        before = result.get('claimedBefore')
        return type(before) is int and any(row['id'] == target['id'] and row['claimed'] > before for row in rows)
    if path.startswith('member/favorites/'):
        def matches(row):
            return str(row['recno']) == target['recordId']
        if path.endswith('/add'):
            return result.get('wasAbsent') is True and membership_id(rows, matches) is not None
        return not any(matches(row) for row in rows) and original_rows_absent(rows, result.get('originalIds'))
    return path == 'member/addresses/remove' and result.get('wasPresent') is True and all(row['id'] != target['id'] for row in rows)


def status(journal, identifier, load_view):
    operation = journal.get(identifier)
    identifier = operation['operationId']
    summary = _status(operation)
    state, result = operation['state'], operation.get('result') or {}
    targets = operation.get('baseline', {}).get('targets')
    interrupted = state == 'dispatching' and operation.get('leaseActive') is False
    if not (interrupted or state == 'uncertain' or state == 'partially_succeeded' and summary['uncertain']):
        return summary
    path = operation['canonicalRequest']['path']
    if path == RETURN_LOANS:
        return summary
    pending = summary.get('pendingTargets')
    if not targets and not pending:
        return summary
    try:
        rows = load_view().member_rows(path) if pending else []
    except LibraryError as error:
        if error.code == 'AUTH_EXPIRED':
            raise
        return {**summary, 'message': str(error)}
    if not targets:
        target = pending[0]
        row_id = added_cart_id(rows, target)
        if row_id is None:
            return summary
        field = 'alreadyPresent' if result['failed'].get('code') == 'CART_DUPLICATE' else 'added'
        result = {**result, field: [*result[field], target], 'reconciledDeleteId': row_id}
        del result['failed']
        if result['notSubmitted']:
            result['failed'] = {'action': result['notSubmitted'][0], 'code': 'CART_NOT_SUBMITTED',
                                'uncertain': False, 'message': UNSENT}
        state = _batch_state(result)
    elif path == CART_ADD:
        if 'batch' not in result:
            return summary
        batch = [dict(entry) for entry in result['batch']]
        for target in pending:
            index = targets.index(target)
            row_id = added_cart_id(rows, target)
            if row_id is None or ('deleteId' in batch[index] and row_id != batch[index]['deleteId']):
                return summary
            disposition = 'alreadyPresent' if batch[index].get('upstreamCode') == 'CART_DUPLICATE' else 'added'
            batch[index] = {'state': disposition, 'deleteId': row_id}
        result = {**result, 'batch': batch}
        state = _batch_state(_batch_summary(targets, batch))
    elif path == RENEW_LOANS:
        by_barcode = {row['barcode']: row for row in rows}
        entries = list(result['renewals'])
        for target in pending:
            row = by_barcode.get(target['barcode'])
            if (row is None or row['loanDate'] != target['loanDate'] or row['renewCount'] is None
                    or row['renewCount'] <= target['renewCount']):
                return summary
            entries[targets.index(target)] = {'state': 'succeeded'}
        result = {**result, 'renewals': entries}
        state = _renewal_state(entries)
    elif path in (ADDRESS_SAVE, 'member/addresses/default'):
        saved = _read_address_id(identifier, targets[0], result, rows)
        if saved is None:
            return summary
        if path == ADDRESS_SAVE:
            result = {**result, 'savedAddressId': saved}
        state = 'succeeded'
    elif _confirmed(path, targets[0], result, rows):
        state = 'succeeded'
    else:
        return summary
    result = {key: value for key, value in result.items() if key not in ('code', 'message')}
    try:
        operation = journal.update(operation, 'operation.finish', stage='reconciled', state=state,
                                   result={**result, 'pendingResourceKeys': []})
    except BridgeError as error:
        if error.code not in ('REVISION_CONFLICT', 'OPERATION_CONFLICT', 'OPERATION_IN_PROGRESS'):
            raise
        operation = journal.get(identifier)
    return _status(operation)


def close_unstarted(journal, identifier, path):
    return _status(journal.close_member(identifier, path))


def conflicts(journal, body):
    fields(body, ('cart', 'favorites', 'addresses', 'coupons', 'loans'))
    requested = {}
    for group, targets in body.items():
        limit = MAX_RENEW_BATCH if group == 'loans' else MAX_CART_BATCH
        if not isinstance(targets, list) or not 1 <= len(targets) <= limit:
            raise LibraryError('VALIDATION_ERROR', '请提供要核对的操作目标。')
        path = {'coupons': COUPON_CLAIM, 'loans': RENEW_LOANS}.get(group, f'member/{group}/remove')
        for target in targets:
            if group == 'addresses':
                fields(target, ('id', 'setsDefault'))
                if 'id' in target:
                    input_id(target['id'], READER_ID)
                if 'setsDefault' in target and type(target['setsDefault']) is not bool:
                    raise LibraryError('VALIDATION_ERROR', '地址目标格式不正确。')
            elif group == 'loans':
                fields(target, ('barcode', 'loanDate'), ('barcode',))
                input_id(target['barcode'], LOAN_BARCODE)
                if 'loanDate' in target and not valid_loan_date(target['loanDate']):
                    raise LibraryError('VALIDATION_ERROR', '借阅日期格式不正确。')
            else:
                member_targets(path, target)
        requested[group] = set(_resource_keys(path, targets))
    if not requested:
        raise LibraryError('VALIDATION_ERROR', '请提供要核对的操作目标。')

    # The host binds this list to the current child, account fingerprint and receipt owner.
    owner = journal.session['receiptOwner']
    items = []
    lookup = {'kind': 'library-member', 'resourceKeysByGroup': {group: sorted(keys) for group, keys in requested.items()}}
    if 'loans' in body:
        lookup['loanBarcodeKeys'] = sorted({'loan-copy:' + digest(item['barcode']) for item in body['loans']})
    for operation in journal.call('operation.list', lookup)['operations']:
        baseline = operation['baseline']
        if operation['kind'] != 'library-member' or baseline.get('receiptOwner') != owner:
            continue
        path = operation['canonicalRequest']['path']
        group = path.split('/')[1]
        if group not in requested or operation['state'] not in ('dispatching', 'uncertain', 'partially_succeeded', 'needs_repair'):
            continue
        summary = _status(operation)
        pending = summary.get('pendingTargets')
        if pending is not None:
            if group == 'loans':
                if not any(a['barcode'] == b['barcode'] and (
                        not a.get('loanDate') or not b.get('loanDate') or a['loanDate'] == b['loanDate']
                ) for a in body[group] for b in pending):
                    continue
            elif requested[group].isdisjoint(_resource_keys(path, pending)):
                continue
        items.append({key: summary[key] for key in ('operationId', 'path', 'state', 'message', 'uncertain', 'pendingTargets')
                      if key in summary})
    return {'items': items}


def _status(operation):
    if operation['kind'] != 'library-member':
        raise LibraryError('OPERATION_NOT_FOUND', '找不到本次操作回执。')
    path = operation['canonicalRequest']['path']
    state, result = operation['state'], operation.get('result') or {}
    targets = operation.get('baseline', {}).get('targets')
    batch = {}
    if path == CART_ADD:
        if targets and 'batch' in result:
            batch = _batch_summary(targets, result['batch'])
        else:
            batch = {key: result[key] for key in BATCH_FIELDS if key in result}
    elif path == RENEW_LOANS and targets and 'renewals' in result:
        batch['items'] = _renewal_result(targets, result['renewals'])['items']
    failure = batch['failed'] if isinstance(batch.get('failed'), dict) else {}
    pending = _pending_targets(path, targets, result, state)
    message = result.get('message') or failure.get('message')
    uncertain = state == 'uncertain' or state == 'partially_succeeded' and pending != [] or bool(failure.get('uncertain'))
    if state == 'dispatching' and 'leaseActive' in operation:
        uncertain = not operation['leaseActive']
        message = _pending_message(path) if uncertain else '原操作仍在处理中，请稍后查询。'
    return {'operationId': operation['operationId'], 'path': path, 'state': state,
            'message': message, 'uncertain': uncertain,
            **({'pendingTargets': pending} if pending is not None else {}), **batch, **_saved_address_result(operation)}
