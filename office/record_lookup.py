"""Read keyed records from local tables without copying a whole table into chat."""
import csv
import math
import re
from contextlib import ExitStack, contextmanager
from collections import OrderedDict
from itertools import islice
from pathlib import Path

from reports import (MAX_CELLS, MAX_ROWS, SPREADSHEETS, bounded_output, checked, csv_format, digest,
                     file_version, identifier, input_path, scalar, sheet_at, workbook)


@contextmanager
def table_rows(path, spec, first, books):
    """Stream the formula view once. Open a second view only for a requested formula."""
    if path.suffix.lower() == ".xls":
        from legacy_files import xls_rows
        with xls_rows(path,spec.get("sheet"),first) as (sheets,rows):
            def old_value(number,row,index,key=False):
                value = scalar(row[index]) if index < len(row) else None
                return identifier(value) if key and value is not None else value
            yield spec.get("sheet") or sheets[0],next(rows,[]),rows,old_value
        return
    if path.suffix.lower() in {".csv", ".tsv"}:
        checked(not spec.get("sheet"), "CSV/TSV 没有工作表，请省略 sheet")
        encoding, dialect = csv_format(path)
        with path.open(encoding=encoding, newline="") as stream:
            rows = islice(csv.reader(stream, dialect, strict=True), first - 1, None)
            def csv_value(number, row, index, key=False):
                return row[index] if index < len(row) else None
            yield None, next(rows, []), rows, csv_value
        return
    checked(path.suffix.lower() in SPREADSHEETS, "按键查找支持 XLSX、XLSM、CSV、TSV")
    with ExitStack() as resources:
        original = resources.enter_context(workbook(path, False, books))
        sheet = sheet_at(original, spec)
        # Read-only openpyxl trusts a producer's declared used range. Stream the XML
        # even when a third-party exporter has incorrectly declared just A1.
        sheet.reset_dimensions()
        rows = sheet.iter_rows(min_row=first)
        cached_rows, cached_number, cached_cells = None, first - 1, ()

        def excel_value(number, row, index, key=False):
            nonlocal cached_rows, cached_number, cached_cells
            if index >= len(row):
                return None
            cell = row[index]
            fmt = cell.number_format
            if cell.data_type == "f":
                if cached_rows is None:
                    cached = resources.enter_context(workbook(path, True, books))[sheet.title]
                    cached.reset_dimensions()
                    cached_rows = cached.iter_rows(min_row=first)
                if cached_number < number:
                    cached_cells = next(islice(cached_rows, number - cached_number - 1, None), ())
                    cached_number = number
                checked(index < len(cached_cells) and cached_cells[index].value is not None, "公式没有已保存的计算值")
                cell = cached_cells[index]
            checked(cell.data_type != "e", "单元格含 Excel 错误")
            value = scalar(cell.value)
            if value is None:
                return None
            if key or isinstance(value, (int, float)) and re.fullmatch(r"0{2,}", fmt or ""):
                return identifier(value, fmt)
            checked(not isinstance(value, float) or math.isfinite(value), "数字不是有限值")
            return value
        headings = next(rows, ())
        try:
            header = [excel_value(first, headings, i) for i in range(len(headings))]
            yield sheet.title, header, rows, excel_value
        finally:
            rows.close()
            if cached_rows is not None:
                cached_rows.close()


def columns_for(header, spec):
    names = [str(v).strip() if v is not None else "" for v in header]
    key = spec.get("key")
    checked(isinstance(key, str) and key.strip(), "每个来源需提供 key 匹配列表头")
    key = key.strip()
    requested = spec.get("fields")
    if requested is None:
        requested = [name for name in names if name]
    checked(isinstance(requested, list) and 1 <= len(requested) <= 16,
            "请指定 1–16 个 fields。可见表头：" + "、".join(n[:80] for n in names[:24]))
    checked(all(isinstance(f, str) and f.strip() for f in requested), "fields 需要实际表头名称")
    fields = [f.strip() for f in requested]
    checked(len(set(fields)) == len(fields), "所选表头重名，请指定唯一的列")
    positions = {}
    for name in dict.fromkeys([key, *fields]):
        hits = [i for i, h in enumerate(names) if h == name]
        checked(len(hits) == 1, f"表头「{name}」出现 {len(hits)} 次。可见表头：" + "、".join(h[:80] for h in names[:24]))
        positions[name] = hits[0]
    return key, fields, positions


