"""Bounded directory search over saved PDF text and DOCX body paragraphs/table rows."""
import base64
import hashlib
import json
import os
import re
import stat
import subprocess
import time
import zlib
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

try:
    import re._parser as _re_parser
except ImportError:  # pragma: no cover
    import sre_parse as _re_parser

from document_search import find_passages
from project_search import OMIT_DIRS, decode_text, find_rg
from reports import checked, file_version

FORMATS = {"pdf", "docx", "xlsx", "xlsm", "pptx"}
DOC_QUERY_FORMATS = FORMATS | {"csv"}
MAX_DOCUMENT = 16 * 1024 * 1024
MAX_XML_PACKAGE = 64 * 1024 * 1024
FILES_PER_PAGE = 8
UNITS_PER_FILE = 80
PLAIN_UNITS_PER_FILE = 25_000
XLSX_UNITS_PER_FILE = 50_000
UNIT_LIMITS = {
    ".pdf": 80,
    ".pptx": 80,
    ".docx": 5_000,
    ".xlsx": XLSX_UNITS_PER_FILE,
    ".xlsm": XLSX_UNITS_PER_FILE,
    ".csv": 25_000,
    ".tsv": 25_000,
}
AUTO_CURSOR = "doc-folder-v1:"
_REDOS_RISK_RE = re.compile(r"\([^)]*[+*][^)]*\)[+*{]|\\[1-9]|\(\?P=|\(\?[=!<]")
_MAX_REGEX_LEN = 512
_MAX_REGEX_REPEAT = 500
_MAX_REGEX_AST_NODES = 512
_RUST_UNICODE_PROP_RE = re.compile(r"\\[pP]\{[A-Za-z0-9_= -]+\}")


def small_document_folder(directory):
    """Prove the entire immediate folder contains at most one page of ordinary documents."""
    from file_ops import safe_node
    stamps = {}
    ignored = stat.FILE_ATTRIBUTE_HIDDEN | stat.FILE_ATTRIBUTE_SYSTEM
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                path = Path(entry.path)
                if (len(stamps) >= FILES_PER_PAGE or entry.name.startswith(".")
                        or path.suffix[1:].casefold() not in FORMATS):
                    return None
                info = safe_node(path, directory)
                if not stat.S_ISREG(info.st_mode) or getattr(info, "st_file_attributes", 0) & ignored:
                    return None
                stamps[entry.name] = (info.st_ino, info.st_size, info.st_mtime_ns)
    except (ValueError, OSError):
        return None
    return stamps or None


def document_types(args):
    scope = args.get("content_scope")
    checked(scope in (None, "text", "documents"), "content_scope 请选择 text 或 documents")
    if scope == "text":
        return set()
    raw = args.get("extensions") or []
    checked(isinstance(raw, list) and all(isinstance(e, str) for e in raw), "extensions 需要扩展名数组")
    chosen = {e.lstrip(".").casefold() for e in raw}
    if scope == "documents":
        checked(not chosen - DOC_QUERY_FORMATS, "文档正文检索支持 PDF、DOCX、XLSX、XLSM、PPTX 和 CSV")
        return chosen or FORMATS
    if chosen:
        return chosen if chosen <= FORMATS else set()
    glob = args.get("glob", "")
    if not glob or glob.startswith("!"):
        return set()
    suffix = re.search(r"\.([a-z0-9]+|\{[a-z0-9,]+\})$", glob.casefold())
    if suffix:
        chosen = set(suffix.group(1).strip("{}").split(","))
        if chosen <= FORMATS:
            return chosen
    return set()


def _is_wildcard_atom(subpattern):
    """Return True if a repeat's body is a broad wildcard (., [^x], etc.)."""
    if len(subpattern) != 1:
        return False
    op, av = subpattern[0]
    if op in (_re_parser.ANY, _re_parser.NOT_LITERAL):
        return True
    if op == _re_parser.IN and av and av[0][0] == _re_parser.NEGATE:
        return True
    return False


def _atom_charset_kind(subpattern):
    """Classify a single-item repeat body to detect adjacent overlapping unbounded repeats."""
    if len(subpattern) != 1:
        return ("complex", None)
    op, av = subpattern[0]
    if op in (_re_parser.ANY, _re_parser.NOT_LITERAL):
        return ("any", None)
    if op == _re_parser.LITERAL:
        return ("lit", chr(av).casefold())
    if op == _re_parser.IN:
        if av and av[0][0] == _re_parser.NEGATE:
            return ("any", None)
        if len(av) == 1 and av[0][0] == _re_parser.CATEGORY:
            return ("cat", av[0][1])
        return ("in", None)
    return ("complex", None)


