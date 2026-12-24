"""Helpers bundled in the read-only office Python environment."""
import codecs
from contextlib import contextmanager
import csv
from collections import defaultdict
from decimal import Decimal, InvalidOperation
import os
from pathlib import Path
import re
import tempfile
import time
import unicodedata

_CURRENCY_RE = re.compile(r"^[¥￥$€£]\s*")
_INVALID_SHEET_CHARS_RE = re.compile(r"[\[\]:*?/\\]")
_TRANSIENT_WINERRORS = (5, 32, 33)

__all__ = [
    "read_rows",
    "group_sum",
    "write_excel",
    "write_word",
    "write_styled_excel",
    "setup_cn_matplotlib",
    "write_styled_word",
    "write_pptx_slides",
    "extract_pdf_tables",
    "reconcile_tables",
    "active_office_doc",
    "save_active_office_doc",
    "reload_office_doc",
    "audit_workbook_formulas",
    "recalculate_workbook",
    "render_pdf_pages_for_vision",
]


def _detect_csv_encoding(path):
    with open(path, "rb") as stream:
        sample = stream.read(256 * 1024)
    if sample.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return "utf-16"
    if sample.startswith(codecs.BOM_UTF8):
        return "utf-8-sig"
    for enc in ("utf-8-sig", "gb18030"):
        try:
            sample.decode(enc)
            return enc
        except UnicodeDecodeError:
            # Trim up to 3 trailing bytes in case the 256 KiB slice cut mid-character.
            for trim in range(1, 4):
                if len(sample) > trim:
                    try:
                        sample[:-trim].decode(enc)
                        return enc
                    except UnicodeDecodeError:
                        continue
    return "utf-8"


def _parse_decimal(value):
    if value is None:
        return Decimal(0)
    if isinstance(value, Decimal):
        return value
    if isinstance(value, bool):
        raise ValueError(f"金额列不能为布尔值：{value!r}")
    if isinstance(value, (int, float)):
        return Decimal(str(value))
    s = str(value).strip()
    if not s:
        return Decimal(0)
    neg = False
    if s.startswith("(") and s.endswith(")") and len(s) >= 3:
        neg = True
        s = s[1:-1].strip()
    if s.startswith(("+", "-")):
        if neg:
            raise ValueError(f"无法解析金额：{value!r}")
        sign = s[0]
        rest = _CURRENCY_RE.sub("", s[1:].strip()).strip()
        s = sign + rest
    else:
        s = _CURRENCY_RE.sub("", s).strip()
        if s.startswith(("+", "-")):
            s = s[0] + s[1:].strip()
    s = s.replace(",", "")
    val = Decimal(s)
    return -val if neg else val


def _try_parse_decimal(value):
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str) and not value.strip():
        return None
    try:
        d = _parse_decimal(value)
        return d if d.is_finite() else None
    except (ValueError, InvalidOperation):
        return None


