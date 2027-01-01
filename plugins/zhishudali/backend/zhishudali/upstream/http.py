from contextlib import contextmanager
from contextvars import ContextVar
from http.client import HTTPSConnection
import json
from math import isfinite
import re
import ssl
from threading import Condition, Lock, Timer
from time import monotonic, sleep
from urllib.parse import urlsplit
from urllib.request import Request

from .errors import LibraryError, expired, invalid, malformed, unconfirmed


HOST = "s.fslib.com.cn"
API_PREFIX = "/net_borrow_backend"
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
MAX_REQUEST_BYTES = 128 * 1024
_NO_PAYLOAD = object()
_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 "
    "MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Mac "
    "MacWechat/WMPF MacWechat/3.8.7(0x13080712) "
    "UnifiedPCMacWechat(0xf2641f50) XWEB/25755"
)
_HEADERS = {
    "Accept": "application/json",
    "Accept-Encoding": "identity",
    "Content-Type": "application/json",
    "Referer": "https://servicewechat.com/wx2f71cc30cf86023f/54/page-frame.html",
    "User-Agent": _USER_AGENT,
    "xweb_xhr": "1",
}
_REJECTIONS = {
    "queryCart": "图书馆未能读取借书车列表。",
    "queryCollect": "图书馆未能读取收藏列表。",
    "queryMyLoanBook": "图书馆未能读取当前借阅，请稍后重试。",
    "jdPreCheck": "图书馆暂时无法安排上门取件，请检查寄件地址或更换收件书库。",
    "queryOrders": "图书馆未能读取订单列表，请稍后重试。",
    "queryTrace": "图书馆未能读取物流轨迹，请稍后重试。",
    "login": "登录未成功，请核对证号、密码和验证码。",
    "queryHoldings": "图书馆未能读取馆藏册次。",
    "addToCollect": "图书馆拒绝此次加入收藏。",
    "addToMyCoupons": "图书馆未能领取这张优惠券，请查看最新领取状态。",
}
_AMBIGUOUS = {
    "UPSTREAM_NETWORK", "UPSTREAM_TIMEOUT", "UPSTREAM_SERVER",
    "UPSTREAM_EMPTY", "UPSTREAM_FORMAT", "UPSTREAM_HTTP",
}
_READ_RETRY = {"UPSTREAM_NETWORK", "UPSTREAM_SERVER"}
_CATALOG_PATHS = frozenset(
    API_PREFIX + path for path in ("/book/queryBiblios", "/bookType/queryByParentId", "/library/queryAll")
)


def _timeout():
    return LibraryError("UPSTREAM_TIMEOUT", "图书馆响应较慢，请稍后重试。")


class _CatalogConnections:
    def __init__(self):
        self.idle = []
        self.lock = Lock()

    def acquire(self, timeout):
        with self.lock:
            while self.idle:
                expires_at, connection = self.idle.pop()
                if expires_at > monotonic():
                    return connection
                connection.close()
        return HTTPSConnection(HOST, timeout=timeout, context=ssl.create_default_context())

    def release(self, connection):
        with self.lock:
            if len(self.idle) < 2:
                self.idle.append((monotonic() + 15, connection))
            else:
                connection.close()