def _repeats_can_overlap(left, right):
    lk, lv = left
    rk, rv = right
    if "any" in (lk, rk) or "complex" in (lk, rk) or "in" in (lk, rk):
        return True
    if lk == "lit" and rk == "lit":
        return lv == rv
    if lk == "cat" and rk == "cat":
        if lv == rv:
            return True
        # \s is disjoint from \d and \w; \d overlaps \w.
        disjoint = {
            (_re_parser.CATEGORY_SPACE, _re_parser.CATEGORY_DIGIT),
            (_re_parser.CATEGORY_DIGIT, _re_parser.CATEGORY_SPACE),
            (_re_parser.CATEGORY_SPACE, _re_parser.CATEGORY_WORD),
            (_re_parser.CATEGORY_WORD, _re_parser.CATEGORY_SPACE),
        }
        return (lv, rv) not in disjoint
    if (lk, rk) == ("lit", "cat") or (lk, rk) == ("cat", "lit"):
        ch = lv if lk == "lit" else rv
        cat = rv if lk == "lit" else lv
        if cat == _re_parser.CATEGORY_SPACE:
            return ch.isspace()
        if cat == _re_parser.CATEGORY_DIGIT:
            return ch.isdigit()
        if cat == _re_parser.CATEGORY_WORD:
            return ch.isalnum() or ch == "_"
        return True
    return True


def _branch_prefixes_disjoint(branches):
    """Allow quantified alternation only when every branch is non-empty and begins with a distinct literal."""
    seen = set()
    for branch in branches:
        if not branch:
            return False
        first_op, first_av = branch[0]
        if first_op != _re_parser.LITERAL:
            return False
        ch = chr(first_av).casefold()
        if ch in seen:
            return False
        seen.add(ch)
    return True


def validate_regex_safety(pattern):
    """Validate regex against catastrophic backtracking (ReDoS).

    Raises ValueError on catastrophic patterns (nested quantifiers, overlapping quantified alternations,
    excessive unbounded wildcards, huge bounds, or syntax errors).
    Returns True if safe for in-process Python `re`, or False if it requires linear-time `rg` (e.g. Rust `\\p{...}`).
    """
    checked(isinstance(pattern, str) and len(pattern) <= _MAX_REGEX_LEN, f"文档正则过长（上限 {_MAX_REGEX_LEN} 字符）")
    try:
        parsed = _re_parser.parse(pattern, re.IGNORECASE | re.MULTILINE)
    except re.error as exc:
        if _RUST_UNICODE_PROP_RE.search(pattern) and find_rg():
            return False
        raise ValueError("文档正则无效或不受支持：" + str(exc)) from exc

    repeat_ops = tuple(
        op for op in (
            getattr(_re_parser, "MAX_REPEAT", None),
            getattr(_re_parser, "MIN_REPEAT", None),
            getattr(_re_parser, "POSSESSIVE_REPEAT", None),
        )
        if op is not None
    )
    maxrepeat = _re_parser.MAXREPEAT
    state = {"nodes": 0, "wildcards": 0, "needs_rg": False}

    def walk(seq, in_repeat):
        prev_unbounded = None
        for op, av in seq:
            state["nodes"] += 1
            checked(state["nodes"] <= _MAX_REGEX_AST_NODES, "文档正则过于复杂，请简化表达式或使用字面搜索")
            if op in (_re_parser.GROUPREF, _re_parser.GROUPREF_EXISTS, _re_parser.ASSERT, _re_parser.ASSERT_NOT):
                state["needs_rg"] = True
                prev_unbounded = None
                if op in (_re_parser.ASSERT, _re_parser.ASSERT_NOT):
                    walk(av[1], in_repeat)
                elif op == _re_parser.GROUPREF_EXISTS:
                    walk(av[1], in_repeat)
                    if av[2]:
                        walk(av[2], in_repeat)
                continue
            if op == _re_parser.SUBPATTERN:
                walk(av[3], in_repeat)
                prev_unbounded = None
                continue
            if op == _re_parser.BRANCH:
                if in_repeat and not _branch_prefixes_disjoint(av[1]):
                    raise ValueError("文档正则包含高复杂度重复分支，存在 ReDoS 风险，请简化表达式或使用字面搜索")
                for branch in av[1]:
                    walk(branch, in_repeat)
                prev_unbounded = None
                continue
            if op in repeat_ops:
                lo, hi, sub = av
                is_unbounded = (hi == maxrepeat)
                is_variable = (hi > 1 or lo != hi)
                checked(lo <= _MAX_REGEX_REPEAT and (is_unbounded or hi <= _MAX_REGEX_REPEAT),
                        f"文档正则量词重复上限过大（超过 {_MAX_REGEX_REPEAT}），请缩小范围")
                if in_repeat and is_variable:
                    raise ValueError("文档正则包含嵌套量词，存在 ReDoS 风险，请简化表达式或使用字面搜索")
                if is_unbounded and _is_wildcard_atom(sub):
                    state["wildcards"] += 1
                    checked(state["wildcards"] < 3, "文档正则包含过多无界通配，存在 ReDoS 风险，请简化表达式或使用字面搜索")
                if is_unbounded:
                    cur_kind = _atom_charset_kind(sub)
                    if prev_unbounded is not None and _repeats_can_overlap(prev_unbounded, cur_kind):
                        raise ValueError("文档正则包含相邻重叠无界重复，存在 ReDoS 风险，请简化表达式或使用字面搜索")
                    prev_unbounded = cur_kind
                else:
                    prev_unbounded = None
                walk(sub, in_repeat or hi > 1)
                continue
            prev_unbounded = None

    walk(parsed, False)
    return not state["needs_rg"]


