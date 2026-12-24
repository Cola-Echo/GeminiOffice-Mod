"""Fill a copy of an existing workbook from keyed source records."""
import csv
import datetime as dt
import math
import re
import sqlite3
from collections import Counter, defaultdict
from contextlib import ExitStack, closing
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from zipfile import ZipFile

from openpyxl import load_workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.utils import get_column_letter
from openpyxl.utils.cell import range_boundaries
from openpyxl.utils.datetime import to_excel

from reports import (MAX_CELLS, MAX_ROWS, checked, csv_format, digest, identifier,
                     make_table, input_path, sheet_at, validate_doc_name, write_excel)
from template_package import BOOK, MAIN, excel_literal, parse, save_copy, worksheet_parts


@dataclass
class Record:
    row: int
    key: str
    values: list
    problem: str = ""


def empty(value):
    return value is None or isinstance(value, str) and not value.strip()


def column_indices(header, names, label):
    result = {}
    for name in dict.fromkeys(names):
        checked(isinstance(name,str) and name.strip(), "请提供实际的表头名称")
        positions = [i for i,v in enumerate(header) if isinstance(v,str) and v.strip()==name.strip()]
        checked(len(positions)==1, f"{label} 的表头「{name}」出现 {len(positions)} 次，请核对表头行")
        result[name] = positions[0]
    return result


def header_at(spec):
    row = spec.get("header_row",1)
    checked(isinstance(row,int) and not isinstance(row,bool) and 1<=row<=1048576,"header_row 从 1 开始")
    return row


def convert(value, kind, fmt):
    checked(not empty(value), "来源值为空")
    if isinstance(value,str):
        checked(len(value)<=32767 and not ILLEGAL_CHARACTERS_RE.search(value), "来源文字超出单元格支持范围")
    if kind=="text":
        return identifier(value,fmt) if not isinstance(value,str) else value
    if kind=="number":
        checked(not isinstance(value,bool), "来源不是数值")
        try:
            number = Decimal(str(value).strip())
        except (ValueError, InvalidOperation):
            raise ValueError("来源不是数值") from None
        checked(number.is_finite() and math.isfinite(float(number)), "来源不是有限数值")
        checked(len(number.normalize().as_tuple().digits)<=15, "数值超过 Excel 的 15 位有效数字，请按文本处理编号")
        return int(number) if number==number.to_integral_value() else float(number)
    checked(kind=="source","字段类型使用 source、text 或 number")
    return value


def source_records(path, spec, fields):
    at = header_at(spec)
    key_name = spec["key"]
    names = [key_name]+[f["source"] for f in fields]
    rows = []
    with ExitStack() as stack:
        if path.suffix.lower() in {".csv",".tsv"}:
            enc, dialect = csv_format(path)
            reader = csv.reader(stack.enter_context(path.open(encoding=enc,newline="")),dialect)
            for _ in range(at-1):
                next(reader,None)
            header = next(reader,[])
            def read():
                for row in reader:
                    yield row,[],[]
        else:
            checked(path.suffix.lower() in {".xlsx",".xlsm"}, "明细支持 .xlsx、.xlsm、.csv 和 .tsv")
            cached = stack.enter_context(closing(load_workbook(path,read_only=True,data_only=True,keep_links=False)))
            raw = stack.enter_context(closing(load_workbook(path,read_only=True,data_only=False,keep_links=False)))
            sheet = sheet_at(cached,spec)
            data = sheet.iter_rows(min_row=at)
            form = raw[sheet.title].iter_rows(min_row=at)
            header = [c.value for c in next(data,())]
            next(form,None)
            def read():
                for cells,original in zip(data,form):
                    types = ["e" if value.data_type=="e" else expr.data_type for value,expr in zip(cells,original)]
                    yield [c.value for c in cells],[c.number_format for c in cells],types
        idx = column_indices(header,names,path.name)
        for row_no,(values,formats,kinds) in enumerate(read(),at+1):
            checked(row_no-at<=MAX_ROWS and (row_no-at)*max(1,len(header))<=MAX_CELLS, "明细超出单次读取范围，请分批处理")
            if all(empty(v) for v in values) and "f" not in kinds and "e" not in kinds:
                continue
            def get(name):
                col = idx[name]
                value = values[col] if col<len(values) else None
                fmt = formats[col] if col<len(formats) else None
                kind = kinds[col] if col<len(kinds) else None
                checked(kind!="e", "来源含 Excel 错误")
                checked(kind!="f" or value is not None, "来源公式没有已保存的计算值")
                return value,fmt
            record = Record(row_no,"",[])
            try:
                record.key = identifier(*get(key_name))
                checked(record.key,"来源匹配键为空")
                for f in fields:
                    v,fmt = get(f["source"])
                    try:
                        record.values.append(convert(v,f.get("type","source"),fmt))
                    except ValueError as exc:
                        raise ValueError(f["source"]+"："+str(exc)) from exc
            except ValueError as exc:
                record.problem = str(exc)
            rows.append(record)
    return rows


