from datetime import date, datetime, timedelta, timezone
import re

from .catalog import map_book
from .errors import LibraryError, malformed
from .regions import GUANGDONG_AREAS
from .values import LIBRARY_CODE, READER_ID, RECORD_ID, UNSAFE_TEXT, count, identifier, valid_volume


def check_list_owner(raw, reader_id):
    if isinstance(raw, dict) and "readerId" in raw and identifier(raw["readerId"], READER_ID) != reader_id:
        raise malformed("图书馆返回的列表归属与当前读者不符。")


def favorite_entries(raw, reader_id):
    reader_id = identifier(reader_id, READER_ID)
    if reader_id is None:
        raise malformed("图书馆返回的收藏列表归属异常。")
    check_list_owner(raw, reader_id)
    rows = raw.get("list") if isinstance(raw, dict) else raw
    if raw is None:
        return []
    if not isinstance(rows, list) or any(
        not isinstance(row, dict) or identifier(row.get("recno"), RECORD_ID) is None
        or ("readerId" in row and identifier(row["readerId"], READER_ID) != reader_id)
        for row in rows
    ):
        raise malformed("图书馆返回的收藏列表格式异常。")
    return rows


def favorite_records(rows):
    return list({str(row["recno"]): row for row in rows}.values())


def cart_entries(raw, reader_id, *, require_owner=True):
    """Flatten official cart groups, retaining raw fields for trusted checkout."""
    error = malformed("图书馆返回的借书车格式或归属异常。")
    reader_id = identifier(reader_id, READER_ID)
    if reader_id is None:
        raise error
    check_list_owner(raw, reader_id)
    if isinstance(raw, list):
        groups = raw
    elif require_owner:
        raise error
    elif raw is None:
        groups = []
    elif isinstance(raw, dict) and "libraryCode" in raw and "list" in raw:
        groups = [raw]
    elif isinstance(raw, dict) and isinstance(raw.get("list"), list):
        groups = raw["list"]
    else:
        raise error
    rows = []
    for group in groups:
        library = identifier(group.get("libraryCode"), LIBRARY_CODE) if isinstance(group, dict) else None
        if not library:
            raise error
        if (require_owner or "readerId" in group) and identifier(group.get("readerId"), READER_ID) != reader_id:
            raise error
        entries = group.get("list")
        if entries is None:
            continue
        if not isinstance(entries, list):
            raise error
        for row in entries:
            if (
                not isinstance(row, dict) or not identifier(row.get("recno"), RECORD_ID)
                or not valid_volume(row.get("volinfo"))
                or (row.get("libraryCode") and identifier(row["libraryCode"], LIBRARY_CODE) != library)
                or ("readerId" in row and identifier(row["readerId"], READER_ID) != reader_id)
            ):
                raise error
            rows.append({**row, "libraryCode": library, "libraryName": row.get("libraryName") or group.get("libraryName") or ""})
    return rows


def cart_key(row):
    return str(row["recno"]), row["libraryCode"], row["volinfo"]


def cart_records(rows):
    return list({cart_key(row): row for row in rows}.values())


def cart_memberships(rows):
    """Index physical rows by the same normalized ID accepted by remove_cart."""
    by_id = {}
    for row in rows:
        delete_id = identifier(row.get("deleteId"), READER_ID)
        if delete_id is None or (delete_id in by_id and cart_key(by_id[delete_id]) != cart_key(row)):
            raise malformed("图书馆返回的借书车行标识缺失或对应多条记录。")
        by_id[delete_id] = row
    return by_id


def cart_selection(row):
    record_id, library, volume = cart_key(row)
    return {"recordId": record_id, "libraryCode": library, "volume": volume}


def membership_id(rows, matches):
    """One unambiguous membership in the reader's list."""
    selected = [row for row in rows if matches(row)]
    if len(selected) == 1:
        key = identifier(selected[0].get("deleteId"), READER_ID)
        if key and sum(identifier(row.get("deleteId"), READER_ID) == key for row in rows) == 1:
            return int(key)
    return None