_csv_indexes = OrderedDict()
_excel_indexes = OrderedDict()
_SEEN = object()
_INDEX_BYTES = 2 * 1024 * 1024
_INDEX_ROWS = 12_000
_INDEX_CELLS = 90_000


def remember(cache, key, value):
    for old in list(cache):
        if old[0] == key[0] and old[1] != key[1]:
            del cache[old]
    cache[key] = value
    cache.move_to_end(key)
    if len(cache) > 3:
        cache.popitem(last=False)
    return value


def add_row(index, token, number, row):
    previous = index.get(token)
    if previous is None:
        index[token] = [1, [number], row]
    else:
        previous[0] += 1
        if previous[0] <= 5:
            previous[1].append(number)
        previous[2] = None


def csv_index(path, version, first, key):
    # Warm worker only. One index serves different projections and new keys.
    # Keep full CSV text so formatting, quoted newlines and leading zeros survive.
    if version[2] > _INDEX_BYTES:
        return None
    # Some synchronizers preserve both size and timestamps on an in-place edit.
    # Hash only the bounded source files eligible for reuse.
    stamp = digest(path)
    cache_key = (path, version, first, key, stamp)
    if cache_key in _csv_indexes:
        _csv_indexes.move_to_end(cache_key)
        return _csv_indexes[cache_key]
    encoding, dialect = csv_format(path, stamp)
    with path.open(encoding=encoding, newline="") as stream:
        rows = islice(csv.reader(stream, dialect, strict=True), first - 1, None)
        header = next(rows, [])
        _, _, indices = columns_for(header, {"key": key, "fields": [key]})
        position = indices[key]
        index, cells = {}, 0
        for number, row in enumerate(rows, first+1):
            cells += max(1, len(row))
            checked(number-first <= MAX_ROWS and cells <= MAX_CELLS,
                    "数据超过单次完整核对范围，请缩小来源表，不采用部分扫描结果")
            if number-first > _INDEX_ROWS or cells > _INDEX_CELLS:
                index = None
                break
            if len(row) <= position or not row[position].strip():
                continue
            add_row(index, row[position].strip(), number, row)
    checked(file_version(path) == version, "建立索引期间文件发生了变化，请重读")
    return remember(_csv_indexes, cache_key, None if index is None else (None, header, index))


def excel_index(path, version, first, spec, books):
    # A one-off workbook lookup keeps its streaming path. Only a repeated projection
    # earns an index. Formula and error cells still use the normal verified reader.
    if version[2] > _INDEX_BYTES:
        return None
    fields = spec.get("fields")
    key = (path, version, first, spec.get("sheet"), spec.get("key"), tuple(fields) if fields is not None else None, digest(path))
    if key not in _excel_indexes:
        remember(_excel_indexes, key, _SEEN)
        return None
    cached = _excel_indexes[key]
    _excel_indexes.move_to_end(key)
    if cached is not _SEEN:
        return cached
    with table_rows(path, spec, first, books) as (sheet, header, rows, value_at):
        match, fields, positions = columns_for(header, spec)
        names = list(dict.fromkeys([*fields, match]))
        slots = [positions[f] for f in names]
        index, cells, text_size = {}, 0, 0
        for number, row in enumerate(rows, first + 1):
            cells += max(1, len(row))
            if number-first > min(MAX_ROWS, _INDEX_ROWS) or cells > min(MAX_CELLS, _INDEX_CELLS):
                return remember(_excel_indexes, key, None)
            if any(i < len(row) and row[i].data_type in ("f", "e") for i in slots):
                return remember(_excel_indexes, key, None)
            try:
                token = value_at(number, row, positions[match], True)
                if not token:
                    continue
                values = [value_at(number, row, i) for i in slots]
            except ValueError:
                return remember(_excel_indexes, key, None)
            text_size += len(token) + sum(len(v) for v in values if isinstance(v, str))
            if text_size > 1_000_000:
                return remember(_excel_indexes, key, None)
            add_row(index, token, number, values)
    checked(file_version(path) == version, "建立索引期间文件发生了变化，请重读")
    return remember(_excel_indexes, key, (sheet, names, index))


def scan_index(path, spec, keys, cached):
    sheet, header, index = cached
    key, fields, positions = columns_for(header, spec)
    checked(all(len(name) <= 256 for name in positions), "表头名称太长")
    records = []
    for token in keys:
        count, rows, data = index.get(token, (0, [], None))
        item = {"key": token, "status": "ambiguous" if count else "missing", "count": count, "rows": rows}
        if count == 1:
            values = {f: data[positions[f]] if positions[f] < len(data) else None for f in fields}
            bad = next((f for f, v in values.items() if isinstance(v, str) and len(v) > 4096), None)
            if bad:
                item.update(status="unresolved", error=f"第 {rows[0]} 行「{bad}」：值过长，请单独读取")
            else:
                item.update(status="unique", values=values)
        records.append(item)
    return bounded_output({"path": str(path), "sheet": sheet, "key_column": key, "records": records})