def template_index(ws, cached, at, key_col):
    limit = ws.max_row or 0
    checked(limit-at<=MAX_ROWS and limit*max(1,ws.max_column)<=MAX_CELLS, "模板使用区域超出单次工作范围")
    result = defaultdict(list)
    keys = cached.iter_rows(min_row=at+1,max_row=limit,min_col=key_col,max_col=key_col)
    for row_num,(cell,) in enumerate(keys,at+1):
        original = ws.cell(row_num,key_col)
        checked(cell.data_type!="e" and not (original.data_type=="f" and cell.value is None),
                f"模板 {original.coordinate} 的匹配键没有可用值，请核对或重算源模板")
        key = identifier(cell.value,original.number_format)
        if key:
            result[key].append(row_num)
    return result


def special_ranges(template,ws):
    ranges = [tuple(r.bounds) for r in ws.merged_cells.ranges]
    with ZipFile(template) as archive:
        parts = worksheet_parts(archive,parse(archive.read(BOOK)))
        sheet = parse(archive.read(parts[ws.title]))
        ranges.extend(range_boundaries(f.get("ref")) for f in sheet.iter(MAIN+"f") if f.get("ref"))
    for table in ws.tables.values():
        x1,y1,x2,y2 = range_boundaries(table.ref)
        for offset,col in enumerate(table.tableColumns):
            if col.calculatedColumnFormula is not None:
                ranges.append((x1+offset,y1+1,x1+offset,y2))
    return ranges


def same_value(actual,expected,epoch):
    if isinstance(actual,bool) or isinstance(expected,bool):
        return type(actual) is type(expected) and actual==expected
    temporal = (dt.date,dt.time,dt.timedelta)
    if isinstance(actual,temporal) or isinstance(expected,temporal):
        a = to_excel(actual,epoch) if isinstance(actual,temporal) else actual
        b = to_excel(expected,epoch) if isinstance(expected,temporal) else expected
        return isinstance(a,(int,float)) and isinstance(b,(int,float)) and abs(a-b)<1.2e-8
    return actual==expected


def plan(ws,records,index,columns,fields,blocked,replace,report_template_only,epoch):
    counts = Counter(r.key for r in records if r.key)
    changes,issues = {},[]
    unchanged = 0
    for record in records:
        matches = index.get(record.key,[])
        problem = record.problem
        if record.key and counts[record.key]>1:
            problem = "明细匹配键重复"
        elif not problem and len(matches)!=1:
            problem = "模板匹配键重复" if matches else "模板中找不到此键"
        edits = {}
        if not problem:
            row = matches[0]
            for field,value in zip(fields,record.values):
                col = columns[field["target"]]+1
                cell = ws.cell(row,col)
                special = any(x1<=col<=x2 and y1<=row<=y2 for x1,y1,x2,y2 in blocked)
                if special or cell.data_type=="f" or ws.protection.sheet and cell.protection.locked:
                    problem = f"{field['target']}（{cell.coordinate}）为公式、合并区域或受保护单元格"
                    break
                if same_value(cell.value,value,epoch):
                    continue
                if cell.value not in (None,"") and not replace:
                    problem = f"{field['target']}（{cell.coordinate}）已有不同值"
                    break
                edits[col] = value
        if problem:
            rows = "、".join(map(str,matches[:15]))+(" 等共 "+str(len(matches))+" 行" if len(matches)>15 else "")
            issues.append((record.row,record.key,rows,problem))
        elif edits:
            changes[row] = edits
        else:
            unchanged += 1
    only = sum(len(rows) for key,rows in index.items() if key not in counts)
    if report_template_only:
        issues.extend((None,key,str(row),"明细中找不到此键") for key,rows in index.items()
                      if key not in counts for row in rows)
    summary = {"source_rows":len(records),"updated_rows":len(changes),"updated_cells":sum(map(len,changes.values())),
               "already_equal_rows":unchanged,"template_only_rows":only,"review_rows":len(issues)}
    return changes,issues,summary


