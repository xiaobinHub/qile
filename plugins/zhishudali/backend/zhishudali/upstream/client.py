import base64
from collections import OrderedDict
from concurrent.futures import Future
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from threading import Lock
from time import monotonic, time
from urllib.parse import urlencode

from .errors import LibraryError, expired, invalid, malformed
from .http import LibraryHTTP
from .values import LIBRARY_CODE, LOAN_BARCODE, MAX_CART_BATCH, OPENID, READER_ID, RECORD_ID, UNSAFE_TEXT, WAYBILL, count, identifier


_JWT = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
_HOSTNAME = re.compile(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+")
_PNG = b"\x89PNG\r\n\x1a\n"
BOOK_QUERY_TIMEOUT = 15.0


@dataclass(frozen=True)
class _Identity:
    reader_id: str
    reader_no: str
    card_no: str
    openid: str | None
    expires_at: datetime

    def account(self):
        return self.reader_id, self.reader_no, self.card_no


def _text(value, limit):
    return (
        isinstance(value, str) and 0 < len(value) <= limit
        and bool(value.strip()) and UNSAFE_TEXT.search(value) is None
    )


def _login_session_invalid():
    return LibraryError("LOGIN_SESSION_INVALID", "图书馆未返回可用的登录凭据，请刷新验证码后重试。")


def _same_reader(row, identity):
    return (
        isinstance(row, dict)
        and identifier(row.get("id"), READER_ID) == identity.reader_id
        and identifier(row.get("readerNo"), READER_ID) == identity.reader_no
        and row.get("cardNo") == identity.card_no
    )


def _session_result(token, identity):
    owner = json.dumps(
        [identity.reader_id, identity.reader_no, identity.card_no], ensure_ascii=False, separators=(",", ":"),
    )
    return {
        "token": token,
        "readerId": identity.reader_id,
        "readerNo": identity.reader_no,
        "expiresAt": identity.expires_at.isoformat(),
        "maskedAccount": "****" + (identity.card_no[-4:] if len(identity.card_no) > 4 else ""),
        "receiptOwner": sha256(owner.encode("utf-8")).hexdigest(),
    }


def _path_part(value, pattern):
    part = identifier(value, pattern)
    if part is None:
        raise invalid()
    return part


class LibraryClient:
    """Fixed FSLIB wire protocol. Credentials live only for the current call.

    The optional transport takes a stdlib Request and timeout in seconds, and
    returns (status, bytes). FSLIB JWT claims are checked as routing hints.
    Account authority comes from the login response over the fixed TLS endpoint.
    """

    def __init__(self, transport=None, *, timeout=4.0, now=time, cover_hosts=()):
        self._http = LibraryHTTP(transport, timeout=timeout)
        self.now = now
        self._write_guard = ContextVar("fslib_before_write", default=None)
        self.cover_hosts = frozenset(host.lower() for host in cover_hosts)
        if any(not _HOSTNAME.fullmatch(host) for host in self.cover_hosts):
            raise ValueError("Cover hosts must be exact DNS names.")
        self._catalog_cache = OrderedDict()
        self._catalog_inflight = {}
        self._cache_lock = Lock()

    @property
    def before_write(self):
        """Optional zero-argument guard, local to the current request context."""
        return self._write_guard.get()

    @before_write.setter
    def before_write(self, guard):
        if guard is not None and not callable(guard):
            raise TypeError("before_write must be callable or None.")
        self._write_guard.set(guard)

    def _session(self, token):
        if not isinstance(token, str) or len(token) > 8192 or not _JWT.fullmatch(token):
            raise expired()
        segment = token.split(".")[1]
        try:
            decoded = base64.b64decode(segment + "=" * (-len(segment) % 4), altchars=b"-_", validate=True)
            claims = json.loads(decoded.decode("utf-8"))
        except (ValueError, RecursionError):
            raise expired() from None
        if not isinstance(claims, dict) or claims.get("type") != "reader":
            raise expired()
        reader_id = identifier(claims.get("readerId"), READER_ID)
        reader_no = identifier(claims.get("readerNo"), READER_ID)
        card_no, exp = claims.get("cardNo"), claims.get("exp")
        openid = identifier(claims.get("openId"), OPENID)
        if (
            not reader_id or not reader_no or not _text(card_no, 50)
            or type(exp) is not int or not self.now() < exp <= 253_402_300_799
        ):
            raise expired()
        return _Identity(reader_id, reader_no, card_no, openid, datetime.fromtimestamp(exp, timezone.utc))

    def _reader_profile(self, token, identity):
        rows = self._request(token, "/reader/queryByOpenid/" + identity.openid)
        if not isinstance(rows, list):
            raise malformed("图书馆返回的读者身份信息格式异常。")
        matches = [
            row for row in rows
            if _same_reader(row, identity) and row.get("openId") == identity.openid
        ]
        if len(matches) != 1:
            self._discard_catalog(token)
            raise expired()
        return matches[0]

    def captcha(self):
        try:
            raw = self._http.request("/captchaImage", read=False)
        except LibraryError as error:
            if error.uncertain:
                raise LibraryError("CAPTCHA_UNAVAILABLE", "验证码加载失败，请重试。") from None
            raise
        image = raw.get("img") if isinstance(raw, dict) else None
        error = malformed("图书馆返回的验证码图片格式异常。")
        if not isinstance(image, str) or not 0 < len(image) <= 300_000:
            raise error
        prefix = re.match(r"^data:image/(png|jpeg);base64,", image)
        encoded = image[prefix.end():] if prefix else image
        try:
            content = base64.b64decode(encoded.replace("\r", "").replace("\n", ""), validate=True)
        except ValueError:
            raise error from None
        if content.startswith(_PNG):
            kind = "png"
        elif content.startswith(b"\xff\xd8"):
            kind = "jpeg"
        else:
            raise error
        if prefix and prefix[1] != kind:
            raise error
        return f"data:image/{kind};base64,{base64.b64encode(content).decode('ascii')}"

    def login(self, username, encoded_password, code, *, openid):
        if not isinstance(openid, str) or not OPENID.fullmatch(openid):
            raise LibraryError("LOGIN_OPENID_INVALID", "请输入此读者证绑定的 OpenID。")
        if not (_text(username, 50) and _text(encoded_password, 2048) and _text(code, 12)):
            raise LibraryError("LOGIN_INPUT_INVALID", "请检查证号、密码和验证码。")
        username = username.strip()
        try:
            raw = self._http.request(
                "/reader/login",
                payload={"username": username, "password": encoded_password, "code": code.strip()},
                read=False,
            )
        except LibraryError as error:
            if error.uncertain:
                raise LibraryError("LOGIN_UNCONFIRMED", "登录结果暂未确认，请刷新验证码后重新登录。", True) from None
            raise
        if not isinstance(raw, dict) or not isinstance(raw.get("data"), dict):
            raise _login_session_invalid()
        initial_token, profile = raw.get("token"), raw["data"]
        try:
            initial = self._session(initial_token)
        except LibraryError:
            raise _login_session_invalid() from None
        if (
            identifier(profile.get("recno"), READER_ID) != initial.reader_no
            or profile.get("cardNo") != initial.card_no
            or not all(type(profile.get(key)) in (int, float) and count(profile[key]) is not None
                       for key in ("loanNum", "totalLoanNum"))
            or not all(_text(profile.get(key), limit)
                       for key, limit in (("rdrName", 160), ("status", 40), ("rdrCirType", 80)))
        ):
            raise _login_session_invalid()
        payload = {
            "allowBorrowNum": profile["loanNum"], "alreadyBorrowNum": profile["totalLoanNum"],
            "openId": openid, "phone": "", "readerName": profile["rdrName"], "readerNo": initial.reader_no,
            "cardNo": initial.card_no, "status": profile["status"], "readerType": profile["rdrCirType"],
            "address": "",
        }
        try:
            finished = self._http.request("/reader/insertOrQuery", token=initial_token, payload=payload, read=False)
        except LibraryError as error:
            if error.uncertain:
                raise LibraryError("LOGIN_UNCONFIRMED", "登录结果暂未确认，请刷新验证码后重新登录。", True) from None
            if error.code == "AUTH_EXPIRED":
                raise LibraryError("LOGIN_EXCHANGE_REJECTED", "图书馆拒绝签发正式登录凭据，请刷新验证码后重试。") from None
            raise
        if not isinstance(finished, dict):
            raise _login_session_invalid()
        token = finished.get("token")
        try:
            identity = self._session(token)
        except LibraryError:
            raise _login_session_invalid() from None
        if identity.account() != initial.account():
            raise _login_session_invalid()
        reader = finished.get("reader")
        if not _same_reader(reader, identity):
            reader = {}
        official_openid = (
            identity.openid or identifier(finished.get("openId"), OPENID) or identifier(reader.get("openId"), OPENID)
        )
        binding_fields = (finished.get("openId"), reader.get("openId"), reader.get("fsOpenId"))
        reader_type = reader.get("readerType")
        return _session_result(token, identity) | {
            "openid": official_openid,
            "readerType": reader_type if _text(reader_type, 80) else profile["rdrCirType"],
            "wechatUnbound": official_openid is None and "已解绑" in binding_fields,
        }

    def reader(self, binding, token):
        identity = self._session(token)
        openid = identifier(binding.get("openid"), OPENID)
        if identity.reader_id != binding.get("readerId") or (identity.openid and identity.openid != openid):
            raise expired()
        return {
            "id": identity.reader_id, "readerNo": identity.reader_no, "cardNo": identity.card_no,
            "openId": openid, "readerType": binding.get("readerType"),
        }

    def _owner(self, token, value, field):
        supplied = _path_part(value, READER_ID)
        if supplied != getattr(self._session(token), field):
            raise expired()
        return supplied

    def _request(self, token, path, **options):
        self._session(token)
        try:
            return self._http.request(path, token=token, **options)
        except LibraryError as error:
            if error.code == "AUTH_EXPIRED":
                self._discard_catalog(token)
            raise

    def _mutate(self, token, path, **options):
        return self._request(token, path, read=False, before_write=self.before_write, **options)

    def _public_catalog(self, token, name, ttl, load):
        self._session(token)
        key = (sha256(token.encode("ascii")).digest(), name)
        with self._cache_lock:
            entry = self._catalog_cache.get(key)
            if entry is not None and entry[0] > monotonic():
                self._catalog_cache.move_to_end(key)
                return deepcopy(entry[1])
            future = self._catalog_inflight.get(key)
            load_here = future is None
            if load_here:
                future = self._catalog_inflight[key] = Future()
        if not load_here:
            return deepcopy(future.result())
        try:
            value = load()
        except BaseException as error:
            with self._cache_lock:
                if self._catalog_inflight.get(key) is future:
                    self._catalog_inflight.pop(key)
                    future.set_exception(error)
            raise
        with self._cache_lock:
            if self._catalog_inflight.get(key) is future:
                self._put_catalog(key, ttl, value)
                self._catalog_inflight.pop(key)
                future.set_result(value)
        return deepcopy(future.result())

    def _put_catalog(self, key, ttl, value):
        self._catalog_cache[key] = (monotonic() + ttl, value)
        self._catalog_cache.move_to_end(key)
        while len(self._catalog_cache) > 16:
            self._catalog_cache.popitem(last=False)

    def _discard_catalog(self, token):
        fingerprint = sha256(token.encode("ascii")).digest()
        with self._cache_lock:
            for key in tuple(self._catalog_cache):
                if key[0] == fingerprint:
                    self._catalog_cache.pop(key)
            for key in tuple(self._catalog_inflight):
                if key[0] == fingerprint:
                    self._catalog_inflight.pop(key).set_exception(expired())

    def categories(self, token):
        return self._request(token, "/bookType/queryByParentId")

    def libraries(self, token):
        return self._request(token, "/library/queryAll", payload={})

    def biblios(self, token, query, *, search):
        page, page_size = query["page"], query["pageSize"]
        pagination = {"pageNum": page, "pageSize": page_size}
        if search:
            key = "keyWord" if query["field"] == "all" else query["field"]
            payload = {key: query["keyword"], "libids": query["libraryCodes"].split(","), **pagination}
        else:
            payload = {
                "keyWord": query["keyword"], "classno": query["classno"], "type": query["sort"], **pagination,
            }
        try:
            return self._request(
                token, "/book/queryBiblios?" + urlencode(pagination), payload=payload, total_timeout=BOOK_QUERY_TIMEOUT,
            )
        except LibraryError as error:
            if error.code != "UPSTREAM_NO_RESULTS":
                raise
            if page == 1:
                return {"list": [], "total": 0, "pages": 0, "hasNextPage": False, **pagination}
            raise LibraryError("UPSTREAM_PAGINATION_CHANGED", "查询结果发生变化，请重新查询。") from None

    def description(self, token, record_id):
        return self._request(token, "/book/queryBookContents/" + _path_part(record_id, RECORD_ID))

    def holdings(self, token, record_id, library_code=None):
        path = "/book/queryHoldings/" + _path_part(record_id, RECORD_ID)
        if library_code is not None:
            path += "?" + urlencode({"libraryCode": _path_part(library_code, LIBRARY_CODE)})
        return self._request(token, path)

    def cart(self, token, readerId):
        return self._request(token, "/reader/queryCart/" + self._owner(token, readerId, "reader_id"))

    def favorites(self, token, readerId):
        return self._request(token, "/reader/queryCollect/" + self._owner(token, readerId, "reader_id"))

    def addresses(self, token, readerNo):
        return self._request(token, "/readeraddress/queryAll/" + self._owner(token, readerNo, "reader_no"))

    def coupons_mine(self, token, readerNo, *, library_code=None):
        reader_no = self._owner(token, readerNo, "reader_no")
        query = ({"rdrrecno": reader_no} if library_code is None
                 else {"libid": _path_part(library_code, LIBRARY_CODE)})
        return self._request(token, "/reader/queryMyCoupons?" + urlencode(query))

    def member_info(self, token, openid):
        if openid is None:
            raise LibraryError("OPENID_UNAVAILABLE", "图书馆未返回 OpenID，暂时无法查询读者状态。")
        actual = _path_part(openid, OPENID)
        claimed = self._session(token).openid
        if claimed is not None and actual != claimed:
            raise expired()
        return self._request(token, "/reader/getUserInfo/" + actual)

    def available_coupons(self, token, reader_type):
        identity = self._session(token)
        if not reader_type and identity.openid:
            # Older sessions did not retain the reader type from the login response.
            reader_type = self._reader_profile(token, identity).get("readerType")
        if not _text(reader_type, 80):
            raise LibraryError("COUPON_IDENTITY_UNAVAILABLE", "当前账号缺少优惠券查询所需的读者信息。")
        query = urlencode({"readerType": reader_type, "cardNo": identity.card_no})
        return self._request(token, "/reader/queryAllCoupons?" + query)

    def claim_coupon(self, token, coupon_id):
        query = urlencode({"couponrecno": _path_part(coupon_id, READER_ID)})
        return self._mutate(token, "/reader/addToMyCoupons?" + query, payload=None)

    def loan_page(self, token, page, size):
        query = urlencode({"account": self._session(token).card_no, "startPage": page, "pageSize": size})
        return self._request(token, "/reader/queryMyLoanBook?" + query)

    def renew_loan(self, token, barcode):
        query = urlencode({"barcode": _path_part(barcode, LOAN_BARCODE)})
        return self._mutate(token, "/reader/renew?" + query, payload=None)

    def order_history(self, token, reader_no, query):
        reader_no = self._owner(token, reader_no, "reader_no")
        params = {"orderBy": "createtime desc", "pageSize": query["pageSize"], "pageNum": query["page"]}
        payload = {
            "status": None if query["status"] == "all" else query["status"],
            "rdrrecno": reader_no, "pageNum": query["page"], "type": query["type"],
        }
        return self._request(token, "/order/queryOrders?" + urlencode(params), payload=payload)

    def _order_logistics(self, token, waybill):
        return self._request(
            token, "/jd/queryTrace", payload={"waybillCode": _path_part(waybill, WAYBILL), "orderOrigin": "1"},
        )

    def pickup_options(self, token, delivery):
        return self._request(token, "/order/jdPreCheck", payload=delivery)

    def insert_order(self, token, readerId, groups):
        reader_id = self._owner(token, readerId, "reader_id")
        if not isinstance(groups, list) or not 1 <= len(groups) <= 20 or not all(isinstance(group, dict) for group in groups):
            raise invalid()
        return self._mutate(token, "/order/insert/" + reader_id, payload=groups)

    def remove_cart(self, token, ids):
        if not isinstance(ids, list) or not 1 <= len(ids) <= MAX_CART_BATCH:
            raise invalid()
        ids = [int(_path_part(value, READER_ID)) for value in ids]
        return self._mutate(token, "/reader/deleteCart", payload=list(dict.fromkeys(ids)), method="DELETE")

    def _remove_favorite(self, token, delete_id):
        path = "/reader/deleteCollect/" + _path_part(delete_id, READER_ID)
        return self._mutate(token, path, payload={}, method="DELETE")

    def _add_book(self, token, reader_id, payload, *, cart):
        operation = "addToCart" if cart else "addToCollect"
        return self._mutate(
            token, "/reader/" + operation + "/" + self._owner(token, reader_id, "reader_id"), payload=payload,
        )

    def _save_address(self, token, payload, *, editing):
        path = "/readeraddress/update" if editing else "/readeraddress/insert"
        return self._mutate(token, path, payload=payload)

    def _remove_address(self, token, address_id):
        query = urlencode({"recno": _path_part(address_id, READER_ID)})
        return self._mutate(token, "/readeraddress/delete?" + query, payload={}, method="DELETE")
