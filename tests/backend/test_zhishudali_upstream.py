"""Foshan Library wire and DTO contracts exercised with synthetic fixtures."""

import base64
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import ssl
import sys
from threading import Event, Lock
import unittest
from unittest.mock import MagicMock, Mock, patch
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[2]
with patch.object(sys, "path", [
    str(ROOT / "plugins" / "zhishudali" / "backend"),
    str(ROOT / "packages" / "plugin-sdk-python" / "src"),
    *sys.path,
]):
    from lele_plugin_sdk.bridge import BridgeError
    from zhishudali.upstream import (
        LibraryClient, LibraryError, LibraryView, cart_entries, map_addresses, map_cart, map_coupons,
    )
    from zhishudali.upstream import http as library_http
    from zhishudali.upstream.references import BOOK_PURPOSE, BOOK_REFERENCE_LIMIT, make_reference


A, B = "FS001FG053", "FS001FG001"
BINDING = {
    "readerId": "123", "readerNo": "456", "readerType": "TEST_TYPE", "readerStatus": "n",
    "receiptOwner": sha256(b'["123","456","MOCK0001"]').hexdigest(),
}
READER = {
    "id": 123, "readerNo": "456", "cardNo": "MOCK0001", "status": "n",
    "readerName": "测试读者", "readerType": "TEST_TYPE", "rawOnly": "profile field",
}
LOGIN_PROFILE = {
    "recno": "456", "cardNo": READER["cardNo"], "rdrName": "测试读者", "loanNum": 20,
    "totalLoanNum": 5, "status": "n", "rdrCirType": "TEST_TYPE",
}
NOW = datetime(2030, 1, 2, 16, 30, tzinfo=timezone.utc)
EXP = int(NOW.timestamp()) + 3600
WAYBILL = "JDTEST123456"
TEXT_VOLUME = "测试文集:卷一/上"
PRIVATE = "sensitive fixture field"
BOOK = {
    "id": 700, "recno": 101, "libraryCode": A, "libraryName": "智能立库", "title": "测试图书",
    "classno": "I2", "isbn": "9780000000000", "author": "测试作者", "publish": "样例出版社",
    "pubDate": "2030", "canLoanCount": 3, "totalCount": "6", "imageurl": "https://covers.example/101.jpg",
    "phone": PRIVATE,
}
ADDRESS = {
    "recno": 905, "rdrrecno": 456, "type": 0, "name": "测试收件人", "phone": "13000000000",
    "province": "广东省", "city": "佛山市", "area": "禅城区", "town": "示例街道",
    "address": "样例路第一号", "memo": PRIVATE,
}
COUPON_BASE = {
    "title": "测试免邮券", "libid": A, "libname": "智能立库", "begdate": "20300103", "enddate": "20300103",
}
LOAN = {
    "readerRecno": "456", "title": "测试借阅图书", "author": "测试作者", "status": "c",
    "volInfo": "", "loandate": 20291208, "retudate": 20300103, "renewnum": 0,
    "imageurl": "https://r1.wh-rfid.com/covers/sample.jpg", "unmapped": PRIVATE,
}


def jwt(**overrides):
    payload = {
        "type": "reader", "readerId": 123, "readerNo": "456", "cardNo": READER["cardNo"],
        "exp": EXP, **overrides,
    }
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    return "eyJhbGciOiJIUzI1NiJ9." + encoded + ".FIXTURE_SIGNATURE"


TOKEN = jwt()


def envelope(data, *, code=1, success=True, **extra):
    return 200, json.dumps({"code": code, "success": success, "data": data, **extra}).encode()


def selection(lib=A, volume="2:1", record="101", **extra):
    return {"recordId": record, "libraryCode": lib, "volume": volume, **extra}


def page(rows, number, size, *, total=None, pages=1, more=False):
    return {
        "list": rows, "pageNum": number, "pageSize": size,
        "total": len(rows) if total is None else total, "pages": pages, "hasNextPage": more,
    }


@dataclass
class Call:
    path: str
    method: str
    query: dict
    body: object
    headers: dict
    timeout: float


class FakeLibrary:
    def __init__(self):
        self.calls = []
        self.overrides = {}
        self.books = [dict(BOOK), {**BOOK, "libraryCode": B, "libraryName": "预借书库", "canLoanCount": 1}]
        self.stock = {A: 3, B: 1}
        self.favorites = []
        self.cart = []
        self.addresses = [dict(ADDRESS)]
        self.loans = []
        self.logistics_response_code = "0"

    def client(self, **options):
        return LibraryClient(self.transport, now=NOW.timestamp, **options)

    def view(self, client=None, token=TOKEN):
        client = self.client() if client is None else client
        return LibraryView(client, token, client.reader(BINDING, token))

    def count(self, path):
        return sum(call.path == path for call in self.calls)

    def transport(self, request, timeout):
        url = urlsplit(request.full_url)
        if url.scheme != "https" or url.netloc != "s.fslib.com.cn":
            raise AssertionError("Unexpected mock host")
        if not url.path.startswith("/net_borrow_backend/"):
            raise AssertionError("Missing library API prefix")
        path = url.path.removeprefix("/net_borrow_backend")
        call = Call(
            path, request.get_method(), parse_qs(url.query),
            json.loads(request.data) if request.data else None,
            {key.lower(): value for key, value in request.header_items()}, timeout,
        )
        self.calls.append(call)
        if path in self.overrides:
            return self.overrides[path](call)
        if path == "/captchaImage":
            return envelope({"img": "iVBORw0KGgoA", "debug": PRIVATE})
        if path == "/reader/login":
            return envelope({"token": TOKEN, "data": LOGIN_PROFILE})
        if path == "/message/queryUnRead":
            return envelope(0)
        if path == "/bookType/queryByParentId":
            return envelope([{"id": 1, "code": "I", "name": "文学", "childList": [
                {"id": 2, "code": "I2", "name": "中国文学", "phone": PRIVATE},
            ]}])
        if path == "/library/queryAll":
            return envelope([{"libid": A, "status": 1, "contact": PRIVATE}, {"libid": B, "status": "0"}])
        if path == "/book/queryBiblios":
            body = call.body
            rows = [row for row in self.books if row["libraryCode"] in body.get("libids", [A, B])]
            return envelope(page(rows, body["pageNum"], body["pageSize"]))
        if path == "/book/queryHoldings/101":
            libraries = call.query.get("libraryCode", [A, B])
            return envelope([
                {"libraryCode": lib, "libraryName": "测试书库 " + lib, "canLoanCount": self.stock[lib],
                 "list": ["2:1|第1册", "2:2|第2册", TEXT_VOLUME + "|卷一（上）"], "phone": PRIVATE}
                for lib in libraries if lib in self.stock
            ])
        if path == "/book/queryBookContents/101":
            return envelope("实时简介")
        if path == "/reader/queryCollect":
            return envelope(self.favorites)
        if path == "/reader/addToCollect":
            self.favorites.append({**call.body, "deleteId": 501})
            return envelope(None)
        if path.startswith("/reader/deleteCollect/"):
            id_ = int(path.rsplit("/", 1)[1])
            self.favorites = [row for row in self.favorites if row["deleteId"] != id_]
            return envelope(None)
        if path == "/reader/queryCart":
            return envelope([
                {"readerId": 123, "libraryCode": lib, "libraryName": "测试书库 " + lib,
                 "list": [row for row in self.cart if row["libraryCode"] == lib]} for lib in (A, B)
            ])
        if path == "/reader/addToCart/123":
            self.add_cart(call)
            return envelope(None)
        if path == "/reader/deleteCart":
            self.cart = [row for row in self.cart if row["deleteId"] not in call.body]
            return envelope(None)
        if path == "/readeraddress/queryAll":
            return envelope(self.addresses)
        if path == "/readeraddress/insert":
            self.addresses.append({"recno": 907, **call.body})
            return envelope(None)
        if path == "/readeraddress/update":
            self.addresses = [{**row, **call.body} if row["recno"] == call.body["recno"] else row for row in self.addresses]
            return envelope(None)
        if path == "/readeraddress/delete":
            self.addresses = [row for row in self.addresses if str(row["recno"]) not in call.query["recno"]]
            return envelope(None)
        if path == "/reader/queryMyCoupons":
            return envelope([{
                **COUPON_BASE, "couponrecno": 88, "rdrrecno": 456, "total": 1, "surplus": 1,
                "type": "3", "paymentamount": "0", "unmapped": PRIVATE,
            }])
        if path == "/reader/queryAllCoupons":
            return envelope([{**COUPON_BASE, "recno": 88, "total": 5, "available": 4, "limitnum": 2}])
        if path == "/reader/queryMyLoanBook":
            number, size = int(call.query["startPage"][0]), int(call.query["pageSize"][0])
            return envelope({"list": self.loans[(number - 1) * size:number * size], "total": len(self.loans)})
        if path == "/order/queryOrders":
            return envelope(page([self.order(call.body)], call.body["pageNum"], int(call.query["pageSize"][0])))
        if path == "/jd/queryTrace":
            return envelope(self.trace(), code=self.logistics_response_code)
        if path == "/order/insert/123":
            return envelope({"officialReceipt": "FIXTURE_RECEIPT"})
        raise AssertionError(f"Unexpected mock endpoint {path}")

    def add_cart(self, call):
        next_id = max((row["deleteId"] for row in self.cart), default=600) + 1
        self.cart.append({**call.body, "deleteId": next_id})

    def order(self, body):
        return {
            "recno": 77, "rdrrecno": 456, "orderno": "TEST-77", "type": body["type"], "status": body["status"] or "9",
            "orderPrice": "0.00", "libid": A, "libname": "智能立库", "createtime": "2030-01-02 15:52:00",
            "waybillnum": WAYBILL, "sendPhone": PRIVATE,
            "list": [{
                "orderdetailsrecno": 79, "orderrecno": 77, "bibrecno": "101", "volinfo": "2:1",
                "title": BOOK["title"], "imageurl": BOOK["imageurl"], "barcode": PRIVATE,
            }, {
                "orderdetailsrecno": 80, "orderrecno": 77, "bibrecno": "101", "volinfo": TEXT_VOLUME,
                "title": BOOK["title"], "imageurl": None,
            }],
        }

    def trace(self):
        return {"traceDetails": [{
            "waybillCode": WAYBILL, "operationTime": "2030-01-02 10:15:48", "operationTitle": "运输",
            "operationRemark": "测试运输节点", "categoryName": "运输中", "operatorName": PRIVATE,
        }, {
            "waybillCode": WAYBILL, "operationTime": "2030-01-02 12:17:03", "operationTitle": "送达",
            "operationRemark": "测试送达节点", "categoryName": "已送达",
        }]}


