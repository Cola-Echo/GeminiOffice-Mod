"""Local document inspection and deterministic Office reports."""
import csv
import datetime as dt
import hashlib
import json
import math
import re
import sqlite3
import stat
import sys
import time
from copy import copy
from contextlib import ExitStack, closing, contextmanager, nullcontext
from contextvars import ContextVar
from functools import lru_cache
from itertools import chain, islice
from pathlib import Path
from uuid import uuid4
from project_space import current_root, ordinary_path, working_path
from received_files import TEXT_INPUTS, allowed_named_input, downloads_folder, named_file


# On Windows, NumPy's first native import can hang once the writer's
# cancellation thread is reading stdin. Both openpyxl and OCR use it.
if sys.platform == "win32" and sys.argv[1:2] == ["--writer"]:
    try:
        import numpy
    except ImportError:
        pass  # Other file operations can run without NumPy.

SPREADSHEETS = {".xlsx", ".xlsm"}
MAX_ROWS = 100_000
MAX_CELLS = 1_000_000
DOCX_TABLE_MAX_COLS = 64
DOCX_CELL_MAX_CHARS = 1000
PDF_DEFAULT_PAGE_LIMIT = 10
PPTX_DEFAULT_SLIDE_LIMIT = 12
pageable_result = ContextVar("pageable_office_result",default=False)


def checked(condition, message):
    if not condition:
        raise ValueError(message)


def bounded_output(result):
    limit = 4*1024*1024 if pageable_result.get() else 100_000
    checked(len(json.dumps(result, ensure_ascii=False).encode("utf-8")) <= limit,
            "回执过大，请分批核对记录或缩小字段范围")
    return result


def resolved(value, desktop):
    root = current_root.get()
    if root is not None:
        return working_path(root, value, desktop)
    checked(isinstance(value, str) and value.strip(), "请提供本机文件的绝对路径或 desktop:/downloads: 开头的路径")
    low = value.lower()
    if low.startswith("desktop:"):
        relative = value[8:].lstrip("/\\") or "."
        path = (desktop / relative).resolve()
        checked(path.is_relative_to(desktop), "desktop: 路径超出桌面")
    elif low.startswith("downloads:"):
        dl = downloads_folder().resolve()
        relative = value[10:].lstrip("/\\") or "."
        path = (dl / relative).resolve()
        checked(path.is_relative_to(dl), "downloads: 路径超出下载目录")
    elif low.startswith("documents:"):
        from project_space import _unbound_documents
        docs = _unbound_documents()
        relative = value[10:].lstrip("/\\") or "."
        path = (docs / relative).resolve()
        checked(path.is_relative_to(docs), "documents: 路径超出文档目录")
    elif low.startswith("temp:"):
        from project_space import _unbound_temp
        tmp = _unbound_temp()
        relative = value[5:].lstrip("/\\") or "."
        path = (tmp / relative).resolve()
        checked(path.is_relative_to(tmp), "temp: 路径超出临时目录")
    else:
        path = Path(value).expanduser()
        checked(path.is_absolute() and not str(path).startswith("\\\\"), "此工具使用本机盘符绝对路径或 desktop:/downloads: 路径")
        path = path.resolve()
    return ordinary_path(path)


def input_path(value, desktop):
    """A named inbox document can be a project input. Outputs keep their project scope."""
    if isinstance(value, str) and value.lower().startswith("downloads:"):
        return named_file("downloads", value[10:], desktop)
    if isinstance(value, str) and value.lower().startswith("wechat:"):
        return named_file("wechat", value[7:], desktop)
    try:
        return resolved(value, desktop)
    except ValueError:
        if current_root.get() is None or not isinstance(value, str):
            raise
        if value.lower().startswith("desktop:"):
            return named_file("desktop", value[8:], desktop)
        path = Path(value)
        if path.is_absolute() and ".." not in path.parts:
            for location, folder in (("desktop", desktop), ("downloads", downloads_folder())):
                for base in (folder, folder.resolve()):
                    if path.is_relative_to(base):
                        return named_file(location, str(path.relative_to(base)), desktop)
            return allowed_named_input(current_root.get(), value)
        raise


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def scalar(value):
    if isinstance(value, (dt.datetime, dt.date, dt.time)):
        return value.isoformat()
    if isinstance(value, dt.timedelta):
        return str(value)
    checked(value is None or isinstance(value, (str, int, float, bool)), "单元格必须是文字、数字、日期、布尔值或空值")
    return value


def identifier(value, number_format=None):
    if value is None:
        return ""
    if isinstance(value, (int, float)) and not isinstance(value, bool) and float(value).is_integer():
        integer = str(int(value))
        if number_format and re.fullmatch(r"0{2,}", number_format):
            return integer.zfill(len(number_format))
        return integer
    return str(value).strip()


def sheet_at(book, spec):
    title = spec.get("sheet") or book.sheetnames[0]
    checked(title in book.sheetnames, f"找不到工作表「{title}」，可用工作表为 " + "、".join(book.sheetnames))
    sheet = book[title]
    checked(hasattr(sheet, "iter_rows"), f"「{title}」不是数据工作表")
    return sheet


def file_label(path):
    return {"path": str(path), "bytes": path.stat().st_size}


def validate_doc_name(name, suffix):
    checked(isinstance(name, str) and name.strip() and len(name) <= 120, "请提供有效的文件名")
    checked(Path(name).name == name and not re.search(r'[<>:"/\\|?*\x00-\x1f]', name)
            and not Path(name).is_reserved() and name.rstrip(" .") == name, "文件名不能包含路径、设备名或非法字符")
    checked(Path(name).suffix.lower() == suffix, f"文件名须以 {suffix} 结尾")
    return name


def file_version(path):
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def csv_format(path, content_stamp=None):
    version = file_version(path)
    result = detect_csv_format(path, version if content_stamp is None else (*version, content_stamp))
    checked(file_version(path) == version, "读取期间文件发生变化，请重新读取")
    return result


@lru_cache(maxsize=64)
def detect_encoding(path, version):
    # Validate the full stream before committing to a fallback. Cache only metadata.
    with path.open("rb") as f:
        signature = f.read(4)
    candidates = ["utf-16"] if signature.startswith((b"\xff\xfe", b"\xfe\xff")) else ["utf-8-sig", "gb18030"]
    for encoding in candidates:
        try:
            with path.open(encoding=encoding, newline="") as f:
                while f.read(65536):
                    pass
            return encoding
        except UnicodeDecodeError:
            continue
    raise ValueError("文件编码无法识别，请另存为 UTF-8")


@lru_cache(maxsize=64)
def detect_csv_format(path, version):
    encoding = detect_encoding(path, version)
    with path.open(encoding=encoding, newline="") as stream:
        sample = stream.read(4096)
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",\t;")
    except csv.Error:
        dialect = csv.excel_tab if path.suffix.lower() == ".tsv" else csv.excel
    return encoding, dialect


def workbook(path, data_only, batch=None):
    from openpyxl import load_workbook
    key=(path,data_only)
    if batch is not None and key in batch[0]:
        return nullcontext(batch[0][key])
    opened=closing(load_workbook(path,read_only=True,data_only=data_only,keep_links=False))
    if batch is None:
        return opened
    cache,resources=batch
    cache[key]=resources.enter_context(opened)
    return nullcontext(cache[key])


@contextmanager
def table_stream(path, sheet, start_row, check_formulas=False, batch=None, *, preserve_padded_ids=False,
                 on_unresolved_cell=None, defer_formula_errors=False):
    if path.suffix.lower() == ".xls":
        from legacy_files import xls_rows
        with xls_rows(path,sheet,start_row) as data:
            yield data
        return
    if path.suffix.lower() in {".csv", ".tsv"}:
        encoding, dialect = csv_format(path)
        with path.open(encoding=encoding, newline="") as f:
            yield [], islice(csv.reader(f, dialect), start_row - 1, None)
        return
    checked(path.suffix.lower() in SPREADSHEETS, "可直接按表读取 XLSX、XLSM、CSV、TSV")
    with ExitStack() as resources:
        book = resources.enter_context(workbook(path, not check_formulas, batch))
        source_sheet = sheet_at(book, {"sheet": sheet})
        # Exporters can declare A1 for a full table, or the entire grid for a small one.
        source_sheet.reset_dimensions()
        rows = resources.enter_context(closing(source_sheet.iter_rows(min_row=start_row, values_only=not check_formulas)))
        if not check_formulas:
            yield book.sheetnames, rows
            return
        def checked_rows():
            cached_rows = None
            cached_number = start_row - 1
            cached_row = ()
            for number, row in enumerate(rows, start_row):
                values = []
                problems = None
                for index, cell in enumerate(row):
                    value = cell.value
                    issue = None
                    if cell.data_type == "f":
                        if cached_rows is None:
                            cached = resources.enter_context(workbook(path, True, batch))[source_sheet.title]
                            cached.reset_dimensions()
                            cached_rows = resources.enter_context(closing(cached.iter_rows(min_row=start_row)))
                        if number != cached_number:
                            cached_row = next(islice(cached_rows, number - cached_number - 1, None), ())
                            cached_number = number
                        saved = cached_row[index] if index < len(cached_row) else None
                        if saved is None or saved.value is None:
                            value = None
                            issue = "formula_without_saved_value"
                        else:
                            value = saved.value
                            if saved.data_type == "e" or isinstance(value,str) and value in {"#DIV/0!", "#VALUE!", "#REF!", "#N/A", "#NAME?", "#NUM!", "#NULL!"}:
                                issue = "excel_error"
                    elif cell.data_type == "e":
                        issue = "excel_error"
                    if issue is not None:
                        if on_unresolved_cell is not None:
                            on_unresolved_cell(index + 1, cell.coordinate, issue)
                        else:
                            detail = ("公式没有已保存的计算值。请用 Excel 重算并保存后重试"
                                      if issue == "formula_without_saved_value" else "含 Excel 错误，请核对源表后重试")
                            problem = f"{source_sheet.title}!{cell.coordinate} {detail}"
                            if not defer_formula_errors or number == start_row:
                                raise ValueError(problem)
                            if problems is None:
                                problems = {}
                            problems[index] = problem
                            value = None
                    if preserve_padded_ids and isinstance(value, (int, float)) and not isinstance(value, bool) and re.fullmatch(r"0{2,}", cell.number_format or ""):
                        value = identifier(value, cell.number_format)
                    values.append(value)
                yield RowWithCellErrors(values, problems) if problems else values
        yield book.sheetnames, checked_rows()


def page(items, offset, limit):
    sample = list(islice(items, offset, offset + limit + 1))
    return sample[:limit], offset + limit if len(sample) > limit else None


@contextmanager
def preview_table(path, sheet, first, batch):
    if path.suffix.lower() not in SPREADSHEETS:
        with table_stream(path, sheet, first, batch=batch) as (names, rows):
            yield names, rows, 0
        return
    with workbook(path, True, batch) as book:
        # Keep the original width for horizontal navigation, even across a batch.
        # Reset only the scan's bounds so an underreported dimension cannot hide cells.
        scan = copy(sheet_at(book, {"sheet":sheet}))
        declared_width = scan.max_column or 0
        scan.reset_dimensions()
        with closing(scan.iter_rows(min_row=first, values_only=True)) as rows:
            yield book.sheetnames, rows, declared_width


