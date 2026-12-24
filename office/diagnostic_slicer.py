"""Failure-focused terminal/build/test diagnostic slicer with ANSI & carriage-return cleanup."""
import json
import re
from urllib.parse import unquote


_CSI_CUF_RE = re.compile(r"\x1b\[(\d*)C")
_ANSI_RE = re.compile(
    r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
    r"|\x1bP[^\x1b]*\x1b\\"
    r"|\x1b\[[0-?]*[ -/]*[@-~]"
    r"|\x1b[@-Z\\-_]"
)


def _expand_cuf(match):
    raw = match.group(1)
    count = int(raw) if raw else 1
    return " " * min(max(count, 1), 240)


def clean_terminal_output(text):
    """Strip ANSI/VT escape sequences and collapse \\r progress bar overwrites."""
    if not text:
        return ""
    cleaned = _CSI_CUF_RE.sub(_expand_cuf, text)
    cleaned = _ANSI_RE.sub("", cleaned)
    cleaned = cleaned.replace("\r\n", "\n")
    out_lines = []
    for line in cleaned.split("\n"):
        if "\r" in line:
            parts = [p for p in line.split("\r") if p]
            line = parts[-1] if parts else ""
        out_lines.append(line)
    return "\n".join(out_lines)


# --- Runner-specific diagnostic patterns ---
_TSC_PAREN_RE = re.compile(r"^\s*(?P<file>.+?\.[cm]?[jt]sx?)\((?P<line>\d+),(?P<col>\d+)\):\s*(?P<sev>error|warning)\s+(?P<code>TS\d+):\s*(?P<msg>.+)$")
_TSC_COLON_RE = re.compile(r"^\s*(?P<file>.+?\.[cm]?[jt]sx?):(?P<line>\d+):(?P<col>\d+)\s*-\s*(?P<sev>error|warning)\s+(?P<code>TS\d+):\s*(?P<msg>.+)$")

_PYTEST_FAILED_LINE_RE = re.compile(r"^(?:FAILED|ERROR)\s+(?P<node>[^\s]+)(?:\s+-\s+(?P<msg>.+))?$")
_PYTEST_LOC_RE = re.compile(r"^(?P<file>(?:[A-Za-z]:)?[^:\s][^:]*?\.py):(?P<line>\d+):\s*(?P<msg>.+)$")
_PYTEST_SUMMARY_RE = re.compile(r"=+\s*(.+?(?:failed|error|passed).+?)\s*=+", re.IGNORECASE)

_VITEST_FAIL_HDR_RE = re.compile(r"^\s*(?:FAIL|×|✕|●)\s+(.+)$")
_JS_STACK_LOC_RE = re.compile(r"(?:❯\s+|\bat\s+(?:[^(]*\()?(?:async\s+)?)(?P<file>(?:file:///(?=[A-Za-z]:)|file://)?(?:[A-Za-z]:)?[^():]+?\.[cm]?[jt]sx?):(?P<line>\d+):(?P<col>\d+)\)?$")

_CARGO_ERR_RE = re.compile(r"^(?P<sev>error|warning)(?:\[(?P<code>E\d+)\])?:\s*(?P<msg>.+)$")
_CARGO_LOC_RE = re.compile(r"^\s*-->\s*(?P<file>.+?):(?P<line>\d+):(?P<col>\d+)\s*$")
_CARGO_TEST_FAIL_RE = re.compile(r"^test\s+(?P<name>[^\s]+)\s+\.\.\.\s+FAILED\s*$")

_GO_FAIL_HDR_RE = re.compile(r"^---\s+FAIL:\s+(?P<name>[^\s]+)")
_GO_LOC_RE = re.compile(r"^\s+(?P<file>[^\s:]+\.go):(?P<line>\d+):\s*(?P<msg>.+)$")
_GO_COMPILE_RE = re.compile(r"^(?P<file>[^\s:]+\.go):(?P<line>\d+)(?::(?P<col>\d+))?:\s*(?P<msg>.+)$")

_RUFF_RE = re.compile(r"^(?P<file>[^\s:]+\.pyi?):(?P<line>\d+):(?P<col>\d+):\s*(?P<code>[A-Z]{1,4}\d+)\s+(?P<msg>.+)$")
_MYPY_RE = re.compile(r"^(?P<file>[^\s:]+\.pyi?):(?P<line>\d+)(?::(?P<col>\d+))?:\s*error:\s*(?P<msg>.+?)(?:\s+\[(?P<code>[^\]]+)\])?$")

