"""Locate a literal in document text with an address the user can revisit."""
import re
from contextlib import ExitStack, contextmanager
from itertools import islice
from posixpath import join, normpath
from time import monotonic
from urllib.parse import unquote
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from reports import checked, detect_encoding, file_version
from received_files import TEXT_INPUTS


@contextmanager
def presentation(path):
    """Yield the slide count and an indexed text reader in presentation order."""
    with ZipFile(path) as archive:
        def xml(part):
            info = archive.getinfo(part)
            checked(info.file_size <= 24 * 1024 * 1024, "演示文稿的 XML 部件过大")
            return ET.fromstring(archive.read(info))

        def relationships(part, kind):
            folder, _, name = part.rpartition("/")
            rels = join(folder, "_rels", name + ".rels")
            if rels not in archive.NameToInfo:
                return {}
            return {rel.get("Id"): normpath(join(folder, unquote(rel.attrib["Target"]))).lstrip("/")
                    for rel in xml(rels)
                    if rel.get("Type", "").endswith("/" + kind) and rel.get("TargetMode") != "External"}

        main, = relationships("", "officeDocument").values()
        targets = relationships(main, "slide")
        slides = []
        for slide in xml(main).findall("./{*}sldIdLst/{*}sldId"):
            rel_id = next((v for k, v in slide.attrib.items() if k.endswith("}id")), None)
            checked(rel_id in targets, "演示文稿的幻灯片引用不完整")
            slides.append(targets[rel_id])

        def text_at(index):
            lines = []
            slide = slides[index]
            shape_tree = xml(slide).find(".//{*}spTree")
            charts = relationships(slide, "chart")
            def paragraph_text(p):
                return "".join(node.text or "" if node.tag.endswith("}t") else "\n"
                               for node in p.iter() if node.tag.endswith(("}t", "}br")))

            def read_shapes(shape):
                if shape.tag.endswith("}p"):
                    text = paragraph_text(shape)
                    if text:
                        lines.append(text)
                elif shape.tag.endswith("}tbl"):
                    for row in shape.findall("{*}tr"):
                        cells = [" ".join(paragraph_text(p) for p in cell.iterfind(".//{*}p"))
                                 for cell in row.findall("{*}tc")]
                        lines.append(" | ".join(cells))
                elif shape.tag.endswith("}chart"):
                    rid = next((v for k, v in shape.attrib.items() if k.endswith("}id")), None)
                    if rid in charts:
                        chart = xml(charts[rid])
                        lines.extend(n.text for n in chart.iter() if n.tag.endswith(("}t", "}v")) and n.text)
                else:
                    for child in shape:
                        read_shapes(child)

            if shape_tree is not None:
                read_shapes(shape_tree)
            for part in relationships(slide, "notesSlide").values():
                for shape in xml(part).iterfind(".//{*}sp"):
                    ph = shape.find("./{*}nvSpPr/{*}nvPr/{*}ph")
                    if ph is None or ph.get("type") not in {"sldImg", "sldNum", "dt", "ftr", "hdr"}:
                        lines.extend(filter(None, (paragraph_text(p) for p in shape.iterfind(".//{*}p"))))
            return "\n".join(lines)

        yield len(slides), text_at


def word_stories(doc):
    """Secondary Word stories shared by preview, search and text export."""
    from docx.oxml import parse_xml
    from docx.oxml.ns import qn
    from docx.text.paragraph import Paragraph

    def alternate_box(node):
        # Word can store one drawing twice, in DrawingML and in a VML fallback.
        mc = "{http://schemas.openxmlformats.org/markup-compatibility/2006}"
        for branch in node.iterancestors(mc + "Choice", mc + "Fallback"):
            if any(other.find(".//" + qn("w:txbxContent")) is not None
                   for other in branch.itersiblings(mc + "Choice", preceding=True)):
                return True
        return False

    boxes = (box for box in doc.element.iter(qn("w:txbxContent")) if not alternate_box(box))
    for index, box in enumerate(boxes, 1):
        for p in box.iter(qn("w:p")):
            if next(p.iterancestors(qn("w:txbxContent"))) is box:
                text = Paragraph(p, doc).text
                if text.strip():
                    yield {"story": "textbox", "textbox": index}, text
    seen = set()
    for rel in doc.part.rels.values():
        kind = rel.reltype.rsplit("/", 1)[-1]
        if rel.is_external or kind not in {"header", "footer", "comments", "footnotes"}:
            continue
        part = rel.target_part
        if part.partname in seen:
            continue
        seen.add(part.partname)
        root = part.element if hasattr(part, "element") else parse_xml(part.blob)
        for index, p in enumerate(root.iter(qn("w:p")), 1):
            if alternate_box(p):
                continue
            ref = {"story": kind, "part": str(part.partname), "paragraph": index}
            for parent in p.iterancestors(qn("w:comment"), qn("w:footnote")):
                ref["id"] = parent.get(qn("w:id"))
            text = Paragraph(p, doc).text
            if text.strip():
                yield ref, text