def _fmt_decimal(value):
    d = value if isinstance(value, Decimal) else Decimal(str(value))
    if not d.is_finite():
        return str(d)
    normalized = d.normalize()
    text = format(normalized, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def _cjk_display_width(value):
    if value is None:
        return 0
    text = str(value)
    if not text:
        return 0
    best = 0
    for line in text.splitlines() or [""]:
        width = 0
        for ch in line:
            width += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
        if width > best:
            best = width
    return best


def _atomic_save(path, writer_fn):
    target = Path(path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    suffix = target.suffix or ".tmp"
    fd, tmp_name = tempfile.mkstemp(prefix=".gemini-office-", suffix=suffix, dir=str(target.parent))
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        writer_fn(str(tmp_path))
        for attempt in range(6):
            try:
                os.replace(tmp_path, target)
                break
            except PermissionError as exc:
                if attempt == 5 or getattr(exc, "winerror", None) not in _TRANSIENT_WINERRORS:
                    raise
                time.sleep(0.02 * (attempt + 1))
        return target
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def read_rows(path, sheet=None):
    """Iterate dictionaries. CSV columns and Excel text identifiers retain leading zeroes."""
    if Path(path).suffix.lower() in (".csv", ".tsv"):
        encoding = _detect_csv_encoding(path)
        with open(path, encoding=encoding, errors="replace", newline="") as stream:
            yield from csv.DictReader(stream, delimiter="\t" if Path(path).suffix.lower() == ".tsv" else ",")
        return
    from openpyxl import load_workbook
    book = load_workbook(path, read_only=True, data_only=True, keep_links=False)
    try:
        ws = book[sheet] if sheet else book.active
        ws.reset_dimensions()
        rows = iter(ws.rows)
        headings = [str(cell.value) if cell.value is not None else "" for cell in next(rows, ())]
        for row in rows:
            result = {}
            for key, cell in zip(headings, row):
                v = cell.value
                mask = cell.number_format or ""
                if type(v) is int and mask and set(mask) == {"0"}:
                    v = str(v).zfill(len(mask))
                result[key] = v
            yield result
    finally:
        book.close()


def group_sum(rows, group, amount):
    totals = defaultdict(Decimal)
    for row in rows:
        totals[row.get(group)] += _parse_decimal(row.get(amount))
    return dict(totals)


def write_excel(path, headings, rows, title="汇总"):
    from openpyxl import Workbook
    book = Workbook(write_only=True)
    ws = book.create_sheet(title)
    ws.append(list(headings))
    for row in rows:
        ws.append(list(row))
    book.save(path)


def write_word(path, title, paragraphs):
    from docx import Document
    doc = Document()
    doc.add_heading(title, 0)
    for paragraph in paragraphs:
        doc.add_paragraph(str(paragraph))
    doc.save(path)


# ---------------------------------------------------------------------------
# Wave 1/2 High-ROI Semantic Helpers
# ---------------------------------------------------------------------------

def _normalize_tabular(data):
    """Normalize DataFrame / list[dict] / (headers, rows) / {headers, rows} into (headers, rows_list)."""
    if data is None:
        return [], []
    # Duck-typed pandas DataFrame support without hard-requiring pandas.
    if hasattr(data, "columns") and hasattr(data, "itertuples"):
        headers = [str(c) for c in list(data.columns)]
        rows = [list(row) for row in data.itertuples(index=False, name=None)]
        return headers, rows
    if isinstance(data, dict) and ("headers" in data or "columns" in data or "rows" in data):
        raw_headers = data.get("headers") if "headers" in data else data.get("columns")
        raw_rows = list(data.get("rows") or [])
        if raw_headers is not None:
            headers = [str(h) for h in raw_headers]
            rows = [
                [r.get(h) for h in headers] if isinstance(r, dict) else list(r)
                for r in raw_rows
            ]
            return headers, rows
        return _normalize_tabular(raw_rows)
    if (
        isinstance(data, (tuple, list))
        and len(data) == 2
        and isinstance(data[0], (list, tuple))
        and not isinstance(data[0], (str, bytes, dict))
        and all(not isinstance(h, (dict, list, tuple)) for h in data[0])
        and isinstance(data[1], (list, tuple))
        and (not data[1] or isinstance(data[1][0], (list, tuple, dict)))
    ):
        headers = [str(h) for h in data[0]]
        rows = [
            [r.get(h) for h in headers] if isinstance(r, dict) else list(r)
            for r in data[1]
        ]
        return headers, rows
    items = list(data)
    if not items:
        return [], []
    if isinstance(items[0], dict):
        headers = []
        seen = set()
        for row in items:
            if not isinstance(row, dict):
                continue
            for key in row.keys():
                k = str(key)
                if k not in seen:
                    seen.add(k)
                    headers.append(k)
        rows = [[row.get(h) if isinstance(row, dict) else None for h in headers] for row in items]
        return headers, rows
    if isinstance(items[0], (list, tuple)):
        headers = [str(h) if h is not None else "" for h in items[0]]
        rows = [list(r) for r in items[1:]]
        return headers, rows
    return ["值"], [[v] for v in items]


def _sanitize_sheet_name(raw_name, used_names):
    cleaned = _INVALID_SHEET_CHARS_RE.sub("_", str(raw_name or "Sheet").strip()).strip("'")
    if not cleaned:
        cleaned = "Sheet"
    base = cleaned[:31]
    candidate = base
    idx = 2
    while candidate.lower() in used_names:
        suffix = f"_{idx}"
        candidate = base[: 31 - len(suffix)] + suffix
        idx += 1
    used_names.add(candidate.lower())
    return candidate


def _is_leading_zero_code(value):
    return isinstance(value, str) and len(value) > 1 and value[0] == "0" and value.isdigit()


def write_styled_excel(
    path,
    sheets,
    *,
    freeze_panes="A2",
    auto_filter=True,
    currency_cols=None,
    percent_cols=None,
    number_formats=None,
    currency_format="#,##0.00",
    font_name="Microsoft YaHei",
    header_fill="1F4E78",
    zebra_fill="F7FAFC",
    min_col_width=10,
    max_col_width=52,
):
    """Write a formatted multi-sheet Excel workbook atomically with CJK-aware widths and styling.

    `sheets` accepts:
      - dict[str, list[dict] | (headers, rows) | DataFrame | {headers, rows, ...}]
      - list[dict] of sheet specs: [{"name": "汇总", "headers": [...], "rows": [...]}, ...]
      - list[dict] of row records (auto-wrapped into a single "汇总" sheet)
    """
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    sheet_specs = []
    if isinstance(sheets, dict):
        for name, spec in sheets.items():
            if isinstance(spec, dict) and ("rows" in spec or "headers" in spec or "columns" in spec):
                sheet_specs.append({"name": name, **spec})
            else:
                sheet_specs.append({"name": name, "data": spec})
    elif isinstance(sheets, (list, tuple)):
        if sheets and isinstance(sheets[0], dict) and (
            "rows" in sheets[0] or "data" in sheets[0]
        ) and "name" in sheets[0]:
            sheet_specs = list(sheets)
        else:
            sheet_specs = [{"name": "汇总", "data": list(sheets)}]
    else:
        sheet_specs = [{"name": "汇总", "data": sheets}]

    if not sheet_specs:
        raise ValueError("sheets 不能为空")

    wb = Workbook()
    default_ws = wb.active
    wb.remove(default_ws)

    thin = Side(border_style="thin", color="D9E1F2")
    header_bottom = Side(border_style="medium", color=header_fill)
    cell_border = Border(left=thin, right=thin, top=thin, bottom=thin)
    hdr_border = Border(left=thin, right=thin, top=thin, bottom=header_bottom)
    hdr_font = Font(name=font_name, size=11, bold=True, color="FFFFFF")
    hdr_fill = PatternFill(fill_type="solid", start_color=header_fill, end_color=header_fill)
    body_font = Font(name=font_name, size=10, color="1A202C")
    zebra_pattern = PatternFill(fill_type="solid", start_color=zebra_fill, end_color=zebra_fill) if zebra_fill else None
    hdr_align = Alignment(horizontal="center", vertical="center", wrap_text=True)

    used_names = set()
    summary_sheets = {}

    for idx, spec in enumerate(sheet_specs):
        title = _sanitize_sheet_name(spec.get("name") or f"Sheet{idx + 1}", used_names)
        raw_data = spec["data"] if "data" in spec else spec
        headers, rows = _normalize_tabular(raw_data)
        ws = wb.create_sheet(title=title)

        s_currency = set(spec.get("currency_cols") if spec.get("currency_cols") is not None else (currency_cols or ()))
        s_percent = set(spec.get("percent_cols") if spec.get("percent_cols") is not None else (percent_cols or ()))
        s_formats = {**(number_formats or {}), **(spec.get("number_formats") or {})}
        s_freeze = spec.get("freeze_panes", freeze_panes)
        s_filter = spec.get("auto_filter", auto_filter)

        col_count = len(headers)
        col_widths = [0] * col_count

        if headers:
            ws.row_dimensions[1].height = 24
            for c_idx, h_val in enumerate(headers, 1):
                cell = ws.cell(row=1, column=c_idx, value=h_val)
                cell.font = hdr_font
                cell.fill = hdr_fill
                cell.alignment = hdr_align
                cell.border = hdr_border
                col_widths[c_idx - 1] = max(col_widths[c_idx - 1], _cjk_display_width(h_val) + 4)

        start_row = 2 if headers else 1
        for r_offset, row_vals in enumerate(rows):
            r_num = start_row + r_offset
            is_zebra = zebra_pattern is not None and (r_offset % 2 == 1)
            row_len = max(col_count, len(row_vals))
            if row_len > len(col_widths):
                col_widths.extend([0] * (row_len - len(col_widths)))
                col_count = row_len
            for c_idx in range(1, row_len + 1):
                val = row_vals[c_idx - 1] if c_idx - 1 < len(row_vals) else None
                col_name = headers[c_idx - 1] if c_idx - 1 < len(headers) else ""
                is_currency_col = col_name in s_currency or (c_idx - 1) in s_currency
                is_percent_col = col_name in s_percent or (c_idx - 1) in s_percent
                custom_fmt = s_formats.get(col_name, s_formats.get(c_idx - 1))

                if isinstance(val, Decimal):
                    cell_val = float(val) if not val.is_nan() else None
                elif (is_currency_col or is_percent_col) and isinstance(val, str):
                    parsed_num = _try_parse_decimal(val.rstrip("%")) if is_percent_col else _try_parse_decimal(val)
                    if parsed_num is not None:
                        cell_val = float(parsed_num / Decimal(100)) if (is_percent_col and val.strip().endswith("%")) else float(parsed_num)
                    else:
                        cell_val = val
                else:
                    cell_val = val

                cell = ws.cell(row=r_num, column=c_idx, value=cell_val)
                cell.font = body_font
                cell.border = cell_border
                if is_zebra:
                    cell.fill = zebra_pattern

                is_num = isinstance(cell_val, (int, float, Decimal)) and not isinstance(cell_val, bool)
                if custom_fmt:
                    cell.number_format = custom_fmt
                elif _is_leading_zero_code(cell_val):
                    cell.number_format = "@"
                elif is_percent_col and is_num:
                    cell.number_format = "0.00%"
                elif is_currency_col and is_num:
                    cell.number_format = currency_format
                elif isinstance(cell_val, float):
                    cell.number_format = "#,##0.00"

                has_newline = isinstance(cell_val, str) and "\n" in cell_val
                cell.alignment = Alignment(
                    horizontal="right" if is_num else "left",
                    vertical="center",
                    wrap_text=has_newline,
                )
                if r_offset < 2000:
                    display_text = f"{cell_val:,.2f}" if (is_num and (is_currency_col or isinstance(cell_val, float))) else cell_val
                    col_widths[c_idx - 1] = max(col_widths[c_idx - 1], _cjk_display_width(display_text) + 3)

        for c_idx, width in enumerate(col_widths, 1):
            bounded = max(min_col_width, min(max_col_width, width))
            ws.column_dimensions[get_column_letter(c_idx)].width = bounded

        if s_freeze and headers:
            ws.freeze_panes = s_freeze
        if s_filter and headers and col_count >= 1:
            last_row = max(1, start_row + len(rows) - 1)
            ws.auto_filter.ref = f"A1:{get_column_letter(col_count)}{last_row}"

        summary_sheets[title] = {"rows": len(rows), "cols": col_count}

    saved = _atomic_save(path, wb.save)
    return {"path": str(saved), "sheets": summary_sheets}


def setup_cn_matplotlib(*, font_candidates=None, dpi=150, use_agg=True, style=None):
    """Configure matplotlib with detected Windows CJK fonts and unicode_minus=False."""
    import matplotlib
    if use_agg:
        try:
            matplotlib.use("Agg", force=False)
        except Exception:
            pass
    import matplotlib.font_manager as fm
    import matplotlib.pyplot as plt

    if style:
        try:
            plt.style.use(style)
        except Exception:
            pass

    preferred = list(font_candidates or []) + [
        "Microsoft YaHei",
        "SimHei",
        "PingFang SC",
        "Noto Sans CJK SC",
        "Source Han Sans SC",
        "DengXian",
        "SimSun",
        "KaiTi",
        "FangSong",
        "STSong",
    ]
    installed = {f.name for f in fm.fontManager.ttflist}
    matched = [name for name in preferred if name in installed]

    if not matched and os.name == "nt":
        win_fonts = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"
        for fname in ("msyh.ttc", "msyhbd.ttc", "simhei.ttf", "deng.ttf", "simsun.ttc"):
            fpath = win_fonts / fname
            if fpath.is_file():
                try:
                    fm.fontManager.addfont(str(fpath))
                    prop = fm.FontProperties(fname=str(fpath))
                    fam = prop.get_name()
                    if fam and fam not in matched:
                        matched.append(fam)
                except Exception:
                    continue

    existing_sans = list(plt.rcParams.get("font.sans-serif") or [])
    merged = []
    for f in (*matched, *existing_sans, "DejaVu Sans"):
        if f and f not in merged:
            merged.append(f)

    plt.rcParams["font.family"] = "sans-serif"
    plt.rcParams["font.sans-serif"] = merged
    plt.rcParams["axes.unicode_minus"] = False
    if dpi:
        plt.rcParams["figure.dpi"] = dpi
        plt.rcParams["savefig.dpi"] = dpi
    plt.rcParams["savefig.bbox"] = "tight"

    return {
        "font": matched[0] if matched else merged[0],
        "candidates": matched,
        "unicode_minus": False,
        "dpi": dpi,
    }


def _set_docx_rfonts(rPr, font_name, east_asia_font):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    rFonts.set(qn("w:ascii"), font_name)
    rFonts.set(qn("w:hAnsi"), font_name)
    rFonts.set(qn("w:eastAsia"), east_asia_font)
    rFonts.set(qn("w:cs"), font_name)


def _set_docx_cell_shading(cell, fill_hex):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    tcPr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill_hex)
    tcPr.append(shd)


def _set_docx_table_borders(table, color="D9E1F2"):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    tblPr = table._tbl.tblPr
    borders = OxmlElement("w:tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        el = OxmlElement(f"w:{side}")
        el.set(qn("w:val"), "single")
        el.set(qn("w:sz"), "4")
        el.set(qn("w:space"), "0")
        el.set(qn("w:color"), color)
        borders.append(el)
    tblPr.append(borders)


def write_styled_word(
    path,
    sections,
    *,
    title=None,
    subtitle=None,
    font_name="Microsoft YaHei",
    east_asia_font=None,
    font_size=10.5,
    header_fill="1F4E78",
    page_margins_cm=2.2,
):
    """Write a cleanly formatted Word (.docx) document atomically with CJK EastAsia fonts."""
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor

    ea_font = east_asia_font or font_name
    doc = Document()
    accent = RGBColor(0x1F, 0x4E, 0x78)

    for sec in doc.sections:
        margin = Cm(page_margins_cm)
        sec.top_margin = margin
        sec.bottom_margin = margin
        sec.left_margin = margin
        sec.right_margin = margin

    normal = doc.styles["Normal"]
    normal.font.name = font_name
    normal.font.size = Pt(font_size)
    normal.paragraph_format.line_spacing = 1.15
    normal.paragraph_format.space_after = Pt(6)
    _set_docx_rfonts(normal._element.get_or_add_rPr(), font_name, ea_font)

    for lvl in range(1, 4):
        style_name = f"Heading {lvl}"
        if style_name in doc.styles:
            hs = doc.styles[style_name]
            hs.font.name = font_name
            hs.font.color.rgb = accent
            _set_docx_rfonts(hs._element.get_or_add_rPr(), font_name, ea_font)

    def _style_run(run, *, bold=False, size=None, color=None):
        run.font.name = font_name
        run.bold = bold
        if size is not None:
            run.font.size = Pt(size)
        if color is not None:
            run.font.color.rgb = color
        _set_docx_rfonts(run._element.get_or_add_rPr(), font_name, ea_font)

    if title:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(4 if subtitle else 10)
        _style_run(p.add_run(str(title)), bold=True, size=20, color=accent)
    if subtitle:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(10)
        _style_run(p.add_run(str(subtitle)), size=11, color=RGBColor(0x59, 0x59, 0x59))

    table_count = 0
    image_count = 0

    for item in sections or ():
        if isinstance(item, str):
            p = doc.add_paragraph()
            _style_run(p.add_run(item))
            continue
        if not isinstance(item, dict):
            continue

        if item.get("page_break"):
            doc.add_page_break()

        heading = item.get("heading")
        if heading:
            level = max(1, min(3, int(item.get("level", 1))))
            h_para = doc.add_heading("", level=level)
            _style_run(h_para.add_run(str(heading)), bold=True, color=accent)

        text_val = item.get("text")
        if text_val is not None:
            for block in (text_val if isinstance(text_val, (list, tuple)) else [text_val]):
                for line in str(block).splitlines():
                    p = doc.add_paragraph()
                    _style_run(p.add_run(line))

        for para_text in item.get("paragraphs") or ():
            p = doc.add_paragraph()
            _style_run(p.add_run(str(para_text)))

        for bullet in item.get("bullets") or ():
            p = doc.add_paragraph(style="List Bullet")
            p.paragraph_format.space_after = Pt(3)
            _style_run(p.add_run(str(bullet)))

        tbl_spec = item.get("table")
        if tbl_spec is not None:
            headers, rows = _normalize_tabular(tbl_spec)
            col_count = len(headers) if headers else (len(rows[0]) if rows else 0)
            if col_count > 0:
                table_count += 1
                total_rows = (1 if headers else 0) + len(rows)
                tbl = doc.add_table(rows=total_rows, cols=col_count)
                _set_docx_table_borders(tbl)
                row_cursor = 0
                if headers:
                    hdr_row = tbl.rows[0]
                    trPr = hdr_row._tr.get_or_add_trPr()
                    trPr.append(OxmlElement("w:tblHeader"))
                    for c_idx, h_val in enumerate(headers):
                        cell = hdr_row.cells[c_idx]
                        _set_docx_cell_shading(cell, header_fill)
                        p = cell.paragraphs[0]
                        p.paragraph_format.space_before = Pt(3)
                        p.paragraph_format.space_after = Pt(3)
                        _style_run(p.add_run(str(h_val)), bold=True, size=9.5, color=RGBColor(0xFF, 0xFF, 0xFF))
                    row_cursor = 1
                for r_idx, row_vals in enumerate(rows):
                    doc_row = tbl.rows[row_cursor + r_idx]
                    zebra = r_idx % 2 == 1
                    for c_idx in range(col_count):
                        cell = doc_row.cells[c_idx]
                        if zebra:
                            _set_docx_cell_shading(cell, "F7FAFC")
                        val = row_vals[c_idx] if c_idx < len(row_vals) else ""
                        p = cell.paragraphs[0]
                        p.paragraph_format.space_before = Pt(2)
                        p.paragraph_format.space_after = Pt(2)
                        _style_run(p.add_run("" if val is None else str(val)), size=9.5)
                doc.add_paragraph().paragraph_format.space_after = Pt(2)

        img_spec = item.get("image")
        if img_spec:
            img_path = img_spec.get("path") if isinstance(img_spec, dict) else str(img_spec)
            width_cm = img_spec.get("width_cm", 14.5) if isinstance(img_spec, dict) else 14.5
            caption = img_spec.get("caption") if isinstance(img_spec, dict) else None
            if img_path and Path(img_path).is_file():
                image_count += 1
                p = doc.add_paragraph()
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                p.add_run().add_picture(str(img_path), width=Cm(float(width_cm)))
                if caption:
                    cp = doc.add_paragraph()
                    cp.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    _style_run(cp.add_run(str(caption)), size=9, color=RGBColor(0x59, 0x59, 0x59))

    saved = _atomic_save(path, doc.save)
    return {
        "path": str(saved),
        "sections": len(sections or ()),
        "tables": table_count,
        "images": image_count,
    }


def _fit_image_box(img_path, max_w, max_h):
    try:
        from PIL import Image
        with Image.open(img_path) as im:
            w, h = im.size
        if w > 0 and h > 0:
            scale = min(max_w / w, max_h / h)
            return w * scale, h * scale
    except Exception:
        pass
    return max_w, max_h


def write_pptx_slides(
    path,
    slides,
    *,
    font_name="Microsoft YaHei",
    widescreen=True,
    accent_rgb=(31, 78, 120),
):
    """Write a clean CJK-ready PowerPoint (.pptx) deck atomically."""
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.enum.text import PP_ALIGN
    from pptx.util import Inches, Pt

    prs = Presentation()
    slide_w = 13.333 if widescreen else 10.0
    slide_h = 7.5
    prs.slide_width = Inches(slide_w)
    prs.slide_height = Inches(slide_h)

    blank_layout = prs.slide_layouts[6] if len(prs.slide_layouts) > 6 else prs.slide_layouts[-1]
    accent = RGBColor(*accent_rgb)
    text_dark = RGBColor(0x22, 0x22, 0x22)
    text_muted = RGBColor(0x59, 0x59, 0x59)
    white = RGBColor(0xFF, 0xFF, 0xFF)
    zebra_rgb = RGBColor(0xF5, 0xF7, 0xFA)

    def _apply_font(run, *, size, bold=False, color=text_dark):
        run.font.name = font_name
        run.font.size = Pt(size)
        run.font.bold = bold
        run.font.color.rgb = color

    for idx, spec in enumerate(slides or ()):
        if not isinstance(spec, dict):
            spec = {"title": str(spec)}
        slide = prs.slides.add_slide(blank_layout)

        title = spec.get("title") or ""
        subtitle = spec.get("subtitle") or ""
        bullets = list(spec.get("bullets") or ())
        text_body = spec.get("text")
        tbl_spec = spec.get("table")
        img_spec = spec.get("image")
        notes = spec.get("notes")

        layout = spec.get("layout")
        if not layout:
            has_body = bool(bullets or text_body or tbl_spec or img_spec)
            layout = "title" if (idx == 0 and not has_body) else "content"

        if layout == "title":
            bar = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0), Inches(0), Inches(slide_w), Inches(0.28))
            bar.fill.solid()
            bar.fill.fore_color.rgb = accent
            bar.line.fill.background()

            tb = slide.shapes.add_textbox(Inches(0.9), Inches(2.2), Inches(slide_w - 1.8), Inches(1.8))
            tf = tb.text_frame
            tf.word_wrap = True
            p = tf.paragraphs[0]
            p.alignment = PP_ALIGN.LEFT
            _apply_font(p.add_run(), size=38, bold=True, color=accent)
            p.runs[0].text = str(title)

            if subtitle:
                sb = slide.shapes.add_textbox(Inches(0.9), Inches(4.1), Inches(slide_w - 1.8), Inches(1.2))
                stf = sb.text_frame
                stf.word_wrap = True
                sp = stf.paragraphs[0]
                sp.alignment = PP_ALIGN.LEFT
                r = sp.add_run()
                r.text = str(subtitle)
                _apply_font(r, size=20, color=text_muted)
        else:
            if title:
                tb = slide.shapes.add_textbox(Inches(0.6), Inches(0.35), Inches(slide_w - 1.2), Inches(0.75))
                tf = tb.text_frame
                tf.word_wrap = True
                p = tf.paragraphs[0]
                r = p.add_run()
                r.text = str(title)
                _apply_font(r, size=26, bold=True, color=accent)

                line_shape = slide.shapes.add_shape(
                    MSO_SHAPE.RECTANGLE, Inches(0.6), Inches(1.12), Inches(slide_w - 1.2), Inches(0.03)
                )
                line_shape.fill.solid()
                line_shape.fill.fore_color.rgb = accent
                line_shape.line.fill.background()

            content_top = 1.35 if title else 0.6
            content_h = slide_h - content_top - 0.55
            content_w = slide_w - 1.2

            has_text = bool(bullets or text_body)
            img_path = img_spec.get("path") if isinstance(img_spec, dict) else (str(img_spec) if img_spec else None)
            has_img = bool(img_path and Path(img_path).is_file())
            has_tbl = tbl_spec is not None

            if has_text:
                text_w = (content_w * 0.48) if (has_img and not has_tbl) else content_w
                text_h = (content_h * 0.40) if has_tbl else content_h
                box = slide.shapes.add_textbox(Inches(0.6), Inches(content_top), Inches(text_w), Inches(text_h))
                tf = box.text_frame
                tf.word_wrap = True
                first_para = True
                if text_body:
                    for block in str(text_body).splitlines():
                        p = tf.paragraphs[0] if first_para else tf.add_paragraph()
                        first_para = False
                        p.space_after = Pt(8)
                        r = p.add_run()
                        r.text = block
                        _apply_font(r, size=16)
                for b_item in bullets:
                    if isinstance(b_item, (tuple, list)) and len(b_item) >= 2:
                        b_text, b_level = str(b_item[0]), int(b_item[1])
                    else:
                        b_text, b_level = str(b_item), 0
                    p = tf.paragraphs[0] if first_para else tf.add_paragraph()
                    first_para = False
                    p.level = max(0, min(3, b_level))
                    p.space_after = Pt(10 if b_level == 0 else 6)
                    prefix = "  " * p.level + ("• " if b_level == 0 else "– ")
                    r = p.add_run()
                    r.text = prefix + b_text
                    _apply_font(r, size=17 if b_level == 0 else 15)

            if has_tbl:
                headers, rows = _normalize_tabular(tbl_spec)
                col_count = len(headers) if headers else (len(rows[0]) if rows else 0)
                if col_count > 0:
                    tbl_top = content_top + (content_h * 0.42 if has_text else 0.0)
                    tbl_h = min(content_h - (tbl_top - content_top), max(1.2, ((1 if headers else 0) + len(rows)) * 0.45))
                    tbl_w = (content_w * 0.50) if (has_img and not has_text) else content_w
                    total_rows = (1 if headers else 0) + len(rows)
                    table_shape = slide.shapes.add_table(
                        total_rows, col_count, Inches(0.6), Inches(tbl_top), Inches(tbl_w), Inches(tbl_h)
                    )
                    tbl = table_shape.table
                    row_cursor = 0
                    if headers:
                        for c_idx, h_val in enumerate(headers):
                            cell = tbl.cell(0, c_idx)
                            cell.fill.solid()
                            cell.fill.fore_color.rgb = accent
                            p = cell.text_frame.paragraphs[0]
                            r = p.add_run()
                            r.text = str(h_val)
                            _apply_font(r, size=13, bold=True, color=white)
                        row_cursor = 1
                    for r_idx, r_vals in enumerate(rows):
                        for c_idx in range(col_count):
                            cell = tbl.cell(row_cursor + r_idx, c_idx)
                            if r_idx % 2 == 1:
                                cell.fill.solid()
                                cell.fill.fore_color.rgb = zebra_rgb
                            val = r_vals[c_idx] if c_idx < len(r_vals) else ""
                            p = cell.text_frame.paragraphs[0]
                            r = p.add_run()
                            r.text = "" if val is None else str(val)
                            _apply_font(r, size=12)

            if has_img:
                if isinstance(img_spec, dict) and any(k in img_spec for k in ("left", "top", "width", "height")):
                    left = float(img_spec.get("left", 0.6))
                    top = float(img_spec.get("top", content_top))
                    w = img_spec.get("width")
                    h = img_spec.get("height")
                    kwargs = {}
                    if w is not None:
                        kwargs["width"] = Inches(float(w))
                    if h is not None:
                        kwargs["height"] = Inches(float(h))
                    slide.shapes.add_picture(str(img_path), Inches(left), Inches(top), **kwargs)
                else:
                    if has_text or has_tbl:
                        box_left = 0.6 + content_w * 0.52
                        box_w = content_w * 0.48
                    else:
                        box_left = 0.6
                        box_w = content_w
                    fit_w, fit_h = _fit_image_box(img_path, box_w, content_h)
                    draw_left = box_left + (box_w - fit_w) / 2.0
                    draw_top = content_top + (content_h - fit_h) / 2.0
                    slide.shapes.add_picture(str(img_path), Inches(draw_left), Inches(draw_top), width=Inches(fit_w), height=Inches(fit_h))

        if notes:
            slide.notes_slide.notes_text_frame.text = str(notes)

    saved = _atomic_save(path, prs.save)
    return {"path": str(saved), "slides": len(prs.slides)}