_ESLINT_FILE_RE = re.compile(r"^(?:[A-Za-z]:\\|/|[\w.-]+[/\\]).+\.(?:[cm]?[jt]sx?|vue|svelte)$")
_ESLINT_ITEM_RE = re.compile(r"^\s*(?P<line>\d+):(?P<col>\d+)\s+(?P<sev>error|warning)\s+(?P<msg>.+?)\s{2,}(?P<code>[\w@/-]+)\s*$")

_PY_TB_FILE_RE = re.compile(r'^\s*File "(?P<file>[^"]+)", line (?P<line>\d+)(?:, in (?P<func>[^\n]+))?')
_PY_EXC_RE = re.compile(r"^(?P<code>[A-Za-z_][\w.]*(?:Error|Exception|Failure|Warning)):\s*(?P<msg>.+)$")
_NODE_ERR_RE = re.compile(r"^(?P<code>(?:Type|Reference|Syntax|Range|Assertion|URI|Eval)?Error)(?:\s*\[(?P<errno>[A-Z0-9_]+)\])?:\s*(?P<msg>.+)$")
_NODE_TEST_RE = re.compile(r"^(?:✖\s+|not ok \d+\s*-?\s*)(?P<name>.+)")
_NODE_FILE_RE = re.compile(r"^(?P<file>(?:file:///(?=[A-Za-z]:)|file://)?(?:[A-Za-z]:)?[^:]+\.[cm]?[jt]sx?):(?P<line>\d+)(?::(?P<col>\d+))?$")
_MSBUILD_RE = re.compile(r"^(?:\d+>)?(?P<file>.+?)\((?P<line>\d+)(?:,\s*(?P<col>\d+))?\)\s*:\s*(?:fatal )?error\s+(?P<code>(?:CS|C|MSB)\d+):\s*(?P<msg>.+)$", re.I)
_PS_LOC_RE = re.compile(r"^At\s+(?P<file>.+?\.ps1):(?P<line>\d+)\s+char:(?P<col>\d+)\s*$", re.I)


def _add_failure(failures, seen, *, runner, file_path="", line=None, col=None, code="", message="", snippet=""):
    norm_file = str(file_path or "").strip()
    if norm_file.startswith("file:///"):
        norm_file = unquote(norm_file[len("file://"):])
        if re.match(r"^/[A-Za-z]:", norm_file):
            norm_file = norm_file[1:]
    norm_msg = " ".join(str(message or "").split())[:220]
    norm_code = str(code or "").strip()[:40]
    key = (runner, norm_file.casefold(), line, norm_code, norm_msg[:80].casefold())
    if key in seen:
        return
    seen.add(key)
    entry = {"runner": runner}
    if norm_file:
        entry["file"] = norm_file
    if line is not None:
        entry["line"] = int(line)
    if col is not None:
        entry["col"] = int(col)
    if norm_code:
        entry["code"] = norm_code
    if norm_msg:
        entry["message"] = norm_msg
    if snippet:
        entry["snippet"] = snippet.strip()[:200]
    failures.append(entry)


