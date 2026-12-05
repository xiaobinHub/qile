import re

from .errors import invalid, malformed
from .values import LIBRARY_CODE, RECORD_ID, UNSAFE_TEXT, count, display, identifier, safe_cover, valid_volume


SEARCH_LIBRARIES = {"FS001FG053": "智能立库", "FS001FG001": "预借书库"}
_CLASSNO = re.compile(r"[A-Z][A-Za-z0-9.\[\]/:+()\-]*")
_BIBLIO_FIELDS = (
    "id", "recno", "mrcc", "libid", "bookstate", "type", "ctrlno", "title", "author", "publish",
    "pubAddress", "pubDate", "price", "callno", "classno", "isbn", "subject", "page", "siz",
    "contents", "fmt", "pinyin", "createtime", "modifytime", "authorpy", "language", "imageurl",
    "libraryCode", "libraryName", "totalCount", "canLoanCount",
)


def fields(body, allowed, required=()):
    if not isinstance(body, dict) or set(body).difference(allowed) or not set(required).issubset(body):
        raise invalid()


def input_id(value, pattern):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise invalid()
    return value


def page_query(body, default_size, max_size):
    page, size = body.get("page", 1), body.get("pageSize", default_size)
    if type(page) is not int or not 1 <= page <= 100_000 or type(size) is not int or not 1 <= size <= max_size:
        raise invalid("查询页码或每页数量不正确。")
    if default_size == max_size == 10 and size != 10:
        raise invalid("每页数量须为 10。")
    return {"page": page, "pageSize": size}


def _keyword(body):
    keyword = body.get("keyword", "")
    if not isinstance(keyword, str) or len(keyword) > 100 or UNSAFE_TEXT.search(keyword):
        raise invalid("搜索关键词格式不正确。")
    return keyword.strip()


def find_query(body):
    fields(body, ("classno", "keyword", "sort", "page", "pageSize"))
    classno, sort = body.get("classno", ""), body.get("sort", "new")
    if not isinstance(classno, str) or len(classno) > 40 or (classno and not _CLASSNO.fullmatch(classno)):
        raise invalid("请选择有效的图书分类。")
    if sort not in ("new", "hot"):
        raise invalid("请选择有效的排序方式。")
    return {"classno": classno, "keyword": _keyword(body), "sort": sort, **page_query(body, 20, 50)}


def library_codes(value, *, search):
    if search and isinstance(value, str):
        value = value.split(",")
    if not isinstance(value, list) or not 1 <= len(value) <= (2 if search else 40):
        raise invalid("请选择有效的书库。")
    codes = [input_id(code, LIBRARY_CODE) for code in value]
    if len(set(codes)) != len(codes) or (search and any(code not in SEARCH_LIBRARIES for code in codes)):
        raise invalid("请选择有效的书库。")
    if search:
        return [code for code in SEARCH_LIBRARIES if code in codes]
    return codes


def search_query(body):
    fields(body, ("keyword", "field", "libraryCodes", "page", "pageSize"), ("keyword",))
    keyword, field = _keyword(body), body.get("field", "all")
    if not keyword or field not in ("all", "title", "author", "isbn"):
        raise invalid("请输入关键词并选择有效的搜索方式。")
    scope = library_codes(body.get("libraryCodes", list(SEARCH_LIBRARIES)), search=True)
    return {"keyword": keyword, "field": field, "libraryCodes": ",".join(scope), **page_query(body, 10, 10)}


def map_categories(raw):
    error = malformed("图书馆返回的分类数据格式异常。")
    remaining = 4000

    def node(row, depth):
        nonlocal remaining
        remaining -= 1
        if not isinstance(row, dict) or depth > 8 or remaining < 0:
            raise error
        id_ = display(row.get("id"), 80)
        code = display(row.get("code"), 80)
        name = display(row.get("name"), 200)
        if not id_ or not code or not name:
            raise error
        children = row.get("childList")
        return {
            "id": id_, "code": code, "name": name,
            "children": [node(child, depth + 1) for child in children] if isinstance(children, list) else [],
        }

    if not isinstance(raw, list):
        raise error
    return [node(row, 0) for row in raw]


def map_libraries(raw):
    if not isinstance(raw, list):
        raise malformed("图书馆返回的书库列表格式异常。")
    active = {
        identifier(row.get("libid"), LIBRARY_CODE) for row in raw
        if isinstance(row, dict) and str(row.get("status")) == "1"
    }
    return [{"code": code, "name": name, "available": code in active} for code, name in SEARCH_LIBRARIES.items()]