def _infer_preview_column_types(sample, start_col, max_cols=12):
    """Infer DuckDB-aligned column types from the first preview page (header + sampled data rows)."""
    if len(sample) < 2:
        return {}
    raw_headers = list(sample[0][start_col:start_col + max_cols])
    headers = [h.strip() if isinstance(h, str) and h.strip() else "" for h in raw_headers]
    nonempty = [h for h in headers if h]
    if not nonempty or len({h.casefold() for h in nonempty}) != len(nonempty):
        return {}
    from analytics import IDENTIFIER, NUMBER
    inferred = {}
    data_rows = sample[1:]
    for rel_idx, header in enumerate(headers):
        if not header:
            continue
        if IDENTIFIER.search(header) or IDENTIFIER.search(header.lower()):
            inferred[header] = "VARCHAR"
            continue
        col_idx = start_col + rel_idx
        max_whole = 0
        max_frac = 0
        seen_currency = None
        numeric = True
        saw_value = False
        for row in data_rows:
            if col_idx >= len(row):
                continue
            raw_v = row[col_idx]
            try:
                value = scalar(raw_v)
            except ValueError:
                numeric = False
                break
            if value is None or value == "":
                continue
            text = str(value)
            stripped = text.strip()
            if not stripped:
                continue
            saw_value = True
            accounting = stripped.startswith("(") and stripped.endswith(")")
            match = NUMBER.fullmatch(stripped[1:-1].strip() if accounting else stripped)
            currency = match["currency"].replace("￥", "¥") if match else ""
            if (not match or (match["sign"] and match["postsign"]) or (accounting and (match["sign"] or match["postsign"]))
                    or (currency and seen_currency and seen_currency != currency)):
                numeric = False
                break
            whole = match["whole"].replace(",", "")
            if isinstance(raw_v, str) and not match["fraction"] and not currency and "," not in text and len(whole) > 15:
                numeric = False
                break
            max_whole = max(max_whole, len(whole))
            max_frac = max(max_frac, len(match["fraction"] or ""))
            seen_currency = currency or seen_currency
        if numeric and saw_value and max_whole + max_frac <= 38:
            inferred[header] = "BIGINT" if not max_frac and max_whole <= 18 else f"DECIMAL(38,{max_frac})"
        else:
            inferred[header] = "VARCHAR"
    return inferred


_DOCX_HEADING_STYLE_RE = re.compile(r"^(?:heading|标题)\s*(\d+)$", re.I)
_SECTION_HEADING_RE = re.compile(
    r"^(?:第[一二三四五六七八九十百千万0-9]+[章节条款篇部]|[0-9]+(?:\.[0-9]+){0,3}\s+\S|[一二三四五六七八九十]+[、.]\s*\S)"
)
_MD_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")


def _outline_excerpt(value, max_chars=96):
    value = scalar(value)
    if isinstance(value, str):
        cleaned = " ".join(value.split())
        return cleaned[: max_chars - 1] + "…" if len(cleaned) > max_chars else cleaned
    return value


def _docx_heading_level(paragraph):
    style_name = ""
    try:
        style_name = str(paragraph.style.name or "").strip()
    except Exception:
        style_name = ""
    if not style_name:
        return None, ""
    low = style_name.casefold()
    if low in {"title", "标题"}:
        return 0, style_name
    if low in {"subtitle", "副标题"}:
        return 1, style_name
    match = _DOCX_HEADING_STYLE_RE.match(style_name)
    if match:
        return int(match.group(1)), style_name
    return None, style_name


def _inspect_outline(path, ext, meta, args, offset, limit, batch=None):
    from document_ocr import IMAGE_TYPES
    if ext in IMAGE_TYPES:
        from document_ocr import preview_image
        return {**meta, "mode": "outline", **preview_image(path, False)}
    if ext in SPREADSHEETS:
        with workbook(path, True, batch) as book:
            sheets = list(book.sheetnames)
            sheet_outline = []
            for title in sheets[:32]:
                ws = book[title]
                max_row = ws.max_row or 0
                max_col = ws.max_column or 0
                headers = []
                if hasattr(ws, "iter_rows"):
                    scan = copy(ws)
                    scan.reset_dimensions()
                    with closing(scan.iter_rows(min_row=1, max_row=5, values_only=True)) as rows:
                        for row in rows:
                            vals = [_outline_excerpt(v, 64) for v in row[:24]]
                            while vals and (vals[-1] is None or vals[-1] == ""):
                                vals.pop()
                            if vals:
                                headers = vals
                                break
                sheet_outline.append({
                    "sheet": title,
                    "max_row": max_row,
                    "max_column": max_col,
                    "headers": headers,
                })
            return {
                **meta,
                "mode": "outline",
                "sheet_count": len(sheets),
                "sheets": sheets[:64],
                "sheet_outline": sheet_outline,
                **({"outline_truncated": True} if len(sheets) > 32 else {}),
            }
    if ext in {".csv", ".tsv"}:
        encoding, dialect = csv_format(path)
        headers = []
        row_count = 0
        truncated = False
        with path.open(encoding=encoding, newline="") as f:
            reader = csv.reader(f, dialect)
            first_row = next(reader, None)
            if first_row is not None:
                headers = [_outline_excerpt(v, 64) for v in first_row[:32]]
                row_count = 1
                for _ in reader:
                    row_count += 1
                    if row_count > MAX_ROWS:
                        truncated = True
                        break
        return {
            **meta,
            "mode": "outline",
            "encoding": encoding,
            "sheet_count": 1,
            "sheets": [],
            "columns": headers,
            "column_count": len(first_row) if first_row is not None else 0,
            "row_count": MAX_ROWS if truncated else row_count,
            **({"row_count_truncated": True, "heavy_office_hint": "表行数超过 10 万行预览上限，建议直接用 office.query（DuckDB 引擎）或 office.python_script + duckdb 进行全量精确聚合。"} if truncated else {}),
        }
    if ext == ".xls":
        with table_stream(path, args.get("sheet"), 1, batch=batch) as (sheets, rows):
            headers = []
            for row in islice(rows, 5):
                vals = [_outline_excerpt(v, 64) for v in row[:24]]
                while vals and (vals[-1] is None or vals[-1] == ""):
                    vals.pop()
                if vals:
                    headers = vals
                    break
            return {
                **meta,
                "mode": "outline",
                "sheet_count": len(sheets),
                "sheets": sheets[:64],
                "sheet": args.get("sheet") or (sheets[0] if sheets else None),
                "headers": headers,
            }
    if ext == ".docx":
        from docx import Document
        doc = Document(path)
        styled_headings = []
        fallback_headings = []
        table_summaries = []
        block_index = 0
        table_idx = 0
        for block in doc.iter_inner_content():
            if hasattr(block, "rows"):
                table_idx += 1
                rows_list = block.rows
                row_count = len(rows_list)
                col_count = max((len(r.cells) for r in rows_list), default=0)
                if len(table_summaries) < 64:
                    headers = []
                    if rows_list:
                        headers = [_outline_excerpt(c.text, 64) for c in rows_list[0].cells[:16]]
                    table_summaries.append({
                        "table": table_idx,
                        "rows": row_count,
                        "columns": col_count,
                        "headers": headers,
                    })
                block_index += row_count
            else:
                text = block.text.strip()
                if text:
                    lvl, style_name = _docx_heading_level(block)
                    if lvl is not None:
                        styled_headings.append({
                            "offset": block_index,
                            "level": lvl,
                            "style": style_name,
                            "text": text[:200],
                        })
                    elif len(text) <= 120 and _SECTION_HEADING_RE.match(text):
                        fallback_headings.append({
                            "offset": block_index,
                            "level": 1,
                            "text": text[:200],
                        })
                    block_index += 1
        all_headings = styled_headings if styled_headings else fallback_headings
        return {
            **meta,
            "mode": "outline",
            "paragraphs": len(doc.paragraphs),
            "tables": len(doc.tables),
            "heading_count": len(all_headings),
            "headings": all_headings[:200],
            "table_summaries": table_summaries,
            **({"outline_truncated": True} if len(all_headings) > 200 or table_idx > 64 else {}),
        }
    if ext == ".pdf":
        from document_ocr import open_pdf, pdf_page
        with open_pdf(path, args.get("password")) as doc:
            raw_toc = doc.get_toc(simple=True) or []
            toc = [
                {"level": int(lvl), "title": str(title).strip()[:200], "page": int(pg)}
                for lvl, title, pg in raw_toc[:200]
            ]
            page_window = min(60, max(30, limit))
            end = min(len(doc), offset + page_window)
            page_previews = []
            for i in range(offset, end):
                txt = pdf_page(doc, i).get_text("text") or ""
                first_line = next((ln.strip() for ln in txt.splitlines() if ln.strip()), "")
                page_previews.append({
                    "page": i + 1,
                    "title": first_line[:120],
                    "chars": len(txt),
                })
            return {
                **meta,
                "mode": "outline",
                "page_count": len(doc),
                "toc_count": len(raw_toc),
                "toc": toc,
                **({"toc_truncated": True} if len(raw_toc) > 200 else {}),
                "pages": page_previews,
                "next_offset": end if end < len(doc) else None,
            }
    if ext == ".pptx":
        from document_search import presentation
        with presentation(path) as (count, text_at):
            slide_window = min(60, max(30, limit))
            end = min(count, offset + slide_window)
            slides = []
            for i in range(offset, end):
                txt = text_at(i) or ""
                nonempty = [ln.strip() for ln in txt.splitlines() if ln.strip()]
                slides.append({
                    "slide": i + 1,
                    "title": nonempty[0][:160] if nonempty else "",
                    "line_count": len(nonempty),
                    "chars": len(txt),
                })
            return {
                **meta,
                "mode": "outline",
                "slide_count": count,
                "slides": slides,
                "next_offset": end if end < count else None,
            }
    if ext == ".doc":
        from legacy_files import doc_lines
        headings = []
        previews = []
        line_count = 0
        for idx, raw_line in enumerate(doc_lines(path)):
            line_count += 1
            text = raw_line.strip()
            if text:
                if len(previews) < 10:
                    previews.append(text[:160])
                if len(headings) < 120 and len(text) <= 120 and _SECTION_HEADING_RE.match(text):
                    headings.append({"offset": idx, "text": text[:200]})
            if line_count >= 5000:
                break
        return {
            **meta,
            "mode": "outline",
            "line_count": line_count,
            "headings": headings,
            "preview_lines": previews,
        }
    if ext in TEXT_INPUTS:
        encoding = detect_encoding(path, file_version(path))
        headings = []
        previews = []
        total_lines = 0
        truncated = False
        is_md = ext in {".md", ".markdown"}
        with path.open(encoding=encoding) as f:
            for line_no, raw_line in enumerate(f, 1):
                total_lines = line_no
                text = raw_line.strip()
                if text:
                    if len(previews) < 10:
                        previews.append(text[:160])
                    m = _MD_HEADING_RE.match(text) if is_md else None
                    if m:
                        if len(headings) < 200:
                            headings.append({"line": line_no, "level": len(m.group(1)), "text": m.group(2)[:200]})
                    elif not is_md and len(text) <= 120 and _SECTION_HEADING_RE.match(text):
                        if len(headings) < 200:
                            headings.append({"line": line_no, "level": 1, "text": text[:200]})
                if line_no >= 50_000:
                    truncated = True
                    break
        return {
            **meta,
            "mode": "outline",
            "encoding": encoding,
            "total_lines": total_lines,
            **({"lines_truncated": True} if truncated else {}),
            "headings": headings,
            "preview_lines": previews,
        }
    raise ValueError("当前格式可用 office.files(read_text) 或 office.python_script 读取")