def _parse_page_selection(pages, total_pages):
    if pages is None:
        return list(range(1, total_pages + 1))
    if isinstance(pages, int):
        return [pages] if 1 <= pages <= total_pages else []
    if isinstance(pages, str):
        selected = []
        for token in pages.split(","):
            tok = token.strip()
            if not tok:
                continue
            if "-" in tok:
                a_s, b_s = tok.split("-", 1)
                a, b = int(a_s.strip()), int(b_s.strip())
                for p in range(min(a, b), max(a, b) + 1):
                    if 1 <= p <= total_pages and p not in selected:
                        selected.append(p)
            else:
                p = int(tok)
                if 1 <= p <= total_pages and p not in selected:
                    selected.append(p)
        return selected
    selected = []
    for p in pages:
        pi = int(p)
        if 1 <= pi <= total_pages and pi not in selected:
            selected.append(pi)
    return selected


def _dedup_headers(raw_headers):
    result = []
    counts = {}
    for idx, h in enumerate(raw_headers, 1):
        base = h.strip() if isinstance(h, str) else ""
        if not base:
            base = f"col_{idx}"
        n = counts.get(base, 0) + 1
        counts[base] = n
        result.append(base if n == 1 else f"{base}_{n}")
    return result


def extract_pdf_tables(path, pages=None, *, strip=True, drop_empty_rows=True):
    """Extract structured tables from a PDF using PyMuPDF find_tables().

    `pages` accepts None (all pages), 1-based int, iterable of 1-based ints, or range string like "1-3,5".
    Returns a list of dicts: {page, table_index, headers, rows, records, row_count, col_count}.
    """
    try:
        import pymupdf as fitz
    except ImportError:
        import fitz

    doc = fitz.open(str(path))
    try:
        page_nums = _parse_page_selection(pages, len(doc))
        extracted = []
        for pno in page_nums:
            page = doc[pno - 1]
            if not hasattr(page, "find_tables"):
                continue
            finder = page.find_tables()
            tables = list(getattr(finder, "tables", None) or [])
            for t_idx, tbl in enumerate(tables):
                raw = tbl.extract() or []
                cleaned = []
                for row in raw:
                    cells = []
                    for cell in row or ():
                        text = "" if cell is None else str(cell)
                        if strip:
                            text = re.sub(r"\s*\n\s*", " ", text).strip()
                        cells.append(text)
                    if drop_empty_rows and not any(c for c in cells):
                        continue
                    cleaned.append(cells)
                if not cleaned:
                    continue
                headers = _dedup_headers(cleaned[0])
                data_rows = cleaned[1:]
                records = [
                    {headers[i]: (r[i] if i < len(r) else "") for i in range(len(headers))}
                    for r in data_rows
                ]
                extracted.append({
                    "page": pno,
                    "table_index": t_idx,
                    "headers": headers,
                    "rows": data_rows,
                    "records": records,
                    "row_count": len(data_rows),
                    "col_count": len(headers),
                })
        return extracted
    finally:
        doc.close()