def _extract_all(lines):
    failures = []
    seen = set()
    detected_runners = []
    summary_lines = []

    def _mark(name):
        if name not in detected_runners:
            detected_runners.append(name)

    n = len(lines)
    current_eslint_file = None
    in_pytest_failures = False
    current_pytest_test = None
    current_pytest_e_lines = []

    def _flush_pytest_loc(file_p, lineno, msg):
        extra = " | ".join(current_pytest_e_lines[:3])
        full_msg = f"{current_pytest_test}: {msg}" if current_pytest_test else msg
        if extra and extra not in full_msg:
            full_msg = f"{full_msg} ({extra})"
        _add_failure(failures, seen, runner="pytest", file_path=file_p, line=lineno, message=full_msg)

    for idx, line in enumerate(lines):
        stripped = line.strip()
        if not stripped:
            continue

        # 1. TypeScript (tsc)
        m = _TSC_PAREN_RE.match(line) or _TSC_COLON_RE.match(line)
        if m:
            if m.group("sev") == "error":
                _mark("tsc")
                _add_failure(
                    failures, seen, runner="tsc",
                    file_path=m.group("file"), line=int(m.group("line")), col=int(m.group("col")),
                    code=m.group("code"), message=m.group("msg"),
                )
            continue

        # 2. Ruff
        m = _RUFF_RE.match(stripped)
        if m:
            _mark("ruff")
            _add_failure(
                failures, seen, runner="ruff",
                file_path=m.group("file"), line=int(m.group("line")), col=int(m.group("col")),
                code=m.group("code"), message=m.group("msg"),
            )
            continue

        # 3. Mypy
        m = _MYPY_RE.match(stripped)
        if m:
            _mark("mypy")
            _add_failure(
                failures, seen, runner="mypy",
                file_path=m.group("file"), line=int(m.group("line")),
                col=int(m.group("col")) if m.group("col") else None,
                code=m.group("code") or "", message=m.group("msg"),
            )
            continue

        # 4. Pytest section & failure lines
        if re.match(r"^=+\s*FAILURES\s*=+$", stripped):
            in_pytest_failures = True
            _mark("pytest")
            continue
        if re.match(r"^=+\s*(?:short test summary info|ERRORS)\s*=+$", stripped, re.IGNORECASE):
            in_pytest_failures = False
            _mark("pytest")
            continue
        m_psum = _PYTEST_SUMMARY_RE.match(stripped)
        if m_psum and ("failed" in stripped.lower() or "passed" in stripped.lower() or "error" in stripped.lower()):
            if any(tok in stripped.lower() for tok in ("passed", "failed", "skipped", "error")):
                summary_lines.append(m_psum.group(1).strip())
                if "pytest" not in detected_runners and ("failed" in stripped.lower() or "passed" in stripped.lower()):
                    _mark("pytest")
        if in_pytest_failures:
            m_hdr = re.match(r"^_{3,}\s+(.+?)\s+_{3,}$", stripped)
            if m_hdr:
                current_pytest_test = m_hdr.group(1).strip()
                current_pytest_e_lines = []
                continue
            if line.startswith("E   "):
                current_pytest_e_lines.append(line[4:].strip())
                continue
            m_ploc = _PYTEST_LOC_RE.match(stripped)
            if m_ploc:
                _mark("pytest")
                _flush_pytest_loc(m_ploc.group("file"), int(m_ploc.group("line")), m_ploc.group("msg"))
                current_pytest_e_lines = []
                continue
        m_pfail = _PYTEST_FAILED_LINE_RE.match(stripped)
        if m_pfail and "::" in m_pfail.group("node"):
            _mark("pytest")
            node = m_pfail.group("node")
            file_part = node.split("::", 1)[0]
            msg_part = m_pfail.group("msg") or node
            # Only add summary entry if we didn't already capture exact file:line for this test file.
            already_has_line = any(
                f.get("runner") == "pytest" and f.get("file", "").replace("\\", "/").endswith(file_part.replace("\\", "/")) and f.get("line")
                and (node.split("::")[-1] in f.get("message", ""))
                for f in failures
            )
            if not already_has_line:
                _add_failure(failures, seen, runner="pytest", file_path=file_part, message=f"{node} - {msg_part}")
            continue

        # 5. Cargo / Rust
        m_cerr = _CARGO_ERR_RE.match(stripped)
        if m_cerr and m_cerr.group("sev") == "error":
            # Look ahead up to 3 lines for `--> file:line:col`
            loc_file, loc_line, loc_col = "", None, None
            for ahead in range(idx + 1, min(n, idx + 4)):
                ml = _CARGO_LOC_RE.match(lines[ahead])
                if ml:
                    loc_file, loc_line, loc_col = ml.group("file"), int(ml.group("line")), int(ml.group("col"))
                    break
            if loc_file or m_cerr.group("code"):
                _mark("cargo")
                _add_failure(
                    failures, seen, runner="cargo",
                    file_path=loc_file, line=loc_line, col=loc_col,
                    code=m_cerr.group("code") or "", message=m_cerr.group("msg"),
                )
                continue
        m_ctest = _CARGO_TEST_FAIL_RE.match(stripped)
        if m_ctest:
            _mark("cargo")
            _add_failure(failures, seen, runner="cargo", message=f"test {m_ctest.group('name')} FAILED")
            continue

        # 6. Go test / build
        m_go_hdr = _GO_FAIL_HDR_RE.match(stripped)
        if m_go_hdr:
            _mark("go")
            tname = m_go_hdr.group("name")
            found_loc = False
            for ahead in range(idx + 1, min(n, idx + 8)):
                ml = _GO_LOC_RE.match(lines[ahead])
                if ml:
                    _add_failure(
                        failures, seen, runner="go",
                        file_path=ml.group("file"), line=int(ml.group("line")),
                        message=f"{tname}: {ml.group('msg')}",
                    )
                    found_loc = True
            if not found_loc:
                _add_failure(failures, seen, runner="go", message=f"FAIL: {tname}")
            continue
        m_goc = _GO_COMPILE_RE.match(stripped)
        if m_goc and not stripped.startswith(("ok ", "? ")):
            _mark("go")
            _add_failure(
                failures, seen, runner="go",
                file_path=m_goc.group("file"), line=int(m_goc.group("line")),
                col=int(m_goc.group("col")) if m_goc.group("col") else None,
                message=m_goc.group("msg"),
            )
            continue

        # 7. ESLint
        if _ESLINT_FILE_RE.match(stripped) and idx + 1 < n and _ESLINT_ITEM_RE.match(lines[idx + 1]):
            current_eslint_file = stripped
            continue
        m_es = _ESLINT_ITEM_RE.match(line)
        if m_es and current_eslint_file and m_es.group("sev") == "error":
            _mark("eslint")
            _add_failure(
                failures, seen, runner="eslint",
                file_path=current_eslint_file, line=int(m_es.group("line")), col=int(m_es.group("col")),
                code=m_es.group("code"), message=m_es.group("msg"),
            )
            continue

        native = _MSBUILD_RE.match(stripped)
        if native:
            code = native["code"].upper()
            runner = "csc" if code.startswith("CS") else ("msbuild" if code.startswith("MSB") else "msvc")
            _mark(runner)
            _add_failure(failures, seen, runner=runner, file_path=native["file"], line=native["line"],
                         col=native["col"], code=code, message=native["msg"])
            continue
        ps = _PS_LOC_RE.match(stripped)
        if ps:
            _mark("powershell")
            msg = lines[idx - 1].strip() if idx and lines[idx - 1].strip() else stripped
            _add_failure(failures, seen, runner="powershell", file_path=ps["file"], line=ps["line"],
                         col=ps["col"], message=msg)
            continue

        test = _NODE_TEST_RE.match(stripped)
        if test and test["name"] != "failing tests:":
            _mark("node-test")
            loc = None
            for following in lines[idx + 1:idx + 26]:
                following = following.strip()
                if _NODE_TEST_RE.match(following):
                    break
                if following.startswith("location:"):
                    loc = _NODE_FILE_RE.match(following[len("location:"):].strip().strip("'\""))
                else:
                    loc = _JS_STACK_LOC_RE.search(following)
                if loc and "node_modules" not in loc["file"]:
                    break
                loc = None
            _add_failure(failures, seen, runner="node-test", message=test["name"],
                         file_path=loc["file"] if loc else "", line=loc["line"] if loc else None,
                         col=loc["col"] if loc else None)
            continue

        # 8. Vitest / Jest
        m_vf = _VITEST_FAIL_HDR_RE.match(line)
        if m_vf and any(tok in line for tok in (".test.", ".spec.", " › ", " > ", "FAIL ")):
            _mark("vitest")
            title = m_vf.group(1).strip()
            loc_file, loc_line, loc_col, err_msg = "", None, None, ""
            for ahead in range(idx + 1, min(n, idx + 15)):
                al = lines[ahead].strip()
                if not err_msg and any(k in al for k in ("AssertionError", "Error:", "Expected", "expected")):
                    err_msg = al[:180]
                ml = _JS_STACK_LOC_RE.search(al)
                if ml and "node_modules" not in ml.group("file"):
                    loc_file, loc_line, loc_col = ml.group("file"), int(ml.group("line")), int(ml.group("col"))
                    break
            if loc_file or err_msg:
                _add_failure(
                    failures, seen, runner="vitest",
                    file_path=loc_file, line=loc_line, col=loc_col,
                    message=f"{title}: {err_msg}" if err_msg else title,
                )
            continue

        # 9. Python tracebacks (outside pytest structured failure blocks)
        if not in_pytest_failures and stripped.startswith("Traceback (most recent call last):"):
            _mark("python")
            last_file, last_line, exc_code, exc_msg = "", None, "", ""
            for ahead in range(idx + 1, min(n, idx + 40)):
                al = lines[ahead]
                mf = _PY_TB_FILE_RE.match(al)
                if mf:
                    last_file, last_line = mf.group("file"), int(mf.group("line"))
                    continue
                me = _PY_EXC_RE.match(al.strip())
                if me:
                    exc_code, exc_msg = me.group("code"), me.group("msg")
                    break
            if last_file or exc_code:
                _add_failure(
                    failures, seen, runner="python",
                    file_path=last_file, line=last_line,
                    code=exc_code, message=exc_msg or "Traceback",
                )
            continue

        # 10. Node.js standalone stack traces
        m_ne = _NODE_ERR_RE.match(stripped)
        if m_ne:
            loc_file, loc_line, loc_col = "", None, None
            if m_ne["code"] == "SyntaxError":
                for prev in reversed(lines[max(0, idx - 5):idx]):
                    location = _NODE_FILE_RE.match(prev.strip())
                    if location:
                        loc_file, loc_line, loc_col = location["file"], location["line"], location["col"]
                        break
            for ahead in range(idx + 1, min(n, idx + 10)):
                if loc_file or _NODE_ERR_RE.match(lines[ahead].strip()):
                    break
                ml = _JS_STACK_LOC_RE.search(lines[ahead])
                if ml and "node_modules" not in ml.group("file"):
                    loc_file, loc_line, loc_col = ml.group("file"), int(ml.group("line")), int(ml.group("col"))
                    break
            if loc_file:
                _mark("node")
                _add_failure(
                    failures, seen, runner="node",
                    file_path=loc_file, line=loc_line, col=loc_col,
                    code=m_ne.group("errno") or m_ne.group("code"), message=m_ne.group("msg"),
                )

    return detected_runners, failures, summary_lines


