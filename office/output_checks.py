"""Content conditions and polymorphic verification rules shared by persisted plans and independent verification."""

import codecs
import json
import os
import re
import socket
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

from reports import SPREADSHEETS, checked, detect_encoding, table_stream

RULE_KINDS = (
    "file",
    "code_check",
    "browser_state",
    "window_text",
    "command_exit_zero",
    "http_endpoint",
    "process_running",
)
CODE_CHECK_PHASES = frozenset({"passed", "failed", "cancelled", "timed_out", "no_tests", "error"})
_MAX_LOG_READ_BYTES = 4 * 1024 * 1024


def rule_kind(rule):
    if isinstance(rule, dict):
        kind = rule.get("kind")
        if kind in RULE_KINDS:
            return kind
    return "file"


def _normalize_text_list(value, field_name):
    if isinstance(value, str):
        stripped = value.strip()
        checked(0 < len(stripped) <= 256, f"{field_name} 需要 1–256 个非空字符")
        return stripped
    checked(isinstance(value, list) and 1 <= len(value) <= 16, f"{field_name} 需要非空文本或 1–16 项文本数组")
    cleaned = []
    for item in value:
        checked(isinstance(item, str) and 0 < len(item.strip()) <= 256, f"{field_name} 的每项需要 1–256 个非空字符")
        cleaned.append(item.strip())
    return cleaned


def _validate_regex(value, field_name):
    checked(isinstance(value, str) and 0 < len(value) <= 256, f"{field_name} 需要 1–256 个字符的正则表达式")
    try:
        re.compile(value)
    except re.error as exc:
        raise ValueError(f"{field_name} 正则无效：{exc}") from exc
    return value


