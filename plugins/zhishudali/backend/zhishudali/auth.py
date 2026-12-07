"""Browser-safe auth methods backed by the host's private Bridge."""

from datetime import datetime, timedelta, timezone
import time

from lele_plugin_sdk.bridge import BridgeError

from .upstream import LibraryError

STAMP_FIELDS = ('bindingRevision', 'credentialId', 'credentialRevision')
PUBLIC_FIELDS = ('status', 'configured', 'canManageConnection', 'bindingRevision', 'maskedAccount', 'expiresAt')


def public(session):
    return {key: session[key] for key in PUBLIC_FIELDS if key in session}


def stamp(session):
    return {key: session[key] for key in STAMP_FIELDS}


def handle(call, client, path, body):
    if path == 'auth/status':
        return public(call('library.get', {}))
    request = {'bindingRevision': body.get('bindingRevision')}
    if path == 'auth/captcha':
        challenge = call('library.challenge', request)
        return {**challenge, 'image': client.captcha()}
    if path == 'auth/disconnect':
        return public(call('library.disconnect', request))

    username, code, challenge_id = body.get('username'), body.get('code'), body.get('challengeId')
    if not isinstance(username, str) or not 1 <= len(username.strip()) <= 50 or not isinstance(code, str) or not 1 <= len(code.strip()) <= 12:
        raise LibraryError('VALIDATION_ERROR', '请输入读者证号、密码和图片验证码。')
    request['challengeId'] = challenge_id
    login = call('library.login.begin', {**request, 'password': body.get('password'), 'openid': body.get('openid')})
    try:
        identity = client.login(login['binding'], username.strip(), login['encodedPassword'], code.strip(),
                                openid=login['openid'])
        return public(call('library.login.finish', {**request, **identity}))
    except (LibraryError, BridgeError):
        try:
            call('library.login.fail', request)
        except (BridgeError, OSError):
            pass
        raise


def _same_binding(call, session):
    latest = call('library.get', {})
    if latest['bindingRevision'] != session['bindingRevision']:
        raise LibraryError('BINDING_CHANGED', '图书馆账号已改变，请刷新。')
    return latest


def _join_renewal(call, session, deadline):
    latest = _same_binding(call, session)
    wait_until = min(deadline, time.monotonic() + 9)
    pause = 0.2
    while latest.get('renewalPending') and time.monotonic() < wait_until:
        time.sleep(min(pause, max(0, wait_until - time.monotonic())))
        latest = _same_binding(call, session)
        if latest.get('credentialRevision') != session['credentialRevision']:
            break
        pause = min(pause * 2, 1.2)
    return latest


def _release_renewal(call, request):
    try:
        call('library.refresh.fail', request)
    except (BridgeError, OSError):
        pass


def renew(call, client, session, *, force=False, deadline=None):
    if session['status'] != 'connected':
        return session
    if not force and datetime.fromisoformat(session['expiresAt']) > datetime.now(timezone.utc) + timedelta(minutes=10):
        return session
    version = stamp(session)
    try:
        lease = call('library.refresh.begin', {**version, 'force': force})
    except BridgeError as error:
        if error.code == 'BINDING_CHANGED':
            return _same_binding(call, session)
        raise
    if not lease['acquired']:
        if lease.get('pending'):
            return _join_renewal(call, session, deadline or float('inf'))
        return _same_binding(call, session)

    request = {**version, 'attemptId': lease['attemptId']}
    try:
        identity = client.renew(session['binding'], session['token'])
        return call('library.refresh.finish', {**request, **identity})
    except LibraryError as error:
        if error.code == 'AUTH_EXPIRED':
            try:
                call('library.invalidate', version)
            except BridgeError as bridge_error:
                if bridge_error.code != 'BINDING_CHANGED':
                    raise
        else:
            _release_renewal(call, request)
            if force:
                raise
    except BridgeError as error:
        _release_renewal(call, request)
        if error.code not in ('BINDING_CHANGED', 'RENEWAL_UNCHANGED'):
            raise
    return _same_binding(call, session)


def connected(call, client, session, deadline):
    session = renew(call, client, session, deadline=deadline)
    if session['status'] != 'connected':
        raise LibraryError('RECONNECT_REQUIRED', '请先连接佛山图书馆读者证。')
    return session
