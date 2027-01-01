"""On-demand, unauthenticated ISBN lookup. Only the validated ISBN leaves the plugin."""
import base64
import re
import threading
import time
from collections import OrderedDict
from html.parser import HTMLParser
from http.client import HTTPSConnection, HTTPException
from urllib.parse import urlsplit

from .upstream.errors import LibraryError, invalid
from .upstream.values import display

WEB = 'www.xiaohuasheng.cn'
IMAGES = 'img.xiaohuasheng.cn'
MAX_IMAGE = 45000
_CACHE = OrderedDict()
_LOCK = threading.Lock()


def normalize_isbn(value):
    if not isinstance(value, str) or len(value) > 80:
        return ''
    code = re.sub(r'[\s\-‐‑–—－]', '', value.upper())
    if re.fullmatch(r'[0-9]{9}[0-9X]', code):
        if sum((10 - i) * (10 if c == 'X' else int(c)) for i, c in enumerate(code)) % 11:
            return ''
        prefix = '978' + code[:9]
        return prefix + str(-sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(prefix)) % 10)
    if (re.fullmatch(r'97[89][0-9]{10}', code)
            and not sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(code)) % 10):
        return code
    return ''


def image_uri(data, limit=MAX_IMAGE):
    if not data or len(data) > limit:
        return ''
    if data.startswith(b'\xff\xd8\xff') and data.endswith(b'\xff\xd9'):
        media = 'jpeg'
    elif data.startswith(b'\x89PNG\r\n\x1a\n'):
        media = 'png'
    elif data.startswith(b'RIFF') and data[8:12] == b'WEBP':
        media = 'webp'
    else:
        return ''
    return f'data:image/{media};base64,' + base64.b64encode(data).decode('ascii')


def _fetch(host, path, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError()
    conn = HTTPSConnection(host, timeout=min(5, remaining))
    try:
        conn.request('GET', path, headers={'Accept-Encoding': 'identity', 'User-Agent': 'LeleGrowth/1.1'})
        response = conn.getresponse()
        limit = {IMAGES: MAX_IMAGE, WEB: 2 * 1024 * 1024}.get(host, 180 * 1024)
        if response.status != 200:
            raise OSError()
        content = bytearray()
        while len(content) <= limit and time.monotonic() < deadline:
            chunk = response.read1(32768)
            if not chunk:
                return bytes(content)
            content.extend(chunk)
        raise OSError()
    finally:
        conn.close()


class _BookPage(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.paths = {}
        self.cover = self.title = ''
        self.fields = {}
        self._info = self._cover = 0
        self._title = False
        self._text = []
        self.feed(html)
        self.close()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = (attrs.get('class') or '').split()
        if tag == 'a':
            path = attrs.get('href') or ''
            if re.fullmatch(r'/book/[a-f0-9]{16}', path):
                self.paths[path] = True
        elif tag == 'title':
            self._title = True
        elif tag == 'div':
            if self._info or 'app_book_info' in classes:
                self._info += 1
                if self._info == 2:
                    self._text = []
            if self._cover or 'pc_book_cover' in classes:
                self._cover += 1
        elif tag == 'img' and self._cover:
            self.cover = attrs.get('src') or ''

    def handle_data(self, data):
        if self._title:
            self.title += data
        if self._info >= 2:
            self._text.append(data.strip())

    def handle_endtag(self, tag):
        if tag == 'title':
            self._title = False
        if tag != 'div':
            return
        if self._info == 2:
            field = re.split('[:：]', ''.join(self._text), maxsplit=1)
            if len(field) == 2:
                self.fields[field[0].strip()] = display(field[1]).strip()
        self._info = max(0, self._info - 1)
        self._cover = max(0, self._cover - 1)


def _thumbnail(url, deadline):
    """Return '' for a missing or unsupported cover, None for a failed fetch."""
    try:
        source = urlsplit(url)
        if (source.scheme == 'https' and source.netloc == IMAGES
                and re.fullmatch(r'/(?:[0-9]+|Douban|Dangdang)/Book/[a-zA-Z0-9_.,-]{1,180}\.(?:jpe?g|png|webp)',
                                 source.path, re.I | re.ASCII)):
            data = _fetch(IMAGES, source.path + '?imageView2/2/w/200/h/280/q/75', deadline)
            return image_uri(data) or None
    except (OSError, HTTPException):
        return None
    except ValueError:
        return ''
    return ''


def _positive(text, suffix):
    match = re.fullmatch(r'([0-9]{1,9})(?:' + suffix + r')?', text.strip())
    return (int(match[1]) or None) if match else None


def _lookup(isbn):
    deadline = time.monotonic() + 15
    html = _fetch(WEB, '/search/book/1/' + isbn, deadline).decode()
    paths = _BookPage(html).paths
    if not paths and 'search_noresult' not in html:
        raise ValueError()
    # Do not silently choose a version when a search returns too many candidates.
    if len(paths) > 6:
        raise LibraryError('BOOK_AMBIGUOUS', '版本过多，请核对实书后手工填写。')
    items = []
    cacheable = True
    for path in paths:
        page = _BookPage(_fetch(WEB, path, deadline).decode())
        fields = page.fields
        title = display(page.title.strip().removesuffix(' - 小花生')).strip()
        found = normalize_isbn(fields.get('ISBN'))
        if not title or not found:
            raise ValueError()
        if found != isbn:
            continue
        cover = _thumbnail(page.cover, deadline)
        if cover is None:
            cacheable = False
        items.append({
            'title': title, 'isbn': isbn, 'author': fields.get('作者', ''),
            'publisher': fields.get('出版社', ''), 'year': fields.get('出版时间', '')[:80],
            'volume': fields.get('卷册', '')[:160], 'pages': _positive(fields.get('页数', ''), '页'),
            'words': _positive(fields.get('字数', ''), '字'),
            'cover': cover or '',
        })
    return items, cacheable


def lookup(value, *, refresh=False):
    isbn = normalize_isbn(value)
    if not isbn:
        raise invalid('请填写有效的 ISBN-10 或 ISBN-13。')
    with _LOCK:
        cached = _CACHE.get(isbn)
        if not refresh and cached and cached[0] > time.monotonic():
            _CACHE.move_to_end(isbn)
            return {'items': cached[1]}
    try:
        items, cacheable = _lookup(isbn)
    except (HTTPException, OSError, ValueError, AssertionError):
        raise LibraryError('BOOK_UNAVAILABLE', '小花生暂时无法查询，可重试或手工填写。') from None
    if cacheable:
        ttl = 3600 if items and all(item['cover'] for item in items) else 120
        with _LOCK:
            _CACHE[isbn] = (time.monotonic() + ttl, items)
            if len(_CACHE) > 128:
                _CACHE.popitem(last=False)
    return {'items': items}