def output_rule(value):
    checked(isinstance(value, dict), "每项核验条件需要对象格式")
    raw_kind = value.get("kind")
    if raw_kind is None:
        kind = "file"
    else:
        checked(isinstance(raw_kind, str) and raw_kind in RULE_KINDS,
                "核验规则 kind 仅支持 file、code_check、browser_state、window_text、command_exit_zero、http_endpoint 或 process_running")
        kind = raw_kind

    if kind == "file":
        checked(isinstance(value.get("path"), str) and value["path"].strip(),
                "每项交付需要目标文件路径")
        checked(not set(value).difference({"kind", "path", "sha256", "text_equals", "contains_text", "cells"}),
                "交付物包含未识别的核验条件")
        rule = {"path": value["path"].strip()}
        if "kind" in value:
            rule["kind"] = "file"
        if "sha256" in value:
            expected = value["sha256"]
            checked(isinstance(expected, str) and re.fullmatch(r"[0-9a-fA-F]{64}", expected), "sha256 需要 64 位十六进制")
            rule["sha256"] = expected.lower()
        if "text_equals" in value:
            expected = value["text_equals"]
            checked(isinstance(expected, str) and len(expected) <= 8192, "完整文本条件最多为 8192 字符")
            rule["text_equals"] = expected
        if "contains_text" in value:
            expected = value["contains_text"]
            checked(isinstance(expected, str) and 0 < len(expected.strip()) <= 256, "正文片段需要 1–256 个字符")
            rule["contains_text"] = expected.strip()
        if "cells" in value:
            cells = value["cells"]
            checked(isinstance(cells, list) and 1 <= len(cells) <= 64, "每份表格可以核对 1–64 个单元格")
            for cell in cells:
                checked(isinstance(cell, dict) and isinstance(cell.get("address"), str) and
                        re.fullmatch(r"[A-Za-z]{1,3}[1-9][0-9]{0,6}", cell["address"]), "单元格位置需要 A1 地址")
                checked("equals" in cell and isinstance(cell["equals"], (str, float, int, bool, type(None))),
                        "单元格需要预期文本、数值、布尔值或 null")
                checked("sheet" not in cell or isinstance(cell["sheet"], str), "工作表名称需要文本")
            rule["cells"] = cells
        return rule

    if kind == "code_check":
        allowed = {"kind", "run_id", "phase", "exit_code", "output_contains", "output_not_contains", "output_regex"}
        checked(not set(value).difference(allowed), "code_check 核验规则包含未识别字段")
        run_id = value.get("run_id")
        checked(isinstance(run_id, str) and bool(re.fullmatch(r"[\w-]{1,64}", run_id)) and not Path(run_id).is_reserved(),
                "code_check 核验需要有效的 run_id")
        rule = {"kind": "code_check", "run_id": run_id}
        if "phase" in value:
            checked(isinstance(value["phase"], str) and value["phase"] in CODE_CHECK_PHASES,
                    "code_check phase 仅支持 passed、failed、cancelled、timed_out、no_tests 或 error")
            rule["phase"] = value["phase"]
        if "exit_code" in value:
            checked(type(value["exit_code"]) is int, "exit_code 需要整数")
            rule["exit_code"] = value["exit_code"]
        if "output_contains" in value:
            rule["output_contains"] = _normalize_text_list(value["output_contains"], "output_contains")
        if "output_not_contains" in value:
            rule["output_not_contains"] = _normalize_text_list(value["output_not_contains"], "output_not_contains")
        if "output_regex" in value:
            rule["output_regex"] = _validate_regex(value["output_regex"], "output_regex")
        return rule

    if kind == "browser_state":
        allowed = {"kind", "tab_id", "surface", "url_contains", "url_equals", "title_contains",
                   "text_contains", "text_not_contains", "selector"}
        checked(not set(value).difference(allowed), "browser_state 核验规则包含未识别字段")
        rule = {"kind": "browser_state"}
        if "tab_id" in value:
            checked(type(value["tab_id"]) is int, "tab_id 需要整数")
            rule["tab_id"] = value["tab_id"]
        if "surface" in value:
            checked(value["surface"] in ("work", "daily"), "surface 仅支持 work 或 daily")
            rule["surface"] = value["surface"]
        conditions = 0
        for key, max_len in (("url_equals", 2048), ("url_contains", 512), ("title_contains", 256),
                             ("text_contains", 256), ("text_not_contains", 256), ("selector", 256)):
            if key in value:
                raw = value[key]
                checked(isinstance(raw, str) and 0 < len(raw.strip()) <= max_len, f"{key} 需要 1–{max_len} 个非空字符")
                rule[key] = raw.strip()
                conditions += 1
        checked(conditions >= 1, "browser_state 至少需要一项网页状态条件（url/title/text/selector）")
        return rule

    if kind == "command_exit_zero":
        allowed = {
            "kind", "command", "argv", "shell", "cwd", "timeout_seconds",
            "expected_exit_code", "output_contains", "output_not_contains", "output_regex",
        }
        checked(not set(value).difference(allowed), "command_exit_zero 核验规则包含未识别字段")
        has_cmd = isinstance(value.get("command"), str) and bool(value["command"].strip())
        has_argv = isinstance(value.get("argv"), list) and 1 <= len(value["argv"]) <= 64 and all(isinstance(x, str) for x in value["argv"])
        checked(has_cmd or has_argv, "command_exit_zero 需要非空 command 字符串或 argv 数组")
        rule = {"kind": "command_exit_zero"}
        if has_cmd:
            checked(len(value["command"]) <= 4096, "command_exit_zero 的 command 最多 4096 字符")
            rule["command"] = value["command"]
        if has_argv:
            rule["argv"] = list(value["argv"])
        if "shell" in value:
            checked(value["shell"] in ("powershell", "pwsh", "cmd", "bash", "wsl"), "shell 仅支持 powershell/pwsh/cmd/bash/wsl")
            rule["shell"] = value["shell"]
        if "cwd" in value:
            checked(isinstance(value["cwd"], str) and 1 <= len(value["cwd"].strip()) <= 512, "cwd 需要有效路径字符串")
            rule["cwd"] = value["cwd"].strip()
        if "timeout_seconds" in value:
            checked(type(value["timeout_seconds"]) is int and 1 <= value["timeout_seconds"] <= 120, "timeout_seconds 需在 1–120 之间")
            rule["timeout_seconds"] = value["timeout_seconds"]
        if "expected_exit_code" in value:
            checked(type(value["expected_exit_code"]) is int, "expected_exit_code 需要整数")
            rule["expected_exit_code"] = value["expected_exit_code"]
        if "output_contains" in value:
            rule["output_contains"] = _normalize_text_list(value["output_contains"], "output_contains")
        if "output_not_contains" in value:
            rule["output_not_contains"] = _normalize_text_list(value["output_not_contains"], "output_not_contains")
        if "output_regex" in value:
            rule["output_regex"] = _validate_regex(value["output_regex"], "output_regex")
        return rule

    if kind == "http_endpoint":
        allowed = {
            "kind", "url", "method", "headers", "body", "timeout_seconds",
            "expected_status", "body_contains", "body_regex",
            "json_path", "equals", "json_assertions", "lan_allowlist",
        }
        checked(not set(value).difference(allowed), "http_endpoint 核验规则包含未识别字段")
        url = value.get("url")
        checked(isinstance(url, str) and url.strip().lower().startswith(("http://", "https://")) and len(url) <= 2048,
                "http_endpoint 需要有效的 HTTP(S) url")
        rule = {"kind": "http_endpoint", "url": url.strip()}
        if "method" in value:
            m = str(value["method"]).upper()
            checked(m in ("GET", "HEAD", "POST"), "http_endpoint method 仅支持 GET、HEAD 或 POST")
            rule["method"] = m
        if "headers" in value:
            checked(isinstance(value["headers"], dict) and len(value["headers"]) <= 16, "headers 需要对象")
            rule["headers"] = value["headers"]
        if "body" in value:
            rule["body"] = value["body"]
        if "timeout_seconds" in value:
            checked(type(value["timeout_seconds"]) is int and 1 <= value["timeout_seconds"] <= 30, "timeout_seconds 需在 1–30 之间")
            rule["timeout_seconds"] = value["timeout_seconds"]
        if "expected_status" in value:
            es = value["expected_status"]
            if type(es) is int:
                checked(100 <= es <= 599, "expected_status 需在 100–599 之间")
                rule["expected_status"] = es
            else:
                checked(isinstance(es, list) and 1 <= len(es) <= 16 and all(type(x) is int and 100 <= x <= 599 for x in es),
                        "expected_status 需要 100–599 整数或整数数组")
                rule["expected_status"] = list(es)
        if "body_contains" in value:
            rule["body_contains"] = _normalize_text_list(value["body_contains"], "body_contains")
        if "body_regex" in value:
            rule["body_regex"] = _validate_regex(value["body_regex"], "body_regex")
        if "json_path" in value:
            checked(isinstance(value["json_path"], str) and 1 <= len(value["json_path"].strip()) <= 256, "json_path 需要 1–256 字符")
            rule["json_path"] = value["json_path"].strip()
        if "equals" in value:
            rule["equals"] = value["equals"]
        if "json_assertions" in value:
            ja = value["json_assertions"]
            checked(isinstance(ja, (dict, list)) and 1 <= len(ja) <= 32, "json_assertions 需要非空对象或数组（最多 32 项）")
            rule["json_assertions"] = ja
        if "lan_allowlist" in value:
            la = value["lan_allowlist"]
            checked(isinstance(la, list) and len(la) <= 32 and all(isinstance(x, str) and x.strip() for x in la),
                    "lan_allowlist 需要字符串数组")
            rule["lan_allowlist"] = list(la)
        return rule

    if kind == "process_running":
        allowed = {"kind", "pty_id", "session_id", "process_id", "proc_id", "pid", "port", "host", "expect_running"}
        checked(not set(value).difference(allowed), "process_running 核验规则包含未识别字段")
        rule = {"kind": "process_running"}
        for id_key in ("pty_id", "session_id", "process_id", "proc_id"):
            if id_key in value:
                raw_id = value[id_key]
                checked(isinstance(raw_id, str) and bool(re.fullmatch(r"[\w-]{1,64}", raw_id)), f"{id_key} 格式无效")
                rule[id_key] = raw_id
        if "pid" in value:
            checked(type(value["pid"]) is int and value["pid"] >= 1, "pid 需要正整数")
            rule["pid"] = value["pid"]
        if "port" in value:
            checked(type(value["port"]) is int and 1 <= value["port"] <= 65535, "port 需在 1–65535 之间")
            rule["port"] = value["port"]
        if "host" in value:
            checked(isinstance(value["host"], str) and 1 <= len(value["host"].strip()) <= 128, "host 需要有效主机名")
            rule["host"] = value["host"].strip()
        if "expect_running" in value:
            checked(type(value["expect_running"]) is bool, "expect_running 需要布尔值")
            rule["expect_running"] = value["expect_running"]
        checked(any(k in rule for k in ("pty_id", "session_id", "process_id", "proc_id", "pid", "port")),
                "process_running 至少需要指定 pty_id/session_id/proc_id、pid 或 port")
        return rule

    # kind == "window_text"
    allowed = {"kind", "hwnd", "window_title", "title_contains", "contains_text",
               "not_contains_text", "text_regex", "use_ocr"}
    checked(not set(value).difference(allowed), "window_text 核验规则包含未识别字段")
    rule = {"kind": "window_text"}
    if "hwnd" in value:
        checked(type(value["hwnd"]) is int and value["hwnd"] >= 1, "hwnd 需要正整数")
        rule["hwnd"] = value["hwnd"]
    if "window_title" in value:
        raw = value["window_title"]
        checked(isinstance(raw, str) and 0 < len(raw.strip()) <= 240, "window_title 需要 1–240 个非空字符")
        rule["window_title"] = raw.strip()
    checked("hwnd" in rule or "window_title" in rule, "window_text 需要指定 hwnd 或 window_title")
    for key, max_len in (("title_contains", 240), ("contains_text", 256), ("not_contains_text", 256)):
        if key in value:
            raw = value[key]
            checked(isinstance(raw, str) and 0 < len(raw.strip()) <= max_len, f"{key} 需要 1–{max_len} 个非空字符")
            rule[key] = raw.strip()
    if "text_regex" in value:
        rule["text_regex"] = _validate_regex(value["text_regex"], "text_regex")
    if "use_ocr" in value:
        checked(type(value["use_ocr"]) is bool, "use_ocr 需要布尔值")
        rule["use_ocr"] = value["use_ocr"]
    return rule


