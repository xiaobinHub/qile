from collections import Counter
from datetime import datetime, timezone
from hmac import compare_digest

from .catalog import (
    SEARCH_LIBRARIES, biblio_snapshot, book_identity, canonical_biblio, fields, find_query, input_id,
    library_codes, map_book, map_categories, map_holdings, map_libraries, paginated_rows,
    row_for_holding, search_query,
)
from .client import _same_reader
from .errors import LibraryError, expired, invalid, malformed, unconfirmed
from .loans import MAX_RENEW_BATCH, MAX_RETURN_BATCH, RENEW_LOANS, loan_rows, renew_targets
from .members import (
    added_cart_id, address_payload, address_records, cart_entries, cart_key, cart_memberships, cart_records, cart_selection,
    check_list_owner,
    favorite_entries, favorite_records, map_cart_entry, map_coupons, map_favorite,
    membership_id, normalize_address, original_rows_absent, public_addresses,
)
from .orders import history_query, map_history, map_logistics
from .references import (
    BOOK_PURPOSE, BOOK_REFERENCE_LIMIT, cart_row_reference, make_reference, valid_cart_row_reference, verify_reference,
)
from .values import LIBRARY_CODE, MAX_CART_BATCH, ORDER_ID, READER_ID, RECORD_ID, WAYBILL, display, identifier, valid_volume


def _invalid_book_reference():
    return LibraryError("BOOK_REFERENCE_INVALID", "书目信息校验失败，请重新查询后再操作。")


def _expired_book():
    return LibraryError("BOOK_RECORD_EXPIRED", "所选书目已不在本次查询结果中，请重新查询。")


def _selection(body, *, cart, add):
    required = ("recordId", "libraryCode", "volume") if cart else ("recordId", "libraryCode")
    fields(body, (*required, "catalogRef", "sourceQuery") if add else required, required)
    if "catalogRef" in body and (
        not isinstance(body["catalogRef"], str) or len(body["catalogRef"]) > BOOK_REFERENCE_LIMIT
    ):
        raise _invalid_book_reference()
    action = {
        "recordId": input_id(body["recordId"], RECORD_ID),
        "libraryCode": input_id(body["libraryCode"], LIBRARY_CODE),
    }
    if cart:
        if not valid_volume(body["volume"]):
            raise invalid("册次格式不正确，请重新选择。")
        action["volume"] = body["volume"]
    return action


def member_targets(path, body):
    """Validate the request and retain only the identifiers used for admission and readback."""
    if path == "member/cart/add":
        fields(body, ("items",), ("items",))
        items = body["items"]
        if not isinstance(items, list) or not 1 <= len(items) <= MAX_CART_BATCH:
            raise invalid(f"每次请选择 1 至 {MAX_CART_BATCH} 册图书。")
        actions = [_selection(item, cart=True, add=True) for item in items]
        exact = {(item["recordId"], item["libraryCode"], item["volume"]) for item in actions}
        if len(exact) != len(actions):
            raise invalid("所选册次重复，请调整后重试。")
        if len({(record_id, volume) for record_id, _, volume in exact}) != len(actions):
            raise LibraryError("CART_SELECTION_CONFLICT", "同一册只能选择一个书库。")
        return actions
    if path == "member/cart/remove":
        if isinstance(body, dict) and "rowRef" in body:
            selection = dict(body)
            reference = selection.pop("rowRef")
            if not valid_cart_row_reference(reference):
                raise invalid("借书车行标识无效，请刷新借书车后重试。")
            return [{**_selection(selection, cart=True, add=False), "rowRef": reference}]
        return [_selection(body, cart=True, add=False)]
    if path == "member/favorites/add":
        return [{"recordId": _selection(body, cart=False, add=True)["recordId"]}]
    if path == "member/favorites/remove":
        fields(body, ("recordId",), ("recordId",))
        return [{"recordId": input_id(body["recordId"], RECORD_ID)}]
    if path == "member/coupons/claim":
        fields(body, ("id",), ("id",))
        return [{"id": input_id(body["id"], READER_ID)}]
    if path == RENEW_LOANS:
        return renew_targets(body)
    if path.startswith("member/addresses/"):
        if path == "member/addresses/save":
            fields(body, ("id", "input"), ("input",))
        else:
            fields(body, ("id",), ("id",))
        target = {"id": input_id(body["id"], READER_ID)} if "id" in body else {}
        if (path == "member/addresses/default" or
                isinstance(body.get("input"), dict) and body["input"].get("isDefault") is True):
            target["setsDefault"] = True
        return [target]
    raise LibraryError("NOT_FOUND", "请求的接口不存在。")


