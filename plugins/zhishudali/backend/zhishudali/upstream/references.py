import base64
import hmac
import json
import re
import zlib

from .errors import malformed


_TOKEN = re.compile(r"([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})")
BOOK_PURPOSE = "book-v2"
# A full 40-volume cart batch fits in the worker's 1 MiB request envelope.
BOOK_REFERENCE_LIMIT = 8192
_BOOK_SNAPSHOT_BYTES = 32 * 1024
_REFERENCE_LIMIT = 2048


def _encode(value):
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _sign(token, purpose, reader_no, payload):
    message = "\0".join(("zhishudali-v1", purpose, reader_no, payload)).encode("ascii")
    return _encode(hmac.digest(token.encode("ascii"), message, "sha256"))


def cart_row_reference(key, reader_no, reader_id, row_key, delete_id):
    """Expose only the MAC. The upstream membership ID stays on the server."""
    payload = json.dumps([reader_id, *row_key, delete_id], ensure_ascii=True, separators=(",", ":"))
    return _sign(key, "cart-row-v1", reader_no, payload)


def valid_cart_row_reference(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{43}", value) is not None


def make_reference(token, purpose, reader_no, value):
    serialized = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    try:
        data = serialized.encode("utf-8")
    except UnicodeError:
        raise malformed("图书馆返回的信息无法编码。") from None
    is_book = purpose == BOOK_PURPOSE
    if is_book:
        if len(data) > _BOOK_SNAPSHOT_BYTES:
            raise malformed("图书馆返回的书目信息超出允许大小。")
        data = zlib.compress(data)
    payload = _encode(data)
    reference = payload + "." + _sign(token, purpose, reader_no, payload)
    if len(reference) > (BOOK_REFERENCE_LIMIT if is_book else _REFERENCE_LIMIT):
        raise malformed("图书馆返回的信息超出允许大小。")
    return reference


def verify_reference(token, purpose, reader_no, value, error):
    is_book = purpose == BOOK_PURPOSE
    if not isinstance(value, str) or len(value) > (BOOK_REFERENCE_LIMIT if is_book else _REFERENCE_LIMIT):
        raise error
    match = _TOKEN.fullmatch(value)
    if match is None:
        raise error
    payload, signature = match.groups()
    if not hmac.compare_digest(signature, _sign(token, purpose, reader_no, payload)):
        raise error
    try:
        data = base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))
        if is_book:
            decompressor = zlib.decompressobj()
            data = decompressor.decompress(data, _BOOK_SNAPSHOT_BYTES + 1)
            if len(data) > _BOOK_SNAPSHOT_BYTES or not decompressor.eof or decompressor.unused_data:
                raise ValueError
        result = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError, zlib.error):
        raise error from None
    if not isinstance(result, dict):
        raise error
    return result