def _load_table_records(source, sheet=None):
    if isinstance(source, (str, os.PathLike)):
        return list(read_rows(source, sheet=sheet))
    if hasattr(source, "columns") and hasattr(source, "to_dict"):
        return list(source.to_dict(orient="records"))
    items = list(source or ())
    if items and isinstance(items[0], dict):
        return items
    headers, rows = _normalize_tabular(items)
    return [{headers[i]: (r[i] if i < len(r) else None) for i in range(len(headers))} for r in rows]


def _make_key_tuple(row, key_cols, *, key_strip=True, case_insensitive=False):
    parts = []
    for col in key_cols:
        val = row.get(col)
        s = "" if val is None else str(val)
        if key_strip:
            s = s.strip()
        if case_insensitive:
            s = s.casefold()
        parts.append(s)
    return tuple(parts)


def reconcile_tables(
    left,
    right,
    key_cols,
    value_cols=None,
    *,
    tolerance=0,
    left_sheet=None,
    right_sheet=None,
    key_strip=True,
    case_insensitive=False,
):
    """Reconcile two tables (CSV/XLSX paths, list[dict], or DataFrames) by key_cols and value_cols.

    Handles currency symbols, thousands separators, and accounting parentheses via Decimal arithmetic.
    """
    keys = [key_cols] if isinstance(key_cols, str) else list(key_cols)
    if not keys:
        raise ValueError("key_cols 不能为空")

    left_rows = _load_table_records(left, sheet=left_sheet)
    right_rows = _load_table_records(right, sheet=right_sheet)

    if value_cols is None:
        left_cols = []
        for r in left_rows:
            for k in r.keys():
                if k not in keys and k not in left_cols:
                    left_cols.append(k)
        right_col_set = {k for r in right_rows for k in r.keys()}
        val_cols = [c for c in left_cols if c in right_col_set]
    elif isinstance(value_cols, str):
        val_cols = [value_cols]
    else:
        val_cols = list(value_cols)

    tol = Decimal(str(tolerance))

    def _index(rows):
        grouped = defaultdict(list)
        order = []
        for row in rows:
            kt = _make_key_tuple(row, keys, key_strip=key_strip, case_insensitive=case_insensitive)
            if kt not in grouped:
                order.append(kt)
            grouped[kt].append(row)
        dups = [kt[0] if len(kt) == 1 else list(kt) for kt in order if len(grouped[kt]) > 1]
        return grouped, order, dups

    left_map, left_order, dup_left = _index(left_rows)
    right_map, right_order, dup_right = _index(right_rows)

    def _format_key(kt):
        return kt[0] if len(kt) == 1 else list(kt)

    only_left = [_format_key(kt) for kt in left_order if kt not in right_map]
    only_right = [_format_key(kt) for kt in right_order if kt not in left_map]
    common_keys = [kt for kt in left_order if kt in right_map]

    col_totals = {c: {"left": Decimal(0), "right": Decimal(0), "numeric": False} for c in val_cols}

    def _aggregate_col(rows_for_key, col):
        if len(rows_for_key) == 1:
            return rows_for_key[0].get(col)
        nums = [_try_parse_decimal(r.get(col)) for r in rows_for_key]
        if all(n is not None for n in nums):
            return sum(nums, Decimal(0))
        return rows_for_key[0].get(col)

    matched_keys = []
    mismatches = []

    for kt in common_keys:
        l_group = left_map[kt]
        r_group = right_map[kt]
        key_has_mismatch = False
        for col in val_cols:
            lv = _aggregate_col(l_group, col)
            rv = _aggregate_col(r_group, col)
            ld = _try_parse_decimal(lv)
            rd = _try_parse_decimal(rv)
            if ld is not None and rd is not None:
                col_totals[col]["left"] += ld
                col_totals[col]["right"] += rd
                col_totals[col]["numeric"] = True
                diff = ld - rd
                if abs(diff) > tol:
                    key_has_mismatch = True
                    mismatches.append({
                        "key": _format_key(kt),
                        "column": col,
                        "left": _fmt_decimal(ld),
                        "right": _fmt_decimal(rd),
                        "diff": _fmt_decimal(diff),
                    })
            else:
                ls = "" if lv is None else str(lv).strip()
                rs = "" if rv is None else str(rv).strip()
                if ls != rs:
                    key_has_mismatch = True
                    mismatches.append({
                        "key": _format_key(kt),
                        "column": col,
                        "left": ls,
                        "right": rs,
                        "diff": None,
                    })
        if not key_has_mismatch:
            matched_keys.append(_format_key(kt))

    for kt in left_order:
        if kt in right_map:
            continue
        for col in val_cols:
            ld = _try_parse_decimal(_aggregate_col(left_map[kt], col))
            if ld is not None:
                col_totals[col]["left"] += ld
                col_totals[col]["numeric"] = True

    for kt in right_order:
        if kt in left_map:
            continue
        for col in val_cols:
            rd = _try_parse_decimal(_aggregate_col(right_map[kt], col))
            if rd is not None:
                col_totals[col]["right"] += rd
                col_totals[col]["numeric"] = True

    totals_out = {
        col: {
            "left": _fmt_decimal(info["left"]),
            "right": _fmt_decimal(info["right"]),
            "diff": _fmt_decimal(info["left"] - info["right"]),
        }
        for col, info in col_totals.items()
        if info["numeric"]
    }

    mismatched_key_count = len(common_keys) - len(matched_keys)
    ok = not only_left and not only_right and not mismatches and not dup_left and not dup_right
    return {
        "ok": ok,
        "summary": {
            "left_rows": len(left_rows),
            "right_rows": len(right_rows),
            "common_keys": len(common_keys),
            "matched": len(matched_keys),
            "mismatched": mismatched_key_count,
            "only_left": len(only_left),
            "only_right": len(only_right),
            "duplicate_keys_left": len(dup_left),
            "duplicate_keys_right": len(dup_right),
            "column_totals": totals_out,
        },
        "matched_keys": matched_keys,
        "mismatches": mismatches,
        "only_left": only_left,
        "only_right": only_right,
        "duplicates": {"left": dup_left, "right": dup_right},
    }