class LibraryCase(unittest.TestCase):
    def setUp(self):
        self.fake = FakeLibrary()
        self.client = self.fake.client()

    def error(self, code, fn, *args, uncertain=False, **kwargs):
        with self.assertRaises(LibraryError) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)
        self.assertEqual(caught.exception.uncertain, uncertain)
        self.assertNotIn(PRIVATE, str(caught.exception))
        return str(caught.exception)

    def book(self, view, **kwargs):
        return view.read("catalog/find", kwargs)["items"][0]


class LibraryAuthAndTransportTests(LibraryCase):
    def test_login_keeps_the_direct_reader_token_and_session_bound_profile(self):
        self.client.before_write = Mock(side_effect=AssertionError("Auth called business guard"))
        self.assertEqual(self.client.captcha(), "data:image/png;base64,iVBORw0KGgoA")
        result = self.client.login(" MOCK0001 ", "HOST_ENCODED_FIXTURE", " Test4 ")
        self.assertEqual(result, {
            "token": TOKEN, "readerId": "123", "readerNo": "456", "maskedAccount": "****0001",
            "expiresAt": datetime.fromtimestamp(EXP, timezone.utc).isoformat(),
            "receiptOwner": sha256(b'["123","456","MOCK0001"]').hexdigest(),
            "readerType": "TEST_TYPE", "readerStatus": "n",
        })
        captcha, login = self.fake.calls
        self.assertEqual([call.path for call in self.fake.calls], [
            "/captchaImage", "/reader/login",
        ])
        self.assertEqual([call.method for call in self.fake.calls], ["GET", "POST"])
        for call in self.fake.calls:
            self.assertEqual(call.headers["referer"], "https://servicewechat.com/wx2f71cc30cf86023f/54/page-frame.html")
            self.assertEqual(call.query, {})
        self.assertNotIn("token", captcha.headers)
        self.assertNotIn("token", login.headers)
        self.assertEqual(login.body, {"username": "MOCK0001", "password": "HOST_ENCODED_FIXTURE", "code": "Test4"})
        self.assertFalse({"authorization", "cookie", "origin", "time"} & set(login.headers))
        self.assertNotIn("cardNo", result)

    def test_slow_login_gets_its_own_deadline_and_is_never_replayed(self):
        def slow_login(call):
            if call.timeout < 8:
                raise TimeoutError(PRIVATE)
            return envelope({"token": TOKEN, "data": LOGIN_PROFILE})

        self.fake.overrides["/reader/login"] = slow_login
        result = self.client.login("MOCK0001", "ENCODED", "Ab12")
        self.assertEqual(result["token"], TOKEN)
        self.assertEqual(self.fake.count("/reader/login"), 1)
        self.assertLessEqual(self.fake.calls[-1].timeout, 30)

        with self.client._http.budget(3):
            message = self.error("LOGIN_TIMEOUT", self.client.login, "MOCK0001", "ENCODED", "Cd34",
                                 uncertain=True)
        self.assertIn("超时", message)
        self.assertNotIn("验证码", message)
        self.assertLessEqual(self.fake.calls[-1].timeout, 3)
        self.assertEqual(self.fake.count("/reader/login"), 2)
        self.client.captcha()
        self.assertEqual(self.fake.calls[-1].timeout, 4)

    def test_session_uses_an_identical_token_for_all_business_requests(self):
        issued = jwt(jti="one-step")
        self.fake.overrides["/reader/login"] = lambda _: envelope({"token": issued, "data": LOGIN_PROFILE})
        session = self.client.login("MOCK0001", "ENCODED", "Ab12")
        token = session["token"]
        reader = self.client.reader(session, token)
        self.assertEqual(reader["status"], "n")
        self.assertEqual(reader["readerType"], "TEST_TYPE")
        self.client.cart(token, reader["id"])
        self.client.favorites(token, reader["id"])
        self.client.addresses(token, reader["readerNo"])
        self.client.coupons_mine(token, reader["readerNo"])
        self.client.available_coupons(token, reader["readerType"])
        self.assertEqual([(call.path, call.query) for call in self.fake.calls[1:]], [
            ("/reader/queryCart", {}), ("/reader/queryCollect", {}), ("/readeraddress/queryAll", {}),
            ("/reader/queryMyCoupons", {}), ("/reader/queryAllCoupons", {"readerType": ["TEST_TYPE"]}),
        ])
        self.client.categories(token)
        self.client.loan_page(token, 1, 10)
        self.client.order_history(token, reader["readerNo"], {"page": 1, "pageSize": 10, "status": "all", "type": "1"})
        self.client._order_logistics(token, WAYBILL)
        self.client._add_book(token, reader["id"], BOOK, cart=False)
        self.client._remove_favorite(token, "501")
        self.client._add_book(token, reader["id"], {**BOOK, "volinfo": "2:1"}, cart=True)
        self.client.remove_cart(token, [601])
        for call in self.fake.calls[1:]:
            self.assertEqual(call.headers["token"], issued)
            self.assertFalse({"authorization", "cookie"} & set(call.headers))
            self.assertNotIn("openid", json.dumps([call.path, call.query, call.body]).lower())

    def test_invalid_login_profile_never_creates_a_reader_session(self):
        for token, profile in (
            (None, LOGIN_PROFILE), (jwt(exp=1), LOGIN_PROFILE), (jwt(type="guest"), LOGIN_PROFILE),
            (jwt(readerNo=999), LOGIN_PROFILE), (jwt(readerId=None), LOGIN_PROFILE),
            (jwt(cardNo="DIFFERENT"), {**LOGIN_PROFILE, "cardNo": "DIFFERENT"}),
            (TOKEN, {**LOGIN_PROFILE, "cardNo": "OTHER"}), (TOKEN, {**LOGIN_PROFILE, "status": ""}),
            (TOKEN, {**LOGIN_PROFILE, "rdrCirType": None}), (TOKEN, None),
        ):
            self.fake.calls.clear()
            self.fake.overrides["/reader/login"] = lambda _: envelope({"token": token, "data": profile})
            self.error("LOGIN_SESSION_INVALID", self.client.login, "MOCK0001", "ENCODED", "Ab12")
            self.assertEqual([call.path for call in self.fake.calls], ["/reader/login"])

    def test_receipt_owner_hashes_compact_utf8_json_for_both_identities(self):
        card = "样例证0002"
        self.fake.overrides["/reader/login"] = lambda _: envelope({
            "token": jwt(cardNo=card), "data": {**LOGIN_PROFILE, "cardNo": card},
        })
        logged_in = self.client.login(card, "ENCODED", "Ab12")
        expected = sha256('["123","456","样例证0002"]'.encode("utf-8")).hexdigest()
        self.assertEqual(logged_in["receiptOwner"], expected)
        self.assertEqual(logged_in["maskedAccount"], "****0002")
        self.assertNotIn("cardNo", logged_in)

    def test_login_rejections_are_reported_without_follow_up_requests(self):
        for response, code in (
            ((401, b""), "LOGIN_REJECTED"),
            (envelope(None, code="401", success=False, message=PRIVATE), "LOGIN_REJECTED"),
            (envelope(None, code=0, success=False, message="读者证号或密码错误"), "LOGIN_CREDENTIALS_REJECTED"),
            (envelope(None, code=0, success=False, message="请先在官方小程序完成微信授权"), "LOGIN_WECHAT_AUTH_REQUIRED"),
            (envelope({}, code=1), "LOGIN_SESSION_INVALID"),
            ((503, b""), "LOGIN_UNCONFIRMED"),
        ):
            with self.subTest(code=code):
                self.fake.calls.clear()
                self.fake.overrides["/reader/login"] = lambda _: response
                self.error(code, self.client.login, "MOCK0001", "ENCODED", "Ab12", uncertain=code == "LOGIN_UNCONFIRMED")
                self.assertEqual([call.path for call in self.fake.calls], ["/reader/login"])

    def test_auth_boundaries_fail_before_the_next_stage(self):
        mismatch = {**BINDING, "readerId": "321"}
        self.error("AUTH_EXPIRED", self.client.reader, BINDING, jwt(exp=1))
        self.error("AUTH_EXPIRED", self.client.reader, mismatch, TOKEN)
        self.error("AUTH_EXPIRED", self.client.cart, TOKEN, "321")
        self.error("AUTH_EXPIRED", self.client.addresses, TOKEN, "321")
        self.error("AUTH_EXPIRED", self.client.reader, BINDING, jwt(readerNo=999))
        self.error("AUTH_EXPIRED", self.client.reader, BINDING, jwt(cardNo="OTHER"))
        self.error("AUTH_EXPIRED", self.client.favorites, TOKEN, "321")
        self.error("AUTH_EXPIRED", self.client.coupons_mine, TOKEN, "321")
        self.error("AUTH_EXPIRED", self.client._add_book, TOKEN, "321", BOOK, cart=False)
        self.error("COUPON_IDENTITY_UNAVAILABLE", self.client.available_coupons, TOKEN, None)
        self.error("AUTH_EXPIRED", LibraryView, self.client, TOKEN, {**READER, "cardNo": "DIFFERENT"})
        self.assertEqual(self.fake.calls, [])

    def test_captcha_must_be_bounded_png_or_jpeg_and_errors_stay_sanitized(self):
        for image in ("data:text/html;base64,iVBORw0KGgoA", "data:image/jpeg;base64,iVBORw0KGgoA", "%%%%", "a" * 300_001):
            with self.subTest(image=image[:40]):
                self.fake.overrides["/captchaImage"] = lambda _: envelope({"img": image})
                self.error("UPSTREAM_FORMAT", self.client.captcha)
        captcha_failure = lambda _: envelope(None, code=0, success=False, msg="验证码错误 " + PRIVATE)
        self.fake.overrides["/reader/login"] = captcha_failure
        self.error("LOGIN_CAPTCHA_REJECTED", self.client.login, "MOCK0001", "ENCODED", "Ab12")
        self.assertEqual(self.fake.count("/reader/insertOrQuery"), 0)

    def test_missing_captcha_endpoint_is_not_a_login_failure_and_manual_refresh_recovers(self):
        path = "/captchaImage"
        self.fake.overrides[path] = lambda _: (404, f"<html>{PRIVATE}</html>".encode())
        message = self.error("CAPTCHA_ENDPOINT_UNAVAILABLE", self.client.captcha)
        self.assertIn("图书馆", message)
        self.assertEqual(self.fake.count(path), 1)
        del self.fake.overrides[path]
        self.assertEqual(self.client.captcha(), "data:image/png;base64,iVBORw0KGgoA")
        self.assertEqual([(call.method, call.path) for call in self.fake.calls], [("GET", path)] * 2)

    def test_captcha_retries_a_transient_read_once_but_respects_rate_limits(self):
        path = "/captchaImage"
        self.fake.overrides[path] = Mock(side_effect=[
            (503, PRIVATE.encode()), envelope({"img": "iVBORw0KGgoA"}), (429, PRIVATE.encode()),
        ])
        with patch.object(library_http, "sleep"):
            self.assertEqual(self.client.captcha(), "data:image/png;base64,iVBORw0KGgoA")
            self.error("UPSTREAM_RATE_LIMIT", self.client.captcha)
        self.assertEqual(self.fake.count(path), 3)

    def test_transient_reads_retry_at_most_once_and_writes_and_login_never_retry(self):
        path = "/reader/queryCart"
        self.fake.overrides[path] = lambda _: (503, PRIVATE.encode())
        with patch.object(library_http, "sleep"):
            self.error("UPSTREAM_SERVER", self.client.cart, TOKEN, "123")
        self.assertEqual(self.fake.count(path), 2)
        for response in ((401, b""), envelope(None, code="401", success=False, message="会话已失效")):
            self.fake.overrides[path] = lambda _: response
            before = self.fake.count(path)
            self.error("AUTH_EXPIRED", self.client.cart, TOKEN, "123")
            self.assertEqual(self.fake.count(path), before + 1)
        delete = "/reader/deleteCart"
        self.fake.overrides[delete] = lambda _: (503, PRIVATE.encode())
        self.error("ACTION_UNCONFIRMED", self.client.remove_cart, TOKEN, [3], uncertain=True)
        self.assertEqual(self.fake.count(delete), 1)
        self.fake.overrides[delete] = lambda _: envelope(None, code=401, success=False, message="登录过期")
        self.error("AUTH_EXPIRED", self.client.remove_cart, TOKEN, [3])
        self.assertEqual(self.fake.count(delete), 2)
        self.assertEqual(self.fake.count("/reader/insertOrQuery"), 0)
        self.fake.overrides["/reader/login"] = lambda _: (503, b"")
        message = self.error("LOGIN_UNCONFIRMED", self.client.login, "MOCK0001", "ENCODED", "Ab12",
                             uncertain=True)
        self.assertIn("稍后", message)
        self.assertNotIn("验证码", message)
        self.assertEqual(self.fake.count("/reader/login"), 1)

    def test_scoped_denials_do_not_revoke_the_reader_or_repeat_a_write(self):
        rejected = envelope(None, code="401", success=False, message=PRIVATE)
        self.fake.overrides["/reader/deleteCart"] = lambda _: rejected
        self.error("UPSTREAM_ACCESS_DENIED", self.client.remove_cart, TOKEN, [601])
        self.assertEqual([call.path for call in self.fake.calls], ["/reader/deleteCart", "/message/queryUnRead"])
        self.assertEqual(self.fake.calls[-1].method, "GET")
        self.assertEqual(self.fake.calls[-1].headers["token"], TOKEN)
        self.fake.overrides["/message/queryUnRead"] = lambda _: (503, b"")
        self.error("UPSTREAM_ACCESS_DENIED", self.client.remove_cart, TOKEN, [601])
        self.fake.overrides["/message/queryUnRead"] = lambda _: rejected
        self.error("AUTH_EXPIRED", self.client.remove_cart, TOKEN, [601])
        self.assertEqual(self.fake.count("/reader/deleteCart"), 3)
        self.fake.calls.clear()
        self.fake.overrides["/reader/queryCart"] = lambda _: envelope(None, code="403", success=False)
        self.error("UPSTREAM_ACCESS_DENIED", self.client.cart, TOKEN, "123")
        self.assertEqual(len(self.fake.calls), 1)

    def test_default_wire_checks_tls_no_redirects_and_bounded_payloads(self):
        default = LibraryClient(now=NOW.timestamp)
        response = Mock(status=302)
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        connection = Mock()
        connection.getresponse.return_value = response
        with patch.object(library_http, "HTTPSConnection", return_value=connection) as https:
            self.error("UPSTREAM_HTTP", default.cart, TOKEN, "123")
        https.assert_called_once()
        self.assertEqual(https.call_args.args, ("s.fslib.com.cn",))
        self.assertTrue(https.call_args.kwargs["context"].check_hostname)
        self.assertEqual(https.call_args.kwargs["context"].verify_mode, ssl.CERT_REQUIRED)
        self.assertLessEqual(https.call_args.kwargs["timeout"], 4)
        self.assertEqual(connection.request.call_args.args[:2], ("GET", "/net_borrow_backend/reader/queryCart"))
        response.read1.assert_not_called()
        response.status = 200
        response.getheader.return_value = str(library_http.MAX_RESPONSE_BYTES + 1)
        with patch.object(library_http, "HTTPSConnection", return_value=connection):
            self.error("UPSTREAM_FORMAT", default.cart, TOKEN, "123")
        response.read1.assert_not_called()
        self.error(
            "PAYLOAD_TOO_LARGE", self.client.insert_order, TOKEN, "123", [{"list": "X" * library_http.MAX_REQUEST_BYTES}],
        )
        self.assertFalse(self.fake.calls)

    def test_business_guard_runs_before_order_and_cart_mutations_but_not_post_reads(self):
        sequence = []
        def transport(request, timeout):
            sequence.append(urlsplit(request.full_url).path)
            return self.fake.transport(request, timeout)
        client = LibraryClient(transport, now=NOW.timestamp)
        view = self.fake.view(client)
        client.before_write = lambda: sequence.append("guard")
        view.read("catalog/search", {"keyword": "测试"})
        reply = client.insert_order(TOKEN, "123", [{"libraryCode": A, "list": [{"bibRecno": "101"}]}])
        self.assertEqual(reply, {"officialReceipt": "FIXTURE_RECEIPT"})
        self.assertIsNone(client.remove_cart(TOKEN, [601]))
        self.assertEqual(sequence[-5:], [
            "/net_borrow_backend/book/queryBiblios", "guard", "/net_borrow_backend/order/insert/123",
            "guard", "/net_borrow_backend/reader/deleteCart",
        ])
        self.assertEqual(self.fake.calls[-1].body, [601])

    def test_catalog_transport_reuses_a_drained_connection_and_retires_a_closed_response(self):
        transport = library_http.LibraryHTTP()
        raw = envelope({"books": []})[1]
        first, second = MagicMock(), MagicMock()
        for connection in (first, second):
            connection.sock = None
            connection.connect.side_effect = lambda connection=connection: setattr(connection, "sock", Mock())

        def response(will_close):
            reply = MagicMock(status=200, will_close=will_close)
            reply.__enter__.return_value = reply
            reply.getheader.side_effect = lambda key, default=None: str(len(raw)) if key == "Content-Length" else default
            reply.read1.side_effect = [raw, b""]
            return reply

        first.getresponse.side_effect = [response(False), response(True)]
        second.getresponse.return_value = response(False)
        with patch.object(library_http, "HTTPSConnection", side_effect=[first, second]) as https:
            for endpoint in ("/book/queryBiblios", "/bookType/queryByParentId", "/library/queryAll"):
                self.assertEqual(transport.request(endpoint, token=TOKEN), {"books": []})
        self.assertEqual(https.call_count, 2)
        first.connect.assert_called_once()
        self.assertEqual(first.request.call_count, 2)
        first.close.assert_called_once()
        second.connect.assert_called_once()


