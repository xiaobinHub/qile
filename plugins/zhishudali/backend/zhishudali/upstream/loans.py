"""Current circulation records and the snapshot used to renew a selected copy."""

from datetime import date, datetime, timedelta, timezone

from .catalog import fields, input_id
from .errors import invalid, malformed
from .values import LOAN_BARCODE, READER_ID, count, display, identifier, safe_cover

RENEW_LOANS = "member/loans/renew"
RETURN_LOANS = "member/loans/return"
LOAN_PAGE_SIZE = 10
MAX_RENEW_BATCH = 40
MAX_RETURN_BATCH = 20
_LOAN_KEY = ("barcode", "loanDate", "dueDate", "renewCount")
_CHINA = timezone(timedelta(hours=8))


def _date(value):
    try:
        return date.fromisoformat(value).isoformat()
    except (ValueError, TypeError):
        return None


def loan_key(loan):
    return {key: loan[key] for key in _LOAN_KEY}


def valid_loan_date(value):
    return isinstance(value, str) and _date(value) == value


def renew_targets(body):
    fields(body, ("items",), ("items",))
    return loan_targets(body["items"], MAX_RENEW_BATCH, "续借")


def loan_targets(items, limit, action):
    if not isinstance(items, list) or not 1 <= len(items) <= limit:
        raise invalid(f"每次请选择 1 至 {limit} 册图书{action}。")
    barcodes = set()
    for item in items:
        fields(item, _LOAN_KEY, _LOAN_KEY)
        barcode = input_id(item["barcode"], LOAN_BARCODE)
        if (barcode in barcodes or not all(valid_loan_date(item[key]) for key in ("loanDate", "dueDate"))
                or type(item["renewCount"]) is not int or count(item["renewCount"]) is None):
            raise invalid("借阅记录重复或已失效，请刷新后重新选择。")
        barcodes.add(barcode)
    return items


def _map_loan(row, reader_no, today, cover_hosts):
    if (not isinstance(row, dict) or identifier(row.get("readerRecno"), READER_ID) != reader_no
            or (barcode := identifier(row.get("barcode"), LOAN_BARCODE)) is None):
        raise malformed("图书馆返回的借阅记录归属或条码异常。")
    loan_date = _date(str(count(row.get("loandate"))))
    due_date = _date(str(count(row.get("retudate"))))
    renewed = count(row.get("renewnum"))
    if due_date and due_date < today:
        status = "overdue"
    elif renewed:
        status = "renewed"
    elif row.get("status") == "c":
        status = "on_loan"
    else:
        status = "unknown"
    return {
        "barcode": barcode, "title": display(row.get("title")), "author": display(row.get("author")),
        "volume": display(row.get("volInfo"), 160), "cover": safe_cover(row.get("imageurl"), cover_hosts),
        "loanDate": loan_date, "dueDate": due_date, "renewCount": renewed, "status": status,
    }


def loan_records(client, token, reader_no):
    today = datetime.fromtimestamp(client.now(), _CHINA).date().isoformat()
    items = {}
    page, total = 1, None
    with client._http.budget(25):
        while total is None or len(items) < total:
            data = client.loan_page(token, page, LOAN_PAGE_SIZE)
            rows = data.get("list") if isinstance(data, dict) else None
            reported = count(data.get("total")) if isinstance(data, dict) else None
            if (reported is None or (total is not None and reported != total) or not isinstance(rows, list)
                    or len(rows) != min(LOAN_PAGE_SIZE, reported - len(items))):
                raise malformed("图书馆返回的借阅列表不完整，请刷新后重试。")
            for raw in rows:
                row = _map_loan(raw, reader_no, today, client.cover_hosts)
                if row["barcode"] in items:
                    raise malformed("图书馆返回了重复的借阅条码，请刷新后重试。")
                items[row["barcode"]] = (row, raw)
            total = reported
            page += 1
    return items


def loan_rows(client, token, reader_no):
    return [loan for loan, _ in loan_records(client, token, reader_no).values()]
