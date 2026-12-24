"""Build a detail sheet and a checked, single-column grouped sum from a local table."""
import math
import re
from decimal import Decimal, localcontext
from openpyxl.utils import get_column_letter
from readback import INDEX_HEADERS, ITEM_HEADERS, SUMMARY_ROW, is_summary_row

from reports import (checked, digest, file_label, input_path, make_table, scalar,
                     table_stream, workbook, write_excel)


NUMBER = re.compile(r"[+-]?(?:(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]{1,3})?")
CURRENCY_PREFIX = re.compile(r"^[¥￥$€£]\s*")
SUBTOTAL_ONLY = re.compile(r"^(?:小计|subtotal)\s*[:：]?$", re.IGNORECASE)


def _row_non_amount_cells(row, headers, amount_col):
    text_labels = []
    numeric_cells = []
    for i, value in enumerate(row):
        if i == amount_col or value in ("", None):
            continue
        role = headers[i].casefold() if i < len(headers) else ""
        if role in INDEX_HEADERS:
            continue
        token = str(value).strip()
        if not token:
            continue
        if (type(value) in (int, float) and math.isfinite(value)) or _parse_amount(token) is not None:
            numeric_cells.append((i, token))
        else:
            text_labels.append((i, token, role))
    return text_labels, numeric_cells


def _parse_amount(token):
    if not token or len(token) > 340:
        return None
    s = token.strip()
    neg = False
    if s.startswith("(") and s.endswith(")") and len(s) >= 3:
        neg = True
        s = s[1:-1].strip()
    if s.startswith(("+", "-")):
        if neg:
            return None
        sign = s[0]
        rest = CURRENCY_PREFIX.sub("", s[1:].strip())
        s = sign + rest
    else:
        s = CURRENCY_PREFIX.sub("", s)
    if not NUMBER.fullmatch(s):
        return None
    val = Decimal(s.replace(",", ""))
    return -val if neg else val


def excel_number(amount, where):
    value = float(amount)
    checked(math.isfinite(value) and (amount == 0 or abs(value) >= 2.2250738585072014e-308)
            and Decimal(format(value, ".15g")) == amount, f"{where} 的数字超过 Excel 可准确保存的精度或范围")
    return int(amount) if amount == amount.to_integral_value() and abs(value) < 1e15 else value