def cells_match(path, cells):
    from openpyxl.utils.cell import coordinate_to_tuple
    by_sheet = defaultdict(lambda: defaultdict(list))
    for cell in cells:
        row, column = coordinate_to_tuple(cell["address"].upper())
        checked(row <= 1048576 and column <= 16384, "单元格地址超出工作表范围")
        by_sheet[cell.get("sheet")][row].append((column - 1, cell["equals"]))
    for sheet, wanted in by_sheet.items():
        checked(not sheet or path.suffix.lower() not in (".csv", ".tsv"), "CSV、TSV 没有工作表名称")
        first = min(wanted)
        is_workbook = path.suffix.lower() in SPREADSHEETS | {".xls"}

        def check_cell(column, address, issue):
            number, _ = coordinate_to_tuple(address)
            if any(index == column - 1 for index, _ in wanted.get(number, ())):
                raise ValueError(f"{sheet or '工作表'}!{address} 缺少可核实的计算结果（{issue}）")

        with table_stream(path, sheet, first, check_formulas=True, on_unresolved_cell=check_cell) as (names, rows):
            if sheet and names and sheet not in names:
                return False
            for number, row in enumerate(rows, first):
                for column, expected in wanted.pop(number, ()):
                    if column >= len(row) and not is_workbook:
                        return False
                    actual = row[column] if column < len(row) else None
                    if actual != expected or isinstance(actual, bool) != isinstance(expected, bool):
                        return False
                if not wanted:
                    break
        if wanted and (not is_workbook or any(value is not None for row in wanted.values() for _, value in row)):
            return False
    return True


def has_passage(path, phrase):
    from document_search import find_passages
    offset = 0
    while offset is not None:
        result = find_passages(path, phrase, offset, 1)
        if result["matches"]:
            return True
        offset = result["next_offset"]
    return False


def document_text(path):
    from document_search import presentation, word_blocks
    ext = path.suffix.lower()
    if ext == ".docx":
        from docx import Document
        for _, text in word_blocks(Document(path)):
            yield text
    elif ext == ".pdf":
        import pymupdf
        with pymupdf.open(path) as pdf:
            checked(not pdf.needs_pass, "PDF 已加密，需要可读取的副本")
            for page in pdf:
                text = page.get_text()
                checked(text.strip() or not page.get_images(), "当前 PDF 页只有图像，完整正文尚未核实")
                yield text.removesuffix("\n")
    elif ext == ".pptx":
        with presentation(path) as (count, read_slide):
            for index in range(count):
                yield read_slide(index)
    else:
        from legacy_files import doc_lines
        yield from doc_lines(path)