def _state(favorites, cart):
    return {
        "favorites": [str(row["recno"]) for row in favorite_records(favorites)],
        "cart": [cart_selection(row) for row in cart_records(cart)],
    }


def _same_volume(item, action):
    return item["recordId"] == action["recordId"] and item["volume"] == action["volume"]


def _other_cart_library(state, action):
    return next((item for item in state["cart"] if _same_volume(item, action) and item["libraryCode"] != action["libraryCode"]), None)


def address_values(row):
    return {key: value for key, value in row.items() if key not in ("id", "memo")}


def verified_address_id(rows, target_id, sets_default, *, matches, is_new):
    if sets_default and sum(row["isDefault"] for row in rows) != 1:
        return None
    ids = [row["id"] for row in rows if matches(row) and
           (row["id"] == target_id if target_id is not None else is_new(row["id"]))]
    return ids[0] if len(ids) == 1 else None


def _delete_ids(rows, matches):
    ids = {}
    for row in rows:
        if matches(row):
            id_ = identifier(row.get("deleteId"), READER_ID)
            if id_ is None:
                raise malformed("图书馆返回的删除标识格式异常。")
            ids[int(id_)] = None
    if len(ids) > MAX_CART_BATCH or any(
        not matches(row) and (id_ := identifier(row.get("deleteId"), READER_ID)) and int(id_) in ids
        for row in rows
    ):
        raise malformed("图书馆返回的删除标识与所选记录不一致。")
    return list(ids)


def _complete_rows(raw):
    if isinstance(raw, list):
        return raw
    if isinstance(raw, dict) and isinstance(raw.get("list"), list):
        rows = raw["list"]
        if (not raw.get("hasNextPage") and not raw.get("hasPreviousPage")
                and str(raw.get("pageNum", 1)) == "1" and str(raw.get("pages", 1)) in ("0", "1")
                and str(raw.get("total", len(rows))) == str(len(rows))):
            return rows
    raise malformed("图书馆记录不完整，请稍后核对。")