def grouped_excel(con, tables, spec, desktop, folder):
    checked(isinstance(spec, dict), "summary 需要文件路径、分组列、求和列和成品名")
    path = input_path(spec.get("path"), desktop)
    checked(path.is_file(), f"找不到本机数据源：{path}")
    first = spec.get("header_row", 1)
    checked(type(first) is int and 1 <= first <= 1048576, "header_row 需要从 1 开始的表头行号")
    group, measure = spec.get("group_by"), spec.get("sum")
    report_unknown = spec.get("allow_partial", False)
    checked(type(report_unknown) is bool, "allow_partial 需要布尔值")
    checked((isinstance(group, str) or (report_unknown and group is None)) and isinstance(measure, str) and group != measure,
            "分组列 group_by 和求和列 sum 需要两个不同的表头")
    source_hash = digest(path)
    totals = {}
    excluded_rows = 0
    grand = Decimal(0)
    known_count = 0
    issues = []
    row_issues = {}
    def record_cell(column, coordinate, reason):
        row_issues[column] = (coordinate, reason)

    with table_stream(path, spec.get("sheet"), first, check_formulas=True, preserve_padded_ids=True,
                      on_unresolved_cell=record_cell if report_unknown else None) as (names, rows):
        if spec.get("require_single_sheet"):
            checked(len(names) == 1, "该工作簿有多个工作表，请明确需要汇总的工作表")
        sheet_name = spec.get("sheet") or (names[0] if names else path.name)
        headers = [str(h).strip() if h is not None else "" for h in next(rows, ())]
        checked(not row_issues, "表头含有待核实的公式或错误值")
        for key in ((group, measure) if group is not None else (measure,)):
            checked(key in headers, f"找不到「{key}」列。源文件的表头为 " + "、".join(headers)[:450])
            if spec.get("require_single_sheet"):
                checked(sum(h.casefold() == key.casefold() for h in headers) == 1, f"表头「{key}」不唯一，请明确要使用的列")
        group_col = headers.index(group) if group is not None else None
        amount_col = headers.index(measure)
        amount_letter = get_column_letter(amount_col + 1)

        def detail_rows():
            nonlocal excluded_rows, grand, known_count
            for row_no, raw in enumerate(rows, first + 1):
                amount_issue = row_issues.pop(amount_col + 1, None)
                if row_issues:
                    coordinate, _ = next(iter(row_issues.values()))
                    raise ValueError(f"{sheet_name}!{coordinate} 不在金额列，无法确认明细，请核对源表")
                if not amount_issue and all(value in ("", None) for value in raw):
                    continue
                row = list(raw)
                text_labels, _ = _row_non_amount_cells(row, headers, amount_col)
                summary_hits = [
                    (i, tok, role) for i, tok, role in text_labels
                    if SUMMARY_ROW.fullmatch(tok) and role not in ITEM_HEADERS
                ]
                if report_unknown and (issues or amount_issue):
                    if summary_hits and (len(text_labels) == len(summary_hits) or any(i < 6 for i, _, _ in summary_hits)):
                        raise ValueError(f"{sheet_name} 第 {row_no} 行疑似表尾，但明细金额存在待核项，无法核对该行归属")
                if totals:
                    item_summary_match = (not summary_hits) and is_summary_row(row, headers, {amount_col + 1: grand})
                    if summary_hits or item_summary_match:
                        token = str(row[amount_col]).strip() if amount_col < len(row) else ""
                        parsed_total = _parse_amount(token)
                        if len(text_labels) == len(summary_hits) or item_summary_match:
                            checked(parsed_total is not None and parsed_total == grand,
                                    f"第 {row_no} 行合计与此前明细不符，请核对「{measure}」")
                            excluded_rows += 1
                            continue
                        group_val = None
                        if group_col is not None and group_col < len(row) and row[group_col] not in ("", None):
                            cand = str(scalar(row[group_col])).strip()
                            if cand and not SUMMARY_ROW.fullmatch(cand):
                                group_val = cand
                        is_subtotal_kw = all(SUBTOTAL_ONLY.fullmatch(tok) for _, tok, _ in summary_hits)
                        if (group_val is not None and group_val in totals
                                and parsed_total is not None and totals[group_val] == parsed_total):
                            excluded_rows += 1
                            continue
                        if not is_subtotal_kw and parsed_total is not None and parsed_total == grand:
                            excluded_rows += 1
                            continue
                        raise ValueError(f"第 {row_no} 行疑似小计/汇总行，但金额与此前明细不符，请核对「{measure}」")
                label = "全部明细" if group_col is None else scalar(row[group_col]) if group_col < len(row) else None
                checked(label is not None and str(label).strip(), f"第 {row_no} 行「{group}」为空")
                raw_amount = row[amount_col] if amount_col < len(row) else None
                token = "" if raw_amount is None else str(raw_amount).strip()
                where = f"第 {row_no} 行「{measure}」"
                if report_unknown and (amount_issue or not token):
                    coordinate, reason = amount_issue or (amount_letter + str(row_no), "empty_amount")
                    reason_text = {"formula_without_saved_value":"公式缺少保存值", "excel_error":"Excel 错误值",
                                   "empty_amount":"金额为空"}[reason]
                    issues.append((f"{sheet_name}!{coordinate}", str(label), reason_text))
                    totals.setdefault(str(label), None)
                    if amount_col < len(row):
                        row[amount_col] = None
                    yield row
                    continue
                amount = _parse_amount(token)
                checked(amount is not None, f"{where} 需要数字，实际为「{token[:60]}」")
                row[amount_col] = excel_number(amount, where)
                # Excel input and CSV headings may both identify groups with zero-padded text.
                label = str(label)
                previous = totals.get(label)
                totals[label] = (Decimal(0) if previous is None else previous) + amount
                known_count += 1
                grand += amount
                yield row

        # Even cancellation across the full Excel exponent range retains the small addends.
        with localcontext() as context:
            context.prec = 700
            make_table(con, tables, "detail", headers, detail_rows(), skip_blank=False)
    checked(digest(path) == source_hash, "读取期间原文件发生变化，请重试")
    total_col = ("已知小计" if issues else "总") + measure
    group_header = group or "核对范围"
    if total_col.casefold() == group_header.casefold():
        total_col = measure + "合计"
    make_table(con, tables, "totals", [group_header, total_col],
               ((label, excel_number(total, f"「{label}」的合计") if total is not None else None) for label, total in totals.items()))
    detail_sheet = spec.get("detail_sheet", "明细")
    summary_sheet = spec.get("summary_sheet", "分组汇总")
    sheets = [{"name":detail_sheet, "table":"detail"}, {"name":summary_sheet, "table":"totals"}]
    if report_unknown:
        note = "已计入可确认的明细金额。" if known_count else "源表中没有可核对的明细行。"
        if issues:
            note = "待核金额未计入，完整总额尚无法确认。" if known_count else "全部明细金额待核，尚无可确认的小计或总额。"
        known = excel_number(grand, "已知金额小计") if known_count else None
        make_table(con, tables, "reconciliation", ["已知金额小计", "待核单元格数", "核对说明"], [(known, len(issues), note)])
        sheets.append({"name":"金额核对","table":"reconciliation"})
        if issues:
            make_table(con, tables, "exceptions", ["源位置", "所属范围", "待核原因"], issues)
            sheets.append({"name":"待核明细","table":"exceptions"})
        supplied_names = {str(detail_sheet).casefold(), str(summary_sheet).casefold()}
        for extra in sheets[2:]:
            base = extra["name"]
            suffix = 2
            while extra["name"].casefold() in supplied_names:
                extra["name"] = f"{base}{suffix}"
                suffix += 1
            supplied_names.add(extra["name"].casefold())
    elif totals:
        make_table(con, tables, "grand_total", ["口径", "合计"], [(measure, format(grand, "f"))])
    output = write_excel(con, tables, {"filename":spec.get("filename"), "sheets":sheets}, folder)
    preview, text_size = [], 0
    with workbook(folder / output["filename"], True) as saved:
        values = saved[summary_sheet].iter_rows(min_row=2, values_only=True)
        for (label, total), (actual, number) in zip(totals.items(), values, strict=True):
            observed = Decimal(str(number)) if number is not None else None
            checked(actual == label and observed == total, f"回读成品时「{label}」的汇总与来源不符")
            text_size += len(label)
            if len(preview) < 24 and text_size <= 3000:
                preview.append({"value": actual, "total": number})
    output["group_summary"] = {"group_by": group, "sum": measure, "total_groups": len(totals),
                               "groups": preview, "complete": len(preview) == len(totals)}
    if not report_unknown and totals:
        output["group_summary"]["net_total"] = format(grand, "f")
    if excluded_rows:
        output["group_summary"]["excluded_summary_rows"] = excluded_rows
    if report_unknown:
        output["amount_review"] = {"complete":bool(known_count) and not issues, "known_subtotal":known, "unresolved_count":len(issues),
                                   "note":note}
    return output, {**file_label(path), "table": "detail", "sha256": source_hash, "rows": tables["detail"]["rows"]}