def text_matches(path, expected, size, version):
    expected = expected.replace("\r\n", "\n").removesuffix("\n")
    ext = path.suffix.lower()
    if ext in {".docx", ".doc", ".pdf", ".pptx"}:
        parts = document_text(path)
        offset = 0
        try:
            for index, part in enumerate(parts):
                section = ("\n" if index else "") + part.replace("\r\n", "\n")
                if not expected.startswith(section, offset):
                    return False
                offset += len(section)
            return offset == len(expected)
        finally:
            parts.close()
    checked(ext not in SPREADSHEETS | {".xls"}, "请用 cells 核对工作表内容")
    return size <= 4 * len(expected) + 12 and path.read_text(encoding=detect_encoding(path, version)).removesuffix("\n") == expected


def matches_output(path, rule, info, version):
    if "sha256" in rule and rule["sha256"] != info["sha256"]:
        return False
    if "text_equals" in rule and not text_matches(path, rule["text_equals"], info["bytes"], version):
        return False
    if "contains_text" in rule and not has_passage(path, rule["contains_text"]):
        return False
    return "cells" not in rule or cells_match(path, rule["cells"])


def _default_state_dir():
    from project_space import current_root, folder_key, state_directory
    base = state_directory()
    root = current_root.get()
    return base / ".projects" / folder_key(root) if root is not None else base


def _read_code_check_record(run_id, state_dir=None):
    base = Path(state_dir) if state_dir is not None else _default_state_dir()
    code_root = base / ".code"
    folder = None
    for bucket in ("checks", "commands", "office-scripts"):
        candidate = code_root / bucket / run_id
        if (candidate / "progress.json").is_file() or (candidate / "request.json").is_file():
            folder = candidate
            break
    if folder is None:
        return {"exists": False}

    def _read_json(path):
        return json.loads(path.read_text(encoding="utf-8"))

    if (folder / "request.json").is_file():
        from code_checks import snapshot
        data = snapshot(folder, _read_json)
    else:
        data = _read_json(folder / "progress.json")

    output_text = data.get("output") or ""
    logfile = folder / "output.log"
    if logfile.is_file():
        raw_enc = data.get("output_encoding") or "utf-8"
        try:
            codecs.lookup(raw_enc)
            encoding = raw_enc
        except LookupError:
            encoding = "utf-8"
        with logfile.open("rb") as stream:
            raw = stream.read(_MAX_LOG_READ_BYTES)
        output_text = raw.decode(encoding, errors="replace")

    return {
        "exists": True,
        "phase": data.get("phase"),
        "exit_code": data.get("exit_code"),
        "output": output_text,
    }


def _evaluate_code_check(rule, *, state_dir=None, code_check_reader=None):
    run_id = rule["run_id"]
    record = code_check_reader(rule) if code_check_reader is not None else _read_code_check_record(run_id, state_dir=state_dir)
    if not record or not record.get("exists", True):
        return {"kind": "code_check", "run_id": run_id, "exists": False, "matched": False}
    phase = record.get("phase")
    exit_code = record.get("exit_code")
    output_text = record.get("output") if isinstance(record.get("output"), str) else ""

    has_explicit = any(k in rule for k in ("phase", "exit_code", "output_contains", "output_not_contains", "output_regex"))
    matched = True
    if not has_explicit:
        matched = (phase == "passed") and (exit_code is None or exit_code == 0)
    if matched and "phase" in rule:
        matched = phase == rule["phase"]
    if matched and "exit_code" in rule:
        matched = exit_code == rule["exit_code"]
    if matched and "output_contains" in rule:
        needles = [rule["output_contains"]] if isinstance(rule["output_contains"], str) else rule["output_contains"]
        matched = all(n in output_text for n in needles)
    if matched and "output_not_contains" in rule:
        forbidden = [rule["output_not_contains"]] if isinstance(rule["output_not_contains"], str) else rule["output_not_contains"]
        matched = all(n not in output_text for n in forbidden)
    if matched and "output_regex" in rule:
        matched = bool(re.search(rule["output_regex"], output_text, re.MULTILINE))
    return {
        "kind": "code_check",
        "run_id": run_id,
        "exists": True,
        "phase": phase,
        "exit_code": exit_code,
        "matched": matched,
    }


