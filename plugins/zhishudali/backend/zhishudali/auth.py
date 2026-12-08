"""Browser-safe auth methods backed by the host's private Bridge."""

from lele_plugin_sdk.bridge import BridgeError

from .upstream import LibraryError

STAMP_FIELDS = ('bindingRevision', 'credentialId', 'credentialRevision')
PUBLIC_FIELDS = ('status', 'configured', 'canManageConnection', 'bindingRevision', 'maskedAccount', 'expiresAt', 'wechatUnbound')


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
        return {**{key: challenge[key] for key in ('challengeId', 'openid', 'rememberedUsername') if key in challenge},
                'image': client.captcha()}
    if path == 'auth/disconnect':
        return public(call('library.disconnect', request))
    if path == 'auth/forget-login':
        return call('library.forget-login', request)
    if path == 'auth/reveal-password':
        return call('library.reveal-password', {**request, 'username': body.get('username')})

    username, code, challenge_id = body.get('username'), body.get('code'), body.get('challengeId')
    if not isinstance(username, str) or not 1 <= len(username.strip()) <= 50 or not isinstance(code, str) or not 1 <= len(code.strip()) <= 12:
        raise LibraryError('VALIDATION_ERROR', '请输入读者证号、密码和图片验证码。')
    request['challengeId'] = challenge_id
    username = username.strip()
    login = call('library.login.begin', {
        **request, 'username': username, 'password': body.get('password'), 'openid': body.get('openid'),
        'rememberLogin': body.get('rememberLogin'), 'useSavedPassword': body.get('useSavedPassword', False),
    })
    try:
        identity = client.login(username, login['encodedPassword'], code.strip(), openid=login['openid'])
        result = call('library.login.finish', {**request, **identity, 'prefillOpenid': login['openid'],
                                               'sealedLogin': login.get('sealedLogin')})
        return public(result)
    except (LibraryError, BridgeError):
        try:
            call('library.login.fail', request)
        except (BridgeError, OSError):
            pass
        raise
