import re
from urllib.parse import urlsplit


RECORD_ID = re.compile(r"[0-9]{1,12}")
READER_ID = re.compile(r"[1-9][0-9]{0,11}")
ORDER_ID = re.compile(r"[1-9][0-9]{0,15}")
OPENID = re.compile(r"[A-Za-z0-9_-]{10,80}")
LIBRARY_CODE = re.compile(r"[A-Za-z0-9_-]{1,40}")
WAYBILL = re.compile(r"[A-Za-z0-9-]{1,80}")
LOAN_BARCODE = re.compile(r"[A-Za-z0-9-]{1,80}")
_VOLUME_PART = r"[^:|\s\x00-\x1f\x7f][^:|\x00-\x1f\x7f]*"
# Official copy ids are either a colon pair, such as 2:1, or a single token, such as 00001995.
VOLUME = re.compile(rf"(?:{_VOLUME_PART}:{_VOLUME_PART}|{_VOLUME_PART})")
UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
NONDISPLAY = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]")
MAX_SAFE_INTEGER = 9_007_199_254_740_991
MAX_CART_BATCH = 40
COVER_HOSTS = frozenset({"s.fslib.com.cn", "r1.wh-rfid.com", *(f"img{number}.doubanio.com" for number in range(1, 10))})
_DOUBAN_COVER_HOST = re.compile(r"img[1-9]\.doubanio\.com")
_DOUBAN_COVER_PATH = re.compile(r"/(?:view/(?:subject|photo)/[a-z]/public|[sml]pic)/[A-Za-z0-9_.-]+")
_LIBRARY_COVER_PATH = re.compile(r"/[A-Za-z0-9_/-]+\.(?:png|jpe?g|gif|webp)", re.I)


def identifier(value, pattern):
    if type(value) is int and 0 <= value <= MAX_SAFE_INTEGER:
        value = str(value)
    if isinstance(value, str) and pattern.fullmatch(value):
        return value
    return None


def count(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,16}", value):
        value = int(value)
    if type(value) is float and value.is_integer():
        value = int(value)
    if type(value) is int and 0 <= value <= MAX_SAFE_INTEGER:
        return value
    return None


def valid_volume(value):
    return (
        isinstance(value, str)
        and 3 <= len(value) <= 160
        and VOLUME.fullmatch(value) is not None
        and UNSAFE_TEXT.search(value) is None
    )


def display(value, limit=500):
    if type(value) in (int, float):
        value = str(value)
    return NONDISPLAY.sub("", value[:limit]) if isinstance(value, str) else ""


def safe_cover(value, hosts):
    if (
        not isinstance(value, str)
        or not value
        or len(value) > 2048
        or any(char.isspace() for char in value)
        or UNSAFE_TEXT.search(value)
        or "\\" in value
    ):
        return ""
    try:
        url = urlsplit(value)
        if (
            url.scheme == "https"
            and url.hostname in hosts
            and url.username is None
            and url.password is None
            and url.port in (None, 443)
            and not url.query
            and not url.fragment
        ):
            path = _DOUBAN_COVER_PATH if _DOUBAN_COVER_HOST.fullmatch(url.hostname) else _LIBRARY_COVER_PATH
            if path.fullmatch(url.path) and not any(part in (".", "..") for part in url.path.split("/")):
                return value
    except ValueError:
        pass
    return ""
