"""Read the final delivered bytes. Keep a bounded sample and typed column totals."""
import csv
import math
import re
from contextlib import ExitStack
from decimal import Decimal
from itertools import islice
from pathlib import Path

from reports import MAX_CELLS, MAX_ROWS, checked, csv_format, detect_encoding, digest, file_version, table_stream, workbook

MIN_SHEET_CELLS = 10_000
SUMMARY_ROW = re.compile(
    r"^(?:总计|合计|总金额|汇总|小计|共计|累计|合\s*计|总\s*计|total|grand\s+total|subtotal|sum)\s*[:：]?$",
    re.IGNORECASE,
)
INDEX_HEADERS = {"序号", "编号", "行号", "序列号", "id", "no", "no.", "index", "row", "row number"}
ITEM_HEADERS = {"商品", "商品名", "商品名称", "品名", "产品", "产品名", "产品名称", "物料名称",
                "item", "item name", "product", "product name", "sku"}


def _is_year_header_value(value):
    if type(value) is int:
        return 1900 <= value <= 2100
    if type(value) is float and math.isfinite(value) and value.is_integer():
        return 1900 <= int(value) <= 2100
    return False


def excerpt(value):
    if value is None or type(value) in (bool, int, float):
        return value
    return str(value)[:100]


def is_summary_row(row, headers=None, column_totals=None):
    non_index_labels = 0
    for i, cell in enumerate(row[:6]):
        if cell is None:
            continue
        text = str(cell).strip()
        if not text:
            continue
        role = str(headers[i]).strip().casefold() if headers and i < len(headers) else ""
        if SUMMARY_ROW.fullmatch(text):
            if role not in ITEM_HEADERS:
                return True
            # An item can itself be named "Total". Accept a footer in that column only
            # when another detail field is blank and every remaining value reconciles.
            others = [(j, v) for j, v in enumerate(row) if j != i]
            filled = [(j, v) for j, v in others if v not in ("", None)]
            return bool(column_totals and filled and len(filled) < len(others) and
                        all(type(v) in (int, float) and column_totals.get(j + 1) == Decimal(str(v))
                            for j, v in filled))
        if role not in INDEX_HEADERS:
            if type(cell) in (int, float):
                return False
            non_index_labels += 1
            if non_index_labels >= 3:
                return False
    return False