def added_cart_id(rows, action):
    def same_volume(row):
        return str(row["recno"]) == action["recordId"] and row["volinfo"] == action["volume"]

    if any(same_volume(row) and row["libraryCode"] != action["libraryCode"] for row in rows):
        return None
    return membership_id(rows, same_volume)


def original_rows_absent(rows, original_ids):
    current = {identifier(row.get("deleteId"), READER_ID) for row in rows}
    return bool(original_ids) and None not in current and current.isdisjoint(map(str, original_ids))


def map_favorite(row, cover_hosts=()):
    book = map_book(row, cover_hosts, favorite=True)
    keys = ("recordId", "title", "author", "publisher", "year", "isbn", "cover", "canLoanCount")
    return {key: book[key] for key in keys}


def map_cart_entry(row, cover_hosts=()):
    volume = row["volinfo"]
    if re.fullmatch(r"[0-9]+:[0-9]+", volume):
        total, index = volume.split(":", 1)
        label = "全册" if int(total) == 1 else f"第{int(index)}册"
    elif ":" in volume:
        label = volume.split(":", 1)[1]
    else:
        label = volume
    return {"book": map_book(row, cover_hosts), "volume": volume, "volumeLabel": label}


def map_cart(raw, reader_id, *, cover_hosts=()):
    return [map_cart_entry(row, cover_hosts) for row in cart_records(cart_entries(raw, reader_id))]


_ADDRESS_FIELDS = {
    "name": ("name", 24), "phone": ("phone", 11), "province": ("province", 40),
    "city": ("city", 40), "area": ("area", 40), "town": ("town", 40), "detail": ("address", 160),
}
_PHONE = re.compile(r"1[3-9][0-9]{9}")


def address_records(raw, reader_no):
    error = malformed("图书馆返回的地址格式或归属异常。")
    reader_no = identifier(reader_no, READER_ID)
    if reader_no is None or not isinstance(raw, list):
        raise error
    records, seen = [], set()
    for row in raw:
        id_ = identifier(row.get("recno"), READER_ID) if isinstance(row, dict) else None
        if (
            not id_ or id_ in seen or identifier(row.get("rdrrecno"), READER_ID) != reader_no
            or str(row.get("type")) not in ("0", "1")
        ):
            raise error
        seen.add(id_)
        parsed = {"id": id_, "isDefault": str(row["type"]) == "1"}
        for public, (raw_key, _) in {**_ADDRESS_FIELDS, "memo": ("memo", 0)}.items():
            value = row.get(raw_key)
            if value is None and raw_key in ("town", "memo"):
                value = ""
            if not isinstance(value, str) or len(value) > 4096 or UNSAFE_TEXT.search(value):
                raise error
            parsed[public] = value
        records.append(parsed)
    return records


def public_addresses(records):
    return [{key: value for key, value in row.items() if key != "memo"} for row in records]


def map_addresses(raw, reader_no):
    return public_addresses(address_records(raw, reader_no))


def normalize_address(raw, previous):
    error = LibraryError("INVALID_ADDRESS", "请检查姓名、手机号、详细地址及所选地区。")
    required = (set(_ADDRESS_FIELDS) - {"town"}) | {"isDefault"}
    if not isinstance(raw, dict) or not required.issubset(raw) or set(raw) - required - {"town"}:
        raise error
    result = {}
    for key, (_, limit) in _ADDRESS_FIELDS.items():
        if key == "town" and key not in raw:
            result[key] = previous["town"] if previous else ""
            continue
        value = raw[key]
        if not isinstance(value, str) or len(value) > limit or UNSAFE_TEXT.search(value):
            raise error
        result[key] = value.strip()
    result["isDefault"] = raw["isDefault"]
    region_keys = ("province", "city", "area")
    existing_region = previous and all(result[key] == previous[key] for key in region_keys)
    supported = (
        result["province"] == "广东省"
        and result["area"] in GUANGDONG_AREAS.get(result["city"], "").split()
    )
    if (
        type(result["isDefault"]) is not bool or not result["name"] or not _PHONE.fullmatch(result["phone"])
        or len(result["detail"]) < 4 or not all(result[key] for key in region_keys)
        or not (existing_region or supported)
    ):
        raise error
    return result