# ---------------------------------------------------------------------------
# Live Office / WPS COM Bridge (safe, non-spawning, graceful fallback)
# ---------------------------------------------------------------------------

_OFFICE_COM_SPECS = (
    ("excel", "excel", "Excel.Application"),
    ("word", "word", "Word.Application"),
    ("powerpoint", "ppt", "PowerPoint.Application"),
    ("wps_excel", "excel", "Ket.Application"),
    ("wps_excel", "excel", "ET.Application"),
    ("wps_word", "word", "Kwps.Application"),
    ("wps_word", "word", "WPS.Application"),
    ("wps_ppt", "ppt", "Kwpp.Application"),
    ("wps_ppt", "ppt", "WPP.Application"),
)


def _select_com_specs(app=None):
    if app is None or str(app).strip().lower() in ("", "auto", "all"):
        return list(_OFFICE_COM_SPECS)
    key = str(app).strip().lower()
    if key in ("excel", "xlsx", "xls", "spreadsheet", "et", "ket"):
        return [s for s in _OFFICE_COM_SPECS if s[1] == "excel"]
    if key in ("word", "docx", "doc", "writer", "kwps"):
        return [s for s in _OFFICE_COM_SPECS if s[1] == "word"]
    if key in ("ppt", "pptx", "powerpoint", "presentation", "wpp", "kwpp"):
        return [s for s in _OFFICE_COM_SPECS if s[1] == "ppt"]
    if key == "wps":
        return [s for s in _OFFICE_COM_SPECS if s[0].startswith("wps_")]
    if key in ("microsoft", "ms", "office"):
        return [s for s in _OFFICE_COM_SPECS if not s[0].startswith("wps_")]
    # Allow explicit ProgID
    inferred_kind = "word" if "word" in key or "wps" in key else ("ppt" if "ppt" in key or "wpp" in key or "powerpoint" in key else "excel")
    return [(key, inferred_kind, str(app).strip())]


