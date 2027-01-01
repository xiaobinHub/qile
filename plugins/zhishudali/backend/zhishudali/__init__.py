"""Foshan Library worker for the 知书达里 page plugin."""

import logging
import re
import time
from functools import partial

from lele_plugin_sdk.bridge import BridgeClient, BridgeError

from . import auth, member_writes, reading, return_booking
from .checkout import Checkout
from .journal import Journal
from .upstream import LibraryClient, LibraryError, LibraryView
from .upstream.loans import RENEW_LOANS, RETURN_LOANS
from .upstream.values import COVER_HOSTS

AUTH_ROUTES = {'auth/status': 'GET', 'auth/captcha': 'POST', 'auth/login': 'POST',
               'auth/disconnect': 'POST', 'auth/forget-login': 'POST', 'auth/reveal-password': 'POST'}
CATALOG_ROUTES = {
    'catalog/categories': 'GET', 'catalog/libraries': 'GET', 'catalog/find': 'POST', 'catalog/search': 'POST',
    'catalog/detail': 'POST',
}
MEMBER_CONFLICTS = 'member/operations/conflicts'
READ_ROUTES = CATALOG_ROUTES | {
    'member/favorites': 'GET', 'member/cart': 'GET', 'member/loans': 'GET', 'member/state': 'GET',
    'member/addresses': 'GET', 'member/coupons': 'GET', 'orders/history': 'POST', 'orders/logistics': 'POST',
    'checkout/context': 'GET', 'checkout/receipts': 'GET', MEMBER_CONFLICTS: 'POST',
    return_booking.CONTEXT: 'POST', return_booking.OPTIONS: 'POST',
}
MEMBER_WRITES = {'member/favorites/add', 'member/favorites/remove', 'member/cart/add', 'member/cart/remove',
                 'member/addresses/save', 'member/addresses/default', 'member/addresses/remove', member_writes.COUPON_CLAIM,
                 RENEW_LOANS, RETURN_LOANS}
MEMBER_CLOSE = 'member/operations/close-if-unstarted'
CHECKOUT_WRITES = {'checkout/prepare', 'checkout/submit', 'checkout/cleanup'}
LOGGER = logging.getLogger(__name__)
CLIENT = LibraryClient(cover_hosts=COVER_HOSTS)


def health():
    return {'ok': True}


def handle_request(context, path, method, body):
    call = partial(BridgeClient().call, context)
    try:
        return {'ok': True, 'data': handle(call, CLIENT, path, method, body)}
    except (BridgeError, LibraryError) as error:
        failure = {'code': error.code, 'message': str(error)}
        identifier = getattr(error, 'operation_id', None)
        if identifier:
            failure['operationId'] = identifier
        return {'ok': False, 'error': failure}
    except Exception as error:
        LOGGER.warning('Library request failed (%s)', type(error).__name__)
        return {'ok': False, 'error': {'code': 'SERVICE_UNAVAILABLE', 'message': '图书馆服务暂时不可用，请稍后重试。'}}
    finally:
        CLIENT.before_write = None


def handle(call, client, path, method, body):
    if not isinstance(body, dict):
        raise LibraryError('VALIDATION_ERROR', '请求格式不正确。')
    if AUTH_ROUTES.get(path) == method:
        return auth.handle(call, client, path, body)
    if path.startswith('reading/'):
        return reading.handle(call, path, method, body)
    scoped = re.fullmatch(r'binding/([0-9]{1,12})/(.+)', path)
    if not scoped:
        raise LibraryError('BINDING_CHANGED', '请刷新图书馆连接后再继续。')
    revision, path = scoped.groups()
    read = READ_ROUTES.get(path) == method or (
        method == 'GET' and path not in (MEMBER_CLOSE, MEMBER_CONFLICTS)
        and path.startswith(('checkout/status/', 'member/operations/')))
    close = method == 'POST' and path == MEMBER_CLOSE
    write = method == 'POST' and path in MEMBER_WRITES | CHECKOUT_WRITES
    if not read and not write and not close:
        raise LibraryError('ACTION_UNAVAILABLE', '找不到此图书馆操作。')
    if path in ('checkout/submit', 'checkout/cleanup') and set(body) != {'id'}:
        raise LibraryError('VALIDATION_ERROR', '请提供本次借阅的确认编号。')
    if close and (set(body) != {'operationId', 'path'} or not isinstance(body['path'], str)
                  or body['path'] not in MEMBER_WRITES):
        raise LibraryError('VALIDATION_ERROR', '请提供原图书馆操作。')

    deadline = time.monotonic() + 34
    session = call('library.get', {})
    if session['bindingRevision'] != int(revision):
        raise LibraryError('BINDING_CHANGED', '图书馆账号已改变，请重新确认操作。')
    if session['status'] != 'connected':
        raise LibraryError('RECONNECT_REQUIRED', '请先连接佛山图书馆读者证。')
    if path == 'checkout/submit':
        receipt = Checkout(client, session, None, Journal(call, session, deadline)).status(body['id'], before_submit=True)
        if receipt is not None:
            return _verify_binding(call, session, receipt)
    try:
        result = _with_session(call, client, session, path, body, deadline)
    except LibraryError as error:
        if error.code != 'AUTH_EXPIRED':
            raise
        call('library.invalidate', auth.stamp(session))
        raise LibraryError('RECONNECT_REQUIRED', '图书馆会话已失效，请重新登录。') from None
    return _verify_binding(call, session, result)


def _verify_binding(call, session, result):
    call('library.verify-binding', {field: session[field] for field in ('bindingRevision', 'credentialId')})
    return result


def _with_session(call, client, session, path, body, deadline):
    journal = Journal(call, session, deadline)
    if path == MEMBER_CLOSE:
        return member_writes.close_unstarted(journal, body['operationId'], body['path'])
    if path == MEMBER_CONFLICTS:
        return member_writes.conflicts(journal, body)
    if path.startswith('member/operations/'):
        def member_view():
            reader = client.reader(session['binding'], session['token'])
            return LibraryView(client, session['token'], reader, reference_key=session['referenceKey'])
        return member_writes.status(journal, path.removeprefix('member/operations/'), member_view)
    if path == 'checkout/receipts':
        return Checkout(client, session, None, journal).receipts()
    if path.startswith('checkout/status/'):
        return Checkout(client, session, None, journal).status(path.removeprefix('checkout/status/'))
    reader = client.reader(session['binding'], session['token'])
    if path.startswith('checkout/'):
        checkout = Checkout(client, session, reader, journal)
        if path == 'checkout/context':
            return checkout.context()
        if path == 'checkout/prepare':
            return checkout.prepare(body)
        if path == 'checkout/submit':
            return checkout.submit(body.get('id'))
        return checkout.cleanup(body.get('id'))
    view = LibraryView(client, session['token'], reader, reference_key=session['referenceKey'])
    if path == return_booking.CONTEXT:
        return return_booking.context(view, body)
    if path == return_booking.OPTIONS:
        return return_booking.options(view, body)
    if path in MEMBER_WRITES:
        return member_writes.write(client, view, journal, path, body)
    return view.read(path, body)