class LibraryCatalogTests(LibraryCase):
    def test_catalog_uses_the_current_token_and_drops_its_cache_on_expiry(self):
        path = "/reader/queryByOpenid"
        self.error("AUTH_EXPIRED", self.client.reader, {**BINDING, "readerId": "321"}, TOKEN)
        view = self.fake.view(self.client)
        self.assertTrue(view.read("catalog/find", {})["items"])
        self.fake.overrides["/book/queryBiblios"] = lambda _: (401, b"")
        self.error("AUTH_EXPIRED", view.read, "catalog/find", {"keyword": "未缓存"})
        self.error("AUTH_EXPIRED", view.read, "catalog/find", {})
        self.assertEqual(self.fake.count(path), 0)

    def test_parallel_cold_catalog_reads_share_the_same_catalog_request(self):
        started, waiting, release = Event(), Event(), Event()

        class ObservedFuture(Future):
            def result(self, timeout=None):
                if not self.done():
                    waiting.set()
                return super().result(timeout)

        def books_reply(call):
            started.set()
            if not release.wait(timeout=5):
                raise AssertionError("Fixture catalog read did not release")
            return envelope(page([BOOK], call.body["pageNum"], call.body["pageSize"]))

        path = "/book/queryBiblios"
        self.fake.overrides[path] = books_reply
        view = self.fake.view(self.client)
        with patch("zhishudali.upstream.client.Future", ObservedFuture), ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(view.read, "catalog/find", {})
            try:
                self.assertTrue(started.wait(timeout=5))
                second = pool.submit(view.read, "catalog/find", {})
                self.assertTrue(waiting.wait(timeout=5))
            finally:
                release.set()
            self.assertEqual(first.result(timeout=5), second.result(timeout=5))
        self.assertEqual(self.fake.count(path), 1)

    def test_book_query_allows_a_slower_response_within_its_deadline(self):
        view = self.fake.view(self.client)

        def slow_catalog(call):
            if call.timeout < 6:
                raise TimeoutError()
            return envelope(page([BOOK], call.body["pageNum"], call.body["pageSize"]))

        self.fake.overrides["/book/queryBiblios"] = slow_catalog
        for route, params in (("catalog/find", {}), ("catalog/search", {"keyword": "样例"})):
            with self.subTest(route=route):
                self.assertEqual(len(view.read(route, params)["items"]), 1)
                self.assertGreaterEqual(self.fake.calls[-1].timeout, 6)
                self.assertLessEqual(self.fake.calls[-1].timeout, 15)

        with self.client._http.budget(3):
            self.error("UPSTREAM_TIMEOUT", view.read, "catalog/find", {"keyword": "更短的期限"})
        self.assertLessEqual(self.fake.calls[-1].timeout, 3)
        view.read("catalog/categories", {})
        self.assertEqual(self.fake.calls[-1].timeout, 4)

    def test_extra_library_read_waits_until_a_slot_is_free(self):
        lock = Lock()
        entered = 0
        both_active = Event()
        release = Event()

        def transport(_request, _timeout):
            nonlocal entered
            with lock:
                entered += 1
                current = entered
            if current == 2:
                both_active.set()
            if current <= 2 and not release.wait(timeout=5):
                raise AssertionError("Active library calls were not released")
            return envelope({"ok": current})

        http = library_http.LibraryHTTP(transport=transport)
        with ThreadPoolExecutor(max_workers=4) as pool:
            pool.submit(http.request, "/book/queryHoldings/1")
            pool.submit(http.request, "/book/queryHoldings/2")
            self.assertTrue(both_active.wait(timeout=5))
            queued = pool.submit(http.request, "/book/queryHoldings/3")
            self.assertFalse(queued.done())
            release.set()
            self.assertEqual(queued.result(timeout=5), {"ok": 3})

    def test_library_queue_rejects_only_after_sixteen_readers_are_waiting(self):
        lock = Lock()
        entered = 0
        both_active = Event()
        release = Event()

        def transport(_request, _timeout):
            nonlocal entered
            with lock:
                entered += 1
                current = entered
            if current == 2:
                both_active.set()
            if current <= 2 and not release.wait(timeout=5):
                raise AssertionError("Active library calls were not released")
            return envelope({"ok": current})

        http = library_http.LibraryHTTP(transport=transport)
        with ThreadPoolExecutor(max_workers=20) as pool:
            running = [pool.submit(http.request, f"/book/queryHoldings/{index}") for index in range(2)]
            self.assertTrue(both_active.wait(timeout=5))
            waiting = [pool.submit(http.request, f"/book/queryHoldings/{index}") for index in range(2, 18)]
            for _ in range(50):
                with http.slots._available:
                    queued = http.slots._waiting
                if queued == 16:
                    break
                Event().wait(0.01)
            self.assertEqual(queued, 16)
            self.error("QUERY_BUSY", http.request, "/book/queryHoldings/overflow")
            release.set()
            for job in (*running, *waiting):
                self.assertIn(job.result(timeout=5)["ok"], range(1, 19))

    def test_public_catalog_cache_is_scoped_by_token_and_returns_detached_dtos(self):
        view = self.fake.view(self.client)
        categories = view.read("catalog/categories", {})["items"]
        self.assertEqual(categories[0]["children"], [{"id": "2", "code": "I2", "name": "中国文学", "children": []}])
        categories[0]["name"] = "篡改"
        self.assertEqual(view.read("catalog/categories", {})["items"][0]["name"], "文学")
        self.assertEqual(self.fake.count("/bookType/queryByParentId"), 1)
        self.fake.view(self.client, jwt(jti="rotated")).read("catalog/categories", {})
        self.assertEqual(self.fake.count("/bookType/queryByParentId"), 2)
        self.assertEqual(view.read("catalog/libraries", {}), {"items": [
            {"code": A, "name": "智能立库", "available": True}, {"code": B, "name": "预借书库", "available": False},
        ]})
        first = view.read("catalog/search", {"keyword": "缓存"})
        self.assertEqual(view.read("catalog/search", {"keyword": " 缓存 "}), first)
        self.assertEqual(self.fake.count("/book/queryBiblios"), 1)

    def test_find_and_search_send_original_wire_shapes_and_do_not_group_paginated_results(self):
        view = self.fake.view(self.client)
        result = view.read("catalog/find", {"classno": "I2", "keyword": " 测试 ", "sort": "hot", "page": 2, "pageSize": 8})
        self.assertEqual(self.fake.calls[-1].query, {"pageNum": ["2"], "pageSize": ["8"]})
        self.assertEqual(self.fake.calls[-1].body, {"classno": "I2", "keyWord": "测试", "type": "hot", "pageNum": 2, "pageSize": 8})
        self.assertEqual(result["items"][0]["sourceQuery"], {"classno": "I2", "keyword": "测试", "sort": "hot", "page": 2, "pageSize": 8})
        for field in ("all", "author", "title", "isbn"):
            result = view.read("catalog/search", {"keyword": " 测试 ", "field": field, "libraryCodes": f"{B},{A}"})
            key = "keyWord" if field == "all" else field
            self.assertEqual(self.fake.calls[-1].body, {key: "测试", "libids": [A, B], "pageNum": 1, "pageSize": 10})
            self.assertEqual([book["recordId"] for book in result["items"]], ["101", "101"])
            self.assertEqual([book["libCode"] for book in result["items"]], [A, B])
            self.assertEqual([book["canLoanCount"] for book in result["items"]], [3, 1])
            self.assertNotIn(PRIVATE, json.dumps(result))
        self.error("INVALID_QUERY", view.read, "catalog/search", {"keyword": "test", "libraryCodes": [A, A]})
        self.error("INVALID_QUERY", view.read, "catalog/search", {"keyword": "test", "libraryCodes": ["UNAPPROVED"]})
        self.error("INVALID_QUERY", view.read, "catalog/find", {"pageSize": True})

    def test_only_recognized_no_results_become_empty_and_pagination_must_match(self):
        view = self.fake.view(self.client)
        path = "/book/queryBiblios"
        self.fake.overrides[path] = lambda _: envelope(None, code=0, success=False, message="很快就会有结果啦(￣▽￣)")
        self.assertEqual(view.read("catalog/search", {"keyword": "测试"})["pagination"], {
            "page": 1, "pageSize": 10, "pages": 0, "total": 0, "hasNextPage": False,
        })
        self.error("UPSTREAM_PAGINATION_CHANGED", view.read, "catalog/search", {"keyword": "测试", "page": 2})
        self.fake.overrides[path] = lambda _: envelope(None, code=0, success=False, message=PRIVATE)
        self.error("UPSTREAM_REJECTED", view.read, "catalog/search", {"keyword": "另一个关键词"})
        self.fake.overrides[path] = lambda _: envelope(page([BOOK], 2, 10))
        self.error("UPSTREAM_FORMAT", view.read, "catalog/search", {"keyword": "另一个关键词"})
        self.fake.overrides[path] = lambda _: envelope(page([{**BOOK, "libraryCode": "OTHER"}], 1, 10))
        self.error("UPSTREAM_FORMAT", view.read, "catalog/search", {"keyword": "另一个关键词"})

    def test_book_reference_authenticates_scope_and_preserves_metadata_with_live_stock(self):
        view = self.fake.view(self.client)
        book = self.book(view)
        self.assertTrue(book["catalogRef"])
        self.assertEqual(book["cover"], "")
        self.fake.books[0]["title"] = "已更新的书名"
        self.fake.stock[A] = 2
        detail_body = {"recordId": "101", "catalogRef": book["catalogRef"], "libraryCodes": [A]}
        reopened = self.fake.view()
        detail = reopened.read("catalog/detail", detail_body)
        self.assertEqual(detail["book"]["title"], BOOK["title"])
        self.assertEqual(detail["book"]["catalogRef"], book["catalogRef"])
        self.assertEqual(detail["book"]["canLoanCount"], 2)
        self.assertEqual(detail["holdings"][0]["volumes"][-1], {"value": TEXT_VOLUME, "label": "卷一（上）"})
        self.assertEqual(detail["description"], "实时简介")
        self.assertEqual(self.fake.count("/book/queryBiblios"), 1)
        for change in ({"recordId": "102"}, {"libraryCodes": [B]}, {"catalogRef": book["catalogRef"] + "x"}):
            self.error("BOOK_REFERENCE_INVALID", reopened.read, "catalog/detail", {**detail_body, **change})
        rotated = self.fake.view(token=jwt(jti="rotated"))
        self.error("BOOK_REFERENCE_INVALID", rotated.read, "catalog/detail", detail_body)
        fallback = {"recordId": "101", "sourceQuery": book["sourceQuery"], "libraryCodes": [A]}
        self.assertEqual(rotated.read("catalog/detail", fallback)["book"]["title"], "已更新的书名")

    def test_scoped_references_survive_token_renewal_but_not_new_bindings(self):
        signing_key = "a" * 64
        original = LibraryView(self.client, TOKEN, READER, reference_key=signing_key)
        book = self.book(original)
        detail = {"recordId": "101", "catalogRef": book["catalogRef"], "libraryCodes": [A]}
        renewed = LibraryView(self.client, jwt(jti="rotated"), READER, reference_key=signing_key)
        self.assertEqual(renewed.read("catalog/detail", detail)["book"]["recordId"], "101")
        different = LibraryView(self.client, TOKEN, READER, reference_key="b" * 64)
        self.error("BOOK_REFERENCE_INVALID", different.read, "catalog/detail", detail)
        self.assertNotEqual(self.book(different)["catalogRef"], book["catalogRef"])

    def test_snapshot_survives_a_book_moving_to_a_later_find_or_search_page(self):
        for kind in ("find", "search"):
            with self.subTest(kind=kind):
                fake = FakeLibrary()
                path = "/book/queryBiblios"
                route = "catalog/" + kind
                original = {**BOOK, "mrcc": "测试编目数据 " * 300}
                fillers = [{**BOOK, "recno": i} for i in range(201, 211)]
                first_page = [original, *fillers[:9]]

                def browse(call):
                    index = call.body["pageNum"]
                    rows = first_page if index == 1 else [original]
                    return envelope(page(rows, index, 10, total=11, pages=2, more=index == 1))

                fake.overrides[path] = browse
                start = fake.view()
                body = {"keyword": "测试", "pageSize": 10}
                book = start.read(route, body)["items"][0]
                first_page = fillers
                fresh = fake.view()
                self.assertNotIn("101", [item["recordId"] for item in fresh.read(route, body)["items"]])
                self.assertEqual(fresh.read(route, {**body, "page": 2})["items"][0]["recordId"], "101")
                fake.stock[A] = 2
                detail = fresh.read("catalog/detail", {"recordId": "101", "libraryCodes": [A], "catalogRef": book["catalogRef"]})
                self.assertEqual(detail["book"]["title"], BOOK["title"])
                self.assertEqual(detail["book"]["canLoanCount"], 2)
                self.assertEqual(fake.count(path), 3)
                result = fresh.write("member/cart/add", {"items": [selection(catalogRef=book["catalogRef"])]})
                self.assertEqual(result["added"], [selection()])
                write = next(call for call in fake.calls if call.path == "/reader/addToCart/123")
                self.assertEqual(write.body["mrcc"], original["mrcc"])
                self.assertEqual(write.body["canLoanCount"], 2)
                self.assertNotIn("phone", write.body)
                self.assertEqual(fake.count(path), 3)

    def test_book_reference_and_cart_batch_limits_are_enforced_before_dispatch(self):
        view = self.fake.view(self.client)
        oversized = "a" * (BOOK_REFERENCE_LIMIT + 1)
        self.error("BOOK_REFERENCE_INVALID", view.read, "catalog/detail", {"recordId": "101", "catalogRef": oversized})
        self.error("BOOK_REFERENCE_INVALID", view.write, "member/cart/add", {"items": [selection(catalogRef=oversized)]})
        self.error("INVALID_QUERY", view.write, "member/cart/add", {"items": [selection(record=str(i)) for i in range(41)]})
        self.fake.books[0]["mrcc"] = "x" * (33 * 1024)
        self.error("UPSTREAM_FORMAT", view.read, "catalog/find", {})
        self.assertEqual(self.fake.count("/book/queryHoldings/101"), 0)
        self.assertEqual(self.fake.count("/reader/addToCart/123"), 0)

    def test_reference_rejects_mismatched_snapshot_and_libraries_outside_search_scope(self):
        view = self.fake.view(self.client)
        restricted = view.read("catalog/search", {"keyword": "测试", "libraryCodes": [A]})["items"][0]
        self.error(
            "BOOK_REFERENCE_INVALID", view.write, "member/cart/add", {"items": [selection(B, catalogRef=restricted["catalogRef"])]},
        )
        consistent = {"kind": "search", "recordId": "101", "libraryCode": A, "scope": [A], "book": BOOK}
        for invalid_snapshot in ({"book": {**BOOK, "recno": 102}}, {"scope": [A, "OTHER"]}):
            reference = make_reference(TOKEN, BOOK_PURPOSE, "456", {**consistent, **invalid_snapshot})
            self.error("BOOK_REFERENCE_INVALID", view.read, "catalog/detail", {"recordId": "101", "catalogRef": reference})
        self.assertEqual(self.fake.count("/book/queryHoldings/101"), 0)
        self.assertEqual(self.fake.count("/reader/addToCart/123"), 0)

    def test_search_and_favorite_detail_use_live_holdings_and_safe_description_fallback(self):
        view = self.fake.view(self.client)
        search = view.read("catalog/search", {"keyword": "测试"})["items"][0]
        self.fake.favorites = [{**BOOK, "libraryCode": None}]
        favorite = view.read("member/favorites", {})["items"][0]
        self.fake.stock[A] = 0
        result = view.read("catalog/detail", {"recordId": "101", "catalogRef": search["catalogRef"], "libraryCodes": [A, B]})
        self.assertEqual([item["available"] for item in result["holdings"]], [0, 1])
        self.assertEqual(result["book"]["libCode"], B)
        self.fake.stock.clear()
        self.fake.overrides["/book/queryBookContents/101"] = lambda _: (200, b"not json")
        result = view.read("catalog/detail", {"recordId": "101", "catalogRef": favorite["catalogRef"]})
        self.assertEqual(result["holdings"], [])
        self.assertEqual(result["book"]["libCode"], "")
        self.assertEqual(result["book"]["title"], BOOK["title"])
        self.assertEqual(result["description"], "")
        self.assertEqual(len(result["warnings"]), 1)
        self.fake.overrides["/book/queryBookContents/101"] = lambda _: (401, b"")
        self.error("AUTH_EXPIRED", view.read, "catalog/detail", {"recordId": "101", "catalogRef": favorite["catalogRef"]})
        self.fake.favorites.clear()
        self.error("FAVORITE_NOT_FOUND", view.read, "catalog/detail", {"recordId": "101", "catalogRef": favorite["catalogRef"]})
        self.error("FAVORITE_NOT_FOUND", view.write, "member/cart/add", {"items": [selection(catalogRef=favorite["catalogRef"])]})
        self.assertEqual(self.fake.count("/reader/addToCart/123"), 0)

    def test_cover_requires_exact_allowlisted_https_host_and_safe_authority(self):
        view = self.fake.view(self.fake.client(cover_hosts={"covers.example"}))
        self.assertEqual(self.book(view)["cover"], BOOK["imageurl"])
        for index, url in enumerate((
            "http://covers.example/101.jpg", "https://covers.example.evil.invalid/101.jpg",
            "https://plain@covers.example/101.jpg", "https://covers.example:444/101.jpg",
            "https://covers.example/101.jpg#fragment", "https://covers.example\\@other.invalid/101.jpg",
            "javascript:alert(1)",
        )):
            with self.subTest(url=url):
                self.fake.books[0]["imageurl"] = url
                self.assertEqual(self.book(view, keyword=f"封面样例 {index}")["cover"], "")


    def test_numeric_copy_id_without_a_colon_is_a_valid_holding_and_cart_volume(self):
        from zhishudali.checkout import _check_input
        from zhishudali.upstream.catalog import map_holdings
        from zhishudali.upstream.members import map_cart_entry
        from zhishudali.upstream.values import valid_volume

        copy_id = "00001995"
        holdings = map_holdings([{
            "libraryCode": B, "libraryName": "佛山市图书馆主馆网借库", "bibrecno": 1045160,
            "canLoanCount": 1, "list": [copy_id + "|第1册"],
        }])
        self.assertEqual(holdings, [{
            "libraryCode": B, "name": "佛山市图书馆主馆网借库", "available": 1,
            "volumes": [{"value": copy_id, "label": "第1册"}],
        }])
        self.assertEqual(map_cart_entry({**BOOK, "volinfo": copy_id})["volumeLabel"], copy_id)
        self.assertEqual(map_cart_entry({**BOOK, "volinfo": "1:1"})["volumeLabel"], "全册")
        self.assertEqual(map_cart_entry({**BOOK, "volinfo": TEXT_VOLUME})["volumeLabel"], "卷一/上")
        _check_input({
            "items": [{"recordId": "101", "libraryCode": B, "volume": copy_id}],
            "addressId": "1", "coupons": [{"libraryCode": B, "couponId": "1"}],
        })
        for rejected in ("2:1:3", "12", " 00001995", "00001995|第1册", ""):
            self.assertFalse(valid_volume(rejected))
            with self.assertRaises(LibraryError):
                _check_input({
                    "items": [{"recordId": "101", "libraryCode": B, "volume": rejected}],
                    "addressId": "1", "coupons": [{"libraryCode": B, "couponId": "1"}],
                })