@contextmanager
def _com_context():
    if os.name != "nt":
        yield False
        return
    try:
        import pythoncom
    except ImportError:
        yield False
        return
    initialized = False
    try:
        pythoncom.CoInitialize()
        initialized = True
    except Exception:
        # Already initialized (e.g. MTA) — still usable on this thread.
        pass
    try:
        yield True
    finally:
        if initialized:
            try:
                pythoncom.CoUninitialize()
            except Exception:
                pass


def _get_active_com_object(prog_id):
    import win32com.client
    return win32com.client.GetActiveObject(prog_id)


def _com_collection_and_active(app_obj, kind):
    if kind == "excel":
        return getattr(app_obj, "Workbooks", None), getattr(app_obj, "ActiveWorkbook", None)
    if kind == "word":
        return getattr(app_obj, "Documents", None), getattr(app_obj, "ActiveDocument", None)
    return getattr(app_obj, "Presentations", None), getattr(app_obj, "ActivePresentation", None)


def _describe_com_doc(doc_obj, kind, app_obj=None):
    name = ""
    full_name = ""
    saved = None
    read_only = None
    active_sheet = None
    try:
        name = str(getattr(doc_obj, "Name", "") or "")
    except Exception:
        pass
    try:
        full_name = str(getattr(doc_obj, "FullName", "") or "")
    except Exception:
        pass
    try:
        saved = bool(getattr(doc_obj, "Saved"))
    except Exception:
        pass
    try:
        read_only = bool(getattr(doc_obj, "ReadOnly"))
    except Exception:
        pass
    if kind == "excel":
        try:
            sheet_obj = getattr(doc_obj, "ActiveSheet", None) or (getattr(app_obj, "ActiveSheet", None) if app_obj is not None else None)
            if sheet_obj is not None:
                active_sheet = str(getattr(sheet_obj, "Name", "") or "") or None
        except Exception:
            pass
    return {
        "name": name,
        "path": full_name,
        "saved": saved,
        "read_only": read_only,
        **({"active_sheet": active_sheet} if active_sheet else {}),
    }


def _iter_com_collection(collection):
    if collection is None:
        return []
    items = []
    try:
        count = int(getattr(collection, "Count", 0))
        for idx in range(1, count + 1):
            try:
                items.append(collection.Item(idx))
            except Exception:
                try:
                    items.append(collection[idx - 1])
                except Exception:
                    continue
        return items
    except Exception:
        try:
            return list(collection)
        except Exception:
            return []


def _norm_win_path(p):
    if not p:
        return ""
    try:
        return os.path.normcase(str(Path(p).resolve()))
    except OSError:
        return os.path.normcase(os.path.abspath(str(p)))


