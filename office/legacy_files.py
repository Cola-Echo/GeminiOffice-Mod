"""Read legacy Office documents without starting Word, Excel or WPS."""
from contextlib import contextmanager
from pathlib import Path
import re
import sys


@contextmanager
def xls_rows(path, sheet, start_row):
    wheel = str(Path(__file__).with_name("vendor") / "xlrd-2.0.2-py2.py3-none-any.whl")
    if wheel not in sys.path:
        sys.path.insert(0, wheel)
    import xlrd
    try:
        book = xlrd.open_workbook(str(path), on_demand=True, formatting_info=True)
    except NotImplementedError:
        book = xlrd.open_workbook(str(path), on_demand=True, formatting_info=False)
    try:
        names = book.sheet_names()
        title = sheet or names[0]
        if title not in names:
            raise ValueError("找不到工作表，可用工作表为 " + "、".join(names))
        data = book.sheet_by_name(title)
        def rows():
            for r in range(start_row-1, data.nrows):
                values = []
                for cell in data.row(r):
                    value = cell.value
                    if cell.ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
                        value = None
                    elif cell.ctype == xlrd.XL_CELL_ERROR:
                        value = xlrd.error_text_from_code.get(value, f"#ERR({value})")
                    elif cell.ctype == xlrd.XL_CELL_DATE:
                        value = xlrd.xldate_as_datetime(value, book.datemode)
                    elif cell.ctype == xlrd.XL_CELL_BOOLEAN:
                        value = bool(value)
                    elif cell.ctype == xlrd.XL_CELL_NUMBER and value.is_integer():
                        value = int(value)
                        if book.formatting_info and cell.xf_index < len(book.xf_list):
                            fmt = book.format_map.get(book.xf_list[cell.xf_index].format_key)
                            if fmt and re.fullmatch(r"0{2,}", fmt.format_str):
                                value = str(value).zfill(len(fmt.format_str))
                    values.append(value)
                yield values
        yield names,rows()
    finally:
        book.release_resources()


def doc_lines(path):
    import pythoncom
    from win32com.ifilter import ifilter, ifiltercon as c
    co_init = False
    try:
        pythoncom.CoInitialize()
        co_init = True
    except pythoncom.com_error as exc:
        # RPC_E_CHANGED_MODE (-2147417850): COM already initialized on this thread in another apartment.
        if exc.hresult != -2147417850:
            raise
    reader = None
    try:
        # PID_STG_CONTENTS is the document body. Metadata and linked objects are omitted.
        reader = ifilter.LoadIFilter(str(path))
        reader.Init(0)
        pieces = []
        length = 0
        while True:
            try:
                chunk = reader.GetChunk()
            except pythoncom.com_error as error:
                if error.hresult == c.FILTER_E_END_OF_CHUNKS:
                    break
                raise
            if not chunk[2] & c.CHUNK_TEXT or str(chunk[4][0]).upper() != "{B725F130-47EF-101A-A5F1-02608C9EEBAC}" or chunk[4][1] != 19:
                continue
            while True:
                try:
                    text = reader.GetText()
                except pythoncom.com_error as error:
                    if error.hresult in (c.FILTER_E_NO_MORE_TEXT, c.FILTER_E_NO_TEXT):
                        break
                    raise
                if not text:
                    break
                length += len(text)
                if length > 8000000:
                    raise ValueError("旧 Word 文本超过本次读取容量，可另存为 DOCX 后分段读取")
                pieces.append(text)
        if not pieces:
            raise ValueError("这份旧 Word 没有可读文本，可能是扫描件、加密文件或缺少 Windows 文档筛选器")
        lines = [line.strip() for line in "".join(pieces).splitlines() if line.strip()]
    finally:
        reader = None
        if co_init:
            pythoncom.CoUninitialize()
    yield from lines