def _format_failure_line(item):
    loc = ""
    if item.get("file"):
        loc = item["file"]
        if item.get("line") is not None:
            loc += f":{item['line']}"
            if item.get("col") is not None:
                loc += f":{item['col']}"
    prefix = f"[{item.get('runner', 'err')}]"
    code = f" {item['code']}" if item.get("code") else ""
    msg = item.get("message", "")
    parts = [p for p in (prefix, loc, code.strip(), msg) if p]
    return " ".join(parts)


def slice_diagnostics(raw_text, exit_code=None, *, max_chars=3000, include_compact_text=False):
    """Strip ANSI/\\r noise and compress large build/test logs into a compact <= max_chars structured summary."""
    budget = max(400, int(max_chars or 3000))
    cleaned = clean_terminal_output(raw_text or "")
    lines = cleaned.splitlines()
    runners, failures, summaries = _extract_all(lines)

    runner_label = "+".join(runners) if runners else "generic"
    if summaries:
        summary_line = " | ".join(dict.fromkeys(summaries))[:240]
    elif failures:
        summary_line = f"{runner_label}: {len(failures)} failure(s)"
    elif exit_code is not None and exit_code != 0:
        # Grab last non-empty error-looking lines
        tail_err = [ln.strip() for ln in lines if ln.strip() and re.search(r"(?:error|fail|exception|panic|fatal)", ln, re.I)]
        summary_line = (tail_err[-1] if tail_err else (lines[-1].strip() if lines else f"exit_code={exit_code}"))[:240]
    else:
        summary_line = (lines[-1].strip() if lines else "ok")[:240]

    result = {
        "runner": runner_label,
        "exit_code": exit_code,
        "summary_line": summary_line,
        "error_count": len(failures),
        "failures": failures[:20],
        "raw_chars": len(raw_text or ""),
        "sliced_chars": 0,
    }
    if include_compact_text:
        header = f"[{runner_label} exit={exit_code}]" if exit_code is not None else f"[{runner_label}]"
        if failures:
            details = [_format_failure_line(item) for item in failures[:25]]
        else:
            errors = [ln.strip()[:200] for ln in lines if re.search(r"error|fail|exception|traceback|panic|fatal", ln, re.I)]
            details = errors[:12] or [ln.strip()[:200] for ln in lines[-12:] if ln.strip()]
        formatted = "\n".join([f"{header} {summary_line}", *details])
        result["compact_text"] = formatted if len(formatted) <= budget else formatted[:budget - 14] + "… [truncated]"
    while True:
        size = len(json.dumps(result, ensure_ascii=False))
        compact = result.get("compact_text", "")
        used = len(compact) if include_compact_text else size
        if size <= budget and result["sliced_chars"] == used:
            break
        result["sliced_chars"] = used
        if size <= budget:
            continue
        if len(compact) > 160:
            result["compact_text"] = compact[:max(120, len(compact) - (size-budget) - 1)] + "…"
        elif result["failures"]:
            result["failures"].pop()
        elif result["summary_line"]:
            result["summary_line"] = result["summary_line"][:max(0, len(result["summary_line"]) - (size-budget))]
        else:
            break
    return result