def active_office_doc(app=None):
    """Detect the currently active open Office/WPS document via COM without launching new apps."""
    specs = _select_com_specs(app)
    with _com_context() as com_ok:
        if not com_ok:
            return {
                "ok": False,
                "available": False,
                "app": None,
                "path": None,
                "open_docs": [],
                "error": "当前环境不支持 Office/WPS COM 桥（缺少 pywin32/pythoncom 或非 Windows）",
            }
        running_empty = None
        for label, kind, prog_id in specs:
            try:
                app_obj = _get_active_com_object(prog_id)
            except Exception:
                continue
            collection, active_doc = _com_collection_and_active(app_obj, kind)
            docs = _iter_com_collection(collection)
            open_docs = [_describe_com_doc(d, kind) for d in docs]
            if active_doc is not None:
                info = _describe_com_doc(active_doc, kind, app_obj=app_obj)
                return {
                    "ok": True,
                    "available": True,
                    "app": label,
                    "kind": kind,
                    "prog_id": prog_id,
                    **info,
                    "open_docs": open_docs,
                }
            if open_docs:
                return {
                    "ok": True,
                    "available": True,
                    "app": label,
                    "kind": kind,
                    "prog_id": prog_id,
                    **open_docs[0],
                    "open_docs": open_docs,
                }
            running_empty = (label, prog_id)
        if running_empty:
            return {
                "ok": False,
                "available": True,
                "app": running_empty[0],
                "prog_id": running_empty[1],
                "path": None,
                "open_docs": [],
                "error": f"{running_empty[0]} 已运行但当前没有已打开的文档",
            }
        return {
            "ok": False,
            "available": True,
            "app": None,
            "path": None,
            "open_docs": [],
            "error": "未检测到正在运行的 Microsoft Office 或 WPS 实例",
        }


def save_active_office_doc(app=None, *, path=None):
    """Save the active (or path-matched) open Office/WPS document cleanly via COM."""
    specs = _select_com_specs(app)
    want_norm = _norm_win_path(path) if path else None
    with _com_context() as com_ok:
        if not com_ok:
            return {
                "ok": False,
                "available": False,
                "saved": False,
                "error": "当前环境不支持 Office/WPS COM 桥",
            }
        for label, kind, prog_id in specs:
            try:
                app_obj = _get_active_com_object(prog_id)
            except Exception:
                continue
            collection, active_doc = _com_collection_and_active(app_obj, kind)
            target_doc = None
            if want_norm:
                for d in _iter_com_collection(collection):
                    info = _describe_com_doc(d, kind)
                    if info["path"] and _norm_win_path(info["path"]) == want_norm:
                        target_doc = d
                        break
            else:
                target_doc = active_doc
            if target_doc is None:
                continue
            info = _describe_com_doc(target_doc, kind, app_obj=app_obj)
            if not info["path"] or (not Path(info["path"]).parent.exists() and not os.path.isabs(info["path"])):
                return {
                    "ok": False,
                    "available": True,
                    "app": label,
                    "prog_id": prog_id,
                    "name": info["name"],
                    "path": info["path"],
                    "saved": False,
                    "error": "当前文档尚未命名保存路径，请先在应用中保存或另存为",
                }
            try:
                target_doc.Save()
            except Exception as exc:
                return {
                    "ok": False,
                    "available": True,
                    "app": label,
                    "prog_id": prog_id,
                    "name": info["name"],
                    "path": info["path"],
                    "saved": False,
                    "error": f"保存活跃文档失败：{exc}",
                }
            return {
                "ok": True,
                "available": True,
                "app": label,
                "kind": kind,
                "prog_id": prog_id,
                **info,
                "saved": True,
            }
        return {
            "ok": False,
            "available": True,
            "saved": False,
            "error": "未找到匹配的已打开 Office/WPS 文档",
        }


def _open_com_doc(collection, kind, target_str, read_only=False):
    if kind == "ppt":
        try:
            return collection.Open(target_str, ReadOnly=-1 if read_only else 0)
        except Exception:
            return collection.Open(target_str)
    try:
        return collection.Open(target_str, ReadOnly=bool(read_only))
    except TypeError:
        return collection.Open(target_str)


def reload_office_doc(path, app=None, *, read_only=False, close_only=False):
    """Close (without overwriting disk) and re-open an already-open Office/WPS file to reflect Python edits.

    Pass `close_only=True` to release an open Office/WPS file lock before overwriting via Python,
    then call `reload_office_doc(path)` afterwards to reopen the updated file in the running app.
    """
    target = Path(path).resolve()
    if not close_only and not target.is_file():
        return {"ok": False, "available": True, "reloaded": False, "path": str(target), "error": f"目标文件不存在：{target}"}

    if app is None:
        ext = target.suffix.lower()
        if ext in (".xlsx", ".xlsm", ".xls", ".xlsb", ".csv", ".et"):
            app = "excel"
        elif ext in (".docx", ".doc", ".docm", ".rtf", ".wps"):
            app = "word"
        elif ext in (".pptx", ".ppt", ".pptm", ".dps"):
            app = "ppt"

    specs = _select_com_specs(app)
    target_norm = _norm_win_path(target)

    with _com_context() as com_ok:
        if not com_ok:
            return {
                "ok": False,
                "available": False,
                "reloaded": False,
                "path": str(target),
                "error": "当前环境不支持 Office/WPS COM 桥",
            }
        first_running = None
        for label, kind, prog_id in specs:
            try:
                app_obj = _get_active_com_object(prog_id)
            except Exception:
                continue
            if first_running is None:
                first_running = (label, kind, prog_id, app_obj)
            collection, _ = _com_collection_and_active(app_obj, kind)
            matched = None
            for d in _iter_com_collection(collection):
                info = _describe_com_doc(d, kind)
                if info["path"] and _norm_win_path(info["path"]) == target_norm:
                    matched = d
                    break
            if matched is not None:
                try:
                    if kind == "excel":
                        matched.Close(SaveChanges=False)
                    elif kind == "word":
                        matched.Close(SaveChanges=0)
                    else:
                        matched.Close()
                except Exception as exc:
                    return {
                        "ok": False,
                        "available": True,
                        "app": label,
                        "prog_id": prog_id,
                        "reloaded": False,
                        "path": str(target),
                        "error": f"关闭旧文档视图失败：{exc}",
                    }
                if close_only:
                    return {
                        "ok": True,
                        "available": True,
                        "app": label,
                        "kind": kind,
                        "prog_id": prog_id,
                        "closed": True,
                        "reloaded": False,
                        "path": str(target),
                    }
                try:
                    reopened = _open_com_doc(collection, kind, str(target), read_only=read_only)
                    info = _describe_com_doc(reopened, kind, app_obj=app_obj)
                    return {
                        "ok": True,
                        "available": True,
                        "app": label,
                        "kind": kind,
                        "prog_id": prog_id,
                        "closed": True,
                        "reloaded": True,
                        **info,
                    }
                except Exception as exc:
                    return {
                        "ok": False,
                        "available": True,
                        "app": label,
                        "prog_id": prog_id,
                        "closed": True,
                        "reloaded": False,
                        "path": str(target),
                        "error": f"重新打开文档失败：{exc}",
                    }

        if close_only:
            return {
                "ok": True,
                "available": True,
                "closed": False,
                "reloaded": False,
                "path": str(target),
                "note": "目标文件当前未在 Office/WPS 中打开",
            }
        if first_running is not None:
            label, kind, prog_id, app_obj = first_running
            collection, _ = _com_collection_and_active(app_obj, kind)
            try:
                opened = _open_com_doc(collection, kind, str(target), read_only=read_only)
                info = _describe_com_doc(opened, kind, app_obj=app_obj)
                return {
                    "ok": True,
                    "available": True,
                    "app": label,
                    "kind": kind,
                    "prog_id": prog_id,
                    "closed": False,
                    "reloaded": True,
                    **info,
                }
            except Exception as exc:
                return {
                    "ok": False,
                    "available": True,
                    "app": label,
                    "prog_id": prog_id,
                    "reloaded": False,
                    "path": str(target),
                    "error": f"打开文档失败：{exc}",
                }
        return {
            "ok": False,
            "available": True,
            "reloaded": False,
            "path": str(target),
            "error": "未检测到正在运行的对应 Office/WPS 应用",
        }