def _inspect_extract_to_file(path, ext, meta, args, desktop, batch=None):
    """Extract full document text/tables cleanly to an output file and return a compact receipt."""
    import io as _io
    from document_ocr import IMAGE_TYPES
    from worker import resolve_output_to_file, write_output_to_file

    raw_out = args.get("output_to_file") if args.get("output_to_file") is not None else args.get("output_path")
    checked(isinstance(raw_out, str) and raw_out.strip(), "mode='extract_to_file' 需要提供 output_to_file（或 output_path）")
    out_target = resolve_output_to_file(raw_out, current_root.get(), desktop)
    ocr = args.get("ocr", False)
    checked(type(ocr) is bool and (not ocr or ext in IMAGE_TYPES | {".pdf"}), "ocr 适用于 PDF 或本机图片")
    out_ext = out_target.suffix.lower()
    extra_stats = {}

    if ext in IMAGE_TYPES:
        checked(ocr, "图片 extract_to_file 需要同时传 ocr: true")
        from document_ocr import image_text
        full_text = image_text(path)
        extra_stats["source"] = "ocr"
    elif ext == ".pdf":
        from document_ocr import open_pdf, pdf_pages
        with open_pdf(path, args.get("password")) as doc:
            total_pages = len(doc)
            parts = []
            start = max(0, int(args.get("offset", 0)))
            count = total_pages if args.get("limit") is None else max(1, int(args["limit"]))
            for idx, page_text, _src in pdf_pages(doc, start, count, ocr, deadline_seconds=180, include_markup=True):
                parts.append(f"--- Page {idx + 1} ---\n{page_text.rstrip()}\n")
            full_text = "\n".join(parts)
            extra_stats["page_count"] = total_pages
            extra_stats["pages_extracted"] = len(parts)
            end = start + len(parts)
            extra_stats.update(offset=start, complete=end >= total_pages, truncated=end < total_pages,
                               next_offset=end if end < total_pages else None)
            if end < total_pages and total_pages >= 20:
                extra_stats["chunk_hint"] = "该 PDF 页数较多，建议用 office.subagent 或 office.python_script 调用 office_tools.inspect 按页分片提取汇总，避免占用过多主对话轮次。"
    elif ext == ".docx":
        from docx import Document
        doc = Document(path)
        parts = []
        tbl_count = 0
        for block in doc.iter_inner_content():
            if hasattr(block, "rows"):
                tbl_count += 1
                rows_txt = []
                for row in block.rows:
                    cells_txt = [c.text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", " ").replace("\t", " ") for c in row.cells]
                    rows_txt.append("\t".join(cells_txt))
                if rows_txt:
                    parts.append(f"--- Table {tbl_count} ---\n" + "\n".join(rows_txt))
            elif block.text.strip():
                parts.append(block.text)
        from document_search import word_stories
        parts.extend(text for _, text in word_stories(doc))
        full_text = "\n\n".join(parts) + ("\n" if parts else "")
        extra_stats["paragraphs"] = len(doc.paragraphs)
        extra_stats["tables"] = len(doc.tables)
    elif ext == ".doc":
        from legacy_files import doc_lines
        lines_list = list(doc_lines(path))
        full_text = "\n".join(lines_list) + ("\n" if lines_list else "")
        extra_stats["line_count"] = len(lines_list)
    elif ext == ".pptx":
        from document_search import presentation
        with presentation(path) as (count, text_at):
            parts = [f"--- Slide {i + 1} ---\n{text_at(i).rstrip()}\n" for i in range(count)]
            full_text = "\n".join(parts)
            extra_stats["slide_count"] = count
            extra_stats["slides_extracted"] = count
    elif ext in SPREADSHEETS | {".csv", ".tsv", ".xls"}:
        req_sheet = args.get("sheet")
        extracted_sheets = []
        total_rows = 0
        sheets_to_read = [req_sheet] if req_sheet else [None]
        if req_sheet is None and ext in SPREADSHEETS | {".xls"}:
            with preview_table(path, None, 1, batch) as (all_sheets, _rows, _w):
                if all_sheets:
                    sheets_to_read = list(all_sheets[:64])
        if out_ext == ".json":
            payload = {}
            for sname in sheets_to_read:
                with preview_table(path, sname, 1, batch) as (all_sheets, rows, _w):
                    actual_name = sname or (all_sheets[0] if all_sheets else "Sheet1")
                    s_rows = []
                    for r in islice(rows, MAX_ROWS):
                        s_rows.append([scalar(v) for v in r])
                    payload[actual_name] = s_rows
                    extracted_sheets.append(actual_name)
                    total_rows += len(s_rows)
            full_text = json.dumps(payload[extracted_sheets[0]] if len(extracted_sheets) == 1 else payload, ensure_ascii=False, indent=2) + "\n"
        elif out_ext == ".jsonl":
            buf = _io.StringIO()
            for sname in sheets_to_read:
                with preview_table(path, sname, 1, batch) as (all_sheets, rows, _w):
                    actual_name = sname or (all_sheets[0] if all_sheets else "Sheet1")
                    extracted_sheets.append(actual_name)
                    for r in islice(rows, MAX_ROWS):
                        vals = [scalar(v) for v in r]
                        rec = vals if len(sheets_to_read) == 1 else {"sheet": actual_name, "row": vals}
                        buf.write(json.dumps(rec, ensure_ascii=False) + "\n")
                        total_rows += 1
            full_text = buf.getvalue()
        elif out_ext == ".csv":
            buf = _io.StringIO()
            writer = csv.writer(buf, lineterminator="\n")
            for idx_s, sname in enumerate(sheets_to_read):
                with preview_table(path, sname, 1, batch) as (all_sheets, rows, _w):
                    actual_name = sname or (all_sheets[0] if all_sheets else "Sheet1")
                    extracted_sheets.append(actual_name)
                    if len(sheets_to_read) > 1:
                        if idx_s > 0:
                            writer.writerow([])
                        writer.writerow([f"=== Sheet: {actual_name} ==="])
                    for r in islice(rows, MAX_ROWS):
                        writer.writerow(["" if v is None else scalar(v) for v in r])
                        total_rows += 1
            full_text = buf.getvalue()
        else:
            parts = []
            for sname in sheets_to_read:
                with preview_table(path, sname, 1, batch) as (all_sheets, rows, _w):
                    actual_name = sname or (all_sheets[0] if all_sheets else "Sheet1")
                    extracted_sheets.append(actual_name)
                    sheet_lines = [f"=== Sheet: {actual_name} ==="] if len(sheets_to_read) > 1 else []
                    for r in islice(rows, MAX_ROWS):
                        sheet_lines.append("\t".join(
                            "" if v is None else str(scalar(v)).replace("\t", " ").replace("\r\n", " ").replace("\n", " ")
                            for v in r
                        ))
                        total_rows += 1
                    parts.append("\n".join(sheet_lines))
            full_text = "\n\n".join(parts) + ("\n" if parts else "")
        extra_stats["sheets_extracted"] = extracted_sheets
        extra_stats["rows_extracted"] = total_rows
    elif ext in TEXT_INPUTS:
        encoding = detect_encoding(path, file_version(path))
        checked(path.stat().st_size <= 32 * 1024 * 1024, "extract_to_file 文本文件超过 32 MiB 上限")
        full_text = path.read_text(encoding=encoding, errors="replace")
        extra_stats["encoding"] = encoding
    else:
        raise ValueError("当前文件格式不支持 extract_to_file")

    file_meta = write_output_to_file(out_target, full_text)
    return {
        "ok": True,
        **meta,
        "mode": "extract_to_file",
        **file_meta,
        **extra_stats,
    }


def _directory_entries(path, hint):
    entries = []
    for child in path.iterdir():
        if child.name.startswith(".") or hint not in child.name.casefold():
            continue
        try:
            info = child.lstat()
            if getattr(info, "st_file_attributes", 0) & (stat.FILE_ATTRIBUTE_HIDDEN | stat.FILE_ATTRIBUTE_REPARSE_POINT):
                continue
            if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                continue
            ordinary_path(child)
        except (OSError, ValueError):
            continue
        folder = stat.S_ISDIR(info.st_mode)
        entries.append({"name": child.name, "kind": "folder" if folder else "file",
                        "ext": "" if folder else child.suffix.lower()})
    return sorted(entries, key=lambda e: (e["kind"] != "folder", e["name"].casefold()))


def _inspect_media(path, ext):
    import shutil
    import subprocess
    import wave
    if ext == ".wav":
        with wave.open(str(path), "rb") as audio:
            return {"channels": audio.getnchannels(), "sample_rate": audio.getframerate(),
                    "frames": audio.getnframes(), "duration_seconds": audio.getnframes() / audio.getframerate()}
    with path.open("rb") as source:
        header = source.read(256)
        source.seek(0)
        info = {"format": ext[1:], "header_hex": header[:32].hex(), "metadata_source": "header"}
        if ext == ".mp3" and header.startswith(b"ID3") and len(header) >= 10:
            info["id3_version"] = f"2.{header[3]}.{header[4]}"
        elif ext == ".mp3" and len(header) >= 4 and header[0] == 255 and header[1] & 224 == 224:
            info["mpeg_frame_header"] = header[:4].hex()
        elif ext in {".mp4", ".mov"} and len(header) >= 16 and header[4:8] == b"ftyp":
            info.update(major_brand=header[8:12].decode("ascii", "replace"), minor_version=int.from_bytes(header[12:16], "big"))
        elif ext == ".webm" and header.startswith(b"\x1a\x45\xdf\xa3"):
            info["container"] = "EBML"
            if b"\x42\x82\x84webm" in header:
                info["doc_type"] = "webm"
        probe = shutil.which("ffprobe")
        if probe:
            try:
                fmt = {".mp3": "mp3", ".mp4": "mov", ".mov": "mov", ".webm": "matroska"}[ext]
                proc = subprocess.run([probe, "-v", "error", "-protocol_whitelist", "pipe", "-f", fmt,
                                       "-i", "pipe:0", "-show_entries",
                                       "format=format_name,duration:stream=codec_type,codec_name,width,height,sample_rate,channels",
                                       "-of", "json"], stdin=source, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                      timeout=5, check=True)
                metadata = json.loads(proc.stdout)
                info.update(metadata_source="ffprobe", streams=metadata.get("streams", []),
                            container_metadata=metadata.get("format", {}))
            except (OSError, subprocess.SubprocessError, ValueError):
                pass
        elif info.get("major_brand") or info.get("container") == "EBML":
            import base64
            import cv2
            source.seek(0)
            capture = cv2.VideoCapture(source, cv2.CAP_FFMPEG, [
                cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 5000, cv2.CAP_PROP_READ_TIMEOUT_MSEC, 2000])
            try:
                if not capture.isOpened():
                    return info
                width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
                height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
                if width < 1 or height < 1 or width * height > 32_000_000:
                    return info
                count = max(0, int(capture.get(cv2.CAP_PROP_FRAME_COUNT)))
                fps = capture.get(cv2.CAP_PROP_FPS)
                info.update(metadata_source="opencv", frame_count=count,
                            streams=[{"codec_type": "video", "width": width, "height": height}])
                if math.isfinite(fps) and fps > 0 and count:
                    info.update(fps=fps, duration_seconds=count / fps)
                frames, images = [], []
                for index in sorted({0, count // 2, max(0, count - 1)}):
                    if index and not capture.set(cv2.CAP_PROP_POS_FRAMES, index):
                        continue
                    ok, pixels = capture.read()
                    if not ok:
                        continue
                    h, w = pixels.shape[:2]
                    scale = min(1.0, 320 / max(w, h))
                    size = (max(1, round(w * scale)), max(1, round(h * scale)))
                    thumb = cv2.resize(pixels, size, interpolation=cv2.INTER_AREA)
                    ok, encoded = cv2.imencode(".jpg", thumb, [cv2.IMWRITE_JPEG_QUALITY, 70])
                    if ok and encoded.nbytes <= 128 * 1024:
                        frames.append({"frame_index": index, "width": size[0], "height": size[1]})
                        images.append({"mimeType": "image/jpeg", "data": base64.b64encode(encoded).decode("ascii")})
                if frames:
                    info.update(frames=frames, _images=images)
            except (cv2.error, ValueError, OverflowError):
                pass
            finally:
                capture.release()
        return info


def parquet_preview_value(value, width=500):
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int) and abs(value) < 2**53 or isinstance(value, float) and math.isfinite(value):
        return value
    if isinstance(value, bytes):
        text = value[:width].hex()
    elif isinstance(value, (dict, list, tuple)):
        text = json.dumps(value, ensure_ascii=False, default=str)
    else:
        text = str(value)
    return text if len(text) <= width else text[:width - 1] + "…"


def inspect(args, desktop, batch=None):
    path = input_path(args["path"], desktop)
    search_keys = [k for k in ("find_text", "find_id") if k in args]
    checked(len(search_keys) <= 1, "查原文用 find_text，查完整编号用 find_id，请选一种")
    raw_mode = args.get("mode")
    if raw_mode is None:
        mode = "full"
    else:
        checked(isinstance(raw_mode, str) and raw_mode.strip().lower() in {"full", "outline", "extract_to_file"},
                "mode 仅支持 full、outline 或 extract_to_file")
        mode = raw_mode.strip().lower()
    explicit_columns_limit = None
    if "columns_limit" in args and args["columns_limit"] is not None:
        raw_cl = args["columns_limit"]
        checked(type(raw_cl) is int and 1 <= raw_cl <= 48, "columns_limit 需在 1–48 之间")
        explicit_columns_limit = raw_cl
    explicit_cell_chars = None
    if "cell_chars" in args and args["cell_chars"] is not None:
        raw_cc = args["cell_chars"]
        checked(type(raw_cc) is int and 16 <= raw_cc <= 500, "cell_chars 需在 16–500 之间")
        explicit_cell_chars = raw_cc
    has_explicit_limit = "limit" in args and args["limit"] is not None
    offset = max(0, int(args.get("offset", 0)))
    limit = min(50, max(1, int(args.get("limit", 8))))
    if path.is_dir():
        checked(mode != "extract_to_file", "extract_to_file 需要文件路径，不支持目录")
        checked(not search_keys, "正文定位请传文件路径，多份已知文件可用 office.inspect_many")
        hint = str(args.get("name_contains", "")).casefold()
        entries = _directory_entries(path, hint)
        items, nxt = page(entries, offset, limit)
        if mode == "outline":
            folder_count = sum(e["kind"] == "folder" for e in entries)
            return {
                "path": str(path),
                "mode": "outline",
                "count": len(entries),
                "folders": folder_count,
                "files": len(entries) - folder_count,
                "entries": items,
                "next_offset": nxt,
            }
        return {"path":str(path),"count":len(entries),"entries":items,"next_offset":nxt}
    checked(path.is_file(), f"找不到本机文件：{path}")
    ext = path.suffix.lower()
    meta = file_label(path)
    if mode == "extract_to_file":
        checked(not search_keys, "extract_to_file 不与 find_text/find_id 同传")
        return _inspect_extract_to_file(path, ext, meta, args, desktop, batch=batch)
    from document_ocr import IMAGE_TYPES
    ocr=args.get("ocr",False)
    ocr_mode=str(args.get("ocr_mode") or "local").strip().lower()
    checked(ocr_mode in ("local","vision"),"ocr_mode 仅支持 local 或 vision")
    checked(type(ocr) is bool and (not ocr or ext in IMAGE_TYPES|{".pdf"}),"ocr 适用于 PDF 或本机图片")
    if ocr_mode == "vision" and ext == ".pdf" and not search_keys:
        from gemini_office import render_pdf_pages_for_vision
        vis_limit = min(6, max(1, int(args.get("limit") or 4)))
        return {**meta, **render_pdf_pages_for_vision(path, offset=offset, max_pages=vis_limit)}
    text_offset=args.get("text_offset",0)
    checked(type(text_offset) is int and 0<=text_offset<=16_777_216,"text_offset 超出范围")
    if ext == ".ppt":
        return {**meta, "format": "ppt", "next": "旧版 PPT 请用 office.python_script 转为 .pptx，再用 office.inspect 读取。"}
    if not search_keys and ext in {".html", ".htm", ".svg"}:
        checked(meta["bytes"] <= 16 * 1024 * 1024, "标记文档超过 16 MiB 预览上限")
        if ext == ".svg":
            from xml.etree import ElementTree
            root = ElementTree.parse(path).getroot()
            checked(root.tag.split("}")[-1] == "svg", "文件未包含 SVG 根元素")
            content = "\n".join("".join(el.itertext()) for el in root.iter()
                                if el.tag.split("}")[-1] in {"title", "desc", "text"})
            return {**meta, "format": "svg", "viewBox": root.get("viewBox"), "text": content[text_offset:text_offset + 6000],
                    "next_text_offset": text_offset + 6000 if len(content) > text_offset + 6000 else None}
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(path.read_bytes(), "html.parser")
        for tag in soup(["script", "style", "template", "noscript"]):
            tag.decompose()
        links, nxt = page(({"text": a.get_text(" ", strip=True)[:240], "href": a["href"][:1024]}
                           for a in soup.find_all("a", href=True)), offset, limit)
        body = (soup.body or soup).get_text("\n", strip=True)
        return {**meta, "title": soup.title.get_text(" ", strip=True)[:240] if soup.title else "",
                "text": body[text_offset:text_offset + 6000], "links": links, "next_offset": nxt,
                "next_text_offset": text_offset + 6000 if len(body) > text_offset + 6000 else None}
    if not search_keys and ext in {".wav", ".mp3", ".mp4", ".webm", ".mov"}:
        return {**meta, **_inspect_media(path, ext)}
    if not search_keys and ext == ".parquet":
        import duckdb
        with duckdb.connect(config={"autoinstall_known_extensions": False, "autoload_known_extensions": False}) as db:
            db.execute("SET allowed_paths=?", [[str(path), path.as_posix()]])
            db.execute("SET enable_external_access=false")
            db.execute("SET lock_configuration=true")
            cursor = db.execute("SELECT * FROM read_parquet(?) LIMIT ? OFFSET ?", [str(path), limit + 1, offset])
            schema = [{"name": col[0], "type": str(col[1])} for col in cursor.description]
            rows = cursor.fetchall()
        first_col = max(0, int(args.get("column", 1)) - 1)
        last_col = first_col + (explicit_columns_limit or 12)
        data = [[parquet_preview_value(v, explicit_cell_chars or 96) for v in row[first_col:last_col]]
                for row in rows[:limit]]
        return {**meta, "schema": schema[first_col:last_col], "rows": data, "first_column": first_col + 1,
                "next_column": last_col + 1 if last_col < len(schema) else None,
                "next_offset": offset + limit if len(rows) > limit else None}
    if mode == "outline" and not search_keys:
        return _inspect_outline(path, ext, meta, args, offset, limit, batch=batch)
    continuations=[]
    def passage(text,index,width):
        start=text_offset if index==offset else 0
        if start+width<len(text):
            continuations.append({"offset":index,"text_offset":start+width})
        return text[start:start+width]
    if ext in (".pdf",".docx",".doc",".pptx") or ocr:
        meta["text_continuations"]=continuations
    if search_keys:
        from document_search import find_passages
        key = search_keys[0]
        return {**meta, **find_passages(path, args[key], offset, limit, identifier=(key == "find_id"),ocr=ocr, password=args.get("password"))}
    if ext in IMAGE_TYPES and ocr:
        from document_ocr import image_text
        checked(offset==0,"单张图片请传 offset=0，通过 text_offset 续读文字")
        return {**meta,"source":"ocr","text":passage(image_text(path),0,6000)}
    if ext in IMAGE_TYPES:
        from document_ocr import preview_image
        checked(args.get("render_page") is None, "render_page 仅适用于 PDF")
        return {**meta, **preview_image(path, args.get("_image_transport") is True)}
    if ext in SPREADSHEETS | {".csv", ".tsv", ".xls"}:
        start_col = min(16_384, max(1, int(args.get("column",1)))) - 1
        cols_limit = explicit_columns_limit if explicit_columns_limit is not None else 12
        cell_limit = explicit_cell_chars if explicit_cell_chars is not None else 96
        with preview_table(path, args.get("sheet"), offset+1, batch) as (sheets, rows, declared_width):
            sample = list(islice(rows, limit+1))
            page_width = max(declared_width, max((len(row) for row in sample[:limit]), default=0))
            def excerpt(value):
                value = scalar(value)
                return value[:cell_limit - 1]+"…" if isinstance(value,str) and len(value)>cell_limit else value
            data = [[excerpt(v) for v in row[start_col:start_col+cols_limit]] for row in sample[:limit]]
            if ext in SPREADSHEETS and data:
                # Keep the Excel preview rectangular without padding every source row to XFD.
                width=max(0,min(cols_limit,page_width-start_col))
                for row in data:
                    row.extend([None]*(width-len(row)))
            if ext in SPREADSHEETS and any(None in row for row in data):
                with workbook(path,False,batch) as original:
                    title=args.get("sheet") or original.sheetnames[0]
                    raw=original[title].iter_rows(min_row=offset+1,max_row=offset+len(data),
                                                  min_col=start_col+1,max_col=min(16384,start_col+cols_limit))
                    with closing(raw):
                        missing=[cell.coordinate for values,cells in zip(data,raw) for value,cell in zip(values,cells)
                                 if value is None and cell.data_type=="f"]
                    if missing:
                        meta.update(formulas_without_saved_value=missing[:30],formula_count_without_saved_value=len(missing),
                                    formula_note="这些位置是公式，文件里未读到保存的值。可用 office.open_output 指定 sheet、cell 回读应用计算后的显示值。")
            column_types = _infer_preview_column_types(sample[:limit], start_col) if offset == 0 else {}
            return {**meta, "sheets":sheets[:64], "sheet":args.get("sheet") or (sheets[0] if sheets else None),
                    "first_row":offset+1, "first_column":start_col+1,"rows":data,
                    **({"column_types": column_types} if column_types else {}),
                    "next_column":start_col+cols_limit+1 if data and page_width>start_col+cols_limit else None,
                    "next_offset":offset+limit if len(sample)>limit else None}
    if ext == ".doc":
        from legacy_files import doc_lines
        items, nxt = page(doc_lines(path),offset,limit)
        items=[passage(line,idx,1500) for idx,line in enumerate(items,offset)]
        return {**meta,"lines":items,"next_offset":nxt,"search_scope":"Windows 读取到的正文文本"}
    if ext == ".docx":
        from docx import Document
        doc = Document(path)
        docx_max_cols = explicit_columns_limit if explicit_columns_limit is not None else DOCX_TABLE_MAX_COLS
        docx_max_cell_chars = explicit_cell_chars if explicit_cell_chars is not None else DOCX_CELL_MAX_CHARS
        table_shapes = []
        for t_idx, tbl in enumerate(doc.tables[:64], 1):
            t_rows = tbl.rows
            table_shapes.append({
                "table": t_idx,
                "rows": len(t_rows),
                "columns": max((len(r.cells) for r in t_rows), default=0),
            })
        def word_items():
            t_idx = 0
            for block in doc.iter_inner_content():
                if hasattr(block, "rows"):
                    t_idx += 1
                    t_rows = block.rows
                    total_rows = len(t_rows)
                    for r_idx, row in enumerate(t_rows, 1):
                        cells = row.cells
                        total_cols = len(cells)
                        shown_cells = cells[:docx_max_cols]
                        cols_truncated = total_cols > docx_max_cols
                        row_values = []
                        truncated_cells = []
                        for c_idx, cell in enumerate(shown_cells, 1):
                            raw_txt = cell.text
                            if len(raw_txt) > docx_max_cell_chars:
                                row_values.append(raw_txt[:docx_max_cell_chars] + "…")
                                truncated_cells.append({
                                    "column": c_idx,
                                    "total_chars": len(raw_txt),
                                    "shown_chars": docx_max_cell_chars,
                                })
                            else:
                                row_values.append(raw_txt)
                        trunc_info = None
                        if cols_truncated or truncated_cells:
                            trunc_info = {
                                "table": t_idx,
                                "row": r_idx,
                                "total_rows": total_rows,
                                "total_columns": total_cols,
                                "shown_columns": len(shown_cells),
                                **({"columns_truncated": True} if cols_truncated else {}),
                                **({"truncated_cells": truncated_cells} if truncated_cells else {}),
                            }
                        yield (row_values, trunc_info)
                elif block.text.strip():
                    yield (block.text, None)
            from document_search import word_stories
            for ref, text in word_stories(doc):
                yield (text, ref)
        raw_items, nxt = page(word_items(), offset, limit)
        items = []
        table_truncations = []
        story_refs = []
        for idx, (entry, trunc_info) in enumerate(raw_items, offset):
            if isinstance(entry, str):
                items.append(passage(entry, idx, 1500))
                if trunc_info:
                    story_refs.append({"offset": idx, **trunc_info})
            else:
                items.append(entry)
                if trunc_info is not None:
                    table_truncations.append({"offset": idx, **trunc_info})
        result = {
            **meta,
            "paragraphs": len(doc.paragraphs),
            "tables": len(doc.tables),
            "items": items,
            "next_offset": nxt,
        }
        if story_refs:
            result["story_refs"] = story_refs
        if table_shapes:
            result["table_shapes"] = table_shapes
        if table_truncations:
            result["truncated"] = True
            result["table_truncation"] = {
                "truncated": True,
                "max_columns": docx_max_cols,
                "max_cell_chars": docx_max_cell_chars,
                "details": table_truncations,
            }
        return result
    if ext == ".pptx":
        from document_search import presentation
        with presentation(path) as (count, text_at):
            pptx_limit = limit if has_explicit_limit else PPTX_DEFAULT_SLIDE_LIMIT
            end = min(count, offset + pptx_limit)
            return {**meta, "slide_count": count,
                    "slides": [{"slide": i + 1, "text": passage(text_at(i),i,3000)} for i in range(offset, end)],
                    "next_offset": end if end < count else None}
    if ext == ".pdf":
        from document_ocr import open_pdf, pdf_pages, pdf_structure, render_pdf_pages
        with open_pdf(path, args.get("password")) as doc:
            pdf_limit = limit if (ocr or has_explicit_limit) else PDF_DEFAULT_PAGE_LIMIT
            pages=[{"page":i+1,"text":passage(text,i,6000),"source":source, **pdf_structure(doc[i])}
                   for i,text,source in pdf_pages(doc,offset,pdf_limit,ocr)]
            end=offset+len(pages)
            result={**meta,"page_count":len(doc),"pages":pages,"next_offset":end if end<len(doc) else None}
            targets = args.get("render_pages")
            first = args.get("render_page")
            if first is not None:
                checked(targets is None and type(first) is int and 1 <= first <= len(doc), "PDF 页码超出范围")
                count = min(3, limit) if has_explicit_limit else 1
                targets = list(range(first, min(first + count, len(doc) + 1)))
            elif targets is None and args.get("_image_transport") and not ocr and not text_offset:
                targets = [p["page"] for p in pages if not p["text"].strip()][:1] or None
            if targets is not None:
                checked(isinstance(targets, list) and 1 <= len(targets) <= 3 and
                        all(type(i) is int and 1 <= i <= len(doc) for i in targets), "PDF 每次渲染 1–3 个有效页码")
            if targets and args.get("_image_transport"):
                result.update(render_pdf_pages(doc, targets))
            elif any(not page["text"].strip() for page in pages):
                result["note"]="图片型页面可用 office.inspect 传 render_page 回传该页图片"
            return result
    if ext in TEXT_INPUTS:
        with path.open(encoding=detect_encoding(path, file_version(path))) as f:
            items,nxt=page((line.rstrip()[:350] for line in f),offset,limit)
        return {**meta,"lines":items,"next_offset":nxt}
    raise ValueError("当前格式可用 office.files(read_text) 或 office.python_script 读取")


def quoted(name):
    return '"' + name.replace('"', '""') + '"'


class RowWithCellErrors(list):
    def __init__(self, values, errors):
        super().__init__(values)
        self.errors = errors


class SourceCellErrors:
    """Defer cell errors to the SQL expression that actually reads the value."""

    def __init__(self, connection, table, headers):
        self.connection = connection
        self.table = table
        self.headers = headers
        self.error_columns = {}
        self.error_col_names = {}
        self.raw_name = None
        self.names = {name.casefold() for name in headers}

    def column(self, index):
        if index not in self.error_columns:
            name = f"_office_cell_error_{index}"
            while name.casefold() in self.names:
                name += "_"
            self.names.add(name.casefold())
            self.error_col_names[index] = name
            self.error_columns[index] = quoted(name)
            self.connection.execute(f"ALTER TABLE {self.table} ADD COLUMN {quoted(name)} VARCHAR")
        return self.error_columns[index]

    def expose(self, error_function):
        self.raw_name = "_office_source_" + uuid4().hex
        raw = quoted(self.raw_name)
        self.connection.execute(f"ALTER TABLE {self.table} RENAME TO {raw}")
        fields = []
        for index, header in enumerate(self.headers):
            field = quoted(header)
            issue = self.error_columns.get(index)
            if issue is not None:
                field = f"CASE WHEN {issue} IS NULL THEN {field} ELSE {error_function}({issue}) END AS {field}"
            fields.append(field)
        self.connection.execute(f"CREATE TEMP VIEW {self.table} AS SELECT {','.join(fields)} FROM {raw}")


def _currency_symbol(text):
    for ch in ("¥", "￥", "$", "€", "£"):
        if ch in text:
            return "¥" if ch == "￥" else ch
    return ""


def make_table(con, tables, name, headers, rows, *, skip_blank=True, normalize_csv=False, normalize_numbers=None):
    checked(isinstance(name,str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,47}",name), "表名须为英文标识符，例如 sales、inventory")
    checked(name.casefold() not in tables and not name.casefold().startswith("sqlite_"),"表名重复或保留："+name)
    headers=list(headers)
    while headers and (headers[-1] is None or not str(headers[-1]).strip()):
        headers.pop()
    checked(headers and len(headers)<=256 and all(h is not None and str(h).strip() for h in headers), f"{name} 表头为空、含空列名或超过 256 列，请检查 header_row")
    cols=[str(h).strip() for h in headers]
    checked(len({x.casefold() for x in cols})==len(cols),f"{name} 有重复表头，请为列取不同名称")
    con.execute("CREATE TABLE "+quoted(name)+" ("+",".join(map(quoted,cols))+")")
    column_list = ",".join(map(quoted, cols))
    insert_prefix = "INSERT INTO " + quoted(name) + " (" + column_list
    placeholders = ",".join("?" for _ in cols)
    insert = insert_prefix + ") VALUES (" + placeholders + ")"
    do_normalize = normalize_csv if normalize_numbers is None else bool(normalize_numbers)
    if not do_normalize:
        count=0
        errors = None
        for row in rows:
            problems = getattr(row, "errors", None)
            row=list(row)
            if skip_blank and not problems and not any(v is not None and v!="" for v in row):
                continue
            checked(not any(v is not None and v!="" for v in row[len(cols):]) and
                    (not problems or max(problems) < len(cols)),f"{name} 数据超过表头宽度，第 {count+1} 行")
            count+=1
            checked(count<=MAX_ROWS and count*len(cols)<=MAX_CELLS, f"{name} 超出单次工作范围，可分表处理")
            padded = row[:len(cols)] + [None]*max(0,len(cols)-len(row))
            values = [scalar(v) for v in padded]
            if problems:
                if errors is None:
                    errors = SourceCellErrors(con, quoted(name), cols)
                issue_cols = [errors.column(index) for index in problems]
                sql = insert_prefix + "," + ",".join(issue_cols) + ") VALUES (" + placeholders + ",?" * len(problems) + ")"
                con.execute(sql, values + list(problems.values()))
            else:
                con.execute(insert, values)
        if errors is not None:
            errors.expose("_office_unresolved_cell")
        tables[name.casefold()] = {"name":name,"columns":cols,"rows":count}
        return

    from analytics import IDENTIFIER, normalize_formatted_number
    # Inspect every row before normalizing formatted numeric columns so
    # identifier columns and mixed text columns remain untouched across Excel/CSV/inline sources.
    eligible = {
        i: [False, False, None]
        for i, col in enumerate(cols)
        if not (IDENTIFIER.search(col) or IDENTIFIER.search(col.lower()))
    }
    buffered = []
    buffered_errors = []
    has_errors = False
    count = 0
    for row in rows:
        problems = getattr(row, "errors", None)
        row = list(row)
        if skip_blank and not problems and not any(v is not None and v != "" for v in row):
            continue
        checked(not any(v is not None and v != "" for v in row[len(cols):]) and
                (not problems or max(problems) < len(cols)), f"{name} 数据超过表头宽度，第 {count+1} 行")
        count += 1
        checked(count <= MAX_ROWS and count * len(cols) <= MAX_CELLS, f"{name} 超出单次工作范围，可分表处理")
        padded = [scalar(v) for v in (row[:len(cols)] + [None] * max(0, len(cols) - len(row)))]
        for i in list(eligible):
            if problems and i in problems:
                continue
            v = padded[i]
            if v is None or (isinstance(v, str) and not v.strip()):
                continue
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                eligible[i][0] = True
                if isinstance(v, float):
                    eligible[i][1] = True
                continue
            if not isinstance(v, str):
                del eligible[i]
                continue
            norm = normalize_formatted_number(v)
            if norm is None:
                del eligible[i]
                continue
            cur = _currency_symbol(v)
            if cur and eligible[i][2] and eligible[i][2] != cur:
                del eligible[i]
                continue
            if "." not in norm and "," not in v and not cur and "(" not in v and len(norm.lstrip("-")) > 15:
                del eligible[i]
                continue
            eligible[i][0] = True
            if "." in norm:
                eligible[i][1] = True
            if cur:
                eligible[i][2] = cur
        buffered.append(padded)
        if problems:
            has_errors = True
        buffered_errors.append(problems)

    numeric_cols = {i: info[1] for i, info in eligible.items() if info[0]}
    if numeric_cols:
        converted = []
        for padded in buffered:
            out_row = list(padded)
            for i, has_decimal in numeric_cols.items():
                v = out_row[i]
                if isinstance(v, str):
                    if not v.strip():
                        out_row[i] = None
                    else:
                        norm = normalize_formatted_number(v)
                        if has_decimal:
                            out_row[i] = float(norm)
                        else:
                            iv = int(norm)
                            out_row[i] = iv if -(1 << 63) <= iv < (1 << 63) else float(norm)
            converted.append(out_row)
        buffered = converted
    if buffered:
        if not has_errors:
            con.executemany(insert, buffered)
        else:
            errors = None
            for values, problems in zip(buffered, buffered_errors):
                if problems:
                    if errors is None:
                        errors = SourceCellErrors(con, quoted(name), cols)
                    issue_cols = [errors.column(index) for index in problems]
                    sql = insert_prefix + "," + ",".join(issue_cols) + ") VALUES (" + placeholders + ",?" * len(problems) + ")"
                    con.execute(sql, values + list(problems.values()))
                else:
                    con.execute(insert, values)
            if errors is not None:
                errors.expose("_office_unresolved_cell")
    tables[name.casefold()] = {"name": name, "columns": cols, "rows": count}


def import_source(con, tables, source, desktop, *, defer_formula_errors=False):
    recipe_checked(isinstance(source, dict) and isinstance(source.get("name"), str) and source["name"].strip(),
                   "数据源需要包含英文表名 name")
    name=source["name"]
    if "path" not in source:
        recipe_checked("columns" in source and "rows" in source, f"{name} 需要本机路径 path 或 columns + rows")
        make_table(con,tables,name,source["columns"],source["rows"],normalize_numbers=True)
        return {"name":name,"origin":"inline","rows":tables[name.casefold()]["rows"]}
    path=input_path(source["path"],desktop)
    checked(path.is_file(),f"找不到本机数据源：{path}")
    start=int(source.get("header_row",1))
    checked(start>=1,"header_row 从 1 开始")
    before=digest(path)
    with table_stream(path,source.get("sheet"),start,check_formulas=True,preserve_padded_ids=True,
                      defer_formula_errors=defer_formula_errors) as (_,rows):
        headers=next(rows,())
        make_table(con,tables,name,headers,rows,normalize_numbers=True)
    checked(digest(path)==before,"读取期间原文件发生变化，请重试")
    return {**file_label(path),"table":name,"sha256":before,"rows":tables[name.casefold()]["rows"]}


def strip_leading_sql_comments(sql):
    if not isinstance(sql, str):
        return ""
    s = sql
    while True:
        s = s.lstrip()
        if s.startswith("--"):
            nl = s.find("\n")
            s = "" if nl < 0 else s[nl + 1:]
        elif s.startswith("/*"):
            end = s.find("*/", 2)
            if end < 0:
                break
            s = s[end + 2:]
        else:
            break
    return s


def query_table(con, tables, item):
    recipe_checked(isinstance(item, dict) and isinstance(item.get("sql"), str) and item["sql"].strip(),
                   "查询项需要包含 sql 字段")
    sql=item["sql"]
    checked(isinstance(sql,str) and re.match(r"^(SELECT|WITH)\b",strip_leading_sql_comments(sql),re.I),"查询使用一条 SELECT 或 WITH … SELECT")
    allowed={sqlite3.SQLITE_SELECT,sqlite3.SQLITE_READ,sqlite3.SQLITE_FUNCTION,sqlite3.SQLITE_RECURSIVE}
    def authorize(code, one, two, db, trigger):
        if code not in allowed or (code==sqlite3.SQLITE_FUNCTION and str(two).lower() in {"load_extension","readfile","writefile"}):
            return sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_OK
    deadline=time.monotonic()+20
    con.set_authorizer(authorize)
    con.set_progress_handler(lambda:int(time.monotonic()>deadline),20_000)
    try:
        cursor=con.execute(sql)
        headers=[d[0] for d in cursor.description]
        capacity=min(MAX_ROWS, MAX_CELLS//max(1,len(headers)))
        values=cursor.fetchmany(capacity+1)
        checked(len(values)<=capacity,"查询结果太大，请增加筛选条件或分批输出")
    finally:
        con.set_progress_handler(None,0)
        con.set_authorizer(None)
    make_table(con,tables,item["name"],headers,values,skip_blank=False)


def table_data(con,tables,ref):
    checked(isinstance(ref,str) and ref.casefold() in tables,"引用了未定义的表："+str(ref))
    info=tables[ref.casefold()]
    # These private tables have no indexes. A scan preserves insertion order
    # even if a source uses the names rowid, oid, or _rowid_ for its own fields.
    cursor=con.execute("SELECT * FROM "+quoted(info["name"]))
    return info,chain.from_iterable(iter(lambda:cursor.fetchmany(512),[]))


def excel_formula_sources(sources):
    """Keep an inline cell's formula intent across scalar-only SQL imports."""
    normalized, explicit = [], {}
    for src in sources:
        rows = src.get("rows")
        if not isinstance(rows, list):
            normalized.append(src)
            continue
        cells, converted = {}, None
        output_row = 1
        for idx, row in enumerate(rows):
            if not isinstance(row, (list, tuple)) or not any(v not in (None, "") for v in row):
                continue
            output_row += 1
            new_row = None
            for col, value in enumerate(row, 1):
                if not isinstance(value, dict):
                    continue
                formula = value.get("formula")
                recipe_checked(set(value) == {"formula"} and isinstance(formula, str) and
                               formula.startswith("=") and 1 < len(formula) <= 8192,
                               "公式单元格需要 {formula: '=表达式'}")
                cells[output_row, col] = formula
                if new_row is None:
                    new_row = list(row)
                new_row[col - 1] = formula
            if new_row is not None:
                if converted is None:
                    converted = list(rows)
                converted[idx] = new_row
        if cells:
            explicit[src["name"].casefold()] = cells
        normalized.append(src if converted is None else {**src, "rows": converted})
    return normalized, explicit


def excel_chart(ws, spec):
    from openpyxl.chart import BarChart, LineChart, PieChart, Reference
    from openpyxl.utils.cell import range_boundaries

    kinds = {"bar": BarChart, "line": LineChart, "pie": PieChart}
    recipe_checked(isinstance(spec, dict) and spec.get("type", "bar") in kinds and
                   isinstance(spec.get("data"), str), "图表需要 type 和 data 单元格范围")
    def reference(address):
        recipe_checked(isinstance(address, str) and re.fullmatch(r"\$?[A-Za-z]{1,3}\$?[1-9]\d*(?::\$?[A-Za-z]{1,3}\$?[1-9]\d*)?", address),
                       "图表引用需要本工作表上的单元格范围")
        x1, y1, x2, y2 = range_boundaries(address)
        recipe_checked(x1 <= x2 <= 16384 and y1 <= y2 <= 1048576, "图表引用超出 Excel 范围")
        return Reference(ws, min_col=x1, min_row=y1, max_col=x2, max_row=y2)
    chart = kinds[spec.get("type", "bar")]()
    chart.add_data(reference(spec["data"]), titles_from_data=spec.get("titles_from_data", True))
    if "categories" in spec:
        chart.set_categories(reference(spec["categories"]))
    if "title" in spec:
        chart.title = str(spec["title"])
    ws.add_chart(chart, spec.get("anchor", "E2"))


def write_excel(con,tables,config,folder,*,verify_readback=True,formula_cells=None):
    from openpyxl import Workbook, load_workbook
    from openpyxl.cell import WriteOnlyCell
    from decimal import Decimal
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter
    recipe_checked(isinstance(config, dict), "xlsx 需要对象配置")
    name=validate_doc_name(config.get("filename"),".xlsx")
    specs=config.get("sheets")
    recipe_checked(isinstance(specs, list) and 0<len(specs)<=50,"Excel 的 xlsx.sheets 需要 1 到 50 张表")
    total_rows=0
    for spec in specs:
        recipe_checked(isinstance(spec, dict) and spec.get("name") and spec.get("table"),
                       "每张工作表需要 name 和 table（或 sql/rows）")
        ref=spec["table"]
        if isinstance(ref, str) and ref.casefold() in tables:
            total_rows += tables[ref.casefold()]["rows"]
    allow_formulas = config.get("allow_formulas", False)
    recipe_checked(type(allow_formulas) is bool, "allow_formulas 需要布尔值")
    use_write_only = total_rows > 2000 and not any(s.get("merged_cells") or s.get("merges") for s in specs)
    book=Workbook(write_only=use_write_only)
    edge=Side(style="thin",color="CCD7DC")
    border=Border(left=edge,right=edge,top=edge,bottom=edge)
    header_fill=PatternFill("solid",fgColor="1E4552")
    header_font=Font(name="Microsoft YaHei",bold=True,color="FFFFFF")
    header_align=Alignment(vertical="center")
    if not use_write_only:
        book.remove(book.active)
    expected=[]
    sheet_counts = {}
    for spec in specs:
        recipe_checked(isinstance(spec, dict) and spec.get("name") and spec.get("table"),
                       "每张工作表需要 name 和 table（或 sql/rows）")
        title=spec["name"]
        checked(isinstance(title,str) and 0<len(title)<=31 and not re.search(r'[\\/*?:\[\]]',title) and title.casefold() not in {s.casefold() for s in book.sheetnames}, "工作表名无效或重复："+str(title))
        ws=book.create_sheet(title)
        info,rows=table_data(con,tables,spec["table"])
        checked(info["rows"]<=MAX_ROWS and info["rows"]*len(info["columns"])<=MAX_CELLS,
                "Excel 成品超过单表输出范围，请筛选或汇总后导出")
        explicit = (formula_cells or {}).get(spec["table"].casefold(), {})
        def set_value(cell, value, row_num, col_num):
            if isinstance(value, str):
                checked(len(value) <= 32767, "单元格文字超过 Excel 长度限制")
            cell.value = value
            if isinstance(value, str) and (cell.data_type != "f" or row_num == 1 or
                    not (allow_formulas or explicit.get((row_num, col_num)) == value)):
                cell.data_type = "s"

        widths=[max(12,len(c)*2+3) for c in info["columns"]]
        if use_write_only:
            ws.freeze_panes="A2"
            ws.row_dimensions[1].height=24
            header_cells=[]
            for value in info["columns"]:
                c=WriteOnlyCell(ws,value=str(value))
                c.data_type="s"
                c.border=border
                c.fill=header_fill
                c.font=header_font
                c.alignment=header_align
                header_cells.append(c)
            ws.append(header_cells)
            for row_num, row in enumerate(rows, 2):
                out_row=[]
                for idx, value in enumerate(row, 1):
                    c=WriteOnlyCell(ws)
                    set_value(c, value, row_num, idx)
                    if type(value) is int:
                        c.number_format='#,##0;[Red](#,##0);0'
                    elif isinstance(value,(float,Decimal)):
                        c.number_format='#,##0.00############;[Red](#,##0.00############);0.00'
                    c.border=border
                    out_row.append(c)
                    if row_num<=201:
                        widths[idx-1]=min(54,max(widths[idx-1],sum(2 if ord(ch)>255 else 1 for ch in str(value or ""))+3))
                ws.append(out_row)
            for idx,w in enumerate(widths,1):
                ws.column_dimensions[get_column_letter(idx)].width=min(54,w)
            last_col=get_column_letter(max(1,len(info["columns"])))
            ws.auto_filter.ref=f"A1:{last_col}{info['rows']+1}"
        else:
            for row_num, row in enumerate(chain([info["columns"]],rows),1):
                for idx,value in enumerate(row,1):
                    cell=ws.cell(row_num,idx)
                    cell.border=border
                    set_value(cell, value, row_num, idx)
                    if row_num==1:
                        cell.fill=header_fill
                        cell.font=header_font
                        cell.alignment=header_align
                    elif type(value) is int:
                        cell.number_format='#,##0;[Red](#,##0);0'
                    elif isinstance(value,(float,Decimal)):
                        cell.number_format='#,##0.00############;[Red](#,##0.00############);0.00'
                    if row_num<=201:
                        widths[idx-1]=min(54,max(widths[idx-1],sum(2 if ord(ch)>255 else 1 for ch in str(value or ""))+3))
            for idx,w in enumerate(widths,1):
                ws.column_dimensions[get_column_letter(idx)].width=min(54,w)
            ws.freeze_panes="A2"
            ws.auto_filter.ref=ws.dimensions
            ws.row_dimensions[1].height=24
        expected_rows, expected_cols = info["rows"], info["columns"]
        merges = spec.get("merged_cells", spec.get("merges", []))
        recipe_checked(isinstance(merges, list), "merged_cells 需要单元格范围数组")
        if merges:
            from openpyxl.worksheet.cell_range import CellRange
            merged_area = 0
            for address in merges:
                region = CellRange(address)
                merged_area += (region.max_row - region.min_row + 1) * (region.max_col - region.min_col + 1)
                recipe_checked(not region.title and region.max_col <= 16384 and region.max_row <= MAX_ROWS + 1
                               and merged_area <= MAX_CELLS, "合并区域超过工作表范围")
                recipe_checked(all(region.isdisjoint(other) for other in ws.merged_cells.ranges), "合并区域有重叠")
                ws.merge_cells(str(region))
            expected_rows = ws.max_row - 1
            expected_cols = [c.value for c in ws[1]]
        charts = spec.get("charts", [])
        recipe_checked(isinstance(charts, list), "charts 需要图表数组")
        for spec_chart in charts:
            excel_chart(ws, spec_chart)
        sheet_counts[title] = info["rows"]
        expected.append((title, expected_rows, expected_cols))
    path=folder/name
    book.save(path)
    if verify_readback:
        with closing(load_workbook(path,read_only=True,data_only=True)) as check:
            checked(check.sheetnames==[e[0] for e in expected],"保存后的工作表名称不匹配")
            for title,n,cols in expected:
                ws=check[title]
                it=ws.values
                first_row=list(next(it,()))
                actual_rows=ws.max_row if ws.max_row is not None else (1+sum(1 for _ in it))
                checked(actual_rows==n+1 and first_row==cols, "保存后行数或表头不匹配："+title)
        return {"filename":name,"sheets":sheet_counts}
    return {"filename":name,"sheets":sheet_counts,
            "_expected_excel":[(title,n,list(cols)) for title,n,cols in expected]}


DELIVER_RECIPE_TEMPLATE = (
    '示例：{"job_id":"r1","sources":[{"name":"t","path":"downloads:a.csv"}],'
    '"queries":[{"name":"q","sql":"SELECT * FROM t"}],'
    '"xlsx":{"filename":"out.xlsx","sheets":[{"name":"明细","table":"q"}]}}'
)


def recipe_checked(condition, message):
    if not condition:
        raise ValueError(f"{message} | {DELIVER_RECIPE_TEMPLATE}")


def _apply_aliases(obj, mapping):
    out = dict(obj)
    for alias, target in mapping:
        if alias in out:
            value = out.pop(alias)
            if target in out:
                recipe_checked(out[target] == value, f"{target} 与别名 {alias} 的值不同")
            else:
                out[target] = value
    return out


def _auto_table_name(raw, used, fallback_prefix="source"):
    stem = Path(str(raw)).stem if raw else ""
    cleaned = re.sub(r"[^A-Za-z0-9_]+", "_", stem).strip("_")
    if not cleaned or not cleaned[0].isalpha() or cleaned.casefold().startswith("sqlite_"):
        cleaned = f"{fallback_prefix}_{len(used) + 1}"
    base = cleaned[:40]
    candidate = base
    n = 2
    while candidate.casefold() in used:
        candidate = f"{base}_{n}"
        n += 1
    used.add(candidate.casefold())
    return candidate


def _rows_to_inline_source(name, obj):
    rows = obj.get("rows")
    columns = obj.get("columns")
    if isinstance(rows, list) and rows and isinstance(rows[0], dict):
        if isinstance(columns, list) and columns:
            cols = [str(c) for c in columns]
        else:
            cols = []
            seen = set()
            for row in rows:
                if isinstance(row, dict):
                    for k in row.keys():
                        if k not in seen:
                            seen.add(k)
                            cols.append(str(k))
        columns = cols
        rows = [[row.get(c) if isinstance(row, dict) else None for c in cols] for row in rows]
    return {"name": name, "columns": columns, "rows": rows}


def normalize_recipe(recipe):
    """Accept natural LLM report shapes (dict sources/queries, string sources, inline sheet SQL/rows,
    Word paragraphs, and common Chinese aliases) while keeping strict validation and deterministic signatures."""
    recipe_checked(isinstance(recipe, dict), "报表参数需要是对象")
    out = _apply_aliases(recipe, (
        ("数据源", "sources"), ("来源", "sources"),
        ("查询", "queries"),
        ("汇总", "summary"),
        ("表格", "xlsx"), ("excel", "xlsx"),
        ("文档", "docx"), ("word", "docx"),
        ("引擎", "engine"), ("任务编号", "job_id"), ("输出路径", "output_path"),
        ("输出目录", "output_dir"), ("覆盖", "overwrite"),
    ))
    used = set()

    if isinstance(out.get("summary"), dict):
        out["summary"] = _apply_aliases(out["summary"], (
            ("文件", "path"), ("路径", "path"), ("file", "path"),
            ("分组", "group_by"), ("分组列", "group_by"),
            ("求和", "sum"), ("求和列", "sum"), ("汇总列", "sum"),
            ("文件名", "filename"), ("输出文件名", "filename"), ("file_name", "filename"),
            ("工作表", "sheet"), ("表头行", "header_row"),
            ("明细表", "detail_sheet"), ("汇总表", "summary_sheet"),
            ("标记待核金额", "allow_partial"),
        ))

    raw_sources = out.get("sources")
    if raw_sources is None:
        raw_sources = []
    elif isinstance(raw_sources, str):
        raw_sources = [raw_sources]
    elif isinstance(raw_sources, dict):
        if (any(isinstance(raw_sources.get(k), str) for k in ("path","file","文件","路径")) or
                any(isinstance(raw_sources.get(k), list) for k in ("columns","rows","数据","表头","列名","列","行"))):
            raw_sources = [raw_sources]
        else:
            expanded = []
            for k, v in raw_sources.items():
                if isinstance(v, str):
                    expanded.append({"name": str(k), "path": v})
                elif isinstance(v, dict):
                    expanded.append({**v, "name": v.get("name") or v.get("表名") or v.get("名称") or str(k)})
                elif isinstance(v, list):
                    expanded.append({"name": str(k), "rows": v})
                else:
                    recipe_checked(False, f"数据源 {k} 格式无效，请传路径字符串或 {{path}} 对象")
            raw_sources = expanded
    recipe_checked(isinstance(raw_sources, list), "sources 需要数据源列表或 {表名: 路径} 对象")

    norm_sources = []
    for idx, item in enumerate(raw_sources, 1):
        if isinstance(item, str):
            recipe_checked(bool(item.strip()), f"第 {idx} 个数据源路径为空")
            norm_sources.append({"name": _auto_table_name(item, used, "source"), "path": item})
        elif isinstance(item, dict):
            src = _apply_aliases(item, (
                ("文件", "path"), ("路径", "path"), ("file", "path"),
                ("表名", "name"), ("名称", "name"),
                ("工作表", "sheet"), ("表头行", "header_row"),
                ("列", "columns"), ("表头", "columns"), ("列名", "columns"),
                ("行", "rows"), ("数据", "rows"),
                ("列类型", "column_types"),
            ))
            if not src.get("name") or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,47}", str(src["name"])):
                if not src.get("name"):
                    src["name"] = _auto_table_name(src.get("path", ""), used, "source")
                else:
                    used.add(str(src["name"]).casefold())
            else:
                used.add(str(src["name"]).casefold())
            if "rows" in src and isinstance(src["rows"], list) and src["rows"] and isinstance(src["rows"][0], dict):
                src = {**src, **_rows_to_inline_source(src["name"], src)}
            norm_sources.append(src)
        else:
            recipe_checked(False, f"第 {idx} 个数据源格式无效，请传文件路径或 {{name, path}} 对象")
    out["sources"] = norm_sources

    raw_queries = out.get("queries")
    if raw_queries is None:
        raw_queries = []
    elif isinstance(raw_queries, str):
        raw_queries = [{"sql": raw_queries}]
    elif isinstance(raw_queries, dict):
        if any(k in raw_queries for k in ("sql", "query", "查询", "语句")):
            raw_queries = [raw_queries]
        else:
            expanded = []
            for k, v in raw_queries.items():
                if isinstance(v, str):
                    expanded.append({"name": str(k), "sql": v})
                elif isinstance(v, dict):
                    expanded.append({**v, "name": v.get("name") or v.get("表名") or v.get("名称") or str(k)})
                else:
                    recipe_checked(False, f"查询 {k} 格式无效，请传 SQL 字符串或 {{sql}} 对象")
            raw_queries = expanded
    recipe_checked(isinstance(raw_queries, list), "queries 需要查询列表或 {表名: SQL} 对象")

    norm_queries = []
    for idx, item in enumerate(raw_queries, 1):
        if isinstance(item, str):
            item = {"sql": item}
        recipe_checked(isinstance(item, dict), f"第 {idx} 项查询需要是 {{name, sql}} 对象或 SQL 字符串")
        q = _apply_aliases(item, (
            ("query", "sql"), ("查询", "sql"), ("语句", "sql"),
            ("表名", "name"), ("名称", "name"),
        ))
        if not q.get("name"):
            q["name"] = _auto_table_name("", used, "query")
        else:
            used.add(str(q["name"]).casefold())
        norm_queries.append(q)
    out["queries"] = norm_queries

    def lift_inline(item, prefix):
        spec = _apply_aliases(item, (
            ("工作表名", "name"), ("名称", "name"),
            ("来源表", "table"), ("表名", "table"), ("表", "table"),
            ("查询", "sql"), ("数据", "rows"), ("表头", "columns"),
        ))
        if not spec.get("table"):
            sql = spec.get("sql")
            if not isinstance(sql, str) and isinstance(spec.get("query"), str):
                if re.match(r"^\s*(?:SELECT|WITH)\b", spec["query"], re.I):
                    sql = spec["query"]
                else:
                    spec["table"] = spec["query"]
            if isinstance(sql, str) and sql.strip():
                qname = _auto_table_name("", used, prefix)
                norm_queries.append({"name": qname, "sql": sql})
                spec["table"] = qname
            elif "rows" in spec:
                tname = _auto_table_name("", used, prefix)
                norm_sources.append(_rows_to_inline_source(tname, spec))
                spec["table"] = tname
        if spec.get("table"):
            for key in ("sql", "query", "rows", "columns"):
                spec.pop(key, None)
        return spec

    if "xlsx" in out and isinstance(out["xlsx"], dict):
        x = _apply_aliases(out["xlsx"], (
            ("文件名", "filename"), ("输出文件名", "filename"), ("file", "filename"), ("file_name", "filename"),
            ("工作表", "sheets"), ("工作表列表", "sheets"), ("表", "sheets"),
        ))
        if "allow_formulas" in out:
            flag = out.pop("allow_formulas")
            recipe_checked("allow_formulas" not in x or x["allow_formulas"] is flag, "allow_formulas 的值不同")
            x["allow_formulas"] = flag
        if not x.get("filename") and isinstance(x.get("path"), str) and x["path"].strip():
            x["filename"] = x["path"]
        x.pop("path",None)
        if not x.get("filename"):
            x["filename"] = "汇总报表.xlsx"
        raw_sheets = x.get("sheets")
        if isinstance(raw_sheets, dict):
            if any(k in raw_sheets for k in ("table", "sql", "query", "rows", "来源表", "表名", "查询", "数据")):
                raw_sheets = [raw_sheets]
            else:
                expanded = []
                for k, v in raw_sheets.items():
                    if isinstance(v, str):
                        if re.match(r"^\s*(?:SELECT|WITH)\b", v, re.I):
                            expanded.append({"name": str(k), "sql": v})
                        else:
                            expanded.append({"name": str(k), "table": v})
                    elif isinstance(v, dict):
                        expanded.append({**v, "name": v.get("name") or v.get("工作表名") or v.get("名称") or str(k)})
                    else:
                        recipe_checked(False, f"工作表 {k} 配置无效")
                raw_sheets = expanded
        if isinstance(raw_sheets, list):
            norm_sheets = []
            for idx, s in enumerate(raw_sheets, 1):
                if isinstance(s, str):
                    s = {"name": s, "table": s}
                recipe_checked(isinstance(s, dict), f"第 {idx} 张工作表配置需要对象（含 name 和 table 或 sql）")
                spec = lift_inline(s, "sheet_q")
                if not spec.get("name"):
                    spec["name"] = spec.get("title") or spec.get("标题") or f"Sheet{idx}"
                if not spec.get("table") and len(norm_queries) + len(norm_sources) == 1:
                    spec["table"] = (norm_queries or norm_sources)[0]["name"]
                norm_sheets.append(spec)
            x["sheets"] = norm_sheets
        out["xlsx"] = x

    if "docx" in out and isinstance(out["docx"], dict):
        d = _apply_aliases(out["docx"], (
            ("文件名", "filename"), ("输出文件名", "filename"), ("file", "filename"), ("file_name", "filename"),
            ("标题", "title"),
            ("章节", "sections"), ("正文", "sections"), ("内容", "sections"),
        ))
        if not d.get("filename") and isinstance(d.get("path"), str) and d["path"].strip():
            d["filename"] = d["path"]
        d.pop("path",None)
        if not d.get("filename"):
            d["filename"] = "汇总说明.docx"
        if not d.get("title"):
            d["title"] = Path(str(d["filename"])).stem
        sections = d.get("sections")
        if sections is None:
            for top_key in ("text", "body", "content"):
                if top_key in d:
                    sections = d.pop(top_key)
                    break
        else:
            for top_key in ("text", "body", "content"):
                d.pop(top_key, None)
        if isinstance(sections, str):
            sections = [{"text": sections}]
        elif sections is None and isinstance(d.get("paragraphs"), list):
            sections = [{"paragraphs": d["paragraphs"]}]
        d.pop("paragraphs",None)
        if isinstance(sections, list):
            norm_sections = []
            for s in sections:
                if isinstance(s, str):
                    norm_sections.append({"text": s})
                elif isinstance(s, dict):
                    s_norm = _apply_aliases(s, (
                        ("小标题", "heading"), ("标题", "heading"),
                        ("正文", "text"), ("内容", "text"),
                        ("行数", "limit"),
                    ))
                    norm_sections.append(lift_inline(s_norm, "doc_q"))
                else:
                    recipe_checked(False, "Word sections 项需要是对象或文本")
            d["sections"] = norm_sections
        out["docx"] = d

    return out


def _add_word_lines(doc, text):
    for line in str(text).splitlines():
        line = line.strip()
        if not line:
            continue
        bullet = re.match(r"^[-*•]\s+(.+)$", line)
        number = re.match(r"^\d+[.、)]\s*(.+)$", line)
        if bullet:
            doc.add_paragraph(bullet[1], style="List Bullet")
        elif number:
            doc.add_paragraph(number[1], style="List Number")
        else:
            doc.add_paragraph(line)


def write_word(con,tables,config,folder):
    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import RGBColor
    recipe_checked(isinstance(config, dict) and config.get("filename"), "docx 需要 filename")
    name=validate_doc_name(config["filename"],".docx")
    doc=Document()
    for name_style in ("Normal","Title","Heading 1","List Bullet","List Number"):
        style=doc.styles[name_style]
        style.font.name="微软雅黑"
        fonts=style.element.get_or_add_rPr().rFonts
        for name_theme in ("asciiTheme","hAnsiTheme","eastAsiaTheme"): fonts.attrib.pop(qn("w:"+name_theme),None)
        fonts.set(qn("w:eastAsia"),"微软雅黑")
    title=str(config.get("title") or Path(name).stem)
    doc.add_heading(title,0)
    expected_tables=[]
    for section in config.get("sections",[]):
        if isinstance(section, str):
            _add_word_lines(doc, section)
            continue
        heading = section.get("heading") or section.get("title")
        if heading:
            doc.add_heading(str(heading),1)
        body = section.get("text") if section.get("text") is not None else (section.get("content") if section.get("content") is not None else section.get("body"))
        if isinstance(body, list):
            for item in body:
                _add_word_lines(doc, item)
        elif body:
            _add_word_lines(doc, body)
        if isinstance(section.get("paragraphs"), list):
            for para in section["paragraphs"]:
                if para is not None and str(para).strip():
                    _add_word_lines(doc, para)
        for list_key in ("bullets", "items"):
            if isinstance(section.get(list_key), list):
                for item in section[list_key]:
                    text_item = str(item).strip()
                    if text_item:
                        doc.add_paragraph(text_item, style="List Bullet")
        if "table" in section:
            info,cursor=table_data(con,tables,section["table"])
            cap=max(1,min(1000,int(section.get("limit",40))))
            table=doc.add_table(rows=1,cols=len(info["columns"]))
            table.style="Table Grid"
            table.rows[0]._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))
            for cell,value in zip(table.rows[0].cells,info["columns"]):
                cell.text=value
                shade=OxmlElement("w:shd");shade.set(qn("w:fill"),"1E4552")
                cell._tc.get_or_add_tcPr().append(shade)
                for run in cell.paragraphs[0].runs:
                    run.bold=True
                    run.font.color.rgb=RGBColor.from_string("FFFFFF")
            count=0
            for row in islice(cursor,cap):
                cells=table.add_row().cells
                for cell,value in zip(cells,row):
                    cell.text="" if value is None else str(value)
                count+=1
            if info["rows"]>cap:
                doc.add_paragraph(f"本节显示前 {cap} 行，共 {info['rows']} 行。")
            expected_tables.append(count+1)
    path=folder/name
    doc.save(path)
    check=Document(path)
    checked(check.paragraphs and check.paragraphs[0].text==title and [len(t.rows) for t in check.tables]==expected_tables,"Word 文件回读不一致")
    return {"filename":name, "tables":len(check.tables),"paragraphs":len(check.paragraphs)}


DUCKDB_SQL_HINT = re.compile(r"\b(?:read_csv_auto|read_csv|read_parquet|read_json_auto|read_xlsx|unnest)\s*\(", re.IGNORECASE)


def write_presentation(con, tables, config, folder):
    from gemini_office import write_pptx_slides
    from document_search import presentation
    recipe_checked(isinstance(config, dict), "pptx 需要对象配置")
    name = validate_doc_name(config.get("filename"), ".pptx")
    slides = config.get("slides")
    recipe_checked(isinstance(slides, list) and 1 <= len(slides) <= 200, "pptx.slides 需要 1–200 张幻灯片")
    ready = []
    for slide in slides:
        recipe_checked(isinstance(slide, dict) and
                       set(slide) <= {"title", "subtitle", "text", "bullets", "table", "notes", "layout"},
                       "幻灯片可包含 title、subtitle、text、bullets、table、notes、layout")
        spec = dict(slide)
        if isinstance(spec.get("table"), str):
            info, rows = table_data(con, tables, spec["table"])
            spec["table"] = {"headers": info["columns"], "rows": [list(row) for row in rows]}
        ready.append(spec)
    path = folder / name
    write_pptx_slides(path, ready)
    with presentation(path) as (count, read_slide):
        checked(count == len(ready), "保存后的幻灯片数量不匹配")
    return {"filename": name, "slides": count}


def build(recipe,desktop,folder,*,defer_readback=False):
    recipe=normalize_recipe(recipe)
    sources=recipe.get("sources",[])
    formula_cells = {}
    if "xlsx" in recipe:
        sources, formula_cells = excel_formula_sources(sources)
        recipe = {**recipe, "sources": sources}
    queries=recipe.get("queries",[])
    recipe_checked(isinstance(sources,list) and len(sources)<=32 and isinstance(queries,list) and len(queries)<=32,"单次最多读取 32 个数据源、32 个查询")
    recipe_checked(any(key in recipe for key in ("summary", "xlsx", "docx", "pptx")), "请指定 summary、xlsx、docx 或 pptx 的输出")
    if "summary" in recipe:
        recipe_checked(not sources and not queries and "xlsx" not in recipe,
                       "summary 已生成明细和分组工作表，可并传 docx 并引用 detail 或 totals。自定义工作表请使用 sources、queries 和 xlsx")
    @contextmanager
    def sqlite_data():
        with closing(sqlite3.connect(":memory:")) as con:
            tables={}
            cell_error = None
            def unresolved_cell(message):
                nonlocal cell_error
                cell_error = message
                raise ValueError(message)
            con.create_function("_office_unresolved_cell", 1, unresolved_cell)
            try:
                origins=[import_source(con,tables,s,desktop,defer_formula_errors=True) for s in sources]
                for q in queries:
                    query_table(con,tables,q)
                yield con,tables,origins
            except sqlite3.Error:
                if cell_error is not None:
                    raise ValueError(cell_error) from None
                raise
    engine = recipe.get("engine")
    if engine is None:
        engine = "sqlite" if "summary" in recipe else "duckdb"
    recipe_checked(engine in ("sqlite", "duckdb"), "请选择 sqlite 或 duckdb")
    if engine == "duckdb":
        recipe_checked("summary" not in recipe, "DuckDB 汇总通过 sources、queries 和 xlsx/docx 生成")
        from analytics import analytics
        dataset = analytics(recipe, desktop)
    else:
        recipe_checked(not any(s.get("column_types") for s in recipe.get("sources", [])), "列类型提示需要 DuckDB 引擎（请省略 engine 或指定 engine=\"duckdb\"）")
        dataset = sqlite_data()
    with dataset as (con,tables,origins):
        outputs=[]
        if "summary" in recipe:
            from grouped_report import grouped_excel
            output, origin = grouped_excel(con, tables, recipe["summary"], desktop, folder)
            outputs.append(output)
            origins.append(origin)
        expected_excel = {}
        if "xlsx" in recipe:
            excel_out = write_excel(con,tables,recipe["xlsx"],folder,verify_readback=not defer_readback, formula_cells=formula_cells)
            exp = excel_out.pop("_expected_excel", None)
            if exp is not None:
                expected_excel[excel_out["filename"]] = exp
            outputs.append(excel_out)
        if "docx" in recipe:
            document = recipe["docx"]
            if "summary" in recipe:
                sections = list(document.get("sections", []))
                included = {s.get("table") for s in sections if isinstance(s, dict)}
                for name, heading in (("reconciliation", "金额核对"), ("exceptions", "待核明细")):
                    if name in tables and name not in included:
                        sections.append({"heading":heading, "table":name})
                if "totals" in included and "grand_total" in tables and "grand_total" not in included:
                    # The group table may be truncated in Word. Sum every source row independently.
                    overall = outputs[0]["group_summary"]["net_total"]
                    sections.append({"text":f"{recipe['summary']['sum']}合计为 {overall}。"})
                document = {**document, "sections":sections}
            outputs.append(write_word(con,tables,document,folder))
        if "pptx" in recipe:
            outputs.append(write_presentation(con, tables, recipe["pptx"], folder))
        for item in outputs:
            file=folder/item["filename"]
            item.update(bytes=file.stat().st_size,sha256=digest(file))
        result = {"outputs":outputs, "sources":origins, "row_counts":{x["name"]:x["rows"] for x in tables.values()}}
        if expected_excel:
            result["_expected_excel"] = expected_excel
        return result