class LibraryView:
    """Request-scoped adapter for the reader associated with this session."""

    def __init__(self, client, token, reader, *, reference_key=None):
        identity = client._session(token)
        if not _same_reader(reader, identity) or (identity.openid and identity.openid != reader.get("openId")):
            raise expired()
        self.client = client
        self.token = token
        self.reference_key = reference_key or token
        self.readerId = identity.reader_id
        self.readerNo = identity.reader_no
        self.cardNo = identity.card_no
        self._openid = reader.get("openId")
        self._reader_type = reader.get("readerType")

    def read(self, path, body):
        self.client._session(self.token)
        list_reads = {
            "catalog/categories": self._categories,
            "catalog/libraries": self._libraries,
            "member/favorites": self._favorites,
            "member/cart": self._cart,
            "member/loans": self._loans,
            "member/state": self._state,
            "member/coupons": self._coupons,
            "member/addresses": self._addresses,
        }
        body = {} if body is None else body
        if path in list_reads:
            fields(body, ())
            return list_reads[path]()
        if path in ("catalog/find", "catalog/search"):
            search = path == "catalog/search"
            query = search_query(body) if search else find_query(body)
            kind = "search" if search else "find"

            def load():
                rows, pagination = self._biblio_page(kind, query)
                return {"items": [self._book(row, kind, query) for row in rows], "pagination": pagination}

            return self.client._public_catalog(self.token, (kind, self.reference_key, tuple(sorted(query.items()))), 30, load)
        if path == "catalog/detail":
            return self._detail(body)
        if path == "orders/history":
            return self._history(body)
        if path == "orders/logistics":
            return self._logistics(body)
        raise LibraryError("NOT_FOUND", "请求的接口不存在。")

    def write(self, path, body, *, track=None):
        self.client._session(self.token)
        targets = track.targets if track else member_targets(path, body)
        with self.client._http.budget(30):
            if path == "member/favorites/add":
                return self._add_favorite(body, track)
            if path == "member/cart/add":
                return self._add_cart(body["items"], targets, track)
            if path in ("member/favorites/remove", "member/cart/remove"):
                return self._remove_book(targets[0], cart=path == "member/cart/remove", track=track)
            if path in ("member/addresses/save", "member/addresses/default", "member/addresses/remove"):
                return self._change_address(path.rsplit("/", 1)[1], body, track)
            if path == "member/coupons/claim":
                return self._claim_coupon(targets[0]["id"], track)
        raise LibraryError("NOT_FOUND", "请求的接口不存在。")

    def _categories(self):
        items = self.client._public_catalog(
            self.token, "categories", 3600, lambda: map_categories(self.client.categories(self.token)),
        )
        return {"items": items}

    def _libraries(self):
        items = self.client._public_catalog(
            self.token, "libraries", 60, lambda: map_libraries(self.client.libraries(self.token)),
        )
        return {"items": items}

    def _biblio_page(self, kind, query):
        search = kind == "search"
        rows, pagination = paginated_rows(self.client.biblios(self.token, query, search=search), query)
        scope = query["libraryCodes"].split(",") if search else None
        for row in rows:
            _, library = book_identity(row)
            if scope is not None and library not in scope:
                raise malformed("图书馆返回的搜索书库与请求不一致。")
        return rows, pagination

    def _book_ref(self, row, kind, query=None):
        record_id, library = (str(row["recno"]), "") if kind == "favorite" else book_identity(row)
        value = {"recordId": record_id, "kind": kind, "libraryCode": library}
        if kind in ("find", "search"):
            value["book"] = biblio_snapshot(row, self.client.cover_hosts)
        if kind == "search":
            value["scope"] = query["libraryCodes"].split(",")
        return make_reference(self.reference_key, BOOK_PURPOSE, self.readerNo, value)

    def _book(self, row, kind, query=None, *, no_holding=False, catalog_ref=None):
        book = map_book(row, self.client.cover_hosts, favorite=no_holding)
        book["catalogRef"] = catalog_ref or self._book_ref(row, kind, query)
        if kind == "find" and query is not None:
            book["sourceQuery"] = dict(query)
        return book

    def _source(self, record_id, body, requested, *, favorites=None, legacy_detail=False):
        source_query = find_query(body["sourceQuery"]) if "sourceQuery" in body else None
        reference = None
        allowed = None
        if "catalogRef" in body:
            reference = verify_reference(
                self.reference_key, BOOK_PURPOSE, self.readerNo, body["catalogRef"], _invalid_book_reference(),
            )
            kind, library = reference.get("kind"), reference.get("libraryCode")
            if reference.get("recordId") != record_id or kind not in ("find", "search", "favorite", "cart"):
                raise _invalid_book_reference()
            if kind == "favorite":
                if library != "":
                    raise _invalid_book_reference()
            elif not isinstance(library, str) or LIBRARY_CODE.fullmatch(library) is None:
                raise _invalid_book_reference()
            elif kind == "search":
                try:
                    allowed = library_codes(reference.get("scope"), search=True)
                except LibraryError:
                    raise _invalid_book_reference() from None
                if library not in allowed:
                    raise _invalid_book_reference()
            else:
                allowed = [library]
        else:
            kind = "find" if source_query is not None else "favorite"
        if requested is not None and allowed is not None and any(code not in allowed for code in requested):
            raise _invalid_book_reference()
        scope = requested if requested is not None else allowed

        if reference is not None and kind in ("find", "search"):
            row = reference.get("book")
            try:
                identity = book_identity(row)
            except LibraryError:
                raise _invalid_book_reference() from None
            if identity != (record_id, reference["libraryCode"]):
                raise _invalid_book_reference()
            return kind, source_query, [row], scope

        if kind == "favorite":
            rows = favorite_records(favorites if favorites is not None else self._favorite_rows())
        elif kind == "cart":
            rows = self._cart_rows()
        else:
            try:
                rows, _ = self._biblio_page(kind, source_query)
            except LibraryError as error:
                if error.code == "UPSTREAM_PAGINATION_CHANGED":
                    raise _expired_book() from None
                raise
        rows = [row for row in rows if str(row["recno"]) == record_id]
        if kind in ("find", "cart"):
            actual = {book_identity(row)[1] for row in rows}
            if scope is None and rows:
                scope = [book_identity(rows[0])[1]]
            if scope is not None:
                rows = [row for row in rows if book_identity(row)[1] in scope]
                if rows and any(code not in actual for code in scope):
                    raise _invalid_book_reference()
        if rows:
            return kind, source_query, rows, scope
        if kind == "favorite" and (legacy_detail or reference is not None):
            if legacy_detail and reference is None and requested is not None and all(code in SEARCH_LIBRARIES for code in requested):
                return "search", None, [], requested
            raise LibraryError("FAVORITE_NOT_FOUND", "这本书已不在收藏中，请刷新列表。")
        raise _expired_book()

    def _holdings(self, record_id, scope=None):
        library = scope[0] if scope and len(scope) == 1 else None
        rows = map_holdings(self.client.holdings(self.token, record_id, library))
        return [row for row in rows if scope is None or row["libraryCode"] in scope]

    def _detail(self, body):
        fields(body, ("recordId", "catalogRef", "sourceQuery", "libraryCodes"), ("recordId",))
        record_id = input_id(body["recordId"], RECORD_ID)
        requested = library_codes(body["libraryCodes"], search=False) if "libraryCodes" in body else None
        kind, query, rows, scope = self._source(record_id, body, requested, legacy_detail=True)
        holdings = self._holdings(record_id, scope)
        warnings = []
        try:
            description = self.client.description(self.token, record_id)
            if description is not None and not isinstance(description, str):
                raise malformed()
        except LibraryError as error:
            if error.code == "AUTH_EXPIRED":
                raise
            description = None
            warnings.append("作品简介暂时无法加载。")
        result = {"description": display(description, 32_000), "holdings": holdings, "warnings": warnings}
        if not rows:
            return result
        catalog_ref = body.get("catalogRef")
        holding = next((item for item in holdings if item["available"] > 0), holdings[0] if holdings else None)
        if holding:
            matching = next((row for row in rows if row.get("libraryCode") == holding["libraryCode"]), None)
            row = matching if matching is not None else {**rows[0], "totalCount": None}
            result["book"] = self._book(row_for_holding(row, holding), kind, query, catalog_ref=catalog_ref)
        elif kind == "favorite":
            row = {**rows[0], "libraryName": "", "canLoanCount": 0, "totalCount": 0}
            result["book"] = self._book(row, kind, no_holding=True, catalog_ref=catalog_ref)
        else:
            row = next((row for row in rows if scope is None or row["libraryCode"] in scope), None)
            if row is not None:
                result["book"] = self._book({**row, "canLoanCount": 0}, kind, query, catalog_ref=catalog_ref)
        return result

    def _favorite_rows(self):
        return favorite_entries(self.client.favorites(self.token, self.readerId), self.readerId)

    def _cart_rows(self):
        return cart_entries(self.client.cart(self.token, self.readerId), self.readerId, require_owner=False)

    def member_rows(self, path):
        """Read a complete, reader-scoped list for a mutation or receipt."""
        if path.startswith("member/cart/"):
            raw = self.client.cart(self.token, self.readerId)
            check_list_owner(raw, self.readerId)
            groups = [raw] if isinstance(raw, dict) and "libraryCode" in raw else _complete_rows(raw)
            for group in groups:
                _complete_rows(group)
            return cart_entries(groups, self.readerId)
        if path.startswith("member/favorites/"):
            raw = self.client.favorites(self.token, self.readerId)
            _complete_rows(raw)
            return favorite_entries(raw, self.readerId)
        if path == "member/coupons/claim":
            return self._coupons(include_available=False)["mine"]
        if path == RENEW_LOANS:
            return loan_rows(self.client, self.token, self.readerNo)
        return self._address_rows()

    def _favorites(self):
        items = []
        for row in favorite_records(self._favorite_rows()):
            book = map_favorite(row, self.client.cover_hosts)
            book["catalogRef"] = self._book_ref(row, "favorite")
            items.append(book)
        return {"items": items}

    def _cart(self):
        rows = self.member_rows("member/cart/remove")
        tuple_counts = Counter(map(cart_key, rows))
        items = []
        for delete_id, row in cart_memberships(rows).items():
            key = cart_key(row)
            entry = map_cart_entry(row, self.client.cover_hosts)
            entry["rowRef"] = cart_row_reference(self.reference_key, self.readerNo, self.readerId, key, delete_id)
            if tuple_counts[key] > 1:
                entry["disabledReason"] = "同册有重复记录，请先核对借书车。"
            entry["book"]["catalogRef"] = self._book_ref(row, "cart")
            items.append(entry)
        return {"items": items}

    def _state(self):
        return _state(self._favorite_rows(), self._cart_rows())

    def _loans(self):
        return {"items": self.member_rows(RENEW_LOANS), "maxRenewBatch": MAX_RENEW_BATCH, "maxReturnBatch": MAX_RETURN_BATCH}

    def _address_rows(self):
        return address_records(self.client.addresses(self.token, self.readerNo), self.readerNo)

    def _addresses(self):
        return {"items": public_addresses(self._address_rows())}

    def _coupons(self, *, include_available=True):
        available = self.client.available_coupons(self.token, self._reader_type) if include_available else []
        mine = self.client.coupons_mine(self.token, self.readerNo)
        return map_coupons(available, mine, self.readerNo, now=datetime.fromtimestamp(self.client.now(), timezone.utc))

    def _claim_coupon(self, coupon_id, track):
        coupon = next((row for row in self._coupons()["available"] if row["id"] == coupon_id), None)
        if not coupon or coupon["status"] != "eligible":
            raise LibraryError("COUPON_UNAVAILABLE", "这张优惠券当前不可领取，请查看最新领取状态。")
        if track:
            track.result["claimedBefore"] = coupon["claimed"]
        self.client.claim_coupon(self.token, coupon_id)
        return {"ok": True}

    def _history(self, body):
        query = history_query(body)
        raw = self.client.order_history(self.token, self.readerNo, query)
        result = map_history(raw, self.readerNo, query, self.client.cover_hosts)
        for order in result["items"]:
            if order["waybill"]:
                value = {"orderId": order["id"], "waybill": order["waybill"]}
                order["logisticsReference"] = make_reference(self.reference_key, "logistics", self.readerNo, value)
        return result

    def _logistics(self, body):
        fields(body, ("orderId", "waybill", "reference"), ("reference",))
        error = LibraryError("ORDER_LOGISTICS_REFERENCE_INVALID", "订单物流信息校验失败，请重新打开订单列表。")
        value = verify_reference(self.reference_key, "logistics", self.readerNo, body["reference"], error)
        order_id, waybill = value.get("orderId"), value.get("waybill")
        if (
            identifier(order_id, ORDER_ID) is None or identifier(waybill, WAYBILL) is None
            or any(key in body and body[key] != value[key] for key in ("orderId", "waybill"))
        ):
            raise error
        return map_logistics(self.client._order_logistics(self.token, waybill), waybill)

    def _fresh_book(self, action, body, favorites):
        code = action["libraryCode"]
        _, _, rows, _ = self._source(action["recordId"], body, [code], favorites=favorites)
        return next((row for row in rows if row.get("libraryCode") == code), rows[0])

    def _add_favorite(self, body, track):
        action = _selection(body, cart=False, add=True)
        record_id, library = action["recordId"], action["libraryCode"]
        favorites, cart = self.member_rows("member/favorites/add"), self._cart_rows()
        before = _state(favorites, cart)
        if record_id in before["favorites"]:
            return {"ok": True, "alreadyPresent": True, "state": before}
        if track:
            track.result["wasAbsent"] = True
        row = self._fresh_book(action, body, favorites)
        if row.get("libraryCode") != library:
            holdings = self._holdings(record_id, [library])
            if not holdings:
                raise LibraryError("BOOK_UNAVAILABLE", "所选书库已没有这本书的馆藏。")
            row = row_for_holding(row, holdings[0])
        try:
            self.client._add_book(self.token, self.readerId, canonical_biblio(row), cart=False)
        except LibraryError as error:
            if not error.uncertain:
                raise
        try:
            rows = self.member_rows("member/favorites/add")
            after = _state(rows, cart)
        except LibraryError as error:
            raise unconfirmed(error) from None
        if record_id not in after["favorites"] or (track and not membership_id(rows, lambda row: str(row["recno"]) == record_id)):
            raise unconfirmed()
        return {"ok": True, "alreadyPresent": False, "state": after}

    def _add_cart(self, items, actions, track):
        favorites, cart = self._favorite_rows(), self.member_rows("member/cart/add")
        before = _state(favorites, cart)
        result = {"state": before, "added": [], "alreadyPresent": [], "conflicts": []}
        pending = []
        for action, item in zip(actions, items):
            other = _other_cart_library(before, action)
            if other:
                result["conflicts"].append({"action": action, "existing": other})
            elif action in before["cart"]:
                result["alreadyPresent"].append(action)
            else:
                pending.append((action, item))
        if not pending:
            return result
        info = self.client.member_info(self.token, self._openid)
        if not isinstance(info, dict) or info.get("status") != "n":
            raise LibraryError("READER_RESTRICTED", "当前读者状态无法加入借书车，请在官方小程序核对。")
        if (
            ("recno" in info and identifier(info["recno"], READER_ID) != self.readerNo)
            or ("cardNo" in info and info["cardNo"] != self.client._session(self.token).card_no)
        ):
            raise expired()
        holdings, books = {}, {}
        submissions = []
        for action, item in pending:
            record_id, code, volume = action["recordId"], action["libraryCode"], action["volume"]
            holding_key = (record_id, code)
            source_key = (record_id, code, item.get("catalogRef"))
            if "sourceQuery" in item:
                row = self._fresh_book(action, item, favorites)
            else:
                if source_key not in books:
                    books[source_key] = self._fresh_book(action, item, favorites)
                row = books[source_key]
            if holding_key not in holdings:
                matches = self._holdings(record_id, [code])
                if not matches or matches[0]["available"] <= 0:
                    raise LibraryError("BOOK_UNAVAILABLE", "所选馆藏当前暂不可借。")
                holdings[holding_key] = matches[0]
            holding = holdings[holding_key]
            if not any(entry["value"] == volume for entry in holding["volumes"]):
                raise LibraryError("INVALID_VOLUME", "馆藏册次已变化，请重新打开详情选择。")
            payload = {**canonical_biblio(row_for_holding(row, holding)), "volinfo": volume}
            submissions.append((action, payload))
        return self._submit_cart(submissions, result, favorites, track)

    def _submit_cart(self, submissions, result, favorites, track):
        result["notSubmitted"] = []
        for index, (action, payload) in enumerate(submissions):
            if track:
                track.cart_sending(action, result)
            failure = None
            try:
                self.client._add_book(self.token, self.readerId, payload, cart=True)
            except LibraryError as error:
                failure = error
                if track and error.code == "CART_DUPLICATE":
                    track.cart_duplicate(action)
            stop = failure is not None
            if failure is None or failure.uncertain or failure.code == "CART_DUPLICATE":
                try:
                    rows = self.member_rows("member/cart/add")
                    result["state"] = _state(favorites, rows)
                except LibraryError as error:
                    failure = unconfirmed(error)
                else:
                    present = action in result["state"]["cart"]
                    other = _other_cart_library(result["state"], action)
                    row_id = added_cart_id(rows, action)
                    if (not present and not other) or (present and (other or track and row_id is None)):
                        failure = unconfirmed(failure)
                    else:
                        if other:
                            result["conflicts"].append({"action": action, "existing": other})
                            stop = True
                        elif failure and failure.code == "CART_DUPLICATE":
                            result["alreadyPresent"].append(action)
                        else:
                            result["added"].append(action)
                        failure = None
                        if track:
                            track.cart_readback(action, result, row_id)
            if stop or failure is not None:
                denied_before_send = failure is not None and failure.code in (
                    "CART_NOT_SUBMITTED", "OPERATION_STOPPED", "QUERY_BUSY", "REQUEST_TIMEOUT",
                )
                first_unsent = index if denied_before_send else index + 1
                result["notSubmitted"] = [remaining for remaining, _ in submissions[first_unsent:]]
                if failure is not None and not denied_before_send:
                    result["failed"] = {
                        "action": action, "code": failure.code, "message": str(failure),
                        "uncertain": failure.uncertain,
                    }
                break
        if result["notSubmitted"] and "failed" not in result:
            result["failed"] = {
                "action": result["notSubmitted"][0], "code": "CART_NOT_SUBMITTED", "uncertain": False,
                "message": "还有图书尚未提交，请先核对借书车。",
            }
        return result

    def _remove_book(self, action, *, cart, track):
        favorites = self._favorite_rows() if cart else self.member_rows("member/favorites/remove")
        entries = self.member_rows("member/cart/remove") if cart else self._cart_rows()
        if cart:
            key = (action["recordId"], action["libraryCode"], action["volume"])
            memberships = cart_memberships(entries)
            original = None
            reference = action.get("rowRef")
            if reference:
                # Check the requested tuple against every live ID so a reused ID cannot prove absence.
                for delete_id in memberships:
                    expected = cart_row_reference(self.reference_key, self.readerNo, self.readerId, key, delete_id)
                    if compare_digest(reference, expected):
                        original = delete_id
                        break
            if original is not None and cart_key(memberships[original]) == key:
                ids = [int(original)]
            elif original is not None or any(cart_key(row) == key for row in entries):
                raise LibraryError("CART_ROW_CHANGED", "这条借书车记录需要重新确认，请刷新后再删除。")
            else:
                ids = []
        else:
            record_id = action["recordId"]
            def matches(row):
                return str(row["recno"]) == record_id
            ids = _delete_ids(favorites, matches)
        if not ids:
            return {"ok": True, "alreadyAbsent": True, "state": _state(favorites, entries)}
        if track:
            track.result["originalIds"] = ids
        confirmed = 0
        failure = None
        try:
            if cart:
                self.client.remove_cart(self.token, ids)
            else:
                for id_ in ids:
                    self.client._remove_favorite(self.token, id_)
                    confirmed += 1
        except LibraryError as error:
            if not error.uncertain and not confirmed:
                raise
            failure = error
        try:
            if cart:
                entries = self.member_rows("member/cart/remove")
            else:
                favorites = self.member_rows("member/favorites/remove")
        except LibraryError as error:
            raise unconfirmed(error) from None
        if not original_rows_absent(entries if cart else favorites, ids) or (not cart and any(matches(row) for row in favorites)):
            raise unconfirmed(failure)
        return {"ok": True, "alreadyAbsent": False, "state": _state(favorites, entries)}

    def _change_address(self, operation, body, track):
        id_ = input_id(body["id"], READER_ID) if "id" in body else None
        before = self._address_rows()
        target = next((row for row in before if row["id"] == id_), None)
        if id_ is not None and target is None:
            raise LibraryError("ADDRESS_NOT_FOUND", "该地址已不存在，请重新加载列表。")
        if operation == "default" and target["isDefault"]:
            if sum(row["isDefault"] for row in before) != 1:
                raise malformed("图书馆有多个默认地址，请先核对收货地址。")
            return {"ok": True, "items": public_addresses(before)}
        try:
            if operation == "remove":
                if track:
                    track.result["wasPresent"] = True
                self.client._remove_address(self.token, id_)
            else:
                expected = {**target, "isDefault": True} if operation == "default" else normalize_address(body["input"], target)
                if track:
                    track.address_expected(expected, before, creating=target is None)
                self.client._save_address(
                    self.token, address_payload(expected, target, self.readerNo), editing=target is not None,
                )
        except LibraryError as error:
            if not error.uncertain:
                raise
        try:
            after = self._address_rows()
        except LibraryError as error:
            raise unconfirmed(error) from None
        if operation == "remove":
            if any(row["id"] == id_ for row in after):
                raise unconfirmed()
            return {"ok": True, "items": public_addresses(after)}
        previous = {row["id"] for row in before}
        values = address_values(expected)
        saved = verified_address_id(after, id_, expected["isDefault"],
                                    matches=lambda row: address_values(row) == values, is_new=lambda id_: id_ not in previous)
        if saved is None:
            raise unconfirmed()
        return {"ok": True, "items": public_addresses(after), **({"savedAddressId": saved} if operation == "save" else {})}