def scan(path, spec, keys, books, version):
    first = spec.get("header_row", 1)
    checked(type(first) is int and 1 <= first <= 1_048_576, "header_row 需要有效的表头行号")
    cached = None
    if path.suffix.lower() in {".csv", ".tsv"} and not spec.get("sheet"):
        key = spec.get("key")
        checked(isinstance(key, str) and key.strip(), "每个来源需提供 key 匹配列表头")
        cached = csv_index(path, version, first, key.strip())
    elif path.suffix.lower() in SPREADSHEETS:
        cached = excel_index(path, version, first, spec, books)
    if cached is not None:
        return scan_index(path, spec, keys, cached)
    records = {key: {"key": key, "status": "missing", "count": 0, "rows": []} for key in keys}
    with table_rows(path, spec, first, books) as (sheet, header, rows, value_at):
        key_col, fields, positions = columns_for(header, spec)
        checked(all(len(name) <= 256 for name in positions), "表头名称太长")
        key_index = positions[key_col]
        cells_read = 0
        for row_no, row in enumerate(rows, first + 1):
            cells_read += max(1, len(row))
            checked(row_no - first <= MAX_ROWS and cells_read <= MAX_CELLS,
                    "数据超过单次完整核对范围，请缩小来源表，不采用部分扫描结果")
            try:
                key = value_at(row_no, row, key_index, True)
            except ValueError as error:
                raise ValueError(f"第 {row_no} 行匹配列「{key_col}」无法核对：{error}") from error
            item = records.get(str(key).strip()) if key is not None else None
            if item is None:
                continue
            item["count"] += 1
            if len(item["rows"]) < 5:
                item["rows"].append(row_no)
            if item["count"] > 1:
                item.pop("values", None)
                item.pop("error", None)
                item["status"] = "ambiguous"
                continue
            try:
                values = {}
                for field in fields:
                    value = value_at(row_no, row, positions[field])
                    checked(not isinstance(value, str) or len(value) <= 4_096, "值过长，请单独读取")
                    values[field] = value
                item.update(status="unique", values=values)
            except ValueError as error:
                item.update(status="unresolved", error=f"第 {row_no} 行「{field}」：{error}")
    return bounded_output({"path": str(path), "sheet": sheet, "key_column": key_col, "records": list(records.values())})


def lookup_records(args, desktop):
    keys = args.get("keys")
    checked(isinstance(keys, list) and 1 <= len(keys) <= 32 and
            all(isinstance(k, str) and 0 < len(k.strip()) <= 256 for k in keys), "keys 需要 1–32 个文本编号，保留前导零")
    keys = list(dict.fromkeys(k.strip() for k in keys))
    specs = args.get("sources")
    checked(isinstance(specs, list) and 1 <= len(specs) <= 6, "sources 需要 1–6 个表格来源")
    results, versions = [], {}
    with ExitStack() as resources:
        books = ({}, resources)
        for spec in specs:
            try:
                path = input_path(spec["path"], desktop)
                version = file_version(path)
                checked(versions.setdefault(path, version) == version, "来源在批次内发生变化，请重读")
                results.append({"ok": True, **scan(path, spec, keys, books, version)})
            except Exception as error:
                results.append({"ok": False, "error": str(error)[:700]})
        # Recheck at the end, including sheets that share an open workbook.
        for i, result in enumerate(results):
            if result["ok"]:
                path = Path(result["path"])
                try:
                    unchanged = file_version(path) == versions[path]
                except OSError:
                    unchanged = False
                if not unchanged:
                    results[i] = {"ok": False, "error": "读取期间来源发生变化，请重读此来源"}
    answer = {"ok": all(r["ok"] for r in results), "sources": results}
    if args.get("form") is not None:
        from web_form import form_batch
        try:
            checked(answer["ok"], "批次内有来源未完整核对，请先处理对应来源")
            answer["form"] = form_batch(args["form"], results)
        except (ValueError, KeyError, TypeError) as error:
            answer["form"] = {"status": "needs_review", "error": str(error)[:700]}
    return bounded_output(answer)
