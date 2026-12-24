"""Resolve a record and its linked local tables without flattening cell boundaries."""
import re
import zlib
from contextlib import ExitStack
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from record_lookup import lookup_records, table_rows
from reports import bounded_output, checked, file_version, identifier, input_path


HTML_LIMIT = 2 * 1024 * 1024


def _decompress_gzip_bounded(raw_bytes, max_bytes):
    """Decompress gzip payload with a strict output byte limit to block decompression bombs."""
    dec = zlib.decompressobj(16 + zlib.MAX_WBITS)
    out = bytearray()
    chunk_cap = 256 * 1024
    try:
        data = raw_bytes
        while data:
            remaining = max_bytes - len(out)
            piece = dec.decompress(data, min(chunk_cap, remaining + 1))
            if piece:
                out.extend(piece)
                if len(out) > max_bytes:
                    raise NeedsBrowser("来源解压后超过一次读取范围，请先在网页中筛选")
            data = dec.unconsumed_tail
        while True:
            remaining = max_bytes - len(out)
            tail = dec.flush(min(chunk_cap, remaining + 1))
            if not tail:
                break
            out.extend(tail)
            if len(out) > max_bytes:
                raise NeedsBrowser("来源解压后超过一次读取范围，请先在网页中筛选")
    except zlib.error as error:
        raise NeedsBrowser("来源压缩内容无法解码，请在浏览器中核实") from error
    return bytes(out)


class NeedsBrowser(ValueError):
    pass