def _https(request, timeout, *, connections=None):
    """Direct verified TLS, with no proxy, redirect, or cookie handling."""
    url = urlsplit(request.full_url)
    if url.scheme != "https" or url.netloc != HOST or url.fragment:
        raise invalid()
    path = url.path + ("?" + url.query if url.query else "")
    deadline = monotonic() + timeout
    connection = (connections.acquire(timeout) if connections is not None else
                  HTTPSConnection(HOST, timeout=timeout, context=ssl.create_default_context()))
    timer = None
    reusable = False
    try:
        if connections is None or connection.sock is None:
            connection.connect()
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise _timeout()
        connection.sock.settimeout(remaining)
        sock = connection.sock

        def end_request():
            try:
                sock.shutdown(2)
            except OSError:
                pass

        # Socket timeouts limit inactivity. The timer also bounds a slowly streamed
        # response, including the headers which http.client reads internally.
        watchdog = Timer(remaining, end_request)
        watchdog.daemon = True
        watchdog.start()
        timer = watchdog
        connection.request(request.get_method(), path, request.data, dict(request.header_items()))
        with connection.getresponse() as response:
            if not 200 <= response.status < 300:
                return response.status, b""
            length = response.getheader("Content-Length")
            if length is not None and (
                not re.fullmatch(r"[0-9]{1,10}", length) or int(length) > MAX_RESPONSE_BYTES
            ):
                raise malformed("图书馆响应超出允许大小或格式异常。")
            if response.getheader("Content-Encoding", "identity").lower() != "identity":
                raise malformed()
            buffer = bytearray()
            while chunk := response.read1(64 * 1024):
                buffer.extend(chunk)
                if len(buffer) > MAX_RESPONSE_BYTES:
                    raise malformed("图书馆响应超出允许大小。")
            if length is not None and len(buffer) != int(length):
                raise malformed()
            if monotonic() >= deadline:
                raise _timeout()
            reusable = connections is not None and not response.will_close
            return response.status, bytes(buffer)
    except Exception:
        reusable = False
        if monotonic() >= deadline:
            raise _timeout() from None
        raise
    finally:
        if timer is not None:
            timer.cancel()
            timer.join()
        if reusable and connection.sock is not None and monotonic() < deadline:
            connections.release(connection)
        else:
            connection.close()


def _finite_float(value):
    result = float(value)
    if not isfinite(result):
        raise ValueError
    return result


def _invalid_constant(_value):
    raise ValueError