class LibraryMemberTests(LibraryCase):
    def test_raw_checkout_helpers_check_ownership_and_preserve_wire_fields(self):
        self.fake.cart = [{**BOOK, "volinfo": TEXT_VOLUME, "deleteId": 601, "author": None}]
        raw = self.client.cart(TOKEN, "123")
        rows = cart_entries(raw, "123")
        self.assertEqual(rows[0]["recno"], 101)
        self.assertEqual(rows[0]["volinfo"], TEXT_VOLUME)
        self.assertEqual(rows[0]["deleteId"], 601)
        self.assertIsNone(rows[0]["author"])
        self.assertEqual(map_cart(raw, "123")[0]["volumeLabel"], "卷一/上")
        self.assertTrue(all("readerId" not in entry["book"] and "deleteId" not in entry["book"] for entry in map_cart(raw, 123)))
        for invalid_raw in ({"list": raw}, [{**raw[0], "readerId": 999}], [{"libraryCode": A, "list": []}]):
            self.error("UPSTREAM_FORMAT", cart_entries, invalid_raw, "123")
        address = map_addresses(self.client.addresses(TOKEN, "456"), 456)[0]
        self.assertEqual(address["detail"], ADDRESS["address"])
        self.assertNotIn("memo", address)
        self.error("UPSTREAM_FORMAT", map_addresses, [ADDRESS], "999")
        raw_coupons = self.client.coupons_mine(TOKEN, "456")
        self.assertEqual(raw_coupons[0]["paymentamount"], "0")
        mapped = map_coupons([], raw_coupons, "456", now=NOW)
        self.assertEqual(mapped["mine"][0]["status"], "usable")
        self.assertEqual(mapped["counts"], {"available": 0, "mine": 1})
        self.error("UPSTREAM_FORMAT", map_coupons, [], raw_coupons, "999")

    def test_member_reads_deduplicate_without_leaking_raw_values(self):
        self.fake.cart = [{**BOOK, "volinfo": "1:1", "deleteId": 601}] * 2
        self.fake.favorites = [{**BOOK, "deleteId": 501}, {**BOOK, "libraryCode": None, "deleteId": 502}]
        view = self.fake.view(self.client)
        favorites = view.read("member/favorites", {})["items"]
        self.assertEqual([row["recordId"] for row in favorites], ["101"])
        self.assertNotIn("libCode", favorites[0])
        self.assertNotIn("deleteId", favorites[0])
        cart = view.read("member/cart", {})["items"]
        self.assertEqual(cart[0]["book"]["libCode"], A)
        self.assertEqual(cart[0]["volumeLabel"], "全册")
        self.assertNotIn(PRIVATE, json.dumps(cart))
        self.assertEqual(view.read("member/state", {}), {"favorites": ["101"], "cart": [selection(volume="1:1")]})
        coupons = view.read("member/coupons", {})
        self.assertEqual(coupons["counts"], {"available": 1, "mine": 1})
        self.assertTrue(coupons["claimEnabled"])
        self.assertEqual(coupons["available"][0]["status"], "eligible")
        self.assertNotIn("paymentamount", json.dumps(coupons))
        self.assertEqual(view.read("member/addresses", {})["items"][0]["id"], "905")

    def test_coupon_claim_sends_a_single_post_with_the_session_and_json_null(self):
        requests = []
        status_checks = []

        def transport(request, _timeout):
            requests.append(request)
            if len(requests) > 1:
                raise TimeoutError()
            return envelope(None)

        client = LibraryClient(transport, now=NOW.timestamp)
        client.before_write = lambda: status_checks.append(len(requests))
        self.assertIsNone(client.claim_coupon(TOKEN, "88"))
        self.error("INVALID_QUERY", client.claim_coupon, TOKEN, "88&couponrecno=99")
        self.error("ACTION_UNCONFIRMED", client.claim_coupon, TOKEN, "88", uncertain=True)
        self.assertEqual(status_checks, [0, 1])
        self.assertEqual(len(requests), 2)
        for request in requests:
            self.assertEqual(request.full_url, "https://s.fslib.com.cn/net_borrow_backend/reader/addToMyCoupons?couponrecno=88")
            self.assertEqual(request.get_method(), "POST")
            self.assertEqual(request.data, b"null")
            self.assertEqual(request.get_header("Token"), TOKEN)

    def test_cart_add_requires_normal_reader_status_from_the_login_session(self):
        for status in ("restricted", None):
            reader = self.client.reader({**BINDING, "readerStatus": status}, TOKEN)
            view = LibraryView(self.client, TOKEN, reader)
            item = selection(catalogRef=self.book(view)["catalogRef"])
            self.error("READER_RESTRICTED", view.write, "member/cart/add", {"items": [item]})
        self.assertEqual(self.fake.count("/reader/addToCart/123"), 0)
        self.assertEqual(self.fake.count("/reader/getUserInfo"), 0)

    def test_favorite_writes_use_current_canonical_book_and_owned_delete_id(self):
        view = self.fake.view(self.client)
        book = self.book(view)
        self.fake.books[0]["title"] = "最新书名"
        args = {"recordId": "101", "libraryCode": A, "catalogRef": book["catalogRef"]}
        self.error("INVALID_QUERY", view.write, "member/favorites/add", {**args, "title": "伪造书名"})
        self.fake.stock.pop(A)
        self.assertTrue(view.write("member/favorites/add", args)["ok"])
        add = next(call for call in self.fake.calls if call.path == "/reader/addToCollect")
        self.assertEqual(add.body["title"], BOOK["title"])
        self.assertEqual(add.body["canLoanCount"], BOOK["canLoanCount"])
        self.assertNotIn("phone", add.body)
        self.assertTrue(view.write("member/favorites/add", args)["alreadyPresent"])
        self.assertEqual(self.fake.count("/reader/addToCollect"), 1)
        self.error("INVALID_QUERY", view.write, "member/favorites/remove", {"recordId": "101", "deleteId": 700})
        removed = view.write("member/favorites/remove", {"recordId": "101"})
        self.assertFalse(removed["alreadyAbsent"])
        rechecked = view.write("member/favorites/remove", {"recordId": "101"})
        self.assertTrue(rechecked["alreadyAbsent"])
        deletion = [call for call in self.fake.calls if "deleteCollect" in call.path]
        self.assertEqual([(call.path, call.method, call.body) for call in deletion], [("/reader/deleteCollect/501", "DELETE", {})])

    def test_cart_validates_every_pending_volume_and_reports_cross_library_conflicts(self):
        view = self.fake.view(self.client)
        ref = view.read("catalog/search", {"keyword": "测试"})["items"][0]["catalogRef"]
        a = selection(catalogRef=ref)
        b = selection(B, catalogRef=ref)
        self.error("CART_SELECTION_CONFLICT", view.write, "member/cart/add", {"items": [a, b]})
        self.error("INVALID_QUERY", view.write, "member/cart/add", {"items": [a, a]})
        self.error("INVALID_VOLUME", view.write, "member/cart/add", {"items": [a, selection(B, "2:9", catalogRef=ref)]})
        self.assertEqual(self.fake.count("/reader/addToCart/123"), 0)
        self.fake.cart = [{**BOOK, "volinfo": a["volume"], "deleteId": 601}]
        result = view.write("member/cart/add", {"items": [b, selection(B, TEXT_VOLUME, catalogRef=ref)]})
        self.assertEqual(result["conflicts"], [{"action": selection(B), "existing": selection(A)}])
        self.assertEqual(result["added"], [selection(B, TEXT_VOLUME)])
        added = next(call for call in self.fake.calls if call.path == "/reader/addToCart/123")
        self.assertEqual(added.body["volinfo"], TEXT_VOLUME)
        self.assertEqual(added.body["libraryCode"], B)
        self.assertNotIn("deleteId", added.body)
        row, = [entry for entry in view.read("member/cart", {})["items"] if entry["volume"] == TEXT_VOLUME]
        result = view.write("member/cart/remove", selection(B, TEXT_VOLUME, rowRef=row["rowRef"]))
        self.assertEqual(result["state"]["cart"], [selection(A)])
        self.assertEqual(next(call.body for call in self.fake.calls if call.path == "/reader/deleteCart"), [602])

    def test_cart_batch_callback_runs_per_write_and_uncertainty_stops_the_batch(self):
        view = self.fake.view(self.client)
        ref = self.book(view)["catalogRef"]
        order = []
        self.client.before_write = lambda: order.append("guard")
        def write(call):
            order.append(call.body["volinfo"])
            if call.body["volinfo"] == "2:2":
                raise TimeoutError(PRIVATE)
            self.fake.add_cart(call)
            return envelope(None)
        self.fake.overrides["/reader/addToCart/123"] = write
        result = view.write("member/cart/add", {"items": [
            selection(volume=volume, catalogRef=ref) for volume in ("2:1", "2:2", TEXT_VOLUME)
        ]})
        self.assertEqual(order, ["guard", "2:1", "guard", "2:2"])
        self.assertEqual(result["state"]["cart"], [selection()])
        self.assertEqual(result["added"], [selection()])
        self.assertEqual(result["notSubmitted"], [selection(volume=TEXT_VOLUME)])
        self.assertEqual(result["failed"]["code"], "ACTION_UNCONFIRMED")
        self.assertTrue(result["failed"]["uncertain"])
        self.assertNotIn(PRIVATE, json.dumps(result))

    def test_cart_guard_denial_and_success_without_readback_never_dispatch_next_item(self):
        view = self.fake.view(self.client)
        ref = self.book(view)["catalogRef"]
        actions = [selection(volume=volume, catalogRef=ref) for volume in ("2:1", "2:2")]
        self.client.before_write = Mock(side_effect=LibraryError("OPERATION_STOPPED", "时限已到"))
        result = view.write("member/cart/add", {"items": actions})
        self.assertEqual(result["failed"]["code"], "CART_NOT_SUBMITTED")
        self.assertEqual(len(result["notSubmitted"]), 2)
        self.assertEqual(self.fake.count("/reader/addToCart/123"), 0)
        self.client.before_write = None
        self.fake.overrides["/reader/addToCart/123"] = lambda _: envelope(None)
        result = view.write("member/cart/add", {"items": actions})
        self.assertEqual(result["failed"]["code"], "ACTION_UNCONFIRMED")
        self.assertEqual(self.fake.count("/reader/addToCart/123"), 1)

    def test_cart_later_bridge_or_guard_denial_preserves_first_confirmed_add(self):
        for denial in (BridgeError("BINDING_CHANGED", PRIVATE), LibraryError("REQUEST_TIMEOUT", PRIVATE), False):
            with self.subTest(denial=type(denial).__name__):
                fake = FakeLibrary()
                client = fake.client()
                view = fake.view(client)
                ref = self.book(view)["catalogRef"]
                actions = [selection(volume=volume) for volume in ("2:1", "2:2", TEXT_VOLUME)]
                client.before_write = Mock(side_effect=[None, denial])

                result = view.write("member/cart/add", {"items": [{**action, "catalogRef": ref} for action in actions]})

                self.assertEqual(result["state"]["cart"], actions[:1])
                self.assertEqual(result["added"], actions[:1])
                self.assertEqual(result["notSubmitted"], actions[1:])
                self.assertEqual(result["failed"]["action"], actions[1])
                self.assertEqual(result["failed"]["code"], "CART_NOT_SUBMITTED")
                self.assertFalse(result["failed"]["uncertain"])
                self.assertEqual(fake.count("/reader/addToCart/123"), 1)
                self.assertEqual(client.before_write.call_count, 2)
                self.assertNotIn(PRIVATE, json.dumps(result))

    def test_cart_duplicate_is_read_back_without_write_replay(self):
        view = self.fake.view(self.client)
        ref = self.book(view)["catalogRef"]
        def write(call):
            self.fake.add_cart(call)
            return envelope(None, code=0, success=False, message="书车中已存在 " + PRIVATE)
        self.fake.overrides["/reader/addToCart/123"] = write
        result = view.write("member/cart/add", {"items": [selection(catalogRef=ref)]})
        self.assertEqual(result["alreadyPresent"], [selection()])
        self.assertEqual(result["added"], [])
        self.assertNotIn("failed", result)
        self.assertEqual(self.fake.count("/reader/addToCart/123"), 1)

    def test_lost_cart_response_can_confirm_but_auth_expiry_is_never_replayed(self):
        view = self.fake.view(self.client)
        ref = self.book(view)["catalogRef"]
        actions = [selection(volume=volume, catalogRef=ref) for volume in ("2:1", "2:2")]

        def accepted(call):
            self.fake.add_cart(call)
            raise TimeoutError(PRIVATE)

        path = "/reader/addToCart/123"
        self.fake.overrides[path] = accepted
        result = view.write("member/cart/add", {"items": actions})
        self.assertEqual(result["added"], [selection()])
        self.assertEqual(result["failed"]["code"], "CART_NOT_SUBMITTED")
        self.assertEqual(self.fake.count(path), 1)
        self.fake.overrides[path] = lambda _: envelope(None, code="401", success=False, message="登录过期")
        result = view.write("member/cart/add", {"items": actions[1:]})
        self.assertEqual(result["failed"]["code"], "AUTH_EXPIRED")
        self.assertFalse(result["failed"]["uncertain"])
        self.assertEqual(self.fake.count(path), 2)
        self.assertEqual(self.fake.count("/reader/insertOrQuery"), 0)

    def test_cart_removal_rejects_delete_id_shared_by_another_selection(self):
        view = self.fake.view(self.client)
        self.fake.cart = [
            {**BOOK, "volinfo": "2:1", "deleteId": 602},
            {**BOOK, "volinfo": "2:2", "deleteId": 602},
        ]
        self.error("UPSTREAM_FORMAT", view.write, "member/cart/remove", selection())
        self.assertEqual(self.fake.count("/reader/deleteCart"), 0)

    def test_address_mutations_preserve_owned_region_town_and_memo_and_confirm(self):
        view = self.fake.view(self.client)
        self.fake.addresses[0].update(province="测试省", city="测试市", area="测试区")
        address = view.read("member/addresses", {})["items"][0]
        new = {key: value for key, value in address.items() if key not in ("id", "town")}
        new["detail"] = "新样例路第一号"
        self.error("INVALID_ADDRESS", view.write, "member/addresses/save", {"input": new})
        edited = view.write("member/addresses/save", {"id": "905", "input": new})
        self.assertEqual(edited["items"][0]["province"], "测试省")
        self.assertEqual(edited["items"][0]["town"], ADDRESS["town"])
        self.assertNotIn("memo", edited["items"][0])
        write = next(call for call in self.fake.calls if call.path == "/readeraddress/update")
        self.assertEqual(write.body["recno"], 905)
        self.assertEqual(write.body["rdrrecno"], 456)
        self.assertEqual(write.body["memo"], PRIVATE)
        created = view.write("member/addresses/save", {"input": {**new, "province": "广东省", "city": "佛山市", "area": "禅城区"}})
        self.assertEqual([row["id"] for row in created["items"]], ["905", "907"])
        inserted = next(call for call in self.fake.calls if call.path == "/readeraddress/insert")
        self.assertNotIn("recno", inserted.body)
        self.assertEqual(inserted.body["rdrrecno"], "456")
        self.assertEqual(inserted.body["type"], "0")
        self.error("ADDRESS_NOT_FOUND", view.write, "member/addresses/default", {"id": "999"})
        self.assertTrue(view.write("member/addresses/default", {"id": "907"})["items"][1]["isDefault"])
        self.assertEqual(len(view.write("member/addresses/remove", {"id": "905"})["items"]), 1)
        self.assertEqual(next(call.query for call in self.fake.calls if call.path == "/readeraddress/delete"), {"recno": ["905"]})

    def test_address_removal_with_no_readback_change_is_uncertain(self):
        view = self.fake.view(self.client)
        self.client.before_write = Mock()
        path = "/readeraddress/delete"
        self.fake.overrides[path] = lambda _: envelope(None)
        self.error("ACTION_UNCONFIRMED", view.write, "member/addresses/remove", {"id": "905"}, uncertain=True)
        self.assertEqual(self.fake.count(path), 1)
        self.client.before_write.assert_called_once_with()