class StayOnPage(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        fp.close()
        raise NeedsBrowser("来源发生跳转，请在原浏览器会话中确认最终页面")


def load_page(source, desktop):
    url = source.get("url")
    if url is None:
        path = input_path(source.get("html_path"), desktop)
        checked(path.suffix.lower() in {".htm", ".html"}, "html_path 需要本地 HTML 文件")
        version = file_version(path)
        with path.open("rb") as stream:
            body = stream.read(HTML_LIMIT + 1)
        checked(len(body) <= HTML_LIMIT and file_version(path) == version, "HTML 过大或读取时发生了变化")
        return body, None, {"path": str(path)}
    checked(isinstance(url, str) and 0 < len(url) <= 4096 and not re.search(r"[\x00-\x20\x7f\\]", url), "需要完整的 HTTP(S) 来源网址")
    parts = urlsplit(url)
    checked(parts.scheme in {"http", "https"} and parts.hostname and parts.username is None and parts.password is None,
            "来源网址仅支持不含账号密码的 HTTP(S) 页面")
    if parts.fragment:
        raise NeedsBrowser("网址包含页内定位或应用路由，请在该浏览器页面核实")
    import time as _time
    from web_fetch import _resolve_endpoint
    _resolve_endpoint(url, _time.monotonic() + 5.0, allow_local=True)
    request = Request(url, headers={"Accept": "text/html", "Accept-Encoding": "gzip, identity"})
    # Follow the machine's normal network settings without importing a browser session.
    try:
        with build_opener(StayOnPage()).open(request, timeout=5) as response:
            encoding = (response.headers.get("Content-Encoding") or "identity").strip().lower()
            if (response.status != 200 or response.headers.get_content_type() != "text/html"
                    or encoding not in ("", "identity", "gzip", "x-gzip")):
                raise NeedsBrowser("来源未返回完整的普通 HTML 表格")
            charset = response.headers.get_content_charset()
            data = response.read(HTML_LIMIT + 1)
            if len(data) > HTML_LIMIT:
                raise NeedsBrowser("来源超过一次读取范围，请先在网页中筛选")
            length = response.headers.get("Content-Length")
            if response.headers.get("Content-Range") or length is not None and (not length.isdecimal() or int(length) != len(data)):
                raise NeedsBrowser("网页响应不完整，请在浏览器中核实")
            if encoding in ("gzip", "x-gzip"):
                data = _decompress_gzip_bounded(data, HTML_LIMIT)
            return data, charset, {"url": url}
    except HTTPError as error:
        error.close()
        raise NeedsBrowser(f"来源返回 HTTP {error.code}，请沿用浏览器会话读取") from error
    except (URLError, OSError, HTTPException) as error:
        raise NeedsBrowser("普通页面读取未完成，请使用当前浏览器标签页") from error


def text_cell(cell):
    return " ".join(cell.text_content().split())


def unique_record(headers, row, number, key, value, origin):
    checked(len(row) == len(headers) and all(headers) and len(set(headers)) == len(headers), "表头重名、缺失或列数不一致")
    checked(key in headers and row[headers.index(key)] == value, "来源记录与指定编号不符")
    checked(all(len(h) <= 128 for h in headers) and all(len(v) <= 4096 for v in row), "字段太长，请缩小来源")
    item = {"key": value, "values": dict(zip(headers, row))}
    if number is None:
        item.update(status="observed", rows=[])
    else:
        item.update(status="unique", count=1, rows=[number])
    return {"ok": True, **origin, "key_column": key, "records": [item]}


def _parse_span(raw, *, maximum=64):
    if raw is None or not str(raw).strip():
        return 1
    token = str(raw).strip()
    if not token.isdecimal():
        raise NeedsBrowser("表格合并属性无效，请在网页中核实")
    n = int(token)
    if n <= 0 or n > maximum:
        raise NeedsBrowser("表格合并单元格范围过大，请在网页中核实")
    return n


def _expand_body_rows(rows, width):
    """Expand colspan/rowspan into aligned rows of `width` cells.

    Returns list of (row_number, values, key_col_spanned_cols) tuples.
    Raises NeedsBrowser if a spanned row exceeds/mismatches the header width.
    """
    expanded = []
    pending = {}  # col_idx -> [remaining_rows, text, from_colspan]
    for number, tr in enumerate(rows, 2):
        cells = tr.xpath("./td|./th")
        row_vals = {}
        spanned_cols = set()
        had_span = bool(pending)
        # First populate cells carried down from prior rowspans.
        next_pending = {}
        for col, (rem, txt, from_colspan) in pending.items():
            row_vals[col] = txt
            if from_colspan:
                spanned_cols.add(col)
            if rem > 1:
                next_pending[col] = (rem - 1, txt, from_colspan)

        col = 0
        for cell in cells:
            while col in row_vals:
                col += 1
            cs = _parse_span(cell.get("colspan"), maximum=width)
            rs = _parse_span(cell.get("rowspan"), maximum=5000)
            if cs > 1 or rs > 1:
                had_span = True
            txt = text_cell(cell)
            for offset in range(cs):
                target = col + offset
                if target in row_vals or target >= width:
                    if had_span:
                        raise NeedsBrowser("表格有合并单元格或列数不一致，请在网页中核实")
                    row_vals[target] = txt
                    continue
                row_vals[target] = txt
                if cs > 1:
                    spanned_cols.add(target)
                if rs > 1:
                    next_pending[target] = (rs - 1, txt, cs > 1)
            col += cs

        pending = next_pending
        max_col = max(row_vals) + 1 if row_vals else 0
        if had_span:
            if max_col != width or len(row_vals) != width:
                raise NeedsBrowser("表格有合并单元格或列数不一致，请在网页中核实")
        else:
            checked(len(row_vals) == width and max_col == width, "来源表格列数不一致，需核对原始行")
        expanded.append((number, [row_vals[i] for i in range(width)], spanned_cols))
    return expanded


def html_record(body, charset, origin, key, value, title):
    try:
        from lxml import html, etree
    except ImportError as error:
        raise NeedsBrowser("本机缺少 HTML 解析组件，请在当前浏览器中读取") from error
    try:
        if charset and charset.strip().lower() in ("gb2312", "gbk", "cp936"):
            charset = "gb18030"
        if not charset and not re.search(br'<meta\b[^>]*charset\s*=', body[:4096], re.I):
            try:
                body.decode("utf-8-sig")
                charset = "utf-8"
            except UnicodeDecodeError:
                try:
                    body.decode("gb18030")
                    charset = "gb18030"
                except UnicodeDecodeError:
                    pass
        parser = html.HTMLParser(encoding=charset, no_network=True)
        page = html.document_fromstring(body, parser=parser)
    except (ValueError, LookupError, etree.LxmlError) as error:
        raise NeedsBrowser("HTML 编码或页面结构无法识别") from error
    for node in page.xpath('//script|//style|//template|//noscript|//*[@hidden or @aria-hidden="true"]'):
        node.drop_tree()
    candidates = []
    for table in page.xpath("//table[not(ancestor::table)]"):
        label = table.get("aria-label") or " ".join(text_cell(c) for c in table.xpath("./caption"))
        if title and label != title:
            continue
        # Exclude <tfoot> summary rows so footer colspans (e.g. <td colspan="2">合计</td>) never break lookup.
        rows = table.xpath("./thead/tr|./tbody/tr|./tr")
        if not rows:
            continue
        header_cells = rows[0].xpath("./th|./td")
        headers = [text_cell(c) for c in header_cells]
        if key not in headers:
            continue
        if (len(headers) > 64 or len(rows) > 5000 or len(rows) * len(headers) > 100_000
                or table.xpath(".//table")
                or any(_parse_span(c.get("colspan")) != 1 or _parse_span(c.get("rowspan")) != 1 for c in header_cells)):
            raise NeedsBrowser("表格有合并单元格、嵌套表或超出范围，请在网页中核实")
        checked(all(headers) and len(set(headers)) == len(headers), "来源表头缺失或重名")
        position = headers.index(key)
        matches = []
        for number, values, spanned_cols in _expand_body_rows(rows[1:], len(headers)):
            if values[position] == value:
                if position in spanned_cols:
                    raise NeedsBrowser("表格编号列存在横向合并单元格，请在网页中核实")
                matches.append((number, values))
        candidates.append((label, headers, matches))
    if not candidates:
        raise NeedsBrowser("当前 HTML 没有指定表头的静态表，登录页或动态页请从当前浏览器读")
    checked(len(candidates) == 1, "多个表格包含指定表头，请以 table 指定唯一表名")
    label, headers, matches = candidates[0]
    checked(len(matches) == 1, f"网页编号匹配 {len(matches)} 行，需要唯一记录")
    number, row = matches[0]
    return unique_record(headers, row, number, key, value, {**origin, "table": label, "scope": "single_page"})


def resolve_record(args, desktop):
    key, value, source = args.get("key"), args.get("value"), args.get("source")
    checked(all(isinstance(v, str) and 0 < len(v.strip()) <= 256 for v in (key, value)), "key 是来源表头，value 是保留前导零的文本编号")
    key, value = key.strip(), value.strip()
    checked(isinstance(source, dict) and sum(k in source for k in ("url", "path", "html_path", "browser_row")) == 1,
            "来源选择公开静态网址 url、本地表格 path、本地 html_path 或浏览器已核实的 browser_row")
    verified = []
    if "browser_row" in source:
        row = source["browser_row"]
        checked(isinstance(row, dict) and 1 <= len(row) <= 64 and all(isinstance(k, str) and isinstance(v, str) for k, v in row.items()),
                "browser_row 是当前页面已核实的表头与单元格文字")
        record = unique_record(list(row), list(row.values()), None, key, value, {"scope": "browser_observation"})
    elif "path" in source:
        path = input_path(source["path"], desktop)
        verified.append((path, file_version(path)))
        local = {k: source[k] for k in ("path", "sheet", "header_row", "fields") if k in source}
        record = lookup_records({"keys": [value], "sources": [{**local, "key": key}]}, desktop)["sources"][0]
        if not record["ok"] or record["records"][0]["status"] != "unique":
            reason = record.get("error") or record["records"][0]["status"]
            return {"ok": False, "status": "needs_review", "reason": f"本地起始记录未能唯一核对：{reason}"}
    else:
        if "html_path" in source:
            path = input_path(source["html_path"], desktop)
            verified.append((path, file_version(path)))
        try:
            body, charset, origin = load_page(source, desktop)
            record = html_record(body, charset, origin, key, value, source.get("table"))
        except NeedsBrowser as error:
            return {"ok": False, "status": "needs_browser", "reason": str(error),
                    "next": "复用来源标签页。用 office.browser({action:'snapshot',tab_id:...}) 或 office.browser({action:'extract',tab_id:...,table:true}) 读回各列并核对行编号，再以 source.browser_row 或实际关联键继续。"}
    joins = args.get("joins", [])
    checked(isinstance(joins, list) and len(joins) <= 5, "最多关联 5 个本地表格")
    sources = [record]
    try:
        for join in joins:
            source_index = join.get("source", 0)
            checked(type(source_index) is int and 0 <= source_index < len(sources), "关联键须来自已经核对的前序来源")
            values = sources[source_index]["records"][0]["values"]
            local_key = join.get("key") or join.get("from")
            first = join.get("header_row", 1)
            checked(type(first) is int and 1 <= first <= 1_048_576, "header_row 需要有效的行号")
            path = input_path(join["path"], desktop)
            verified.append((path, file_version(path)))
            if not local_key:
                with ExitStack() as stack, table_rows(path, join, first, ({}, stack)) as (_, header, _, _):
                    shared = [str(h).strip() for h in header if h is not None and str(h).strip() in values]
                checked(len(shared) == 1, "请指定 from 与 key。两边同名的表头为 " + "、".join(shared[:16]))
                local_key = shared[0]
            previous = join.get("from", local_key)
            raw = values.get(previous)
            checked(raw is not None and not isinstance(raw, bool) and identifier(raw), f"前序来源缺少关联键「{previous}」")
            spec = {k: join[k] for k in ("path", "sheet", "header_row", "fields") if k in join}
            found = lookup_records({"keys": [identifier(raw)], "sources": [{**spec, "key": local_key}]}, desktop)["sources"][0]
            checked(found["ok"], found.get("error", "本地表读取不完整"))
            match = found["records"][0]
            checked(match["status"] == "unique", f"本地键「{local_key}」匹配状态 {match['status']}，行号 {match['rows']}")
            sources.append(found)
        checked(all(file_version(p) == version for p, version in verified), "关联期间本地来源发生变化，请重读")
        result = {"ok": True, "status": "matched", "sources": sources}
        if args.get("form") is not None:
            from web_form import form_batch
            result["form"] = form_batch(args["form"], sources)
        return bounded_output(result)
    except (OSError, ValueError, TypeError, KeyError) as error:
        return {"ok": False, "status": "needs_review", "reason": str(error)[:600]}