def paginated_rows(raw, query):
    error = malformed("图书馆返回的分页或列表格式异常。")
    if not isinstance(raw, dict) or not isinstance(raw.get("list"), list):
        raise error
    page, size, total, pages = (count(raw.get(key)) for key in ("pageNum", "pageSize", "total", "pages"))
    rows, more = raw["list"], raw.get("hasNextPage")
    if (
        page != query["page"] or size != query["pageSize"] or total is None or pages is None
        or type(more) is not bool or len(rows) > size or total < len(rows)
        or (more and (not rows or page >= pages))
    ):
        raise error
    return rows, {"page": page, "pageSize": size, "total": total, "pages": pages, "hasNextPage": more}


def book_identity(row):
    record_id = identifier(row.get("recno"), RECORD_ID) if isinstance(row, dict) else None
    library = identifier(row.get("libraryCode"), LIBRARY_CODE) if isinstance(row, dict) else None
    if record_id is None or library is None:
        raise malformed("图书馆返回的馆藏记录缺少书目或书库标识。")
    return record_id, library


def map_book(row, cover_hosts=(), *, favorite=False):
    if favorite:
        record_id, library = identifier(row.get("recno"), RECORD_ID), ""
    else:
        record_id, library = book_identity(row)
    classno = display(row.get("classno"), 80)
    cat = re.search(r"[A-Z]", classno)
    return {
        "id": record_id + "@" + (library or "favorite"),
        "recordId": record_id,
        "libCode": library,
        "title": display(row.get("title")),
        "author": display(row.get("author")),
        "publisher": display(row.get("publish")),
        "year": display(row.get("pubDate"), 80),
        "classNo": classno,
        "isbn": display(row.get("isbn"), 80),
        "subject": display(row.get("subject")),
        "series": display(row.get("contents")),
        "cover": safe_cover(row.get("imageurl"), cover_hosts),
        "place": display(row.get("libraryName"), 160),
        "catL1": cat[0] if cat else "",
        "catL1Name": "",
        "total": count(row.get("totalCount")),
        "canLoanCount": count(row.get("canLoanCount")),
    }


def canonical_biblio(row):
    book_identity(row)
    canonical = {key: row.get(key) for key in _BIBLIO_FIELDS}
    if not isinstance(canonical["title"], str) or not canonical["title"].strip() or any(
        value is not None and type(value) not in (str, int, float, bool) for value in canonical.values()
    ):
        raise malformed("图书馆返回的书目信息不完整。")
    return canonical


def biblio_snapshot(row, cover_hosts):
    _, library = book_identity(row)
    snapshot = {key: row[key] for key in _BIBLIO_FIELDS if type(row.get(key)) in (str, int, float, bool)}
    snapshot["libraryCode"] = library
    cover = safe_cover(snapshot.get("imageurl"), cover_hosts)
    if cover:
        snapshot["imageurl"] = cover
    else:
        snapshot.pop("imageurl", None)
    return snapshot


def map_holdings(raw):
    error = malformed("图书馆返回的馆藏册次格式异常。")
    if not isinstance(raw, list):
        raise error
    result, seen_libraries = [], set()
    for row in raw:
        code = identifier(row.get("libraryCode"), LIBRARY_CODE) if isinstance(row, dict) else None
        if code is None or code in seen_libraries or not isinstance(row.get("list"), list):
            raise error
        available = count(row.get("canLoanCount"))
        if available is None:
            raise error
        seen_libraries.add(code)
        volumes, seen_volumes = [], set()
        for entry in row["list"]:
            if not isinstance(entry, str) or len(entry) > 1024:
                raise error
            value, _, label = entry.partition("|")
            if not valid_volume(value):
                raise error
            if value not in seen_volumes:
                volumes.append({"value": value, "label": display(label, 500) or value})
                seen_volumes.add(value)
        result.append({
            "libraryCode": code, "name": display(row.get("libraryName"), 160),
            "available": available, "volumes": volumes,
        })
    return result


def row_for_holding(row, holding):
    return {
        **row,
        "libraryCode": holding["libraryCode"],
        "libraryName": holding["name"] or row.get("libraryName"),
        "canLoanCount": holding["available"],
    }