class LibraryOrderTests(LibraryCase):
    def test_history_preserves_catalog_record_ids_and_rejects_invalid_ids(self):
        view = self.fake.view(self.client)
        order = self.fake.order({"type": "1", "status": "9"})
        detail = order["list"][0]
        record_ids = ["000101", "101", "001234567890"]
        order["list"] = [
            {**detail, "orderdetailsrecno": number, "bibrecno": record_id}
            for number, record_id in enumerate(record_ids, start=79)
        ]
        self.fake.overrides["/order/queryOrders"] = lambda _: envelope(page([order], 1, 10))
        books = view.read("orders/history", {})["items"][0]["books"]
        self.assertEqual([book["recordId"] for book in books], record_ids)
        for invalid in ("1234567890123", "１２３", ""):
            with self.subTest(invalid=invalid):
                order["list"][0]["bibrecno"] = invalid
                self.error("UPSTREAM_FORMAT", view.read, "orders/history", {})

    def test_order_history_authorizes_jd_code_zero_trace_and_checks_each_event(self):
        view = self.fake.view(self.client)
        order = view.read("orders/history", {"type": "2", "status": "9"})["items"][0]
        call = self.fake.calls[-1]
        self.assertEqual(call.query, {"orderBy": ["createtime desc"], "pageSize": ["10"], "pageNum": ["1"]})
        self.assertEqual(call.body, {"status": "9", "rdrrecno": "456", "type": "2", "pageNum": 1})
        self.assertEqual((order["id"], order["waybill"], order["amount"]), ("77", WAYBILL, 0))
        self.assertEqual([row["recordId"] for row in order["books"]], ["101", "101"])
        self.assertNotIn(PRIVATE, json.dumps(order))
        body = {"orderId": "77", "waybill": WAYBILL, "reference": order["logisticsReference"]}
        result = view.read("orders/logistics", body)
        self.assertEqual(self.fake.calls[-1].body, {"waybillCode": WAYBILL, "orderOrigin": "1"})
        self.assertEqual([event["title"] for event in result["events"]], ["送达", "运输"])
        self.assertNotIn(PRIVATE, json.dumps(result))
        for change in ({"orderId": "999"}, {"waybill": "OTHER"}, {"reference": order["logisticsReference"] + "0"}):
            self.error("ORDER_LOGISTICS_REFERENCE_INVALID", view.read, "orders/logistics", {**body, **change})
        self.error("INVALID_QUERY", view.read, "orders/logistics", {"orderId": "77", "waybill": WAYBILL})
        self.error("ORDER_LOGISTICS_REFERENCE_INVALID", self.fake.view(token=jwt(jti="new")).read, "orders/logistics", body)
        self.assertEqual(self.fake.count("/jd/queryTrace"), 1)
        self.fake.logistics_response_code = 1
        self.error("UPSTREAM_REJECTED", view.read, "orders/logistics", body)
        for change in ({"waybillCode": "OTHER"}, {"operationTime": "2030-02-30 20:20:20"}):
            self.fake.overrides["/jd/queryTrace"] = lambda _: envelope({"traceDetails": [{**self.fake.trace()["traceDetails"][0], **change}]}, code=0)
            self.error("UPSTREAM_FORMAT", view.read, "orders/logistics", body)

    def test_history_rejects_wrong_reader_or_unlinked_order_detail(self):
        view = self.fake.view(self.client)
        history = "/order/queryOrders"
        self.fake.overrides[history] = lambda call: envelope(page([{**self.fake.order(call.body), "rdrrecno": 999}], 1, 10))
        self.error("UPSTREAM_FORMAT", view.read, "orders/history", {})
        def unlinked(call):
            order = self.fake.order(call.body)
            order["list"][0]["orderrecno"] = 999
            return envelope(page([order], 1, 10))
        self.fake.overrides[history] = unlinked
        self.error("UPSTREAM_FORMAT", view.read, "orders/history", {})
        self.assertEqual(self.fake.count("/jd/queryTrace"), 0)
