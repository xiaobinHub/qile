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
        return {**challenge, 'image': client.captcha()}
    if path == 'auth/disconnect':
        return public(call('library.disconnect', request))

    username, code, challenge_id = body.get('username'), body.get('code'), body.get('challengeId')
    if not isinstance(username, str) or not 1 <= len(username.strip()) <= 50 or not isinstance(code, str) or not 1 <= len(code.strip()) <= 12:
        raise LibraryError('VALIDATION_ERROR', '请输入读者证号、密码和图片验证码。')
    request['challengeId'] = challenge_id
    login = call('library.login.begin', {**request, 'password': body.get('password'), 'openid': body.get('openid')})
    try:
        identity = client.login(username.strip(), login['encodedPassword'], code.strip(), openid=login['openid'])
        return public(call('library.login.finish', {**request, **identity, 'prefillOpenid': login['openid']}))
    except (LibraryError, BridgeError):
        try:
            call('library.login.fail', request)
        except (BridgeError, OSError):
            pass
        raise