def _safe_python_regex(pattern):
    """Compile validated non-backtracking regexes in-process (zero subprocess spawns)."""
    if not validate_regex_safety(pattern):
        return None
    if len(pattern) > 256 or _REDOS_RISK_RE.search(pattern):
        return None
    try:
        return re.compile(pattern, re.IGNORECASE | re.MULTILINE)
    except re.error as exc:
        raise ValueError("文档正则无效或不受支持：" + str(exc)) from exc


def document_matcher(pattern, regex):
    if not regex or not re.search(r"[.\\^$*+?{}\[\]|()]", pattern):
        literal = re.compile(re.escape(pattern), re.IGNORECASE)
        def match(text):
            hit = literal.search(text)
            return hit.span() if hit else None
        match._compiled = literal
        return match

    compiled = _safe_python_regex(pattern)
    if compiled is not None:
        def match(text):
            checked(len(text.encode("utf-8")) <= 1024 * 1024, "单页或段落过长，无法在预算内进行正则匹配")
            hit = compiled.search(text)
            return hit.span() if hit else None
        match._compiled = compiled
        return match

    # Only non-Python (e.g. Rust Unicode properties) or backreference/lookaround regexes fall back to linear-time rg.exe.
    exe = find_rg()
    checked(exe, "复杂文档正则搜索需要本机 rg，也可传 regex=false 按字面搜索")
    command = [str(exe), "--no-config", "--json", "--multiline", "--ignore-case", "--max-count", "1", "-e", pattern, "-"]
    batch_command = [str(exe), "--no-config", "--json", "--ignore-case", "-e", pattern, "-"]

    def match(text):
        data = text.encode("utf-8")
        checked(len(data) <= 1024 * 1024, "单页或段落过长，无法在预算内进行正则匹配")
        result = subprocess.run(command, input=data, capture_output=True, timeout=2,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        checked(result.returncode in (0, 1), "文档正则无效或不受支持：" + result.stderr.decode("utf-8", "replace")[:220])
        for line in result.stdout.splitlines():
            record = json.loads(line)
            if record["type"] == "match" and record["data"]["submatches"]:
                row = record["data"]
                hit = row["submatches"][0]
                base = row["absolute_offset"]
                return (len(data[:base + hit["start"]].decode()), len(data[:base + hit["end"]].decode()))
        return None

    def match_many(lines):
        """Batch single-line units into one rg.exe invocation to avoid per-line process spawn storms."""
        if not lines:
            return {}
        sanitized = [ln.replace("\r", " ").replace("\n", " ") for ln in lines]
        payload = ("\n".join(sanitized) + "\n").encode("utf-8")
        if len(payload) > 4 * 1024 * 1024:
            out = {}
            mid = len(lines) // 2
            if mid == 0:
                sp = match(lines[0])
                return {0: sp} if sp is not None else {}
            out.update(match_many(lines[:mid]))
            for k, v in match_many(lines[mid:]).items():
                out[k + mid] = v
            return out
        result = subprocess.run(batch_command, input=payload, capture_output=True, timeout=4,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        checked(result.returncode in (0, 1), "文档正则无效或不受支持：" + result.stderr.decode("utf-8", "replace")[:220])
        hits = {}
        for raw_line in result.stdout.splitlines():
            record = json.loads(raw_line)
            if record.get("type") == "match" and record["data"].get("submatches"):
                row = record["data"]
                idx = row["line_number"] - 1
                if 0 <= idx < len(sanitized) and idx not in hits:
                    line_bytes = sanitized[idx].encode("utf-8")
                    sub = row["submatches"][0]
                    start_c = len(line_bytes[:sub["start"]].decode("utf-8", "replace"))
                    end_c = len(line_bytes[:sub["end"]].decode("utf-8", "replace"))
                    hits[idx] = (start_c, end_c)
        return hits

    match("")  # Validate the expression even when the selected folder is empty.
    match._match_many = match_many
    return match


def resume(token, scope):
    if token is None:
        return None, 0, None, 0
    checked(isinstance(token, str) and 1 <= len(token) <= 16384, "文档续查位置无效")
    try:
        bound, scan, unit, stamp, skipped = json.loads(base64.b64decode(token, altchars=b"-_", validate=True))
    except (ValueError, TypeError):
        raise ValueError("文档续查位置无效") from None
    checked(bound == scope and (scan is None or isinstance(scan, str) and len(scan) <= 8192)
            and type(unit) is int and 0 <= unit <= 16_777_216 and (stamp is None or isinstance(stamp, str))
            and type(skipped) is int and skipped >= 0, "文档续查查询或位置已变化")
    return scan, unit, stamp, skipped


def plain_passages(path, offset, limit, matcher, deadline):
    maximum = 2 * 1024 * 1024
    with path.open("rb") as stream:
        raw = stream.read(maximum + 1)
    checked(len(raw) <= maximum, "普通文本文件超过 2 MiB 检索上限")
    try:
        lines = decode_text(raw).splitlines()
    except (UnicodeDecodeError, ValueError):
        return {"matches": [], "next_offset": None}  # No supported plain-text encoding.
    hits = []
    end = min(len(lines), offset + PLAIN_UNITS_PER_FILE)
    batch_fn = getattr(matcher, "_match_many", None)
    if batch_fn is not None:
        chunk_lines = lines[offset:end]
        matched = batch_fn(chunk_lines)
        for rel_idx in sorted(matched):
            if len(hits) == limit:
                end = offset + rel_idx
                break
            span = matched[rel_idx]
            line_text = chunk_lines[rel_idx]
            left = max(0, span[0] - 140)
            hits.append({"line": offset + rel_idx + 1, "source": "plain_text", "text": line_text[left:left + 600]})
        return {"matches": hits, "next_offset": end if end < len(lines) else None}
    for i in range(offset, end):
        if len(hits) == limit or (i > offset and time.monotonic() >= deadline):
            end = i
            break
        span = matcher(lines[i])
        if span is not None:
            left = max(0, span[0] - 140)
            hits.append({"line": i + 1, "source": "plain_text", "text": lines[i][left:left + 600]})
    return {"matches": hits, "next_offset": end if end < len(lines) else None}


def _xlsx_passages(path, offset, limit, matcher, deadline):
    """Single-pass streaming XLSX grep so large workbooks are opened and parsed once instead of O(N^2)."""
    import openpyxl
    version = file_version(path)
    compiled_re = getattr(matcher, "_compiled", None)
    batch_fn = getattr(matcher, "_match_many", None) if compiled_re is None else None
    matches = []
    unit_idx = 0
    scanned = 0
    next_offset = None
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True, keep_links=False)
    try:
        def _flush_batch(pending):
            nonlocal next_offset
            if not pending:
                return False
            matched = batch_fn([text for _, _, _, text in pending])
            for pos, (u_idx, title, r_idx, content) in enumerate(pending):
                if pos not in matched:
                    continue
                if len(matches) >= limit:
                    next_offset = u_idx
                    return True
                start, end = matched[pos]
                left = max(0, start - 140)
                right = min(end + 180, left + 600)
                matches.append({
                    "sheet": title,
                    "row": r_idx,
                    "excerpt": content[left:right].strip(),
                    **({"excerpt_truncated": True} if end > right else {}),
                })
            return False

        pending = []
        stop = False
        for ws in wb.worksheets:
            if stop:
                break
            ws.reset_dimensions()
            title = ws.title
            for r_idx, row in enumerate(ws.iter_rows(values_only=True), 1):
                parts = [str(v) for v in row if v is not None and str(v) != ""]
                if not parts:
                    continue
                if unit_idx < offset:
                    unit_idx += 1
                    continue
                if len(matches) >= limit or scanned >= XLSX_UNITS_PER_FILE or (scanned and time.monotonic() >= deadline):
                    next_offset = offset + scanned
                    stop = True
                    break
                content = " | ".join(parts)
                if batch_fn is not None:
                    pending.append((unit_idx, title, r_idx, content))
                    scanned += 1
                    unit_idx += 1
                    if len(pending) >= 512:
                        if _flush_batch(pending):
                            stop = True
                            break
                        pending.clear()
                    continue
                scanned += 1
                unit_idx += 1
                if compiled_re is not None:
                    for hit in compiled_re.finditer(content):
                        if len(matches) >= limit:
                            break
                        start, end = hit.span()
                        left = max(0, start - 140)
                        right = min(end + 180, left + 600)
                        matches.append({
                            "sheet": title,
                            "row": r_idx,
                            "excerpt": content[left:right].strip(),
                            **({"excerpt_truncated": True} if end > right else {}),
                        })
                else:
                    span = matcher(content)
                    if span is not None and len(matches) < limit:
                        start, end = span
                        left = max(0, start - 140)
                        right = min(end + 180, left + 600)
                        matches.append({
                            "sheet": title,
                            "row": r_idx,
                            "excerpt": content[left:right].strip(),
                            **({"excerpt_truncated": True} if end > right else {}),
                        })
        if not stop and pending:
            _flush_batch(pending)
    finally:
        wb.close()
    checked(file_version(path) == version, "搜索期间文件发生变化，请重新查找")
    return {"matches": matches, "scanned_units": scanned, "next_offset": next_offset}


def grep_documents(args, directory, formats, glob_match, max_matches, *, folder_snapshot=None, lane=None):
    from file_ops import candidate_page, safe_node
    depth = 1 if folder_snapshot else args.get("depth", 32)
    checked(type(depth) is int and 1 <= depth <= 32, "检索深度需在 1 到 32 之间")
    pattern = args["pattern"]
    checked(pattern.strip(), "文档正文检索词不能只包含空白")
    regex = args.get("regex", True)
    opts = [str(directory), depth, sorted(formats), args.get("glob"), pattern, regex]
    if lane:
        opts.append(lane)
    if folder_snapshot:
        opts.append(sorted(folder_snapshot.items()))
    scope = hashlib.sha256(json.dumps(opts, ensure_ascii=False).encode()).hexdigest()
    start, unit, current_stamp, skipped = resume(args.get("cursor"), scope)
    matcher = document_matcher(pattern, regex)
    def selected(path):
        if folder_snapshot and path.name not in folder_snapshot:
            return False
        ext = path.suffix.lstrip(".").casefold()
        if lane:
            if path.name.startswith(".") or (ext in FORMATS) != (lane == "documents") or formats and ext not in formats:
                return False
        elif ext not in formats:
            return False
        return not glob_match or glob_match(path.relative_to(directory))
    def make_row(path, info, folder):
        if stat.S_ISREG(info.st_mode):
            return {"path": str(path)}
    omitted = OMIT_DIRS | {"dist", "build", ".next"}
    share = 2 if lane else 1
    listing = candidate_page(directory, depth, max(1, FILES_PER_PAGE // share), start, scope, selected, make_row,
                             checkpoints=True, budget_share=share,
                             visit_folder=lambda p: p.name.casefold() not in omitted and (not lane or not p.name.startswith(".")))
    checked(not current_stamp or listing["items"], "正在续查的文档已变化，请从头搜索")
    records, problems, empty_pages = [], [], 0
    deadline = time.monotonic() + 4.0 / share
    continuation = None
    for index, entry in enumerate(listing["items"]):
        path = Path(entry["path"])
        rel = path.relative_to(directory).as_posix()
        try:
            meta = safe_node(path, directory)
        except (OSError, ValueError) as error:
            if current_stamp:
                raise ValueError("正在续查的文档已变化，请从头搜索") from error
            problems.append({"relative_path": rel, "error": str(error)[:240]})
            skipped += 1
            start = entry["_resume_after"]
            continue
        stamp = hashlib.sha256(repr((rel, meta.st_size, meta.st_mtime_ns, meta.st_ino)).encode()).hexdigest()
        checked(not current_stamp or stamp == current_stamp, "正在续查的文档已变化，请从头搜索")
        try:
            checked(meta.st_size <= MAX_DOCUMENT, "文件超过 16 MiB 正文检索上限")
            if path.suffix.lower() in (".docx", ".xlsx", ".xlsm", ".pptx"):
                with ZipFile(path) as package:
                    entries = package.infolist()
                    checked(len(entries) <= 8192 and sum(e.file_size for e in entries) <= MAX_XML_PACKAGE,
                            "Office 压缩包部件超出检索上限")
            if lane == "text":
                result = plain_passages(path, unit, max_matches-len(records), matcher, deadline)
                final = safe_node(path, directory)
                checked((meta.st_ino, meta.st_size, meta.st_mtime_ns) == (final.st_ino, final.st_size, final.st_mtime_ns),
                        "普通文件读取期间发生变化，请重新搜索")
            elif path.suffix.lower() in (".xlsx", ".xlsm"):
                result = _xlsx_passages(path, unit, max_matches - len(records), matcher, deadline)
            else:
                unit_cap = UNIT_LIMITS.get(path.suffix.lower(), UNITS_PER_FILE)
                result = find_passages(path, pattern, unit, max_matches-len(records), span_search=matcher,
                                       unit_limit=unit_cap, deadline=deadline)
            empty_pages += result.get("pages_without_text_in_scan", 0)
            records.extend({"path": str(path), "relative_path": rel, **hit} for hit in result["matches"])
            if result["next_offset"] is not None:
                continuation = [start, result["next_offset"], stamp]
                break
        except (OSError, ValueError, RuntimeError, KeyError, SyntaxError, BadZipFile,
                zlib.error, ET.ParseError, subprocess.TimeoutExpired) as error:
            problems.append({"relative_path": rel, "error": str(error)[:240]})
            skipped += 1
        except Exception as error:
            # Guard format-specific corrupt-file exceptions (e.g. openpyxl InvalidFileException, docx PackageNotFoundError)
            # so a single corrupt document never aborts directory grep.
            if type(error).__name__ in ("InvalidFileException", "PackageNotFoundError", "FileDataError", "EmptyFileError"):
                problems.append({"relative_path": rel, "error": str(error)[:240]})
                skipped += 1
            else:
                raise
        start, unit, current_stamp = entry["_resume_after"], 0, None
        if index + 1 < len(listing["items"]) and (len(records) >= max_matches or time.monotonic() >= deadline):
            continuation = [start, 0, None]
            break
    else:
        if listing["next_cursor"]:
            continuation = [listing["next_cursor"], 0, None]
    token = None
    if continuation is not None:
        token = base64.urlsafe_b64encode(json.dumps([scope, *continuation, skipped]).encode()).decode()
    receipt = {"ok": True, "engine": "document_text", "directory": str(directory), "pattern": pattern,
            "search_scope": "PDF 已保存文本层，DOCX 正文段落和表格行", "matches": records, "total": len(records),
            "pages_without_text": empty_pages, "unreadable_entries": listing["unreadable"], "skipped_files": skipped,
            "file_errors": problems, "complete": token is None and not skipped and not listing["unreadable"],
            "truncated": token is not None, "next_cursor": token}
    if empty_pages:
        receipt["coverage_note"] = (f"本批有 {empty_pages} 个 PDF 页面没有可检索文本层。"
                                    "complete 仅指已保存正文的检索，核对这些页面的图像内容需另用 OCR。")
    if folder_snapshot:
        checked(small_document_folder(directory) == folder_snapshot, "目录或文件已变化，请从头搜索")
        receipt.update(scope_reason="普通文本完整检索为零，目录中只有普通 PDF/DOCX，已查这些文件的已保存正文",
                       folder_documents=len(folder_snapshot), next_cursor=AUTO_CURSOR + token if token else None)
    return receipt


def mixed_folder_version(directory):
    # Small flat folders can bind every input version. Larger trees retain the ordinary
    # per-directory checkpoints and the current file's identity at a continuation.
    version = [directory.stat().st_mtime_ns]
    small = []
    with os.scandir(directory) as entries:
        for entry in entries:
            if len(small) == FILES_PER_PAGE:
                return version
            meta = entry.stat(follow_symlinks=False)
            small.append([entry.name, meta.st_ino, meta.st_size, meta.st_mtime_ns])
    return version + [sorted(small)]


def grep_mixed(args, directory, glob_match, max_matches):
    checked(not ({"keyword", "sort_by", "scan_mode", "offset", "modified_after"} & args.keys()),
            "混合正文搜索支持 glob、extensions、depth 和 next_cursor，不支持此筛选或排序")
    raw = args.get("extensions", [])
    checked(isinstance(raw, list) and all(isinstance(x, str) for x in raw), "extensions 需要扩展名数组")
    formats = {x.lstrip(".").casefold() for x in raw}
    version = mixed_folder_version(directory)
    query = [str(directory), version, sorted(formats), args.get("depth", 32), args.get("glob"),
             args["pattern"], args.get("regex", True)]
    scope = hashlib.sha256(json.dumps(query, ensure_ascii=False).encode()).hexdigest()
    turn, states = 0, [[None, True], [None, True]]  # None starts a lane; False marks an exhausted lane.
    token = args.get("cursor")
    if token is not None:
        checked(isinstance(token, str) and token.startswith("mix1.") and len(token) <= 16384, "混合正文续查位置无效")
        try:
            zipped = base64.b64decode(token[5:], altchars=b"-_", validate=True)
            unpack = zlib.decompressobj()
            payload = unpack.decompress(zipped, 40000)
            checked(unpack.eof and not unpack.unused_data, "混合正文续查位置无效")
            bound, turn, states = json.loads(payload)
        except (ValueError, TypeError, zlib.error):
            raise ValueError("混合正文续查位置无效") from None
        checked(bound == scope and type(turn) is int and turn in (0, 1) and isinstance(states, list)
                and len(states) == 2 and all(isinstance(s, list) and len(s) == 2 and type(s[1]) is bool
                and (s[0] is None or s[0] is False or isinstance(s[0], str) and len(s[0]) <= 16384) for s in states),
                "混合正文查询、目录或来源已变化，请从头搜索")
    matches, errors, coverage = [], [], {}
    empty_pages = 0
    lanes = ["documents", "text"]
    for index in (turn, 1 - turn):
        lane = lanes[index]
        left = max_matches - len(matches)
        more, clean = states[index]
        seen = 0
        if more is not False and left:
            if index == turn and states[1-index][0] is not False:
                left = max(1, (left + 1) // 2)
            page = grep_documents({**args, "cursor": more}, directory, formats, glob_match, left, lane=lane)
            seen = page["total"]
            matches.extend(page["matches"])
            errors.extend(page["file_errors"])
            empty_pages += page["pages_without_text"]
            clean = clean and not page["skipped_files"] and not page["unreadable_entries"]
            more = page["next_cursor"] or False
            states[index] = [more, clean]
        coverage[lane] = {"matches_this_page": seen, "has_more": more is not False,
                          "complete": more is False and clean, "readable_so_far": clean}
    checked(mixed_folder_version(directory) == version, "检索期间目录的来源已变化，请重新搜索")
    cursor = None
    if any(s[0] is not False for s in states):
        packed = json.dumps([scope, 1-turn, states]).encode()
        cursor = "mix1." + base64.urlsafe_b64encode(zlib.compress(packed)).decode()
    return {"ok": True, "engine": "text_and_documents", "directory": str(directory), "pattern": args["pattern"],
            "search_scope": "PDF 已保存文本层、DOCX 段落和表格行、普通文本行", "coverage": coverage,
            "matches": matches, "total": len(matches), "pages_without_text": empty_pages, "file_errors": errors,
            **({"coverage_note": "本批有 PDF 页面无可检索文本层，核对这些页面的图像内容需另用 OCR。"} if empty_pages else {}),
            "complete": all(lane["complete"] for lane in coverage.values()), "truncated": cursor is not None,
            "next_cursor": cursor}