def _read_browser_tab(rule, tab_id, work_page):
    target = {"surface": rule.get("surface", "work"), "tab_id": tab_id}
    state = {"found": False, "tab_id": tab_id, "url": "", "title": "", "text": "", "complete": False}
    chunks = {}
    expected_offsets = {}
    previous_version = None
    requires_text = "text_contains" in rule or "text_not_contains" in rule
    coverage = True
    offset = 0
    for _ in range(32):
        snap = work_page({"action": "snapshot", **target, "text_offset": offset})
        if not snap or snap.get("ok") is False or snap.get("review"):
            state["reason"] = (snap or {}).get("reason") or "tab_unavailable"
            break
        frames = snap.get("frames") if snap.get("surface") == "daily" else [snap]
        if not frames:
            break
        top = frames[0]
        state.update(found=True, url=snap.get("url") or top.get("url") or "",
                     title=snap.get("title") or top.get("title") or "")
        if not requires_text:
            break
        version = (state["url"], snap.get("text_revision"), tuple((f.get("document_id"), f.get("text_revision")) for f in frames))
        if offset and version != previous_version:
            state.update(text="", reason="page_changed")
            return state
        previous_version = version
        if offset and not snap.get("text_revision") and not all(f.get("text_revision") for f in frames):
            coverage = False
        coverage = coverage and not snap.get("skipped_frames")
        for index, frame in enumerate(frames):
            if expected_offsets.get(index, 0) != offset:
                continue
            part = frame.get("main_text", frame.get("text"))
            if not isinstance(part, str) or frame.get("text_offset", offset) != offset:
                coverage = False
                expected_offsets[index] = None
                continue
            chunks.setdefault(index, []).append(part)
            coverage = coverage and not frame.get("text_truncated")
            cursor = frame.get("next_text_offset", frame.get("next_offset"))
            # A legacy excerpt without pagination metadata cannot prove absence.
            if "next_text_offset" not in frame and "next_offset" not in frame:
                coverage = False
            if cursor is not None and (type(cursor) is not int or cursor <= offset or cursor > 1000000):
                coverage, cursor = False, None
            expected_offsets[index] = cursor
        state["text"] = "\n".join("".join(parts) for parts in chunks.values())
        following = [n for n in expected_offsets.values() if n is not None]
        if not following:
            state["complete"] = bool(coverage)
            break
        offset = min(following)
        # A forbidden passage already observed is decisive before the end of a scan.
        if rule.get("text_not_contains") and rule["text_not_contains"].casefold() in state["text"].casefold():
            break
        if not rule.get("text_not_contains") and rule.get("text_contains", "").casefold() in state["text"].casefold():
            break
    if state["found"] and ("selector" in rule or (not state["url"] and ("url_equals" in rule or "url_contains" in rule))):
        ext = work_page({"action": "extract", **target, "selector": rule.get("selector", "title"), "max_items": 1})
        if ext and ext.get("ok") is not False:
            if state["url"] and ext.get("url") and state["url"] != ext["url"]:
                return {"found": False, "tab_id": tab_id, "reason": "page_changed"}
            state["url"] = ext.get("url") or state["url"]
            count = ext.get("matched_count", ext.get("count"))
            if type(count) is int:
                state["selector_matched"] = count > 0
            elif "items" in ext or "matched" in ext:
                state["selector_matched"] = bool(ext.get("items") or ext.get("matched"))
    return state


def _default_browser_reader(rule, session="default", browser_instance=None):
    from browser_workflow import work_page as read_page

    surface = rule.get("surface") or ("daily" if rule.get("tab_id", -1) >= 0 else "work")
    rule = {**rule, "surface": surface}

    def work_page(request):
        if browser_instance:
            request = {**request, "_browser_instance": browser_instance}
        if surface != "work":
            return read_page(request)
        response = read_page({**request, "verification_session": session})
        # Large observations use the public gateway's existing receipt paging.
        if response and response.get("verification_spill"):
            from worker import read_spill
            chunks = []
            cursor = 0
            while cursor is not None:
                page = read_spill({"spill_id": response["verification_spill"], "offset": cursor, "limit": 30000})
                if page["total_chars"] > 1024 * 1024 or page["offset"] != cursor:
                    return {"ok": False, "reason": "incomplete_observation"}
                chunks.append(page["text"])
                cursor = page["next_offset"]
            return json.loads("".join(chunks))
        return response
    if rule.get("tab_id") is not None:
        return _read_browser_tab(rule, rule["tab_id"], work_page)
    tabs = work_page({"action": "tabs", "surface": rule.get("surface", "work")})
    best = {"found": False}
    for tab in (tabs or {}).get("tabs", []):
        tab_id = tab.get("tab_id", tab.get("tabId"))
        if tab_id is None:
            continue
        if tab.get("title") and rule.get("title_contains", "").casefold() not in tab["title"].casefold():
            continue
        state = _read_browser_tab(rule, tab_id, work_page)
        verdict = _browser_verdict(rule, state)
        if verdict["matched"]:
            return state
        if not best.get("found") or verdict.get("incomplete"):
            best = state
    return best


def _browser_verdict(rule, state):
    state = state or {}
    result = {"kind": "browser_state", "found": bool(state.get("found")), "tab_id": state.get("tab_id", rule.get("tab_id")),
              "url": str(state.get("url") or "")[:512], "title": str(state.get("title") or "")[:240]}
    if not result["found"]:
        return {**result, "matched": False, "incomplete": True, "reason": state.get("reason", "tab_unavailable")}
    text = str(state.get("text") or "").casefold()
    complete = state.get("complete", "text" in state)
    decisions = []
    for key in ("url_equals", "url_contains", "title_contains", "text_contains", "text_not_contains", "selector"):
        if key not in rule:
            continue
        if key == "selector":
            decisions.append(state.get("selector_matched"))
        elif key in ("text_contains", "text_not_contains"):
            present = rule[key].casefold() in text
            decisions.append((present if key == "text_contains" else not present) if present or complete else None)
        else:
            value = state.get("title" if key == "title_contains" else "url")
            decisions.append(None if value is None or (not value and key.startswith("url")) else
                             (value == rule[key] if key == "url_equals" else rule[key].casefold() in value.casefold()))
    if False in decisions:
        return {**result, "matched": False}
    if None in decisions:
        return {**result, "matched": False, "incomplete": True, "reason": state.get("reason", "incomplete_observation")}
    return {**result, "matched": True}


def _evaluate_browser_state(rule, *, browser_reader=None):
    return _browser_verdict(rule, (browser_reader or _default_browser_reader)(rule))


def _ocr_allowed_in_process():
    """Return False in persistent non-OCR worker pools (--reader / --image-worker) to enforce Iron Rule #6."""
    if os.environ.get("GEMINI_OFFICE_ALLOW_OCR") == "0":
        return False
    if os.environ.get("GEMINI_WINDOW_OCR_ALLOWED") == "0":
        return False
    if os.environ.get("GEMINI_WINDOW_WORKER_ROLE", "").strip().lower() in {"no-ocr", "probe", "window"}:
        return False
    return True


