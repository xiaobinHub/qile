from datetime import datetime
from math import isfinite
import re

from .catalog import fields, page_query, paginated_rows
from .errors import invalid, malformed
from .values import LIBRARY_CODE, ORDER_ID, READER_ID, RECORD_ID, UNSAFE_TEXT, WAYBILL, display, identifier, safe_cover


def history_query(body):
    fields(body, ("type", "status", "page", "pageSize"))
    type_, status = body.get("type", "1"), body.get("status", "all")
    if type_ not in ("1", "2") or status not in ("all", "3", "1", "9", "10"):
        raise invalid("请选择有效的订单类型和状态。")
    return {"type": type_, "status": status, **page_query(body, 10, 10)}


def _history_error():
    return malformed("图书馆返回的订单格式或归属异常，请重新加载。")


def _amount(value):
    if value is None:
        return None
    if type(value) not in (int, float, str):
        raise _history_error()
    try:
        amount = float(value)
    except (ValueError, OverflowError):
        raise _history_error() from None
    if not isfinite(amount) or amount < 0:
        raise _history_error()
    return amount


def _order_books(rows, order_id, cover_hosts):
    seen, result = set(), []
    for row in rows:
        id_ = identifier(row.get("orderdetailsrecno"), ORDER_ID) if isinstance(row, dict) else None
        if not id_ or id_ in seen or identifier(row.get("orderrecno"), ORDER_ID) != order_id:
            raise _history_error()
        record_id = identifier(row.get("bibrecno"), RECORD_ID)
        if record_id is None:
            raise _history_error()
        seen.add(id_)
        result.append({
            "id": id_, "recordId": record_id, "title": display(row.get("title")),
            "author": display(row.get("author")), "publisher": display(row.get("publish")),
            "isbn": display(row.get("isbn"), 80), "year": display(row.get("pubDate"), 80),
            "cover": safe_cover(row.get("imageurl"), cover_hosts), "volume": display(row.get("volinfo"), 160),
        })
    return result


def map_history(raw, reader_no, query, cover_hosts):
    rows, pagination = paginated_rows(raw, query)
    seen, items = set(), []
    for row in rows:
        id_ = identifier(row.get("recno"), ORDER_ID) if isinstance(row, dict) else None
        if (
            not id_ or id_ in seen or identifier(row.get("rdrrecno"), READER_ID) != reader_no
            or row.get("type") != query["type"] or not isinstance(row.get("list"), list)
        ):
            raise _history_error()
        status = identifier(row.get("status"), re.compile(r"[0-9]{1,4}"))
        if status is None or (query["status"] != "all" and status != query["status"]):
            raise _history_error()
        waybill = row.get("waybillnum")
        if type(waybill) is int:
            waybill = str(waybill)
        if waybill is not None and (not isinstance(waybill, str) or len(waybill) > 128):
            raise _history_error()
        waybill = waybill.strip() if waybill is not None else ""
        if waybill and not WAYBILL.fullmatch(waybill):
            raise _history_error()
        library = row.get("libid")
        if library not in ("", None) and identifier(library, LIBRARY_CODE) is None:
            raise _history_error()
        seen.add(id_)
        items.append({
            "id": id_, "number": display(row.get("orderno"), 100),
            "type": query["type"], "status": status,
            "libraryCode": display(library, 40), "libraryName": display(row.get("libname"), 160),
            "createdAt": display(row.get("createtime"), 64), "amount": _amount(row.get("orderPrice")),
            "waybill": waybill, "books": _order_books(row["list"], id_, cover_hosts),
        })
    return {"items": items, "pagination": pagination}


_STAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}")


def _trace_error():
    return malformed("图书馆返回的物流轨迹格式异常，请重试。")


def _trace_text(value, limit):
    if value is None:
        return ""
    if not isinstance(value, str) or len(value) > limit:
        raise _trace_error()
    return display(value, limit).strip()


def map_logistics(raw, waybill):
    rows = raw.get("traceDetails") if isinstance(raw, dict) else None
    if not isinstance(rows, list) or len(rows) > 1000:
        raise _trace_error()
    events = []
    for row in rows:
        if not isinstance(row, dict) or row.get("waybillCode") != waybill:
            raise _trace_error()
        stamp = _trace_text(row.get("operationTime"), 19)
        title = _trace_text(row.get("operationTitle"), 500)
        description = _trace_text(row.get("operationRemark"), 8000)
        if not _STAMP.fullmatch(stamp) or not (title or description) or UNSAFE_TEXT.search(stamp):
            raise _trace_error()
        try:
            datetime.fromisoformat(stamp)
        except ValueError:
            raise _trace_error() from None
        events.append({
            "time": stamp, "title": title, "description": description,
            "status": _trace_text(row.get("categoryName"), 100),
        })
    events.sort(key=lambda item: item["time"], reverse=True)
    return {"waybill": waybill, "carrier": "京东物流", "events": events}