def _response_data(status, raw, operation, read):
    if type(status) is not int:
        raise malformed()
    if status == 401:
        if operation == "login":
            raise LibraryError("LOGIN_REJECTED", _REJECTIONS[operation])
        raise expired()
    if status == 403:
        raise LibraryError("UPSTREAM_ACCESS_DENIED", "图书馆暂时拒绝此次访问。")
    if status == 404 and operation == "captchaImage":
        raise LibraryError("CAPTCHA_ENDPOINT_UNAVAILABLE", "图书馆的验证码服务暂不可用，请稍后刷新验证码。")
    if status == 429:
        raise LibraryError("UPSTREAM_RATE_LIMIT", "图书馆请求频繁，请稍后重试。")
    if 500 <= status <= 599:
        raise LibraryError("UPSTREAM_SERVER", "图书馆服务暂时异常，请稍后重试。")
    if not 200 <= status < 300:
        raise LibraryError("UPSTREAM_HTTP", "图书馆返回了异常响应。")
    if not isinstance(raw, bytes) or len(raw) > MAX_RESPONSE_BYTES:
        raise malformed()
    if not raw.strip():
        raise LibraryError("UPSTREAM_EMPTY", "图书馆返回了空响应，请稍后重试。")
    try:
        value = json.loads(raw.decode("utf-8"), parse_float=_finite_float, parse_constant=_invalid_constant)
    except (ValueError, RecursionError):
        raise malformed() from None
    if not isinstance(value, dict):
        raise malformed()
    code = value.get("code")
    if isinstance(code, str) and re.fullmatch(r"-?[0-9]{1,9}", code):
        code = int(code)
    if type(code) is float and code.is_integer() and abs(code) <= 999_999_999:
        code = int(code)
    success = value.get("success")
    if type(code) is int and code != 1 and (operation == "login" or code in (401, 403)):
        reasons = (value.get(key) for key in ("message", "msg"))
        reason = " ".join(text[:500] for text in reasons if isinstance(text, str))
        if operation == "login" and success is False:
            if re.search(r"请(?:先)?(?:在[^，。]{0,16}小程序(?:内|中)?)?(?:重新|完成)?(?:微信授权|微信绑定|绑定微信)", reason):
                raise LibraryError("LOGIN_WECHAT_AUTH_REQUIRED", "图书馆要求微信授权，请在官方小程序完成后重新登录。")
            if "验证码" in reason:
                raise LibraryError("LOGIN_CAPTCHA_REJECTED", "验证码不正确或已失效，请重新输入。")
            if re.search("密码|证号|用户名|账号|读者不存在", reason):
                raise LibraryError("LOGIN_CREDENTIALS_REJECTED", "证号或密码不正确，请核对后重试。")
        if code == 403:
            raise LibraryError("UPSTREAM_ACCESS_DENIED", "图书馆暂时拒绝此次访问。")
        if code == 401:
            if operation == "login":
                raise LibraryError("LOGIN_REJECTED", _REJECTIONS[operation])
            if re.search(r"过期|失效|expired", reason, re.IGNORECASE):
                raise expired()
            raise LibraryError("UPSTREAM_AUTH_REJECTED", "图书馆拒绝了本次请求。")
    if type(code) is not int or type(success) is not bool:
        raise malformed()
    if (
        operation == "queryBiblios"
        and code == 0
        and not success
        and "data" in value
        and value["data"] is None
        and value.get("message") == "很快就会有结果啦(￣▽￣)"
    ):
        raise LibraryError("UPSTREAM_NO_RESULTS", "暂无匹配图书。")
    success_code = 0 if operation == "queryTrace" else 1
    if success and code == success_code:
        if read and "data" not in value:
            raise malformed()
        return value.get("data")
    if not read and (success or code == success_code):
        raise malformed()
    if operation == "addToCart":
        message = value.get("message")
        if code == 0 and isinstance(message, str) and message.startswith("书车中已存在"):
            raise LibraryError("CART_DUPLICATE", "该册可能已在借书车中，正在核对。")
        raise LibraryError("CART_ADD_REJECTED", "图书馆拒绝此次加入借书车，请核对馆藏和账号状态。")
    if operation == "renew":
        if code == 0 and value.get("message") == "超过最大可续借次数，不能续借":
            raise LibraryError("LOAN_RENEW_LIMIT", "超过最大可续借次数，不能续借。")
        raise LibraryError("LOAN_RENEW_REJECTED", "图书馆拒绝为本册续借。")
    if operation == "login":
        raise LibraryError("LOGIN_REJECTED", _REJECTIONS[operation])
    raise LibraryError("UPSTREAM_REJECTED", _REJECTIONS.get(operation, "图书馆未能完成此次操作。"))


class _RequestGate:
    """Keep two library calls active and queue the rest, matching the original client."""

    def __init__(self, active, waiting):
        self._limit = active
        self._queue = waiting
        self._active = 0
        self._waiting = 0
        self._available = Condition()

    def acquire(self, deadline):
        with self._available:
            if self._active < self._limit:
                self._active += 1
                return
            if self._waiting >= self._queue:
                raise LibraryError("QUERY_BUSY", "查询较多，请稍后重试。")
            self._waiting += 1
            try:
                while self._active >= self._limit:
                    remaining = None if deadline is None else deadline - monotonic()
                    if remaining is not None and remaining <= 0:
                        raise LibraryError("OPERATION_STOPPED", "本次操作已超过处理时限。")
                    if self._available.wait(remaining):
                        continue
                    if deadline is not None and deadline - monotonic() <= 0:
                        raise LibraryError("OPERATION_STOPPED", "本次操作已超过处理时限。")
            finally:
                self._waiting -= 1
            self._active += 1

    def release(self):
        with self._available:
            self._active -= 1
            self._available.notify()


