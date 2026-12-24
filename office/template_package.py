"""Edit only selected worksheet values in a copy of an XLSX package.

Workbook objects such as drawings, validations, custom styles and print settings
stay in their original package parts. No full library export of the template.
"""
import datetime as dt
import posixpath
import re
import shutil
from copy import copy
from pathlib import PurePosixPath
from urllib.parse import unquote
from zipfile import ZipFile

from lxml import etree as xml
from openpyxl.utils import get_column_letter
from openpyxl.utils.cell import coordinate_to_tuple, range_boundaries
from openpyxl.utils.datetime import to_ISO8601, to_excel

from reports import checked

MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
PKG = "{http://schemas.openxmlformats.org/package/2006/relationships}"
SPACE = "{http://www.w3.org/XML/1998/namespace}space"
BOOK = "xl/workbook.xml"
RELS = "xl/_rels/workbook.xml.rels"


def parse(data):
    return xml.fromstring(data, parser=xml.XMLParser(resolve_entities=False, no_network=True))


def worksheet_parts(archive, book):
    relationships = parse(archive.read(RELS))
    by_id = {}
    for link in relationships.iter(PKG + "Relationship"):
        if link.get("TargetMode") == "External" or not link.get("Type", "").endswith("/worksheet"):
            continue
        path = unquote(link.get("Target"))
        part = path.lstrip("/") if path.startswith("/") else posixpath.normpath(posixpath.join("xl", path))
        checked(".." not in PurePosixPath(part).parts, "工作表关系路径无效")
        by_id[link.get("Id")] = part
    return {sheet.get("name"): by_id[sheet.get(REL + "id")]
            for sheet in book.iter(MAIN + "sheet") if sheet.get(REL + "id") in by_id}


def excel_literal(text):
    return re.sub(r"_(?=x[0-9a-fA-F]{4}_)", "_x005F_", text)


def cell_value(cell, value, epoch):
    for child in list(cell):
        if child.tag in (MAIN+"v", MAIN+"is"):
            cell.remove(child)
    checked(cell.find(MAIN+"f") is None, "目标包含公式，已停止回填")
    if isinstance(value, str):
        cell.set("t", "inlineStr")
        inline = xml.Element(MAIN+"is")
        text = xml.SubElement(inline, MAIN+"t")
        text.set(SPACE, "preserve")
        # Excel reserves _xHHHH_ escape sequences. Quote a literal occurrence.
        text.text = excel_literal(value)
        cell.insert(0, inline)
        return
    if isinstance(value, bool):
        kind, data = "b", ("1" if value else "0")
    elif isinstance(value, (dt.date, dt.time)):
        kind, data = "d", to_ISO8601(value)
    elif isinstance(value, dt.timedelta):
        kind, data = "n", str(to_excel(value, epoch))
    else:
        kind, data = "n", str(value)
    cell.set("t", kind)
    val = xml.Element(MAIN+"v")
    val.text = data
    cell.insert(0, val)


def write_cells(sheet, changes, epoch):
    data = sheet.find(MAIN+"sheetData")
    checked(data is not None, "工作表缺少单元格数据")
    located = 0
    row_num = 0
    for row in data.iterchildren(MAIN+"row"):
        row_num = int(row.get("r", row_num + 1))
        targets = changes.get(row_num)
        if not targets:
            continue
        cells = {}
        col = 0
        for cell in row.iterchildren(MAIN+"c"):
            col = coordinate_to_tuple(cell.get("r"))[1] if cell.get("r") else col + 1
            cells[col] = cell
        # Insert in reverse order so each new cell can use its next neighbour.
        for col, value in sorted(targets.items(), reverse=True):
            cell = cells.get(col)
            if cell is None:
                cell = xml.Element(MAIN+"c", r=get_column_letter(col)+str(row_num))
                greater = min((idx for idx in cells if idx > col), default=None)
                if greater is not None:
                    cells[greater].addprevious(cell)
                elif cells:
                    cells[max(cells)].addnext(cell)
                else:
                    row.insert(0, cell)
                cells[col] = cell
            cell_value(cell, value, epoch)
            located += 1
    checked(located == sum(map(len, changes.values())), "写入数量与回填计划不一致")


def clear_cached_values(sheet):
    """A cached pre-edit amount must not be exposed as a result of the edit."""
    formulas = list(sheet.iter(MAIN+"f"))
    changed = False
    extra_ranges = []
    def clear(cell):
        nonlocal changed
        for name in ("v", "is"):
            node = cell.find(MAIN+name)
            if node is not None and (node.text is not None or len(node)):
                cell.remove(node)
                changed = True
    for formula in formulas:
        clear(formula.getparent())
        if formula.get("t") in ("array","dataTable") and formula.get("ref"):
            extra_ranges.append(range_boundaries(formula.get("ref")))
    if extra_ranges:
        for cell in sheet.iter(MAIN+"c"):
            if not cell.get("r"):
                continue
            row,col = coordinate_to_tuple(cell.get("r"))
            if any(x1 <= col <= x2 and y1 <= row <= y2 for x1,y1,x2,y2 in extra_ranges):
                clear(cell)
    return bool(formulas), changed


def request_recalculation(book):
    calc = book.find(MAIN+"calcPr")
    if calc is None:
        calc = xml.Element(MAIN+"calcPr")
        following = {"oleSize", "customWorkbookViews", "pivotCaches", "smartTagPr",
                     "smartTagTypes", "webPublishing", "fileRecoveryPr", "webPublishObjects", "extLst"}
        index = next((i for i, e in enumerate(book) if isinstance(e.tag,str) and xml.QName(e).localname in following), len(book))
        book.insert(index, calc)
    calc.set("fullCalcOnLoad", "1")
    calc.set("forceFullCalc", "1")
    return "手动计算模式，打开后需执行重算" if calc.get("calcMode")=="manual" else "打开工作簿时自动重算"


def save_copy(original, destination, sheet_name, changes, epoch):
    if not changes:
        shutil.copyfile(original, destination)
        return "输入值未变化"
    dump = lambda root: xml.tostring(root, encoding="UTF-8", xml_declaration=True)
    with ZipFile(original) as src, ZipFile(destination, "x") as dst:
        names = src.namelist()
        checked(len(names)==len(set(names)), "工作簿含重复的文件部件")
        checked(not any(n.lower().startswith("_xmlsignatures/") or n.lower().endswith("/vbaproject.bin") for n in names),
                "此模板含数字签名或宏，需使用普通未签名 .xlsx 副本")
        book = parse(src.read(BOOK))
        parts = worksheet_parts(src, book)
        checked(sheet_name in parts, "无法定位模板工作表部件")
        sheet_paths = set(parts.values())
        recalc = False
        dst.comment = src.comment
        for info in src.infolist():
            name = info.filename
            if name == BOOK:
                continue
            if name in sheet_paths:
                raw = src.read(info)
                sheet = parse(raw)
                target = name == parts[sheet_name]
                if target:
                    write_cells(sheet, changes, epoch)
                has_formulas, dirty_cache = clear_cached_values(sheet)
                recalc |= has_formulas
                dst.writestr(copy(info), dump(sheet) if target or dirty_cache else raw)
            else:
                with src.open(info) as inp, dst.open(copy(info), "w") as out:
                    shutil.copyfileobj(inp, out)
        label = request_recalculation(book) if recalc else "无公式需要重算"
        dst.writestr(copy(src.getinfo(BOOK)), dump(book) if recalc else src.read(BOOK))
        return label
