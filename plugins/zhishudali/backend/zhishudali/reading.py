"""Validate a whole-book entry before asking the host to store it and its cover."""
import re
import time
from datetime import datetime, timedelta, timezone
from http.client import HTTPException
from urllib.parse import urlsplit

from . import bibliography
from .upstream.errors import LibraryError, invalid
from .upstream.values import COVER_HOSTS, RECORD_ID, UNSAFE_TEXT, safe_cover

CHINA = timezone(timedelta(hours=8))
TEXT = {'title': 500, 'author': 500, 'publisher': 500, 'year': 80, 'volume': 160,
        'recordId': 12, 'isbn': 80, 'date': 10, 'source': 10, 'wordSource': 10}


def _key(value):
    if not isinstance(value, str) or not re.fullmatch('[0-9a-f]{32}', value):
        raise invalid('阅读记录编号无效。')
    return value


def _revision(value):
    if type(value) is not int or value < 0:
        raise invalid('请先刷新阅读记录。')
    return value


def _validate(body):
    item = {'id': _key(body.get('id')), 'revision': _revision(body.get('revision'))}
    for field, limit in TEXT.items():
        value = body.get(field, '')
        if not isinstance(value, str) or len(value) > limit or UNSAFE_TEXT.search(value):
            raise invalid('请检查书目信息的长度和格式。')
        item[field] = value.strip()
    if not item['title']:
        raise invalid('请填写书名。')
    try:
        day = datetime.strptime(item['date'], '%Y-%m-%d').date()
        if day.isoformat() != item['date'] or day > datetime.now(CHINA).date():
            raise ValueError()
    except ValueError:
        raise invalid('请选择有效的读完日期，不能晚于今天。') from None
    item['isbn'] = bibliography.normalize_isbn(item['isbn'])
    if not item['isbn']:
        raise invalid('请填写有效的 ISBN-10 或 ISBN-13。')
    if item['source'] not in ('order', 'isbn', 'manual') or (
            item['recordId'] and (item['source'] != 'order' or not RECORD_ID.fullmatch(item['recordId']))):
        raise invalid('请核对图书来源。')
    pages, words = body.get('pages'), body.get('words')
    if pages is not None and (type(pages) is not int or not 1 <= pages <= 999999):
        raise invalid('请核对图书页数。')
    if type(words) is not int or not 1 <= words <= 999999999:
        raise invalid('字数请填写 1 到 999999999 之间的整数。')
    if body.get('pendingWords') is not None:
        raise invalid('请先核对并确认单册字数。')
    item.update(words=words, pendingWords=None, pages=pages)
    if item['wordSource'] not in ('web', 'manual', 'verified'):
        raise invalid('请核对字数来源。')
    if item['wordSource'] != 'verified' and (
            words >= 1000000 or pages and words > pages * 1500
            or re.search(r'套装|全\s*[0-9一二三四五六七八九十]+\s*册', item['title'])
            or item['volume'] and item['wordSource'] == 'web'):
        raise invalid('该字数可能是整套字数，请核对单册版权页后确认。')
    cover = body.get('cover', '')
    if not isinstance(cover, str) or not cover.strip():
        raise invalid('请上传图书封面。')
    if len(cover) > 250000:
        raise invalid('封面过大，请重新选择。')
    if cover.startswith('https://'):
        # Only import an existing, allowlisted library thumbnail. Never follow redirects.
        if item['source'] != 'order' or not safe_cover(cover, COVER_HOSTS):
            raise invalid('请重新选择封面。')
        url = urlsplit(cover)
        try:
            data = bibliography._fetch(url.hostname, url.path, time.monotonic() + 6)
            cover = bibliography.image_uri(data, 180 * 1024)
            if not cover:
                raise ValueError()
        except (ValueError, OSError, HTTPException):
            raise LibraryError('COVER_UNAVAILABLE', '无法保存馆方封面，请重试或更换封面。') from None
    if not cover.startswith(('data:image/', '/api/children/')):
        raise invalid('请重新选择封面。')
    return item | {'cover': cover, 'distinct': body.get('distinct') is True,
                   'bindingRevision': body.get('bindingRevision')}


def handle(call, path, method, body):
    if method != 'POST':
        raise invalid()
    if path == 'reading/lookup' and set(body) in ({'isbn'}, {'isbn', 'refresh'}):
        refresh = body.get('refresh', False)
        if type(refresh) is not bool:
            raise invalid()
        return bibliography.lookup(body['isbn'], refresh=refresh)
    if path == 'reading/list' and set(body) <= {'start', 'revision'}:
        return call('reading.list', body)
    if path == 'reading/save':
        return call('reading.save', _validate(body))
    if path == 'reading/delete':
        return call('reading.delete', {'id': _key(body.get('id')), 'revision': _revision(body.get('revision'))})
    raise invalid()