_ISOLATED_OCR_SCRIPT = (
    "import json, sys\n"
    "payload = json.loads(sys.stdin.read())\n"
    "for p in reversed(payload.get('extra_paths') or []):\n"
    "    if p and p not in sys.path:\n"
    "        sys.path.insert(0, p)\n"
    "cua_dir = payload['cua_dir']\n"
    "if cua_dir not in sys.path:\n"
    "    sys.path.insert(0, cua_dir)\n"
    "import win_observe\n"
    "obs = win_observe.read_text(int(payload['hwnd']), {'use_ocr': True})\n"
    "sys.stdout.write(json.dumps(obs if isinstance(obs, dict) else {'ok': False}, ensure_ascii=False))\n"
)


def _read_window_text_isolated_ocr(hwnd, cua_dir, *, timeout=25):
    """Run win_observe.read_text(..., use_ocr=True) in a short-lived isolated subprocess so RapidOCR/ONNX
    never loads into the persistent --reader pool (Iron Rule #6)."""
    env = dict(os.environ)
    env["GEMINI_OFFICE_ALLOW_OCR"] = "1"
    env["GEMINI_WINDOW_OCR_ALLOWED"] = "1"
    env["GEMINI_WINDOW_WORKER_ROLE"] = "vision-ocr"
    extra_paths = [p for p in sys.path if isinstance(p, str) and p and "site-packages" in p.lower()]
    payload = json.dumps({"cua_dir": cua_dir, "hwnd": int(hwnd), "extra_paths": extra_paths}, ensure_ascii=False)
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.run(
        [sys.executable, "-I", "-X", "utf8", "-c", _ISOLATED_OCR_SCRIPT],
        input=payload.encode("utf-8"),
        capture_output=True,
        timeout=timeout,
        env=env,
        creationflags=creationflags,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout:
        return {"ok": False}
    try:
        parsed = json.loads(proc.stdout.decode("utf-8", errors="replace"))
        return parsed if isinstance(parsed, dict) else {"ok": False}
    except ValueError:
        return {"ok": False}


def _default_window_reader(rule):
    import win32gui
    hwnd = rule.get("hwnd")
    title = ""
    if hwnd is not None:
        if not win32gui.IsWindow(hwnd):
            return {"found": False, "hwnd": hwnd}
        title = win32gui.GetWindowText(hwnd) or ""
    else:
        needle = rule["window_title"].casefold()
        found_hwnd = None
        found_title = ""
        def _visit(h, _):
            nonlocal found_hwnd, found_title
            if found_hwnd is not None:
                return False
            if win32gui.IsWindowVisible(h):
                t = win32gui.GetWindowText(h) or ""
                if needle in t.casefold():
                    found_hwnd = h
                    found_title = t
                    return False
            return True
        try:
            win32gui.EnumWindows(_visit, None)
        except Exception:
            pass
        if found_hwnd is None:
            return {"found": False}
        hwnd, title = found_hwnd, found_title

    text = title
    needs_text = any(k in rule for k in ("contains_text", "not_contains_text", "text_regex"))
    if needs_text:
        cua_dir = str(Path(__file__).resolve().parent.parent / "cua-v2")
        want_ocr = bool(rule.get("use_ocr", False))
        read_ok = False
        try:
            if want_ocr and not _ocr_allowed_in_process():
                obs = _read_window_text_isolated_ocr(hwnd, cua_dir)
            else:
                if cua_dir not in sys.path:
                    sys.path.insert(0, cua_dir)
                import win_observe
                obs = win_observe.read_text(hwnd, {"use_ocr": want_ocr})
                if want_ocr and isinstance(obs, dict) and obs.get("_delegate_vision"):
                    obs = _read_window_text_isolated_ocr(hwnd, cua_dir)
            if isinstance(obs, dict) and obs.get("ok") is not False and obs.get("text") is not None:
                text = str(obs["text"])
                read_ok = True
        except Exception:
            read_ok = False
        if not read_ok:
            parts = [title] if title else []
            def _child(ch, _):
                try:
                    t = win32gui.GetWindowText(ch) or ""
                    if t.strip():
                        parts.append(t)
                except Exception:
                    pass
                return True
            try:
                win32gui.EnumChildWindows(hwnd, _child, None)
            except Exception:
                pass
            text = "\n".join(parts)
    return {"found": True, "hwnd": hwnd, "title": title, "text": text}


def _evaluate_window_text(rule, *, window_reader=None):
    obs = window_reader(rule) if window_reader is not None else _default_window_reader(rule)
    if not obs or not obs.get("found"):
        return {"kind": "window_text", "found": False, "matched": False,
                **({"hwnd": rule["hwnd"]} if "hwnd" in rule else {}),
                **({"window_title": rule["window_title"]} if "window_title" in rule else {})}
    title = str(obs.get("title") or "")
    text = str(obs.get("text") or "")
    matched = True
    if matched and "window_title" in rule and "hwnd" in rule:
        matched = rule["window_title"].casefold() in title.casefold()
    if matched and "title_contains" in rule:
        matched = rule["title_contains"].casefold() in title.casefold()
    if matched and "contains_text" in rule:
        matched = rule["contains_text"].casefold() in text.casefold()
    if matched and "not_contains_text" in rule:
        matched = rule["not_contains_text"].casefold() not in text.casefold()
    if matched and "text_regex" in rule:
        matched = bool(re.search(rule["text_regex"], text, re.IGNORECASE | re.MULTILINE))
    return {
        "kind": "window_text",
        "found": True,
        "hwnd": obs.get("hwnd"),
        "title": title[:240],
        "matched": matched,
    }


def _eval_json_path(obj, expr):
    """Lightweight JSONPath evaluator supporting $.a.b[0].c, a.b[1], and $."""
    path = (expr or "").strip()
    if path in ("$", ""):
        return True, obj
    if path.startswith("$."):
        path = path[2:]
    elif path.startswith("$"):
        path = path[1:]
    tokens = []
    for part in re.finditer(r"([^.\[\]]+)|\[(\d+)\]|\[['\"]([^'\"]+)['\"]\]", path):
        if part.group(1) is not None:
            tokens.append(("key", part.group(1)))
        elif part.group(2) is not None:
            tokens.append(("idx", int(part.group(2))))
        elif part.group(3) is not None:
            tokens.append(("key", part.group(3)))
    cur = obj
    for kind, val in tokens:
        if kind == "key":
            if isinstance(cur, dict) and val in cur:
                cur = cur[val]
            else:
                return False, None
        else:
            if isinstance(cur, list) and 0 <= val < len(cur):
                cur = cur[val]
            else:
                return False, None
    return True, cur


def _evaluate_command_exit_zero(rule, *, root=None, desktop=None, command_runner=None):
    from project_space import authorized_unbound_path, current_root, working_path, workstation_mode
    from program_jobs import evaluate_command_policy, powershell_argv, program
    from pty_sessions import _build_env, _pipe_command_argv, _resolve_shell

    active_root = root if root is not None else current_root.get()
    raw_cwd = rule.get("cwd")
    if raw_cwd:
        cwd = working_path(active_root, raw_cwd, desktop) if active_root is not None else authorized_unbound_path(raw_cwd, desktop=desktop)
    elif active_root is not None:
        cwd = Path(active_root).resolve()
    else:
        cwd = Path.cwd().resolve()
    checked(cwd.is_dir(), f"校验工作目录不存在：{cwd}")

    cmd_text = rule.get("command")
    raw_argv = rule.get("argv")
    shell_name = rule.get("shell", "powershell")
    policy = evaluate_command_policy(
        text=cmd_text,
        argv=raw_argv,
        language=("argv" if raw_argv and not cmd_text else shell_name),
        cwd=cwd,
        root=active_root,
    )
    if policy["risk_kind"] in ("finance", "destructive") or policy["credential_access"] or policy["catastrophic_destructive"]:
        raise ValueError(f"command_exit_zero 拒绝高风险/凭据命令：{policy['summary'] or policy['primary_dimension']}")
    if active_root is not None and policy["outside_workspace"]:
        raise ValueError("command_exit_zero 命令目标超出当前工作区沙箱边界")
    mode = workstation_mode()
    if mode == "readonly" and not policy["read_only"]:
        raise ValueError("只读模式下 command_exit_zero 仅允许只读校验命令")

    timeout = rule.get("timeout_seconds", 30)
    expected_ec = rule.get("expected_exit_code", 0)
    if command_runner is not None:
        run_res = command_runner(rule, cwd)
        rc = run_res.get("exit_code")
        combined = str(run_res.get("output") or "")
    else:
        import tempfile
        env = _build_env()
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if raw_argv and not cmd_text:
            exec_argv = program(raw_argv, cwd, active_root, allow_batch=(mode != "readonly"))
            proc = subprocess.run(
                exec_argv, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=timeout, creationflags=creationflags, check=False,
            )
        else:
            sh, exe = _resolve_shell(shell_name)
            with tempfile.TemporaryDirectory(prefix="go-verify-") as td:
                exec_argv = _pipe_command_argv(sh, exe, cmd_text, Path(td), "verify")
                proc = subprocess.run(
                    exec_argv, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    timeout=timeout, creationflags=creationflags, check=False,
                )
        rc = int(proc.returncode)
        out_s = proc.stdout.decode("utf-8", errors="replace")
        err_s = proc.stderr.decode("utf-8", errors="replace")
        combined = "\n".join(p for p in (out_s.strip(), err_s.strip()) if p)

    matched = rc == expected_ec
    if matched and "output_contains" in rule:
        needles = [rule["output_contains"]] if isinstance(rule["output_contains"], str) else rule["output_contains"]
        matched = all(n in combined for n in needles)
    if matched and "output_not_contains" in rule:
        forbidden = [rule["output_not_contains"]] if isinstance(rule["output_not_contains"], str) else rule["output_not_contains"]
        matched = all(n not in combined for n in forbidden)
    if matched and "output_regex" in rule:
        matched = bool(re.search(rule["output_regex"], combined, re.MULTILINE))
    return {
        "kind": "command_exit_zero",
        "exit_code": rc,
        "expected_exit_code": expected_ec,
        "cwd": str(cwd),
        "output": combined[:4000],
        "matched": matched,
    }


def _evaluate_http_endpoint(rule, *, desktop=None, http_fetcher=None):
    from web_fetch import web_fetch

    fetch_args = {
        "url": rule["url"],
        "method": rule.get("method", "GET"),
        "timeout_seconds": rule.get("timeout_seconds", 10),
        "limit": 30000,
    }
    if "headers" in rule:
        fetch_args["headers"] = rule["headers"]
    if "body" in rule:
        fetch_args["body"] = rule["body"]
    if "lan_allowlist" in rule:
        fetch_args["lan_allowlist"] = rule["lan_allowlist"]

    res = http_fetcher(fetch_args) if http_fetcher is not None else web_fetch(fetch_args, desktop=desktop)
    actual_status = res.get("status")
    body_text = str(res.get("text") or "")
    expected_status = rule.get("expected_status", 200)
    expected_statuses = [expected_status] if isinstance(expected_status, int) else list(expected_status)
    matched = actual_status in expected_statuses

    if matched and "body_contains" in rule:
        needles = [rule["body_contains"]] if isinstance(rule["body_contains"], str) else rule["body_contains"]
        matched = all(n in body_text for n in needles)
    if matched and "body_regex" in rule:
        matched = bool(re.search(rule["body_regex"], body_text, re.MULTILINE))

    json_checked = {}
    needs_json = ("json_path" in rule) or ("json_assertions" in rule)
    if matched and needs_json:
        try:
            parsed = json.loads(body_text)
        except ValueError:
            matched = False
            parsed = None
        if matched and "json_path" in rule:
            exists, val = _eval_json_path(parsed, rule["json_path"])
            json_checked[rule["json_path"]] = val if exists else None
            if not exists:
                matched = False
            elif "equals" in rule:
                exp = rule["equals"]
                matched = (val == exp) and (isinstance(val, bool) == isinstance(exp, bool))
        if matched and "json_assertions" in rule:
            ja = rule["json_assertions"]
            if isinstance(ja, dict):
                for jpath, exp in ja.items():
                    exists, val = _eval_json_path(parsed, jpath)
                    json_checked[jpath] = val if exists else None
                    if not exists or val != exp or (isinstance(val, bool) != isinstance(exp, bool)):
                        matched = False
                        break
            else:
                for item in ja:
                    if not isinstance(item, dict) or not isinstance(item.get("path"), str):
                        matched = False
                        break
                    exists, val = _eval_json_path(parsed, item["path"])
                    json_checked[item["path"]] = val if exists else None
                    if item.get("exists") is False:
                        if exists:
                            matched = False
                            break
                        continue
                    if not exists:
                        matched = False
                        break
                    if "equals" in item:
                        exp = item["equals"]
                        if val != exp or (isinstance(val, bool) != isinstance(exp, bool)):
                            matched = False
                            break
                    if "contains" in item:
                        if str(item["contains"]) not in str(val):
                            matched = False
                            break

    out = {
        "kind": "http_endpoint",
        "url": rule["url"],
        "status": actual_status,
        "expected_status": expected_status,
        "matched": matched,
    }
    if json_checked:
        out["json_values"] = json_checked
    return out


def _probe_tcp_port(host, port, timeout=0.5):
    targets = [("127.0.0.1", port), ("::1", port)] if host.lower() == "localhost" else [(host, port)]
    for h, p in targets:
        try:
            with socket.create_connection((h, p), timeout=timeout):
                return True
        except OSError:
            continue
    return False


def _evaluate_process_running(rule):
    from pty_sessions import MANAGER, _detached_pid_status, _load_detached_meta, _pid_is_alive

    expect_running = rule.get("expect_running", True)
    checks = []
    detail = {}
    ref_id = rule.get("pty_id") or rule.get("session_id") or rule.get("process_id") or rule.get("proc_id")
    if ref_id is not None:
        live = MANAGER.get(ref_id)
        if live is not None:
            alive = live.is_shell_alive()
            detail.update(process_id=ref_id, pid=getattr(live, "pid", None), mode=getattr(live, "mode", None))
        else:
            meta = _load_detached_meta(ref_id)
            if meta is not None:
                alive, _ = _detached_pid_status(meta)
                detail.update(process_id=ref_id, pid=meta.get("pid"), detached=True)
            else:
                alive = False
                detail.update(process_id=ref_id, found=False)
        checks.append(alive)
    if "pid" in rule:
        pid_alive = _pid_is_alive(rule["pid"])
        detail["pid"] = rule["pid"]
        detail["pid_alive"] = pid_alive
        checks.append(pid_alive)
    if "port" in rule:
        host = (rule.get("host") or "127.0.0.1").strip().strip("[]")
        checked(host.lower() in ("127.0.0.1", "localhost", "::1"), "process_running 端口探活仅支持本机回环地址")
        port_open = _probe_tcp_port(host, rule["port"])
        detail["host"] = host
        detail["port"] = rule["port"]
        detail["port_open"] = port_open
        checks.append(port_open)

    actual_running = all(checks) if checks else False
    return {
        "kind": "process_running",
        "running": actual_running,
        "expect_running": expect_running,
        **detail,
        "matched": actual_running == expect_running,
    }


def evaluate_assertion(
    rule,
    *,
    state_dir=None,
    code_check_reader=None,
    browser_reader=None,
    window_reader=None,
    root=None,
    desktop=None,
    command_runner=None,
    http_fetcher=None,
):
    """Evaluate a validated non-file verification rule (code_check, browser_state, window_text,
    command_exit_zero, http_endpoint, or process_running)."""
    normalized = output_rule(rule)
    kind = rule_kind(normalized)
    try:
        if kind == "code_check":
            return _evaluate_code_check(normalized, state_dir=state_dir, code_check_reader=code_check_reader)
        if kind == "browser_state":
            return _evaluate_browser_state(normalized, browser_reader=browser_reader)
        if kind == "window_text":
            return _evaluate_window_text(normalized, window_reader=window_reader)
        if kind == "command_exit_zero":
            return _evaluate_command_exit_zero(normalized, root=root, desktop=desktop, command_runner=command_runner)
        if kind == "http_endpoint":
            return _evaluate_http_endpoint(normalized, desktop=desktop, http_fetcher=http_fetcher)
        if kind == "process_running":
            return _evaluate_process_running(normalized)
        raise ValueError("evaluate_assertion 仅用于非文件核验规则，文件规则请使用 matches_output")
    except Exception as exc:
        return {"kind": kind, "matched": False, "error": str(exc)[:220]}