def address_payload(expected, previous, reader_no):
    return {
        **{raw: expected[public] for public, (raw, _) in _ADDRESS_FIELDS.items()},
        "memo": previous["memo"] if previous else "",
        "rdrrecno": int(reader_no) if previous else reader_no,
        "type": int(expected["isDefault"]) if previous else str(int(expected["isDefault"])),
        **({"recno": int(previous["id"])} if previous else {}),
    }


_CHINA = timezone(timedelta(hours=8))


def _coupon_error():
    return malformed("图书馆返回的优惠券数据格式异常，请稍后重新加载。")


def _coupon_count(value):
    parsed = count(value)
    if parsed is None:
        raise _coupon_error()
    return parsed


def _coupon_date(value):
    value = str(value)
    if not re.fullmatch(r"[0-9]{8}", value):
        raise _coupon_error()
    try:
        return date(int(value[:4]), int(value[4:6]), int(value[6:])).isoformat()
    except ValueError:
        raise _coupon_error() from None


def _coupon_base(row, id_key, seen):
    id_ = identifier(_coupon_count(row.get(id_key)), READER_ID)
    begin, end = _coupon_date(row.get("begdate")), _coupon_date(row.get("enddate"))
    title, lib, name = (row.get(key) for key in ("title", "libid", "libname"))
    if not id_ or id_ in seen or begin > end or not all(
        isinstance(text, str) and text.strip() and len(text) <= 256 and not UNSAFE_TEXT.search(text)
        for text in (title, lib, name)
    ) or not LIBRARY_CODE.fullmatch(lib.strip()):
        raise _coupon_error()
    seen.add(id_)
    return {
        "id": id_, "title": title.strip(), "libraryCode": lib.strip(), "libraryName": name.strip(),
        "beginDate": begin, "endDate": end,
    }


def _date_status(coupon, today):
    if today < coupon["beginDate"]:
        return "upcoming"
    if today > coupon["endDate"]:
        return "expired"
    return None


def map_coupons(raw_available, raw_mine, reader_no, *, now=None):
    reader_no = identifier(reader_no, READER_ID)
    if reader_no is None or any(
        not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows)
        for rows in (raw_available, raw_mine)
    ):
        raise _coupon_error()
    today = (datetime.now(timezone.utc) if now is None else now).astimezone(_CHINA).date().isoformat()
    mine, available, seen_mine, seen_available = [], [], set(), set()
    for row in raw_mine:
        if identifier(row.get("rdrrecno"), READER_ID) != reader_no:
            raise _coupon_error()
        coupon = _coupon_base(row, "couponrecno", seen_mine)
        claimed, remaining = _coupon_count(row.get("total")), _coupon_count(row.get("surplus"))
        if remaining > claimed:
            raise _coupon_error()
        status = _date_status(coupon, today) or ("usable" if remaining else "used_up")
        mine.append({**coupon, "claimed": claimed, "remaining": remaining, "status": status})
    owned = {coupon["id"]: coupon for coupon in mine}
    for row in raw_available:
        coupon = _coupon_base(row, "recno", seen_available)
        total, stock = _coupon_count(row.get("total")), _coupon_count(row.get("available"))
        limit = None if row.get("limitnum") is None else _coupon_count(row["limitnum"]) or None
        previous = owned.get(coupon["id"])
        if stock > total or (previous and any(previous[key] != coupon[key] for key in ("libraryCode", "beginDate", "endDate"))):
            raise _coupon_error()
        claimed = previous["claimed"] if previous else 0
        status = _date_status(coupon, today)
        if status is None:
            if not stock:
                status = "sold_out"
            elif limit is None:
                status = "unknown"
            else:
                status = "limit_reached" if claimed >= limit else "eligible"
        available.append({
            **coupon, "totalStock": total, "stock": stock, "limit": limit, "claimed": claimed, "status": status,
        })
    return {
        "available": available, "mine": mine, "claimEnabled": False,
        "counts": {
            "available": sum(coupon["status"] == "eligible" for coupon in available),
            "mine": sum(coupon["remaining"] for coupon in mine if coupon["status"] == "usable"),
        },
    }