def verify_values(path,title,changes,epoch):
    if not changes:
        return
    seen=0
    left=min(min(row) for row in changes.values())
    right=max(max(row) for row in changes.values())
    start=min(changes)
    with closing(load_workbook(path,read_only=True,data_only=False,keep_links=False)) as book:
        for nr,cells in enumerate(book[title].iter_rows(min_row=start,max_row=max(changes),min_col=left,max_col=right),start):
            for col,expected in changes.get(nr,{}).items():
                cell=cells[col-left]
                # The read-only XLSX reader returns the lexical text of inline
                # strings; real spreadsheet applications decode its OOXML escapes.
                stored=excel_literal(expected) if isinstance(expected,str) else expected
                checked(cell.data_type not in ("f","e") and same_value(cell.value,stored,epoch),
                        f"成品回读不一致：{title}!{get_column_letter(col)}{nr}")
                seen+=1
    checked(seen==sum(map(len,changes.values())),"成品回读的单元格数量与计划不一致")


def fill_template(config, desktop, folder):
    target_spec,source_spec = config["template"],config["source"]
    template = input_path(target_spec["path"],desktop)
    source = input_path(source_spec["path"],desktop)
    checked(template.is_file() and template.suffix.lower()==".xlsx",f"找不到普通 .xlsx 模板：{template}")
    checked(source.is_file(),f"找不到本机明细：{source}")
    name = validate_doc_name(config["filename"],".xlsx")
    review = validate_doc_name(config.get("review_filename","待核对清单.xlsx"),".xlsx")
    checked(name.casefold()!=review.casefold(),"成品与待核对清单须使用不同文件名")
    fields = config["fields"]
    checked(isinstance(fields,list) and 0<len(fields)<=32,"请指定 1 至 32 个来源列与目标列的对应关系")
    col_names = [f["target"].strip() for f in fields]
    checked(len(set(col_names))==len(col_names) and target_spec["key"].strip() not in col_names,
            "回填列须唯一，不能修改匹配键列")
    for f in fields:
        checked(f.get("type","source") in ("source","number","text"),"type 使用 source、text 或 number")
    before = {p:digest(p) for p in {template,source}}
    records = source_records(source,source_spec,fields)
    at = header_at(target_spec)
    with closing(load_workbook(template,data_only=False,keep_links=False)) as book, \
         closing(load_workbook(template,read_only=True,data_only=True,keep_links=False)) as cached:
        ws=sheet_at(book,target_spec)
        headers=[c.value for c in ws[at]]
        columns=column_indices(headers,[target_spec["key"]]+[f["target"] for f in fields],template.name)
        index=template_index(ws,cached[ws.title],at,columns[target_spec["key"]]+1)
        changes,issues,summary=plan(ws,records,index,columns,fields,special_ranges(template,ws),
                                    config.get("replace_existing") is True,config.get("report_template_only") is True,book.epoch)
        result=folder/name
        summary["formula_refresh"]=save_copy(template,result,ws.title,changes,book.epoch)
        verify_values(result,ws.title,changes,book.epoch)
        outputs=[{"filename":name,"sheet":ws.title}]
    if issues:
        with closing(sqlite3.connect(":memory:")) as con:
            tables={}
            make_table(con,tables,"review",["明细行","匹配键","模板行","待核对原因"],issues)
            outputs.append(write_excel(con,tables,{"filename":review,"sheets":[{"name":"待核对","table":"review"}]},folder))
    for path,old in before.items():
        checked(digest(path)==old,"处理期间输入文件已改变，请重新核对并重试")
    for item in outputs:
        out=folder/item["filename"]
        item.update(bytes=out.stat().st_size,sha256=digest(out))
    return {"outputs":outputs,"sources":[{"path":str(p),"sha256":h} for p,h in before.items()],"template_summary":summary}