def workbook_readback(path, expected_sheets=None):
    with ExitStack() as resources:
        batch = ({}, resources)
        book = resources.enter_context(workbook(path, False, batch))
        worksheets = list(book.worksheets)
        if expected_sheets is not None:
            checked([ws.title for ws in worksheets] == [e[0] for e in expected_sheets], "保存后的工作表名称不匹配")
        expected_map = {title: (n_rows, cols) for title, n_rows, cols in (expected_sheets or ())}
        n_sheets = len(worksheets)
        per_sheet_floor = min(MIN_SHEET_CELLS, max(1, MAX_CELLS // max(1, n_sheets))) if n_sheets else 0
        sheets, budget = [], MAX_CELLS
        for idx, ws in enumerate(worksheets):
            reserved_after = (n_sheets - idx - 1) * per_sheet_floor
            sheet_budget = max(per_sheet_floor, budget - reserved_after)
            exp_rows, exp_cols = expected_map.get(ws.title, (None, None))
            entry, leftover = sheet_readback(
                path, ws.title, batch, sheet_budget,
                expected_rows=exp_rows, expected_cols=exp_cols, ws_obj=ws,
            )
            used = max(0, sheet_budget - leftover)
            budget = max(0, budget - used)
            sheets.append(entry)
        return {
            "sheets": sheets,
            "rows_read": sum(s["rows_read"] for s in sheets),
            "data_rows": sum(s["data_rows"] for s in sheets),
            "complete": all(s["complete"] for s in sheets),
            "scan_complete": all(s["scan_complete"] for s in sheets),
        }


def sheet_readback(path, title, batch, budget, *, expected_rows=None, expected_cols=None, ws_obj=None):
    from openpyxl.utils import get_column_letter
    header, samples, totals = None, [], {}
    count = data_rows = skipped_summary = unresolved_count = 0
    scan_complete = True
    unresolved_columns, unresolved_samples, row_issues = set(), [], []
    first_raw_row = None

    def note_issue(column, address, reason):
        row_issues.append((column, address, reason))

    with table_stream(path, title, 1, check_formulas=True, batch=batch, on_unresolved_cell=note_issue) as (_, rows):
        for row in rows:
            if count >= MAX_ROWS + 1 or len(row) > budget:
                scan_complete = False
                break
            budget -= len(row)
            count += 1
            if count == 1:
                first_raw_row = list(row)
            compact = [excerpt(v) for v in row[:8]]
            if len(samples) < 4:
                samples.append(compact)
            unresolved_count += len(row_issues)
            for _, address, reason in row_issues[:30 - len(unresolved_samples)]:
                unresolved_samples.append({"cell": address, "reason": reason})
            if (count == 1 and not row_issues and any(isinstance(v, str) and v.strip() for v in row[:8])
                    and not any(type(v) in (int, float) and not _is_year_header_value(v) for v in row[:64])):
                header = compact
                continue
            data_rows += 1
            if data_rows > 1 and is_summary_row(row, header, totals):
                skipped_summary += 1
            else:
                unresolved_columns.update(i for i, _, _ in row_issues if i <= 64)
                for i, value in enumerate(row[:64], 1):
                    if type(value) is int or (type(value) is float and math.isfinite(value)):
                        totals[i] = totals.get(i, Decimal(0)) + Decimal(str(value))
            row_issues.clear()

    if expected_cols is not None:
        checked(first_raw_row == expected_cols, "保存后行数或表头不匹配：" + title)
    if expected_rows is not None:
        if scan_complete:
            checked(count == expected_rows + 1, "保存后行数或表头不匹配：" + title)
        else:
            actual_rows = ws_obj.max_row if (ws_obj is not None and ws_obj.max_row is not None) else count
            checked(actual_rows == expected_rows + 1, "保存后行数或表头不匹配：" + title)

    entry = {"name": title, "rows_read": count, "data_rows": data_rows,
             "complete": scan_complete and unresolved_count == 0, "scan_complete": scan_complete,
             "sample_rows": samples, "numeric_totals": {}, "numeric_totals_complete": scan_complete and not unresolved_columns}
    for i, value in totals.items():
        key = "numeric_totals" if scan_complete and i not in unresolved_columns else "known_numeric_subtotals"
        entry.setdefault(key, {})[get_column_letter(i)] = str(value)
    if header is not None:
        entry["headers"] = header
    if skipped_summary:
        entry["excluded_summary_rows"] = skipped_summary
    if unresolved_count:
        entry.update(unresolved_cell_count=unresolved_count, unresolved_cells=unresolved_samples,
                     unresolved_numeric_columns=[get_column_letter(i) for i in sorted(unresolved_columns)])
    return entry, budget


def csv_readback(path):
    encoding, dialect = csv_format(path)
    headers, samples, data_rows = [], [], 0
    complete = True
    with path.open(encoding=encoding, newline="") as stream:
        reader = csv.reader(stream, dialect)
        first = next(reader, None)
        if first is not None:
            headers = [excerpt(v) for v in first[:12]]
            for row in reader:
                if data_rows >= MAX_ROWS:
                    complete = False
                    break
                data_rows += 1
                if len(samples) < 3:
                    samples.append([excerpt(v) for v in row[:12]])
    return {"headers": headers, "data_rows": data_rows, "sample_rows": samples, "complete": complete}


def text_readback(path):
    encoding = detect_encoding(path, file_version(path))
    lines, sample = 0, []
    complete = True
    with path.open(encoding=encoding, errors="replace") as stream:
        for raw in stream:
            if lines >= 50_000:
                complete = False
                break
            lines += 1
            if len(sample) < 3:
                sample.append(raw.rstrip("\r\n")[:140])
    return {"line_count": lines, "sample_lines": sample, "complete": complete}


def readback(item, *, expected_sheets=None):
    path = Path(item["path"])
    stamp = digest(path)
    checked(stamp == item["sha256"], "独立回读发现文件已改变：" + path.name)
    result = {"path": str(path), "bytes": path.stat().st_size, "sha256": stamp}
    ext = path.suffix.lower()
    if ext in (".xlsx", ".xlsm"):
        result.update(workbook_readback(path, expected_sheets=expected_sheets))
    elif ext == ".docx":
        from docx import Document
        doc = Document(path)
        result.update(
            paragraph_count=len(doc.paragraphs),
            table_rows=[len(t.rows) for t in doc.tables],
            sample_paragraphs=list(islice((p.text[:120] for p in doc.paragraphs if p.text.strip()), 3)),
        )
    elif ext in (".csv", ".tsv"):
        result.update(csv_readback(path))
    elif ext == ".pdf":
        import pymupdf
        with pymupdf.open(path) as pdf:
            result.update(page_count=len(pdf))
    elif ext in (".txt", ".md", ".json", ".jsonl", ".yaml", ".yml", ".log"):
        result.update(text_readback(path))
    elif ext in (".png", ".jpg", ".jpeg", ".webp"):
        from PIL import Image
        with Image.open(path) as image:
            image.verify()
            result.update(width=image.width, height=image.height)
    return result


def attach_readback(answer, *, expected_excel=None):
    artifacts = answer.get("artifacts", answer)
    if artifacts.get("phase") != "verified":
        return
    from itertools import chain
    files = artifacts.get("files", [])
    extra = []
    published = answer.get("publication")
    if published and published.get("phase") == "verified":
        extra.append(published)
    for item in answer.get("publications") or []:
        if isinstance(item, dict) and item.get("phase") == "verified":
            extra.append(item)
    ordered_keys = []
    seen_keys = set()
    for item in (chain(files, extra) if extra else files):
        key = item["path"]
        if key not in seen_keys:
            seen_keys.add(key)
            ordered_keys.append(key)
    # Verify final published file(s) FIRST so the single SHA-256 + single openpyxl.load_workbook
    # pass runs directly on the delivered final file on disk, then reuse by hash for job copies.
    verify_order = list(chain(extra, files)) if extra else list(files)
    verified = {}
    by_hash = {}
    for item in verify_order:
        key = item["path"]
        if key in verified:
            continue
        sha = item.get("sha256")
        if sha and sha in by_hash:
            # Same bytes already read back in full (e.g. staged job copy == published copy):
            # reference it by hash instead of repeating the full readback JSON.
            verified[key] = {"path": key, "same_as_sha256": sha}
        else:
            exp = None
            if expected_excel:
                fname = item.get("filename") or Path(key).name
                exp = expected_excel.get(fname)
            rec = readback(item, expected_sheets=exp)
            verified[key] = rec
            if sha:
                by_hash[sha] = rec
    if verified:
        answer["verified_readback"] = [verified[k] for k in ordered_keys if k in verified]