def word_blocks(doc):
    paragraph = table = 0
    for block in doc.iter_inner_content():
        if hasattr(block, "rows"):
            table += 1
            for row, cells in enumerate(block.rows, 1):
                yield {"table": table, "row": row}, " | ".join(c.text for c in cells.cells)
        else:
            paragraph += 1
            yield {"paragraph": paragraph}, block.text
    yield from word_stories(doc)


def _xlsx_rows(path):
    import openpyxl
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True, keep_links=False)
    try:
        for ws in wb.worksheets:
            ws.reset_dimensions()
            title = ws.title
            for r_idx, row in enumerate(ws.iter_rows(values_only=True), 1):
                parts = [str(v) for v in row if v is not None and str(v) != ""]
                if parts:
                    yield {"sheet": title, "row": r_idx}, " | ".join(parts)
    finally:
        wb.close()


def _iter_spans(content, span_search, compiled_re=None):
    if compiled_re is not None:
        for hit in compiled_re.finditer(content):
            yield hit.span()
        return
    span = span_search(content)
    if span is not None:
        yield span


def find_passages(path, query, offset, limit, identifier=False,ocr=False, *, span_search=None, unit_limit=None, deadline=None, password=None):
    checked(isinstance(query, str) and 0 < len(query.strip()) <= 256, "查找内容需要 1–256 个字符")
    compiled_re = None
    if span_search is None:
        literal = re.escape(query.strip())
        # Chinese prose may touch an ASCII order ID. Letters, digits and common ID
        # separators belong to the ID itself, including dots between components.
        pattern = (re.compile(r"(?<![A-Za-z0-9_-])(?<![A-Za-z0-9][./])" + literal +
                              r"(?![A-Za-z0-9_-]|[./][A-Za-z0-9])")
                   if identifier else re.compile(literal, re.IGNORECASE))
        compiled_re = pattern
        def span_search(content):
            hit = pattern.search(content)
            return hit.span() if hit else None
    else:
        compiled_re = getattr(span_search, "_compiled", None)
    version = file_version(path)
    ext = path.suffix.lower()
    from document_ocr import IMAGE_TYPES,pdf_pages,image_text
    matches, scanned, empty_pages = [], 0, 0
    with ExitStack() as stack:
        if ext == ".pdf":
            from document_ocr import open_pdf
            doc = stack.enter_context(open_pdf(path, password))
            window = min(20 if ocr else 80, unit_limit or 80)
            units = (({"page":i+1,"source":source},text) for i,text,source in pdf_pages(doc,offset,window,ocr,include_markup=True))
            total_pages=len(doc)
        elif ocr and ext in IMAGE_TYPES:
            units=[({"page":1,"source":"ocr"},image_text(path))] if offset==0 else []
            window=1
        elif ext == ".pptx":
            count, text_at = stack.enter_context(presentation(path))
            units = (({"slide": i + 1}, text_at(i)) for i in range(offset, count))
            window = 80
        elif ext in (".xlsx", ".xlsm"):
            units = islice(_xlsx_rows(path), offset, None)
            window = 5_000
        elif ext == ".doc":
            from legacy_files import doc_lines
            units = (({"text_line":n},line) for n,line in enumerate(islice(doc_lines(path),offset,None),offset+1))
            window = 5000
        elif ext == ".docx":
            from docx import Document
            units = islice(word_blocks(Document(path)), offset, None)
            window = 5_000
        elif ext in TEXT_INPUTS or ext in (".csv", ".tsv"):
            stream = stack.enter_context(path.open(encoding=detect_encoding(path, version)))
            units = (({"line": n}, s) for n, s in enumerate(islice(stream, offset, None), offset + 1))
            window = 25_000
        else:
            raise ValueError("正文定位支持 PDF、PPTX、DOCX、XLSX、XLSM、CSV、DOC、TXT、MD、LOG。表格按编号查找用 office.lookup_records")
        next_offset = None
        if unit_limit:
            window = min(window, unit_limit)
        for ref, content in units:
            if len(matches) >= limit or scanned >= window or deadline and scanned and monotonic() >= deadline:
                next_offset = offset + scanned
                break
            scanned += 1
            if ext == ".pdf" and not content.strip():
                empty_pages += 1
            for start, end in _iter_spans(content, span_search, compiled_re):
                if len(matches) >= limit:
                    break
                left = max(0, start-140)
                right = min(end+180, left+600)
                matches.append({**ref, "excerpt": content[left:right].strip(),
                                **({"excerpt_truncated": True} if end > right else {})})
    checked(file_version(path) == version, "搜索期间文件发生变化，请重新查找")
    result = {"matches": matches, "scanned_units": scanned, "next_offset": next_offset}
    if ext == ".pdf":
        result.update(search_scope="PDF 文本层与本机 OCR" if ocr else "已保存的 PDF 文本层",
                      pages_without_text_in_scan=empty_pages,next_offset=offset+scanned if offset+scanned<total_pages else None)
    return result