class LibraryHTTP:
    def __init__(self, transport=None, *, timeout=4.0):
        if type(timeout) not in (float, int) or not 0 < timeout <= 10:
            raise ValueError("Library timeout must be between 0 and 10 seconds.")
        self.transport = transport
        self._catalog_connections = _CatalogConnections()
        self.timeout = timeout
        self.slots = _RequestGate(2, 16)
        self.deadline = ContextVar("fslib_deadline", default=None)

    @contextmanager
    def budget(self, seconds):
        deadline = monotonic() + seconds
        existing = self.deadline.get()
        scope = self.deadline.set(min(deadline, existing) if existing is not None else deadline)
        try:
            yield
        finally:
            self.deadline.reset(scope)

    def request(self, path, *, token=None, payload=_NO_PAYLOAD, method=None, read=True, before_write=None,
                total_timeout=None):
        body = None
        if payload is not _NO_PAYLOAD:
            try:
                body = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
            except (TypeError, ValueError, RecursionError):
                raise invalid() from None
            if len(body) > MAX_REQUEST_BYTES:
                raise LibraryError("PAYLOAD_TOO_LARGE", "提交内容超过允许大小。")
        headers = dict(_HEADERS)
        if token is not None:
            headers["Token"] = token
        request = Request(
            "https://" + HOST + API_PREFIX + path, data=body, headers=headers,
            method=method or ("GET" if body is None else "POST"),
        )
        parts = path.split("?", 1)[0].lstrip("/").split("/")
        operation = parts[1] if len(parts) > 1 else parts[0]
        deadline = self.deadline.get()
        attempt_timeout = self.timeout
        if total_timeout is not None:
            attempt_timeout = total_timeout
            request_deadline = monotonic() + total_timeout
            deadline = request_deadline if deadline is None else min(deadline, request_deadline)
        self.slots.acquire(deadline)
        try:
            for attempt in range(2 if read else 1):
                timeout = attempt_timeout if deadline is None else min(attempt_timeout, deadline - monotonic())
                if timeout <= 0:
                    raise LibraryError("OPERATION_STOPPED", "本次操作已超过处理时限。")
                if before_write is not None:
                    try:
                        approved = before_write()
                    except Exception:
                        # Preserve earlier readbacks when this cart item was stopped before transport.
                        if operation == "addToCart":
                            raise LibraryError("CART_NOT_SUBMITTED", "本册尚未获准提交。") from None
                        raise
                    if approved is False:
                        raise LibraryError("OPERATION_STOPPED", "本次操作尚未获准提交。")
                    if deadline is not None:
                        timeout = min(attempt_timeout, deadline - monotonic())
                        if timeout <= 0:
                            raise LibraryError("OPERATION_STOPPED", "本次操作已超过处理时限。")
                try:
                    return self._once(request, timeout, operation, read)
                except LibraryError as error:
                    if not read and error.code in _AMBIGUOUS:
                        if operation == "login":
                            if error.code == "UPSTREAM_TIMEOUT":
                                raise LibraryError("LOGIN_TIMEOUT", "图书馆登录服务响应超时，请稍后再试。",
                                                   uncertain=True) from None
                            raise LibraryError("LOGIN_UNCONFIRMED", "暂时无法确认图书馆登录结果，请稍后再试。",
                                               uncertain=True) from None
                        raise unconfirmed() from None
                    if not read or attempt or error.code not in _READ_RETRY:
                        raise
                    if deadline is not None and deadline - monotonic() <= 0.15:
                        raise
                    sleep(0.15)
        finally:
            self.slots.release()

    def _once(self, request, timeout, operation, read):
        try:
            if self.transport is not None:
                status, raw = self.transport(request, timeout)
            else:
                pooling = read and urlsplit(request.full_url).path in _CATALOG_PATHS
                status, raw = _https(request, timeout, connections=self._catalog_connections if pooling else None)
        except LibraryError:
            raise
        except TimeoutError:
            raise _timeout() from None
        except ssl.SSLError:
            raise LibraryError("UPSTREAM_HTTP", "无法验证图书馆服务的安全连接。") from None
        except Exception:
            raise LibraryError("UPSTREAM_NETWORK", "暂时无法连接图书馆，请稍后重试。") from None
        return _response_data(status, raw, operation, read)