_EXCEL_ERROR_TOKENS = frozenset({"#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#N/A", "#NUM!", "#NULL!"})


def audit_workbook_formulas(path):
    """Audit an .xlsx workbook for formula counts, uncached formula cells, and Excel error values."""
    from openpyxl import load_workbook

    target = Path(path).resolve()
    if not target.is_file():
        return {"ok": False, "path": str(target), "error": f"找不到工作簿：{target}"}

    wb_formula = load_workbook(str(target), data_only=False, read_only=True)
    wb_values = load_workbook(str(target), data_only=True, read_only=True)
    formula_count = 0
    uncached_count = 0
    errors = []
    sheets_checked = list(wb_formula.sheetnames)
    try:
        for sname in sheets_checked:
            ws_f = wb_formula[sname]
            ws_v = wb_values[sname]
            for r_idx, (row_f, row_v) in enumerate(zip(ws_f.iter_rows(values_only=True), ws_v.iter_rows(values_only=True)), start=1):
                for c_idx, (vf, vv) in enumerate(zip(row_f, row_v), start=1):
                    is_formula = isinstance(vf, str) and vf.startswith("=")
                    if is_formula:
                        formula_count += 1
                        if vv is None:
                            uncached_count += 1
                    val_str = str(vv).strip() if isinstance(vv, str) else ""
                    if val_str in _EXCEL_ERROR_TOKENS:
                        if len(errors) < 50:
                            from openpyxl.utils import get_column_letter
                            coord = f"{sname}!{get_column_letter(c_idx)}{r_idx}"
                            errors.append({
                                "cell": coord,
                                "error": val_str,
                                **({"formula": vf[:120]} if is_formula else {}),
                            })
    finally:
        wb_formula.close()
        wb_values.close()

    return {
        "ok": len(errors) == 0,
        "path": str(target),
        "sheets": sheets_checked,
        "formula_count": formula_count,
        "uncached_count": uncached_count,
        "error_count": len(errors),
        "errors": errors,
    }


def recalculate_workbook(path, *, engine="auto", timeout=45):
    """Recalculate cached formula values in an .xlsx workbook via LibreOffice or Excel/WPS COM, then audit formulas."""
    import shutil
    import subprocess

    target = Path(path).resolve()
    if not target.is_file():
        return {"ok": False, "recalculated": False, "path": str(target), "error": f"找不到工作簿：{target}"}

    recalculated = False
    engine_used = None
    engine_note = ""

    # 1. Try LibreOffice headless if requested or available
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice and os.name == "nt":
        for cand in (
            r"C:\Program Files\LibreOffice\program\soffice.exe",
            r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        ):
            if os.path.isfile(cand):
                soffice = cand
                break

    if engine in ("auto", "libreoffice") and soffice:
        with tempfile.TemporaryDirectory(prefix="go-recalc-") as tmpdir:
            try:
                proc = subprocess.run(
                    [soffice, "--headless", "--convert-to", "xlsx", "--outdir", tmpdir, str(target)],
                    capture_output=True,
                    text=True,
                    timeout=max(10, int(timeout or 45)),
                )
                out_file = Path(tmpdir) / target.name
                if proc.returncode == 0 and out_file.is_file():
                    shutil.copy2(str(out_file), str(target))
                    recalculated = True
                    engine_used = "libreoffice"
            except Exception as exc:
                engine_note = f"LibreOffice 重算失败：{exc}"

    # 2. Fallback to Windows Excel / WPS COM (hidden instance) if not yet recalculated
    if not recalculated and engine in ("auto", "com") and os.name == "nt":
        with _com_context() as com_ok:
            if com_ok:
                import win32com.client
                for label, prog_id in (("excel", "Excel.Application"), ("wps", "KET.Application")):
                    app = None
                    wb = None
                    try:
                        app = win32com.client.DispatchEx(prog_id)
                        app.Visible = False
                        app.DisplayAlerts = False
                        wb = app.Workbooks.Open(str(target), UpdateLinks=0, ReadOnly=False)
                        app.CalculateFullRebuild()
                        wb.Save()
                        recalculated = True
                        engine_used = label
                        break
                    except Exception as exc:
                        engine_note = f"{label} COM 重算不可用：{exc}"
                    finally:
                        try:
                            if wb is not None:
                                wb.Close(SaveChanges=False)
                        except Exception:
                            pass
                        try:
                            if app is not None:
                                app.Quit()
                        except Exception:
                            pass

    audit = audit_workbook_formulas(target)
    return {
        **audit,
        "recalculated": recalculated,
        "engine_used": engine_used,
        **({"note": engine_note or "未检测到本机 LibreOffice 或 Excel/WPS COM，仅完成静态公式审计"} if not recalculated else {}),
    }


def render_pdf_pages_for_vision(path, pages=None, *, offset=0, max_pages=6, dpi=150, out_dir=None):
    """Render PDF pages to PNG images for multimodal vision OCR via Gemini Web Flash or vision-enabled Subagent."""
    import fitz

    target = Path(path).resolve()
    if not target.is_file():
        return {"ok": False, "path": str(target), "error": f"找不到 PDF 文件：{target}"}

    dest = Path(out_dir).resolve() if out_dir else Path(tempfile.mkdtemp(prefix="go-vision-pdf-"))
    dest.mkdir(parents=True, exist_ok=True)
    clamped_max = max(1, min(12, int(max_pages or 6)))
    clamped_dpi = max(96, min(240, int(dpi or 150)))

    rendered = []
    with fitz.open(str(target)) as doc:
        total_pages = len(doc)
        if pages:
            page_indices = [int(p) - 1 for p in pages if 1 <= int(p) <= total_pages][:clamped_max]
            next_offset = None
        else:
            start = max(0, int(offset or 0))
            end = min(total_pages, start + clamped_max)
            page_indices = list(range(start, end))
            next_offset = end if end < total_pages else None

        zoom = clamped_dpi / 72.0
        mat = fitz.Matrix(zoom, zoom)
        for idx in page_indices:
            pix = doc[idx].get_pixmap(matrix=mat, alpha=False)
            out_png = dest / f"{target.stem}_p{idx + 1}.png"
            pix.save(str(out_png))
            rendered.append({
                "page": idx + 1,
                "image_path": str(out_png),
                "width": pix.width,
                "height": pix.height,
                "bytes": out_png.stat().st_size,
            })

    page_list = ", ".join(str(x["page"]) for x in rendered)
    return {
        "ok": True,
        "mode": "vision_ocr_render",
        "path": str(target),
        "total_pages": total_pages,
        "rendered_count": len(rendered),
        "rendered_pages": rendered,
        "next_offset": next_offset,
        "suggested_subagent": {
            "tool": "office.subagent",
            "args": {
                "task": f"请使用视觉能力精确提取以下 PDF 渲染页（第 {page_list} 页）中的文字、印章与完整对齐表格，输出结构化 Markdown/JSON：{[x['image_path'] for x in rendered]}",
                "role": "extract",
                "backend": "auto",
                "requires_vision": True,
            },
        },
    }
