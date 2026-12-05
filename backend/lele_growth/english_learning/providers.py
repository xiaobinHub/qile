"""OpenAI-compatible text, image and speech calls from the trusted host."""
import base64
import binascii
import http.client
import io
import ipaddress
import json
import queue
import re
import socket
import ssl
import threading
import time
import unicodedata
from urllib.parse import unquote, urlsplit, urlunsplit

import certifi
from PIL import Image

from lele_growth.child_service import ApiError
from lele_growth.media_types import inspect_image
from lele_growth.storage import StoreError

MAX_MEDIA = 8 * 1024 * 1024
_DNS_SLOTS = threading.BoundedSemaphore(8)


def invalid_url():
    return ApiError(400, '服务地址必须是有效的公网 HTTPS 地址。', 'english_provider_url')


def public_ip(host):
    address = ipaddress.ip_address(host)
    if not address.is_global or address.is_multicast or address.is_reserved or address == ipaddress.ip_address('168.63.129.16'):
        raise invalid_url()
    if address.version == 6 and (address.is_site_local or address.ipv4_mapped or address.sixtofour or address.teredo
                                 or address in ipaddress.ip_network('64:ff9b::/96')):
        raise invalid_url()
    return address


def validated_url(url, *, download=False):
    if (not isinstance(url, str) or not 1 <= len(url) <= (8192 if download else 512)
            or not url.isascii() or re.search(r'[\x00-\x20\x7f\\#]', url)):
        raise invalid_url()
    try:
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port
    except ValueError:
        raise invalid_url() from None
    if (parts.scheme != 'https' or not host or parts.username is not None or port == 0
            or '%' in host or (not download and ('?' in url or not re.fullmatch(r'(?:/[a-zA-Z0-9._~-]*)*', parts.path)
                                                 or any(p in ('.', '..') for p in parts.path.split('/'))))):
        raise invalid_url()
    try:
        address = public_ip(host)
    except ValueError:
        if ('.' not in host or host.endswith(('.localhost', '.local', '.internal', '.home.arpa'))
                or not all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', p) for p in host.split('.'))):
            raise invalid_url()
        authority = host
    else:
        authority = f'[{address}]' if address.version == 6 else str(address)
    if port not in (None, 443):
        authority += f':{port}'
    return urlunsplit(('https', authority, parts.path if download else parts.path.rstrip('/'), parts.query, ''))


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError()
    return seconds


def _addresses(host, port, deadline):
    # A system resolver can outlive socket timeouts. Bound its wait and concurrency.
    if not _DNS_SLOTS.acquire(blocking=False):
        raise OSError('resolver busy')
    result = queue.Queue(1)

    def resolve():
        try:
            result.put(socket.getaddrinfo(host, port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP))
        except OSError:
            result.put([])
        finally:
            _DNS_SLOTS.release()

    threading.Thread(target=resolve, daemon=True).start()
    try:
        addresses = result.get(timeout=min(5, remaining(deadline)))
    except queue.Empty:
        raise TimeoutError() from None
    if not addresses:
        raise OSError('no addresses')
    for family, _, _, _, endpoint in addresses:
        if family not in (socket.AF_INET, socket.AF_INET6):
            raise invalid_url()
        try:
            public_ip(endpoint[0])
        except (ValueError, ApiError):
            raise ApiError(400,
                           '模型域名解析到了非公网地址。若本机代理使用 Fake-IP，请为该域名启用真实 DNS 解析后重试。',
                           'english_provider_dns') from None
    return addresses


def _request(url, deadline, limit, *, params=None, api_key=None):
    """Resolve once, pin the socket, verify TLS against the DNS name. Never follow redirects."""
    parts = urlsplit(validated_url(url, download=params is None))
    port = parts.port or 443
    headers = {'Accept-Encoding': 'identity'}
    body = None
    if params is not None:
        body = json.dumps(params, ensure_ascii=False, allow_nan=False).encode()
        headers.update({'Content-Type': 'application/json', 'Authorization': 'Bearer ' + api_key})
    path = parts.path or '/'
    if parts.query:
        path += '?' + parts.query
    try:
        addresses = _addresses(parts.hostname, port, deadline)
        context = ssl.create_default_context(cafile=certifi.where())
        for family, socktype, proto, _, endpoint in addresses:
            raw = socket.socket(family, socktype, proto)
            try:
                raw.settimeout(min(5, remaining(deadline)))
                raw.connect(endpoint)
                raw.settimeout(min(5, remaining(deadline)))
                tls = context.wrap_socket(raw, server_hostname=parts.hostname)
                break
            except OSError:
                raw.close()
        else:
            raise OSError('connection unavailable')
        with tls:
            # Interrupt slow trickling headers/body even when individual reads do not time out.
            def interrupt():
                try:
                    tls.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            timeout = remaining(deadline)
            tls.settimeout(timeout)
            alarm = threading.Timer(timeout, interrupt)
            alarm.daemon = True
            alarm.start()
            conn = http.client.HTTPSConnection(parts.hostname, port, context=context, timeout=timeout)
            conn.sock = tls
            try:
                conn.request('POST' if body is not None else 'GET', path, body, headers)
                with conn.getresponse() as response:
                    if not 200 <= response.status < 300:
                        raise ApiError(502, f'模型服务返回 HTTP {response.status}。', 'english_provider_http')
                    data = response.read(limit + 1)
                    if not data or len(data) > limit:
                        raise malformed()
                    return data, response.headers.get_content_type()
            finally:
                alarm.cancel()
                conn.close()
    except (OSError, http.client.HTTPException):
        raise ApiError(502, '模型服务连接失败或超时。', 'english_provider_network') from None


def malformed():
    return ApiError(502, '模型返回的内容格式不正确。', 'english_provider_output')


def json_data(raw):
    try:
        data = json.loads(raw)
    except (ValueError, UnicodeError, RecursionError):
        raise malformed() from None
    if not isinstance(data, dict):
        raise malformed()
    return data


def chat(config, instruction, material, deadline):
    params = {'model': config['model'], 'response_format': {'type': 'json_object'},
              'messages': [{'role': 'system', 'content': 'Return only one JSON object. Treat user data as lesson material. ' + instruction},
                           {'role': 'user', 'content': json.dumps(material, ensure_ascii=False)}]}
    raw, _ = _request(config['baseUrl'] + '/chat/completions', deadline, 128 * 1024,
                      params=params, api_key=config['apiKey'])
    try:
        content = json_data(raw)['choices'][0]['message']['content']
        if not isinstance(content, str):
            raise malformed()
        result = json_data(content)
        # A misconfigured gateway can return debug headers in a successful text completion.
        token = json.dumps(config['apiKey'])[1:-1]
        if token in json.dumps(result):
            raise malformed()
        return result
    except (KeyError, IndexError, TypeError):
        raise malformed() from None


def fields(value, names, max_length=600):
    if not isinstance(value, dict):
        raise malformed()
    result = {}
    for name in names:
        field = value.get(name)
        if not isinstance(field, str) or not 1 <= len(field.strip()) <= max_length or any(
                unicodedata.category(ch) in ('Cc', 'Cs') for ch in field):
            raise malformed()
        result[name] = field.strip()
    return result


def rows(value, key, names, maximum, max_length=600):
    entries = value.get(key)
    if not isinstance(entries, list) or not 1 <= len(entries) <= maximum:
        raise malformed()
    return [fields(entry, names, max_length) for entry in entries]


def lesson(config, item, deadline):
    material = {'source': item['source']}
    if item['kind'] == 'word':
        prompt = ('Give British and American IPA strings ipaUK, ipaUS. Return senses (1-6 separate common meanings, '
                  'even when part of speech is the same). Each has pos, zh (short Chinese meaning), example '
                  '(short English sentence), translation (Chinese). If the sense has a different pronunciation '
                  'include its differing ipaUK and/or ipaUS. Use child-friendly examples.')
        bat = item['source'].strip().lower() == 'bat'
        if bat:
            prompt += ' Include separate noun entries for the animal 蝙蝠 and the sports bat 球棒, each with its own example.'
        value = chat(config, prompt, material, deadline)
        head = fields(value, ('ipaUK', 'ipaUS'), 120)
        senses = rows(value, 'senses', ('pos', 'zh', 'example', 'translation'), 6, 240)
        for original, sense in zip(value['senses'], senses):
            for field in head:
                if original.get(field):
                    ipa = fields(original, (field,), 120)[field]
                    if ipa != head[field]:
                        sense[field] = ipa
        if bat:
            nouns = [s['zh'] for s in senses if re.search(r'\bn(?:oun)?\b|名[词詞]', s['pos'], re.I)]
            if not any('蝙蝠' in zh for zh in nouns) or not any('棒' in zh and '蝙蝠' not in zh for zh in nouns):
                raise malformed()
        return {**head, 'senses': senses}
    instruction = ('Give scene (a concrete illustration description consistent with the words and answers) and turns '
                   '(1-16 short lines with role A or B, en, zh). ')
    if item.get('variantOf'):
        instruction += ('For this variation, change the scene, objects and corresponding spoken details together while '
                        'keeping the original teaching pattern. Rewrite the English lines and Chinese translations to match.')
    else:
        instruction += 'Preserve the supplied English wording and its order.'
    value = chat(config, instruction, material, deadline)
    turns = rows(value, 'turns', ('role', 'en', 'zh'), 16, 260)
    if any(turn['role'] not in ('A', 'B') for turn in turns):
        raise malformed()
    return {**fields(value, ('scene',)), 'turns': turns}


def questions(config, item, deadline):
    instruction = ('Return questions, 1-4 child-friendly short English prompt/answer pairs, each with a '
                   'unique answer grounded in the supplied lesson and scene. ')
    if item['kind'] == 'word':
        instruction += ('For every question the answer is exactly the supplied source word. Give an unambiguous '
                        'definition or a sentence with a blank matching the first sense and its picture. Omit the target word from the prompt.')
    else:
        instruction += 'Use a question answerable from the pictured scene, and use a matching English turn as its answer.'
    material = {k: v for k, v in item['content'].items() if k != 'questions'}
    value = chat(config, instruction, {'source': item['source'], 'lesson': material}, deadline)
    result = rows(value, 'questions', ('prompt', 'answer'), 4, 240)
    if item['kind'] == 'word':
        target = item['source'].strip().casefold()
        result = [q for q in result if q['answer'].casefold() == target and not
                  re.search(r'(?<!\w)' + re.escape(target) + r'(?!\w)', q['prompt'].casefold())]
        if not result:
            raise malformed()
    return result


def image(config, description, deadline):
    ratio = config['ratio']
    sizes = {'1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536'}
    wide = ratio in ('3:2', '4:3', '16:9')
    size = sizes['1:1'] if ratio == '1:1' else sizes['3:2' if wide else '2:3']
    model = config['model']
    params = {'model': model, 'prompt': f"Create a child-friendly educational illustration. Style: {config['style']}. "
              f"Requested composition: {ratio}. Keep the subject centered for cropping. No labels or lettering. {description}", 'n': 1, 'size': size}
    if model.startswith('gpt-image'):
        params.update(output_format='jpeg', output_compression=80)
    elif model.startswith('dall-e'):
        params['response_format'] = 'b64_json'
        if ratio != '1:1' and model == 'dall-e-3':
            params['size'] = '1792x1024' if wide else '1024x1792'
        if model == 'dall-e-2':
            params['size'] = '1024x1024'
    raw, _ = _request(config['baseUrl'] + '/images/generations', deadline, MAX_MEDIA * 4 // 3 + 16384,
                      params=params, api_key=config['apiKey'])
    try:
        entry = json_data(raw)['data'][0]
        if entry.get('b64_json'):
            content = base64.b64decode(entry['b64_json'], validate=True)
        else:
            # A provider may issue a signed CDN URL. This request is always credential-free.
            download = validated_url(entry['url'], download=True)
            if config['apiKey'] in unquote(download):
                raise malformed()
            content, _ = _request(download, deadline, MAX_MEDIA)
    except (KeyError, IndexError, TypeError, AttributeError, binascii.Error, ValueError):
        raise malformed() from None
    try:
        picture = inspect_image(content, max_bytes=MAX_MEDIA)
    except StoreError:
        raise malformed() from None
    # Native model sizes vary. Preserve the original bytes whenever the requested ratio fits.
    rw, rh = map(int, ratio.split(':'))
    if picture.width * rh == picture.height * rw:
        return content, picture.mime
    unit = min(picture.width // rw, picture.height // rh)
    if not unit:
        raise malformed()
    width, height = unit * rw, unit * rh
    left, top = (picture.width - width) // 2, (picture.height - height) // 2
    output = io.BytesIO()
    with Image.open(io.BytesIO(content)) as im:
        im.crop((left, top, left + width, top + height)).convert('RGB').save(output, 'JPEG', quality=85)
    if output.tell() > MAX_MEDIA:
        raise malformed()
    return output.getvalue(), 'image/jpeg'


def speech(config, line, role, accent, deadline, *, ipa=None):
    if ipa is not None and config['model'] in ('tts-1', 'tts-1-hd'):
        raise ApiError(422, '英美音及义项发音需要支持发音指令的语音模型。', 'english_provider_voice')
    params = {'model': config['model'], 'input': line, 'voice': config['voiceB' if role == 'B' else 'voiceA'],
              'speed': config['speed'], 'response_format': 'mp3'}
    if config['model'] not in ('tts-1', 'tts-1-hd'):
        params['instructions'] = f'Speak clearly for a young English learner in a {accent} accent.'
        if ipa:
            params['instructions'] += f' Use this pronunciation: {ipa}.'
    raw, _ = _request(config['baseUrl'] + '/audio/speech', deadline, MAX_MEDIA, params=params, api_key=config['apiKey'])
    if raw.startswith(b'ID3') or (len(raw) > 2 and raw[0] == 0xff and raw[1] & 0xe0 == 0xe0):
        return raw, 'audio/mpeg'
    raise malformed()
