"""Read project source, symbols and Git changes, and apply version-checked text edits."""
import ast
import codecs
import difflib
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import time
import uuid
from contextlib import closing, contextmanager, nullcontext
from pathlib import Path
from threading import Lock, Timer

from ignore_rules import GitIgnoreMatcher, extend_rules, is_default_omit_dir, is_ignored, load_gitignore_rules
from job_lock import Busy, locked_paths
from project_space import (allows_finance_auto, authorized_unbound_path, canonical_path_locks,
                           current_root, display_path, effective_runtime_policy, folder_key,
                           git_repo_lock, is_blocked_reparse, is_credential_path, is_full_access,
                           is_protected_path, is_read_blocked_path, path_access_scope,
                           state_directory, working_path, workstation_mode)

_TRANSIENT_WINERRORS = (5, 32, 33)


def _retry_win_lock(fn, *args, attempts=6, **kwargs):
    """Bounded retry on Windows transient file-lock errors (ACCESS_DENIED, SHARING_VIOLATION, LOCK_VIOLATION)."""
    for attempt in range(attempts):
        try:
            return fn(*args, **kwargs)
        except (PermissionError, OSError) as exc:
            if attempt == attempts - 1 or getattr(exc, "winerror", None) not in _TRANSIENT_WINERRORS:
                raise
            time.sleep(0.02 * (attempt + 1))


def project_path(root, value, *, desktop=None, base=None, allow_git_read=False, access=None):
    if root is None:
        path = authorized_unbound_path(value, desktop=desktop, base=base, access=access)
    else:
        path = working_path(root, value, desktop, access=access)
    if not allow_git_read and ".git" in {part.lower() for part in path.parts}:
        raise ValueError("请选择 Git 工作区中的源文件")
    return path


def extract_checkpoint_session_meta(args):
    """Extract normalized session metadata (run_id, chat_session_id, worker_id) for Conflict #14 checkpoint scoping."""
    if not isinstance(args, dict):
        return {}
    out = {}
    for canonical, keys in (
        ("run_id", ("_run_id", "run_id", "runId")),
        ("chat_session_id", ("_chat_session_id", "chat_session_id", "chatSessionId")),
        ("worker_id", ("_worker_id", "worker_id", "workerId")),
    ):
        for k in keys:
            val = args.get(k)
            if isinstance(val, str):
                cleaned = val.strip()
                if cleaned and cleaned.lower() not in ("default", "none", "null"):
                    out[canonical] = cleaned[:128]
                    break
    return out


def _resolve_in_directory(root, directory, raw_path, *, prefer_dir=False, allow_git_read=False):
    """Resolve raw_path relative to directory (when directory != root and raw_path is relative), falling back to root."""
    if (isinstance(raw_path, str) and raw_path.strip() and directory != root
            and not Path(raw_path).is_absolute()
            and not re.match(r"^(?:project|desktop|downloads|documents|temp):", raw_path, re.IGNORECASE)):
        candidate = project_path(root, str(directory / raw_path), allow_git_read=allow_git_read)
        if candidate.exists():
            return candidate
        fallback = project_path(root, raw_path, allow_git_read=allow_git_read)
        if fallback.exists() and (not prefer_dir or fallback.is_relative_to(directory)):
            return fallback
        return candidate
    return project_path(root, raw_path, allow_git_read=allow_git_read)


def _check_patch_write_access():
    if workstation_mode() == "readonly":
        raise ValueError("当前电脑权限为只读，无法应用代码补丁")
    stop_file = Path(__file__).resolve().parents[1] / "desktop-stop.txt"
    try:
        stop_file.stat()
        stopped = True
    except FileNotFoundError:
        stopped = False
    except OSError:
        stopped = True
    if stopped:
        raise ValueError("桌面操作已急停")


def number(value, low, high, name):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{name} 应在 {low} 到 {high} 之间")
    return value


def encode_edit_text(value, encoding, filename):
    try:
        return value.encode(encoding)
    except UnicodeEncodeError as exc:
        raise ValueError(f"{filename} 的修改内容无法用 {encoding} 编码（字符位置 {exc.start + 1}）") from None


def sha(data):
    return hashlib.sha256(data).hexdigest()


SOURCE_INLINE_MAX_BYTES = 4 * 1024 * 1024
SOURCE_FULL_MAX_BYTES = 16 * 1024 * 1024


def _detect_source_encoding(path):
    """Detect text source encoding + BOM from a bounded 64 KiB head sample, rejecting binary NULs."""
    with path.open("rb") as stream:
        sample = stream.read(65536)
    partial_tail = len(sample) == 65536
    for bom, encoding in ((codecs.BOM_UTF8, "utf-8"), (codecs.BOM_UTF16_LE, "utf-16-le"),
                          (codecs.BOM_UTF16_BE, "utf-16-be"), (b"", "utf-8"), (b"", "gb18030")):
        if not sample.startswith(bom):
            continue
        payload = sample[len(bom):]
        if encoding in ("utf-16-le", "utf-16-be"):
            even = payload[:len(payload) - (len(payload) % 2)]
            try:
                decoded = even.decode(encoding)
            except UnicodeDecodeError:
                if bom:
                    raise
                continue
        else:
            max_trim = min(4, len(payload)) if partial_tail else 0
            decoded = None
            last_err = None
            for trim in range(max_trim + 1):
                candidate = payload[:len(payload) - trim] if trim else payload
                try:
                    decoded = candidate.decode(encoding)
                    break
                except UnicodeDecodeError as exc:
                    last_err = exc
            if decoded is None:
                if bom and last_err is not None:
                    raise last_err
                continue
        if "\0" not in decoded:
            return encoding, bom
    raise ValueError(f"{path.name} 不是支持的文本源文件")


def iter_source_lines(path, *, start_line=1, end_line=None):
    """Yield (lineno, line_text) streaming in O(1) RAM regardless of file size."""
    encoding, bom = _detect_source_encoding(path)
    bom_len = len(bom)
    with path.open("rb") as raw_fh:
        if bom_len:
            raw_fh.seek(bom_len)
        wrapper = io.TextIOWrapper(raw_fh, encoding=encoding, errors="replace", newline=None)
        try:
            for lineno, ln in enumerate(wrapper, 1):
                if lineno < start_line:
                    continue
                if end_line is not None and lineno > end_line:
                    break
                yield lineno, ln
        finally:
            wrapper.detach()


def source(path, *, start_line=None, end_line=None, max_bytes=None):
    """Read text source file with bounded/streaming line-range support (no hard 4 MiB read rejection)."""
    if start_line is not None or end_line is not None:
        s = max(1, int(start_line)) if start_line is not None else 1
        e = int(end_line) if end_line is not None else None
        if e is not None and e < s:
            raise ValueError("end_line 不能小于 start_line")
        byte_cap = max(1024, int(max_bytes)) if max_bytes is not None else SOURCE_INLINE_MAX_BYTES
        encoding, bom = _detect_source_encoding(path)
        bom_len = len(bom)
        chunks = []
        used_bytes = 0
        with path.open("rb") as raw_fh:
            if bom_len:
                raw_fh.seek(bom_len)
            wrapper = io.TextIOWrapper(raw_fh, encoding=encoding, errors="replace", newline=None)
            try:
                for lineno, ln in enumerate(wrapper, 1):
                    if lineno < s:
                        continue
                    if e is not None and lineno > e:
                        break
                    enc_len = len(ln.encode("utf-8", errors="ignore"))
                    if chunks and used_bytes + enc_len > byte_cap:
                        break
                    if not chunks and enc_len > byte_cap:
                        chunks.append(ln.encode("utf-8")[:byte_cap].decode("utf-8", errors="ignore"))
                        break
                    chunks.append(ln)
                    used_bytes += enc_len
            finally:
                wrapper.detach()
        value = "".join(chunks)
        raw_slice = (bom if s == 1 else b"") + value.encode(encoding, errors="replace")
        return raw_slice, value, encoding, bom

    if max_bytes is not None:
        byte_cap = max(1024, int(max_bytes))
        encoding, bom = _detect_source_encoding(path)
        bom_len = len(bom)
        chunks = []
        used_bytes = 0
        with path.open("rb") as raw_fh:
            if bom_len:
                raw_fh.seek(bom_len)
            wrapper = io.TextIOWrapper(raw_fh, encoding=encoding, errors="replace", newline=None)
            try:
                for ln in wrapper:
                    enc_len = len(ln.encode("utf-8", errors="ignore"))
                    if chunks and used_bytes + enc_len > byte_cap:
                        break
                    chunks.append(ln)
                    used_bytes += enc_len
            finally:
                wrapper.detach()
        value = "".join(chunks)
        raw_slice = bom + value.encode(encoding, errors="replace")
        return raw_slice, value, encoding, bom

    raw_chunks = []
    total_read = 0
    with path.open("rb") as stream:
        while True:
            block = stream.read(65536)
            if not block:
                break
            total_read += len(block)
            if total_read > SOURCE_FULL_MAX_BYTES:
                raise ValueError(f"{path.name} 超过整文件读取上限 16 MiB，请传 start_line/end_line 流式分段读取")
            raw_chunks.append(block)
    raw = b"".join(raw_chunks)
    for bom, encoding in ((codecs.BOM_UTF8, "utf-8"), (codecs.BOM_UTF16_LE, "utf-16-le"),
                          (codecs.BOM_UTF16_BE, "utf-16-be"), (b"", "utf-8"), (b"", "gb18030")):
        if raw.startswith(bom):
            try:
                value = raw[len(bom):].decode(encoding)
            except UnicodeDecodeError:
                if bom:
                    raise
                continue
            if "\0" not in value:
                return raw, value, encoding, bom
    raise ValueError(f"{path.name} 不是支持的文本源文件")


def git_page(directory, arguments, offset=0, limit=10000, *, timeout=30):
    git = shutil.which("git.exe") or shutil.which("git")
    if not git:
        return {"available": False, "reason": "未找到 Git"}
    command = [git, "--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false",
               "-c", "core.quotePath=false", "-c", "color.ui=false", "-C", str(directory), *arguments]
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never", "GIT_LITERAL_PATHSPECS": "1"}
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          env=env, creationflags=subprocess.CREATE_NO_WINDOW) as child:
        timer = Timer(timeout, child.kill)
        timer.start()
        try:
            # Read only the requested page, including one extra character to detect continuation.
            with io.TextIOWrapper(child.stdout, encoding="utf-8", errors="replace") as stream:
                remaining = offset
                while remaining:
                    skipped = stream.read(min(remaining, 8192))
                    if not skipped:
                        break
                    remaining -= len(skipped)
                text = stream.read(limit + 1)
                more = len(text) > limit
                if more:
                    child.kill()
            code = child.wait()
        finally:
            timer.cancel()
    if code and not more:
        return {"available": False, "reason": text.strip()[:500] or f"Git exit {code}"}
    return {"available": True, "text": text[:limit], "next_offset": offset + limit if more else None}


_SYMBOL_EXT_LANG = {
    ".py": "python", ".pyw": "python", ".pyi": "python",
    ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
    ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".vue": "vue", ".svelte": "svelte",
    ".go": "go",
    ".rs": "rust",
    ".cs": "csharp",
    ".java": "java",
    ".c": "c", ".h": "c", ".cpp": "cpp", ".hpp": "cpp", ".cc": "cpp", ".cxx": "cpp",
    ".rb": "ruby",
    ".php": "php",
    ".kt": "kotlin",
    ".swift": "swift",
    ".sql": "sql",
    ".ps1": "powershell", ".sh": "shell", ".proto": "protobuf",
    ".md": "markdown",
}
_CONTROL_KEYWORDS = frozenset({
    "if", "else", "for", "while", "switch", "catch", "try", "finally", "return",
    "throw", "new", "delete", "typeof", "void", "case", "default", "do", "yield",
    "await", "import", "export", "from", "using", "lock", "fixed", "checked", "unchecked",
    "foreach", "when", "where", "get", "set", "add", "remove", "sizeof", "nameof",
})
_JS_REGEX_PREV_KEYWORDS = frozenset({
    "return", "case", "throw", "in", "of", "typeof", "void", "delete",
    "yield", "await", "new", "else", "do", "instanceof",
})
_JS_REGEX_PREV_CHARS = frozenset("([{,;=!:?&|^~+-*%<>")


def _strip_c_style_comments_keep_lines(text, lang="c"):
    """Replace /* ... */, // ..., string literals, and JS regex literals with spaces while preserving line numbers.
    Language-aware for Rust lifetimes ('a, 'static, '_) and JS/TS regex literals (/foo'bar/) & template literals."""
    out = []
    i = 0
    n = len(text)
    in_str = None
    is_rust = lang == "rust"
    is_js = lang in ("javascript", "typescript", "vue", "svelte")
    # Track template literal nesting: each entry is the brace depth inside `${ ... }`
    tmpl_brace_stack = []
    prev_non_ws = ""
    prev_word = ""

    def _can_start_js_regex():
        if not prev_non_ws:
            return True
        if prev_non_ws in _JS_REGEX_PREV_CHARS:
            return True
        if prev_word in _JS_REGEX_PREV_KEYWORDS:
            return True
        return False

    while i < n:
        ch = text[i]
        if in_str:
            if is_js and in_str == "`" and ch == "$" and i + 1 < n and text[i + 1] == "{":
                out.append("  ")
                tmpl_brace_stack.append(1)
                in_str = None
                prev_non_ws = "{"
                prev_word = ""
                i += 2
                continue
            out.append("\n" if ch == "\n" else " ")
            if ch == "\\" and i + 1 < n:
                out.append("\n" if text[i + 1] == "\n" else " ")
                i += 2
                continue
            if ch == in_str:
                in_str = None
                prev_non_ws = ch
                prev_word = ""
            i += 1
            continue

        # Resume template literal when matching `}` closes `${ ... }`
        if is_js and tmpl_brace_stack:
            if ch == "{":
                tmpl_brace_stack[-1] += 1
            elif ch == "}":
                tmpl_brace_stack[-1] -= 1
                if tmpl_brace_stack[-1] == 0:
                    tmpl_brace_stack.pop()
                    out.append(" ")
                    in_str = "`"
                    i += 1
                    continue

        # Line comment //
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            nl = text.find("\n", i + 2)
            if nl < 0:
                out.append(" " * (n - i))
                break
            out.append(" " * (nl - i))
            i = nl
            continue

        # Block comment /* ... */
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            stop = n if end < 0 else end + 2
            segment = text[i:stop]
            out.append("".join("\n" if c == "\n" else " " for c in segment))
            i = stop
            continue

        # JS/TS regex literal /.../flags (must not open string literals on inner quotes!)
        if is_js and ch == "/" and _can_start_js_regex():
            j = i + 1
            in_class = False
            closed = False
            while j < n and text[j] != "\n":
                rc = text[j]
                if rc == "\\" and j + 1 < n and text[j + 1] != "\n":
                    j += 2
                    continue
                if rc == "[" and not in_class:
                    in_class = True
                    j += 1
                    continue
                if rc == "]" and in_class:
                    in_class = False
                    j += 1
                    continue
                if rc == "/" and not in_class:
                    j += 1
                    while j < n and text[j].isalpha():
                        j += 1
                    closed = True
                    break
                j += 1
            if closed:
                out.append(" " * (j - i))
                prev_non_ws = "/"
                prev_word = ""
                i = j
                continue

        # Rust raw string literals: r"...", r#"..."#, br#"..."#
        if is_rust and (ch == "r" or (ch == "b" and i + 1 < n and text[i + 1] == "r")):
            start_r = i + (2 if ch == "b" else 1)
            hashes = 0
            k = start_r
            while k < n and text[k] == "#":
                hashes += 1
                k += 1
            if k < n and text[k] == '"' and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")):
                end_delim = '"' + ("#" * hashes)
                end_pos = text.find(end_delim, k + 1)
                stop = n if end_pos < 0 else end_pos + len(end_delim)
                segment = text[i:stop]
                out.append("".join("\n" if c == "\n" else " " for c in segment))
                prev_non_ws = '"'
                prev_word = ""
                i = stop
                continue

        # Rust single quote: distinguish char literals ('x', '\n', '\u{...}') from lifetimes ('a, 'static, '_)
        if ch == "'" and is_rust:
            if i + 1 < n and text[i + 1] == "\\":
                # Escaped char literal like '\n', '\'', '\\', '\x7f', '\u{1F600}'
                j = i + 2
                if j < n:
                    j += 1
                while j < n and text[j] not in ("'", "\n") and (j - i) <= 16:
                    j += 1
                if j < n and text[j] == "'":
                    out.append(" " * (j + 1 - i))
                    prev_non_ws = "'"
                    prev_word = ""
                    i = j + 1
                    continue
            elif i + 2 < n and text[i + 2] == "'" and text[i + 1] != "\n":
                # Single-character literal like 'a', '"', '/'
                out.append("   ")
                prev_non_ws = "'"
                prev_word = ""
                i += 3
                continue
            # Otherwise it is a Rust lifetime ('a, 'static, '_): preserve verbatim, NEVER open string!
            out.append("'")
            prev_non_ws = "'"
            prev_word = ""
            i += 1
            continue

        if ch in ('"', "'", "`"):
            if is_rust and ch == "`":
                out.append(ch)
                i += 1
                continue
            in_str = ch
            out.append(" ")
            i += 1
            continue

        out.append(ch)
        if not ch.isspace():
            if ch.isalnum() or ch in ("_", "$"):
                if i > 0 and (text[i - 1].isalnum() or text[i - 1] in ("_", "$")):
                    prev_word += ch
                else:
                    prev_word = ch
            else:
                prev_word = ""
            prev_non_ws = ch
        i += 1
    return "".join(out)


def _brace_end_line(cleaned_lines, start_line):
    """Find the 1-based closing brace line for a block starting at start_line (1-based)."""
    total = len(cleaned_lines)
    idx = max(0, start_line - 1)
    if idx >= total:
        return start_line
    depth = 0
    opened = False
    for cur in range(idx, total):
        ln = cleaned_lines[cur]
        for ch in ln:
            if ch == "{":
                depth += 1
                opened = True
            elif ch == "}":
                if opened:
                    depth -= 1
                    if depth <= 0:
                        return cur + 1
            elif ch == ";" and not opened:
                return cur + 1
        # If no opening brace appeared within 6 header lines, assume single-line declaration/arrow fn.
        if not opened and (cur - idx) >= 6:
            return start_line
    return total if opened else start_line


def _one_line_signature(orig_lines, start_line, last_line=None):
    """Extract a compact 1-line declaration signature from the original source line."""
    if not orig_lines or start_line < 1 or start_line > len(orig_lines):
        return ""
    raw = " ".join(orig_lines[start_line - 1:last_line or start_line]).strip()
    # Strip trailing block opener or inline body after `{`
    if "{" in raw:
        before = raw.split("{", 1)[0].strip()
        if before:
            raw = before
    raw = re.sub(r"\s+", " ", raw).rstrip(";").strip()
    return raw[:120]


def _extract_python_symbols(text):
    symbols = []
    try:
        tree = ast.parse(text)
    except SyntaxError:
        # Fallback regex if file has incomplete syntax mid-edit
        for lineno, line in enumerate(text.splitlines(), 1):
            m = re.match(r"^(\s*)(?:(async)\s+)?(def|class)\s+([A-Za-z_]\w*)", line)
            if m:
                indent, is_async, kw, name = m.groups()
                kind = "class" if kw == "class" else ("async_method" if (is_async and indent) else ("method" if indent else ("async_function" if is_async else "function")))
                symbols.append({"name": name, "kind": kind, "line": lineno, "end_line": lineno, "signature": line.strip()[:120]})
        return symbols

    def visit(body, parent=None):
        for node in body:
            if isinstance(node, ast.ClassDef):
                entry = {
                    "name": node.name,
                    "kind": "class",
                    "line": node.lineno,
                    "end_line": getattr(node, "end_lineno", node.lineno),
                }
                if parent:
                    entry["parent"] = parent
                symbols.append(entry)
                visit(node.body, parent=f"{parent}.{node.name}" if parent else node.name)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                is_async = isinstance(node, ast.AsyncFunctionDef)
                kind = (
                    ("async_method" if is_async else "method")
                    if parent
                    else ("async_function" if is_async else "function")
                )
                arg_names = [a.arg for a in node.args.posonlyargs + node.args.args]
                if node.args.vararg:
                    arg_names.append("*" + node.args.vararg.arg)
                arg_names.extend(a.arg for a in node.args.kwonlyargs)
                if node.args.kwarg:
                    arg_names.append("**" + node.args.kwarg.arg)
                entry = {
                    "name": node.name,
                    "kind": kind,
                    "line": node.lineno,
                    "end_line": getattr(node, "end_lineno", node.lineno),
                    "signature": f"({', '.join(arg_names[:12])})",
                }
                if parent:
                    entry["parent"] = parent
                symbols.append(entry)

            elif parent is None and isinstance(node, (ast.If, ast.With, ast.AsyncWith, ast.Try, getattr(ast, "TryStar", ast.Try))):
                visit(node.body)
                for handler in getattr(node, "handlers", []):
                    visit(handler.body)
                visit(getattr(node, "orelse", []))
                visit(getattr(node, "finalbody", []))

    visit(tree.body)
    return symbols


def _declaration_header(lines, start):
    """Join a declaration and at most six following physical lines through its opener."""
    header = lines[start]
    last = start
    while last < min(start + 6, len(lines) - 1) and not any(ch in header for ch in "{};"):
        last += 1
        header += "\n" + lines[last].strip()
    return header, last


def _extract_js_ts_symbols(text, *, lang="typescript", line_offset=0):
    cleaned = _strip_c_style_comments_keep_lines(text, lang=lang)
    orig_lines = text.splitlines()
    lines = cleaned.splitlines()
    symbols = []
    seen = set()
    classes = []
    consumed = 0
    brace_depth = 0
    re_class = re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)")
    re_iface = re.compile(r"^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)")
    re_type = re.compile(r"^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=")
    re_enum = re.compile(r"^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)")
    re_func = re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:(async)\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(")
    re_var_fn = re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:(async)\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)")
    re_method = re.compile(r"^\s+(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{;]+)?\{")

    def _add(name, kind, lineno, parent=None, name_offset=0):
        entry = {
            "name": name,
            "kind": kind,
            "line": lineno + line_offset,
            "end_line": _brace_end_line(lines, lineno) + line_offset,
            "signature": _one_line_signature(orig_lines, lineno, last + 1),
        }
        if parent:
            entry["parent"] = parent
        extra_lines = header.count("\n", 0, name_offset)
        if extra_lines:
            entry["name_line"] = entry["line"] + extra_lines
        symbols.append(entry)

    for lineno, line in enumerate(lines, 1):
        while classes and classes[-1][2] < lineno:
            classes.pop()
        at_method_depth = bool(classes and brace_depth == classes[-1][1])
        header, last = line, lineno - 1
        if lineno > consumed and line.strip() and (at_method_depth or re.match(r"^\s*(?:export|async|function|const|var|let|class)\b", line)):
            header, last = _declaration_header(lines, lineno - 1)
        m = re_class.match(header) if lineno > consumed else None
        if m:
            name = m.group(1)
            _add(name, "class", lineno, name_offset=m.start(1))
            consumed = last + 1
            seen.add((name, lineno))
            if "{" in header:
                classes.append((name, brace_depth + 1, symbols[-1]["end_line"] - line_offset))
        elif (m := re_iface.match(line)):
            _add(m.group(1), "interface", lineno)
        elif (m := re_type.match(line)):
            _add(m.group(1), "type", lineno)
        elif (m := re_enum.match(line)):
            _add(m.group(1), "enum", lineno)
        elif lineno > consumed and (m := re_func.match(header)):
            kind = "async_function" if m.group(1) else "function"
            _add(m.group(2), kind, lineno, name_offset=m.start(2))
            consumed = max(consumed, lineno + header.count("\n", 0, m.end()))
        elif lineno > consumed and (m := re_var_fn.match(header)):
            kind = "async_function" if m.group(2) else "function"
            _add(m.group(1), kind, lineno, name_offset=m.start(1))
            consumed = max(consumed, lineno + header.count("\n", 0, m.end()))
        elif lineno > consumed and at_method_depth and (m := re_method.match(header)):
            name = m.group(1)
            if name not in _CONTROL_KEYWORDS and (name, lineno) not in seen:
                _add(name, "method", lineno, parent=classes[-1][0], name_offset=m.start(1))
                seen.add((name, lineno))
                consumed = last + 1
        brace_depth += line.count("{") - line.count("}")
    return symbols


def _extract_sfc_symbols(text, lang):
    """Extract symbols from Vue / Svelte single-file component <script> blocks preserving line numbers."""
    symbols = []
    for m in re.finditer(r"<script\b[^>]*>(.*?)</script>", text, re.IGNORECASE | re.DOTALL):
        body = m.group(1)
        offset = text.count("\n", 0, m.start(1))
        symbols.extend(_extract_js_ts_symbols(body, lang=lang, line_offset=offset))
    return symbols


def _extract_go_symbols(text):
    cleaned = _strip_c_style_comments_keep_lines(text, lang="go")
    orig_lines = text.splitlines()
    lines = cleaned.splitlines()
    symbols = []
    re_method = re.compile(r"^\s*func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_]\w*)\s*\)\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(")
    re_func = re.compile(r"^\s*func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(")
    re_type = re.compile(r"^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+(struct|interface|\w+)")
    for lineno, line in enumerate(lines, 1):
        if (m := re_method.match(line)):
            symbols.append({
                "name": m.group(2), "kind": "method", "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
                "parent": m.group(1),
            })
        elif (m := re_func.match(line)):
            symbols.append({
                "name": m.group(1), "kind": "function", "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
            })
        elif (m := re_type.match(line)):
            raw_kind = m.group(2)
            kind = raw_kind if raw_kind in ("struct", "interface") else "type"
            symbols.append({
                "name": m.group(1), "kind": kind, "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
            })
    return symbols


def _extract_rust_symbols(text):
    cleaned = _strip_c_style_comments_keep_lines(text, lang="rust")
    orig_lines = text.splitlines()
    lines = cleaned.splitlines()
    symbols = []
    re_fn = re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:(async)\s+)?(?:unsafe\s+)?(?:extern\s+(?:\"[^\"]*\"\s+)?)?fn\s+([A-Za-z_]\w*)")
    re_item = re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod|type)\s+([A-Za-z_]\w*)")
    re_impl = re.compile(r"^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>' ,&]*?\s+for\s+)?([A-Za-z_]\w*)")
    current_impl = None
    impl_depth = 0
    brace_depth = 0
    for lineno, line in enumerate(lines, 1):
        if (m := re_impl.match(line)):
            current_impl = m.group(1)
            impl_depth = brace_depth + line.count("{") - line.count("}")
            symbols.append({
                "name": current_impl, "kind": "impl", "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
            })
        elif (m := re_item.match(line)):
            symbols.append({
                "name": m.group(2), "kind": m.group(1), "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
            })
        elif (m := re_fn.match(line)):
            is_async, name = bool(m.group(1)), m.group(2)
            entry = {
                "name": name,
                "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
            }
            if current_impl and brace_depth >= impl_depth:
                entry["kind"] = "async_method" if is_async else "method"
                entry["parent"] = current_impl
            else:
                entry["kind"] = "async_function" if is_async else "function"
            symbols.append(entry)
        brace_depth += line.count("{") - line.count("}")
        if current_impl and brace_depth < impl_depth:
            current_impl = None
    return symbols


def _extract_csharp_java_c_symbols(text, lang):
    cleaned = _strip_c_style_comments_keep_lines(text, lang=lang)
    orig_lines = text.splitlines()
    lines = cleaned.splitlines()
    symbols = []
    re_type = re.compile(r"^\s*(?:(?:public|private|protected|internal|static|abstract|sealed|partial|final|readonly|ref)\s+)*(class|struct|interface|enum|record|namespace)\s+([A-Za-z_][\w.]*)")
    re_method = re.compile(r"^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|inline|constexpr|const|final|synchronized)\s+)*(?:[\w<>\[\]?.,:*&\s]+?)\s+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?:where\s+[^{]+)?(?:\{|=>)")
    types = []
    consumed = 0
    brace_depth = 0
    for lineno, line in enumerate(lines, 1):
        while types and types[-1][2] < lineno:
            types.pop()
        if (m := re_type.match(line)):
            kind, name = m.group(1), m.group(2)
            symbols.append({
                "name": name, "kind": kind, "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
            })
            if kind != "namespace":
                header, _ = _declaration_header(lines, lineno - 1)
                if "{" in header:
                    types.append((name, brace_depth + 1, symbols[-1]["end_line"]))
        elif lineno > consumed and (not types or brace_depth == types[-1][1]) and re.match(r"^\s*[\w]", line):
            header, last = _declaration_header(lines, lineno - 1)
            m = re_method.match(header)
            if m and m.group(1) not in _CONTROL_KEYWORDS and line.strip().split()[0] not in _CONTROL_KEYWORDS:
                name = m.group(1)
                consumed = last + 1
                entry = {
                    "name": name,
                    "kind": "method" if types else "function",
                    "line": lineno,
                    "end_line": _brace_end_line(lines, lineno),
                    "signature": _one_line_signature(orig_lines, lineno, last + 1),
                }
                extra_lines = header.count("\n", 0, m.start(1))
                if extra_lines:
                    entry["name_line"] = lineno + extra_lines
                if types:
                    entry["parent"] = types[-1][0]
                symbols.append(entry)
        brace_depth += line.count("{") - line.count("}")
    return symbols


def _extract_ruby_symbols(text):
    symbols = []
    orig_lines = text.splitlines()
    re_cls = re.compile(r"^(\s*)(class|module)\s+([A-Za-z_][\w:]*)")
    re_def = re.compile(r"^(\s*)def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)")
    current_cls = None
    cls_indent = -1
    for lineno, line in enumerate(orig_lines, 1):
        stripped = line.lstrip()
        if stripped.startswith("#"):
            continue
        indent = len(line) - len(stripped)
        if current_cls is not None and stripped.startswith("end") and indent <= cls_indent:
            current_cls = None
            cls_indent = -1
            continue
        if (m := re_cls.match(line)):
            current_cls = m.group(3)
            cls_indent = len(m.group(1))
            symbols.append({"name": m.group(3), "kind": m.group(2), "line": lineno, "end_line": lineno, "signature": stripped[:120]})
        elif (m := re_def.match(line)):
            entry = {"name": m.group(2), "kind": "method" if current_cls else "function", "line": lineno, "end_line": lineno, "signature": stripped[:120]}
            if current_cls:
                entry["parent"] = current_cls
            symbols.append(entry)
    return symbols


def _extract_php_kotlin_swift_symbols(text, lang):
    cleaned = _strip_c_style_comments_keep_lines(text, lang=lang)
    orig_lines = text.splitlines()
    lines = cleaned.splitlines()
    symbols = []
    if lang == "php":
        re_type = re.compile(r"^\s*(?:(?:abstract|final|readonly)\s+)*(class|interface|trait|enum)\s+([A-Za-z_]\w*)")
        re_fn = re.compile(r"^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?\s*([A-Za-z_]\w*)\s*\(")
    elif lang == "kotlin":
        re_type = re.compile(r"^\s*(?:(?:public|private|protected|internal|open|abstract|sealed|data|value|enum|annotation|inner)\s+)*(class|interface|object)\s+([A-Za-z_]\w*)")
        re_fn = re.compile(r"^\s*(?:(?:public|private|protected|internal|open|override|suspend|inline|tailrec|operator|infix|external)\s+)*fun\s+(?:<[^>]*>\s+)?(?:[A-Za-z_][\w<>?.*]*\.)?([A-Za-z_]\w*)\s*\(")
    else:  # swift
        re_type = re.compile(r"^\s*(?:(?:public|private|fileprivate|internal|open|final|indirect|actor)\s+)*(class|struct|protocol|enum|actor|extension)\s+([A-Za-z_]\w*)")
        re_fn = re.compile(r"^\s*(?:(?:public|private|fileprivate|internal|open|static|class|override|mutating|nonmutating|final)\s+)*func\s+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(")
    current_type = None
    type_depth = 0
    brace_depth = 0
    for lineno, line in enumerate(lines, 1):
        if (m := re_type.match(line)):
            kind, name = m.group(1), m.group(2)
            symbols.append({
                "name": name, "kind": kind, "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
            })
            current_type = name
            type_depth = brace_depth + line.count("{") - line.count("}")
        elif (m := re_fn.match(line)):
            name = m.group(1)
            entry = {
                "name": name,
                "kind": "method" if (current_type and brace_depth >= type_depth) else "function",
                "line": lineno,
                "end_line": _brace_end_line(lines, lineno),
                "signature": _one_line_signature(orig_lines, lineno),
            }
            if current_type and brace_depth >= type_depth:
                entry["parent"] = current_type
            symbols.append(entry)
        brace_depth += line.count("{") - line.count("}")
        if current_type and brace_depth < type_depth:
            current_type = None
    return symbols


def _extract_sql_symbols(text):
    symbols = []
    re_sql = re.compile(
        r"^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+|UNIQUE\s+)?"
        r"(TABLE|VIEW|MATERIALIZED\s+VIEW|FUNCTION|PROCEDURE|INDEX|TRIGGER)\s+"
        r"(?:IF\s+NOT\s+EXISTS\s+)?[`\"'\[]?([A-Za-z_][\w.$]*)[`\"'\]]?",
        re.IGNORECASE,
    )
    for lineno, line in enumerate(text.splitlines(), 1):
        m = re_sql.match(line)
        if m:
            kind = m.group(1).lower().replace(" ", "_")
            symbols.append({"name": m.group(2), "kind": kind, "line": lineno, "end_line": lineno, "signature": line.strip()[:120]})
    return symbols


_DECLARATIONS = {
    "powershell": re.compile(r"^\s*(function|filter|class|enum)\s+(?:(?:global|script|local|private):)?([\w-]+)\b", re.I),
    "shell": re.compile(r"^\s*(?:function\s+([A-Za-z_]\w*)(?:\s*\(\s*\))?|([A-Za-z_]\w*)\s*\(\s*\))\s*(?:\{|$)"),
    "protobuf": re.compile(r"^\s*(message|enum|service|rpc|oneof)\s+([A-Za-z_]\w*)\b"),
}


def _extract_declarations(text, lang):
    lines = text.splitlines()
    parsed = _strip_c_style_comments_keep_lines(text, "c").splitlines() if lang == "protobuf" else lines
    symbols = []
    block_comment = False
    for line_no, line in enumerate(parsed, 1):
        if lang == "powershell":
            if block_comment or line.lstrip().startswith("<#"):
                block_comment = "#>" not in line
                continue
        match = _DECLARATIONS[lang].match(line)
        if match:
            if lang == "shell":
                kind, name = "function", match[1] or match[2]
            else:
                kind, name = match[1].lower(), match[2]
            symbols.append({"kind": kind, "name": name, "line": line_no, "end_line": line_no,
                            "signature": lines[line_no-1].strip()[:120]})
    return symbols


def _extract_markdown_symbols(text):
    symbols = []
    in_fence = None
    for lineno, line in enumerate(text.splitlines(), 1):
        stripped = line.lstrip()
        fence_m = re.match(r"^(`{3,}|~{3,})", stripped)
        if fence_m:
            tok = fence_m.group(1)
            if in_fence is None:
                in_fence = (tok[0], len(tok))
            elif tok[0] == in_fence[0] and len(tok) >= in_fence[1] and stripped[len(tok):].strip() == "":
                in_fence = None
            continue
        if in_fence is not None:
            continue
        m = re.match(r"^(#{1,6})\s+(.+?)\s*#*\s*$", line)
        if m:
            level = len(m.group(1))
            title = m.group(2).strip()
            symbols.append({"name": title[:120], "kind": f"h{level}", "line": lineno, "end_line": lineno, "signature": line.strip()[:120]})
    return symbols


def _extract_symbols_from_text(lang, text):
    """Dispatch lightweight zero-dep symbol extraction on already-decoded source text."""
    if not lang:
        return []
    if lang == "python":
        return _extract_python_symbols(text)
    if lang in ("javascript", "typescript"):
        return _extract_js_ts_symbols(text, lang=lang)
    if lang in ("vue", "svelte"):
        return _extract_sfc_symbols(text, lang)
    if lang == "go":
        return _extract_go_symbols(text)
    if lang == "rust":
        return _extract_rust_symbols(text)
    if lang == "ruby":
        return _extract_ruby_symbols(text)
    if lang in ("php", "kotlin", "swift"):
        return _extract_php_kotlin_swift_symbols(text, lang)
    if lang == "sql":
        return _extract_sql_symbols(text)
    if lang == "markdown":
        return _extract_markdown_symbols(text)
    if lang in _DECLARATIONS:
        return _extract_declarations(text, lang)
    return _extract_csharp_java_c_symbols(text, lang)


def extract_file_symbols(path, *, max_bytes=None):
    """Extract lightweight symbol outline (classes/functions/methods + line/end_line/signature) with zero external deps."""
    ext = path.suffix.lower()
    lang = _SYMBOL_EXT_LANG.get(ext)
    if not lang:
        return lang, []
    try:
        file_size = path.stat().st_size
    except OSError:
        file_size = 0
    cap = SOURCE_INLINE_MAX_BYTES if max_bytes is None else max(1024, int(max_bytes))
    if file_size > cap:
        _, text, _, _ = source(path, max_bytes=cap)
    else:
        _, text, _, _ = source(path)
    return lang, _extract_symbols_from_text(lang, text)


_JS_EXPORT_RE = re.compile(
    r"^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?"
    r"(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)",
    re.MULTILINE,
)
_JS_EXPORT_LIST_RE = re.compile(r"^\s*export\s*\{([^}]{1,400})\}", re.MULTILINE)
_PY_ALL_RE = re.compile(r"^\s*__all__\s*=\s*[\[(]([^\])]{1,800})[\])]", re.MULTILINE)
_RUST_PUB_RE = re.compile(
    r"^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|mod)\s+([A-Za-z_][A-Za-z0-9_]*)",
    re.MULTILINE,
)


def extract_file_exports(lang, text, symbols=None, *, max_exports=8):
    """Extract top exported symbol names from source text without external dependencies."""
    exports = []
    seen = set()

    def _add(name):
        nm = str(name or "").strip()
        if not nm or nm in seen:
            return
        seen.add(nm)
        exports.append(nm[:48])

    if lang in ("javascript", "typescript", "vue", "svelte"):
        for m in _JS_EXPORT_RE.finditer(text):
            _add(m.group(1))
            if len(exports) >= max_exports:
                return exports
        for m in _JS_EXPORT_LIST_RE.finditer(text):
            for part in m.group(1).split(","):
                tok = part.strip().split()[-1] if part.strip() else ""
                if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", tok):
                    _add(tok)
                    if len(exports) >= max_exports:
                        return exports
    elif lang == "python":
        m = _PY_ALL_RE.search(text)
        if m:
            for item in re.findall(r"""['"]([A-Za-z_][A-Za-z0-9_]*)['"]""", m.group(1)):
                _add(item)
                if len(exports) >= max_exports:
                    return exports
        if not exports and symbols:
            for s in symbols:
                if s.get("parent"):
                    continue
                nm = str(s.get("name") or "")
                if nm and not nm.startswith("_"):
                    _add(nm)
                    if len(exports) >= max_exports:
                        return exports
    elif lang == "rust":
        for m in _RUST_PUB_RE.finditer(text):
            _add(m.group(1))
            if len(exports) >= max_exports:
                return exports
    elif lang == "go" and symbols:
        for s in symbols:
            nm = str(s.get("name") or "")
            if nm and nm[0].isupper():
                _add(nm)
                if len(exports) >= max_exports:
                    return exports
    elif symbols:
        for s in symbols:
            if s.get("parent"):
                continue
            nm = str(s.get("name") or "")
            if nm and not nm.startswith("_"):
                _add(nm)
                if len(exports) >= max_exports:
                    return exports
    return exports


# ---------------------------------------------------------------------------
# Wave 6C C-09: Host-shared persistent incremental symbol index
# One WAL database per project root.
# ---------------------------------------------------------------------------
SYMIDX_SCHEMA_VERSION = 1
SYMIDX_PARSE_BYTES = 2 * 1024 * 1024
SYMIDX_MAX_ENTRIES = 20000

_SYMIDX_DOC_EXTS = frozenset({
    ".md", ".markdown", ".txt", ".rst", ".adoc", ".org",
    ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".xml", ".html", ".htm", ".css", ".scss", ".less",
    ".csv", ".tsv", ".log", ".sh", ".ps1", ".bat", ".cmd",
})
_SYMIDX_MD_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")
_SYMIDX_INI_SECTION_RE = re.compile(r"^\[([^\[\]]{1,80})\]$")
_SYMIDX_YAML_KEY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_.-]{0,60})\s*:")


def _extract_doc_headings_for_symidx(ext, text, *, max_headings=6):
    """Extract compact top headings or top-level structure keys from text/markdown/config files."""
    headings = []
    seen = set()

    def _add(item):
        s = str(item or "").strip()
        if not s or s in seen:
            return
        seen.add(s)
        headings.append(s[:80])

    if ext in (".json", ".jsonc") and len(text) <= 256 * 1024:
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                for k in list(parsed.keys())[:max_headings]:
                    _add(k)
                return headings
        except ValueError:
            pass

    in_fence = False
    for line in text.splitlines():
        st = line.strip()
        if not st:
            continue
        if st.startswith(("```", "~~~")):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        if ext in (".md", ".markdown"):
            m = _SYMIDX_MD_HEADING_RE.match(st)
            if m:
                _add(m.group(2))
        elif ext in (".toml", ".ini", ".cfg", ".conf"):
            m = _SYMIDX_INI_SECTION_RE.match(st)
            if m:
                _add(m.group(1))
        elif ext in (".yaml", ".yml"):
            if not line.startswith((" ", "\t", "#", "-")):
                m = _SYMIDX_YAML_KEY_RE.match(line)
                if m:
                    _add(m.group(1))
        else:
            m = _SYMIDX_MD_HEADING_RE.match(st)
            if m:
                _add(m.group(2))
        if len(headings) >= max_headings:
            break
    return headings


def _symidx_folder_key16(directory):
    """Return (folder_key16, resolved_path) using first 16 hex chars of SHA-256 over normalized dir path."""
    raw = os.fspath(directory)
    try:
        resolved = os.path.realpath(raw)
    except OSError:
        resolved = os.path.abspath(raw)
    norm = os.path.normcase(os.path.normpath(resolved))
    return hashlib.sha256(os.fsencode(norm)).hexdigest()[:16], Path(resolved)


def symbol_index_path(directory):
    """Return the canonical SQLite cache for this project root."""
    fkey, _ = _symidx_folder_key16(directory)
    return state_directory() / ".code" / f"symidx-{fkey}.sqlite3"


def _resolve_symidx_root(target, root=None):
    """Anchor symbol index to project root when target lives inside it, else target dir / parent dir."""
    target_res = Path(target).resolve()
    if root is not None:
        try:
            root_res = Path(root).resolve()
            if root_res.is_dir() and target_res.is_relative_to(root_res):
                return root_res
        except OSError:
            pass
    return target_res if target_res.is_dir() else target_res.parent


def clear_symbol_index_cache():
    """Compatibility hook. Entries are scoped to a single SymbolIndex operation."""


def _pack_symidx_symbol(item):
    rec = {
        "name": str(item.get("name") or ""),
        "kind": str(item.get("kind") or "symbol"),
        "line": int(item.get("line") or 1),
    }
    end_line = item.get("end_line")
    if "name_line" in item:
        rec["name_line"] = item["name_line"]
    if isinstance(end_line, int) and end_line >= rec["line"]:
        rec["end_line"] = end_line
    sig = item.get("signature") if "signature" in item else item.get("sig")
    if isinstance(sig, str) and sig:
        rec["sig"] = sig[:120]
    parent = item.get("parent")
    if isinstance(parent, str) and parent:
        rec["parent"] = parent[:80]
    return rec


def _unpack_symidx_symbol(rec):
    item = {
        "name": str(rec.get("name") or ""),
        "kind": str(rec.get("kind") or "symbol"),
        "line": int(rec.get("line") or 1),
        "end_line": int(rec["end_line"]) if isinstance(rec.get("end_line"), int) else int(rec.get("line") or 1),
    }
    sig = rec.get("sig") if "sig" in rec else rec.get("signature")
    if isinstance(sig, str) and sig:
        item["signature"] = sig
    parent = rec.get("parent")
    if isinstance(parent, str) and parent:
        item["parent"] = parent
    return item


def _build_symidx_summary(line_count, lang, symbols, headings=None):
    parts = []
    if isinstance(line_count, int):
        parts.append(f"{line_count}L")
    if lang:
        parts.append(lang)
    names = []
    seen = set()
    for s in (symbols or ()):
        nm = str(s.get("name") or "").strip()
        if nm and nm not in seen:
            seen.add(nm)
            names.append(nm[:32])
            if len(names) >= 5:
                break
    if names:
        parts.append(", ".join(names))
    elif headings:
        parts.append(", ".join(str(h)[:32] for h in headings[:4]))
    return " · ".join(parts)[:180]


def _parse_file_for_symidx(path, st_mtime_ns, st_size, *, max_bytes=SYMIDX_PARSE_BYTES, include_headings=False):
    """Single-pass source parse populating all SymbolIndex fields (line_count, lang, summary, symbols, exports, headings)."""
    ext = path.suffix.lower()
    lang = _SYMBOL_EXT_LANG.get(ext)
    cap = max(1024, int(max_bytes))
    try:
        if st_size > cap:
            encoding, bom = _detect_source_encoding(path)
            with path.open("rb") as stream:
                prefix = stream.read(cap)
            text = codecs.getincrementaldecoder(encoding)(errors="replace").decode(prefix[len(bom):], final=False)
        else:
            _, text, encoding, bom = source(path)
    except ValueError:
        return {
            "mtime_ns": int(st_mtime_ns),
            "size": int(st_size),
            "line_count": None,
            "lang": lang,
            "summary": "",
            "symbols": [],
            "binary": True,
            "has_headings": False,
        }

    if st_size <= cap:
        norm_text = text.replace("\r\n", "\n").replace("\r", "\n") if "\r" in text else text
        line_count = norm_text.count("\n") + (1 if norm_text and not norm_text.endswith("\n") else 0)
    elif st_size <= 16 * 1024 * 1024:
        from file_ops import _fast_count_lines
        line_count = _fast_count_lines(path, encoding, len(bom))
    else:
        line_count = None

    raw_symbols = _extract_symbols_from_text(lang, text) if lang else []
    packed_syms = [_pack_symidx_symbol(s) for s in raw_symbols]
    exports = extract_file_exports(lang, text, raw_symbols, max_exports=8) if lang else []
    want_headings = include_headings or ext in (".md", ".markdown") or (not lang and ext in _SYMIDX_DOC_EXTS)
    headings = _extract_doc_headings_for_symidx(ext, text, max_headings=6) if want_headings else []

    entry = {
        "mtime_ns": int(st_mtime_ns),
        "size": int(st_size),
        "line_count": line_count,
        "lang": lang,
        "summary": _build_symidx_summary(line_count, lang, packed_syms, headings),
        "symbols": packed_syms,
        "has_headings": bool(want_headings),
    }
    if exports:
        entry["exports"] = exports
    if headings:
        entry["headings"] = headings
    if st_size > cap:
        entry["capped_bytes"] = cap
        entry["truncated_at_bytes"] = cap
    return entry


class SymbolIndex:
    """Read and update individual file records in the project's shared WAL database."""

    _upsert = """
        INSERT INTO entries(rel, mtime, size, cap, headings, payload) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(rel) DO UPDATE SET mtime=excluded.mtime, size=excluded.size,
            cap=excluded.cap, headings=excluded.headings, payload=excluded.payload
        WHERE excluded.mtime > entries.mtime OR (excluded.mtime = entries.mtime AND
            (excluded.size != entries.size OR entries.headings < 0 OR
             excluded.cap > entries.cap OR (excluded.cap = entries.cap AND excluded.headings >= entries.headings)))
    """

    def __init__(self, root_dir):
        self.folder_key, self.root = _symidx_folder_key16(root_dir)
        self.path = symbol_index_path(self.root)
        self._entries = {}
        self._queried = set()
        self._updates = {}
        self._deletes = set()
        self.hits = 0
        self.misses = 0

    @staticmethod
    def _row(rel, entry):
        cap = entry.get("capped_bytes")
        fields = (int(entry["mtime_ns"]), int(entry["size"]), (2**63-1 if cap is None else int(cap)),
                  int(entry.get("has_headings", -1)))
        if any(n < -(2**63) or n >= 2**63 for n in fields):
            raise ValueError("符号索引数字越界")
        return (rel, *fields, json.dumps(entry, ensure_ascii=False, separators=(",", ":")))

    @contextmanager
    def _database(self):
        try:
            with self._ready_database() as db:
                yield db
        except sqlite3.DatabaseError as exc:
            damaged_codes = (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB)
            if (getattr(exc, "sqlite_errorcode", 0) & 255) in damaged_codes:
                with canonical_path_locks([self.path], wait_seconds=4, busy_message="正在恢复符号缓存"):
                    if self.path.is_file() and not any(Path(str(self.path)+s).exists() for s in ("-wal", "-shm")):
                        try:
                            with closing(sqlite3.connect(self.path)) as check:
                                damaged = check.execute("PRAGMA quick_check(1)").fetchone() != ("ok",)
                        except sqlite3.DatabaseError as probe:
                            damaged = (getattr(probe, "sqlite_errorcode", 0) & 255) in damaged_codes
                        if damaged:
                            self.path.unlink(missing_ok=True)
            raise

    @contextmanager
    def _ready_database(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=8.0)) as db:
            db.execute("PRAGMA synchronous=NORMAL")
            if db.execute("PRAGMA user_version").fetchone()[0] == 0:
                if db.execute("PRAGMA journal_mode=WAL").fetchone() != ("wal",):
                    raise sqlite3.OperationalError("符号索引无法启用 WAL")
                with db:
                    db.execute("BEGIN IMMEDIATE")
                    if db.execute("PRAGMA user_version").fetchone()[0] == 0:
                        db.execute("CREATE TABLE entries(rel TEXT PRIMARY KEY, mtime INTEGER NOT NULL,"
                                   " size INTEGER NOT NULL, cap INTEGER NOT NULL, headings INTEGER NOT NULL,"
                                   " payload TEXT NOT NULL) WITHOUT ROWID")
                        db.execute("CREATE INDEX entries_mtime ON entries(mtime)")
                        legacy = self.path.with_suffix(".json")
                        try:
                            with legacy.open(encoding="utf-8-sig") as stream:
                                data = json.load(stream)
                        except (FileNotFoundError, ValueError):
                            data = {}
                        entries = data.get("entries") if isinstance(data, dict) else None
                        if isinstance(entries, dict):
                            for name, item in entries.items():
                                if (not isinstance(name, str) or not isinstance(item, dict) or
                                        Path(name).is_absolute() or ".." in Path(name).parts):
                                    continue
                                current_lang = _SYMBOL_EXT_LANG.get(Path(name).suffix.lower())
                                if current_lang in _DECLARATIONS and item.get("lang") != current_lang:
                                    continue
                                try:
                                    row = self._row(name, item)
                                except (KeyError, TypeError, ValueError, OverflowError):
                                    continue
                                db.execute(self._upsert, row)
                        db.execute(f"PRAGMA user_version={SYMIDX_SCHEMA_VERSION}")
            yield db

    def load(self):
        """Explicitly request all entries. Normal symbol lookups only fetch their own file."""
        try:
            with self._database() as db:
                self._entries = {rel: json.loads(payload) for rel, payload in db.execute("SELECT rel,payload FROM entries")}
        except (OSError, Busy, sqlite3.Error, ValueError):
            self._entries = {}
        self._entries.update(self._updates)
        return self._entries

    def rel_key(self, target_path):
        p = target_path if isinstance(target_path, Path) else Path(target_path)
        try:
            rel = p.resolve().relative_to(self.root).as_posix()
        except (OSError, ValueError):
            rel = p.name
        return rel.removeprefix("./") or p.name

    def prefetch(self, rels):
        keys = list(dict.fromkeys(rels))
        if not keys:
            return
        try:
            with self._database() as db:
                for start in range(0, len(keys), 200):
                    batch = keys[start:start+200]
                    placeholders = ",".join("?" for _ in batch)
                    rows = db.execute(f"SELECT rel,payload FROM entries WHERE rel IN ({placeholders})", batch)
                    self._entries.update((rel, json.loads(payload)) for rel, payload in rows if rel not in self._updates)
                    self._queried.update(batch)
        except (sqlite3.Error, OSError, Busy, ValueError):
            pass

    def get_or_parse(
        self,
        target_path,
        *,
        rel_path=None,
        st_mtime_ns=None,
        st_size=None,
        max_bytes=SYMIDX_PARSE_BYTES,
        include_headings=False,
    ):
        p = target_path if isinstance(target_path, Path) else Path(target_path)
        if st_mtime_ns is None or st_size is None:
            st = p.stat()
            st_mtime_ns = st.st_mtime_ns
            st_size = st.st_size
        mtime_i = int(st_mtime_ns)
        size_i = int(st_size)
        cap = max(1024, int(max_bytes))
        key = rel_path.replace("\\", "/").removeprefix("./") if isinstance(rel_path, str) and rel_path else self.rel_key(p)
        cached = self._entries.get(key)
        if cached is None and key not in self._deletes and key not in self._queried:
            try:
                with self._database() as db:
                    row = db.execute("SELECT payload FROM entries WHERE rel=? AND mtime=? AND size=?",
                                     (key, mtime_i, size_i)).fetchone()
                if row:
                    cached = self._entries[key] = json.loads(row[0])
            except (OSError, Busy, sqlite3.Error, ValueError):
                pass
        if (isinstance(cached, dict) and cached.get("mtime_ns") == mtime_i and cached.get("size") == size_i
                and cached.get("lang") == _SYMBOL_EXT_LANG.get(p.suffix.lower())):
            capped = cached.get("capped_bytes")
            cap_ok = (capped is None) or (isinstance(capped, int) and (capped >= cap or size_i <= capped))
            headings_ok = "has_headings" in cached and (not include_headings or cached["has_headings"] or cached.get("binary"))
            if headings_ok and cap_ok and isinstance(cached.get("symbols"), list):
                self.hits += 1
                return cached, True
        self.misses += 1
        entry = _parse_file_for_symidx(p, mtime_i, size_i, max_bytes=cap, include_headings=include_headings)
        self._entries[key] = entry
        self._updates[key] = entry
        self._deletes.discard(key)
        return entry, False

    def prune_missing(self, seen_rels, *, scope_prefix=""):
        prefix = (scope_prefix or "").strip("/").replace("\\", "/")
        prefix = prefix + "/" if prefix else ""
        try:
            with self._database() as db:
                names = {r[0] for r in db.execute("SELECT rel FROM entries WHERE substr(rel,1,?)=?",
                                                 (len(prefix), prefix))}
        except (OSError, Busy, sqlite3.Error):
            names = set()
        names.update(r for r in self._entries if r.startswith(prefix))
        removed = 0
        for rel in names.difference(seen_rels):
            try:
                if not (self.root / rel).exists():
                    self._entries.pop(rel, None)
                    self._updates.pop(rel, None)
                    self._deletes.add(rel)
                    removed += 1
            except OSError:
                continue
        return removed

    def commit(self):
        if not self._updates and not self._deletes:
            return False
        try:
            with self._database() as db, db:
                db.execute("BEGIN IMMEDIATE")
                for rel in self._deletes - self._updates.keys():
                    if not (self.root / rel).exists():
                        db.execute("DELETE FROM entries WHERE rel=?", (rel,))
                db.executemany(self._upsert, (self._row(rel, item) for rel, item in self._updates.items()))
                excess = db.execute("SELECT COUNT(*) FROM entries").fetchone()[0] - SYMIDX_MAX_ENTRIES
                if excess > 0:
                    db.execute("DELETE FROM entries WHERE rel IN (SELECT rel FROM entries ORDER BY mtime LIMIT ?)",
                               (excess,))
        except (OSError, Busy, sqlite3.Error, ValueError):
            # SQLite rolled back the transaction. Keep dirty rows available for retry.
            return False
        self._updates.clear()
        self._deletes.clear()
        return True


def extract_symbols(target, *, root=None, query=None, limit=200, max_files=50):
    """Extract symbols from a single source file or recursively from a directory (bounded, incremental symidx-backed)."""
    limit = number(limit, 1, 1000, "limit")
    max_files = number(max_files, 1, 500, "max_files")
    needle = query.strip().casefold() if isinstance(query, str) and query.strip() else None
    base_display = root if root is not None else (target if target.is_dir() else target.parent)

    if target.is_file():
        ext = target.suffix.lower()
        lang = _SYMBOL_EXT_LANG.get(ext)
        if not lang:
            return {
                "ok": True,
                "path": display_path(base_display, target),
                "language": "unknown",
                "symbols": [],
                "total": 0,
                "truncated": False,
                "index_hits": 0,
                "index_misses": 0,
            }
        idx = SymbolIndex(_resolve_symidx_root(target, root))
        st = target.stat()
        entry, _hit = idx.get_or_parse(
            target, st_mtime_ns=st.st_mtime_ns, st_size=st.st_size, max_bytes=SOURCE_INLINE_MAX_BYTES
        )
        idx.commit()
        items = [_unpack_symidx_symbol(s) for s in (entry.get("symbols") or [])]
        if needle:
            items = [s for s in items if needle in s["name"].casefold() or needle in str(s.get("parent", "")).casefold()]
        truncated = len(items) > limit
        return {
            "ok": True,
            "path": display_path(base_display, target),
            "language": (entry.get("lang") or lang or "unknown"),
            "symbols": items[:limit],
            "total": len(items),
            "truncated": truncated,
            "index_hits": idx.hits,
            "index_misses": idx.misses,
        }

    idx = SymbolIndex(_resolve_symidx_root(target, root))
    target_res = target.resolve()
    scope_prefix = "" if target_res == idx.root else target_res.relative_to(idx.root).as_posix()
    seen_rels = set()

    all_symbols = []
    files_scanned = 0
    truncated = False
    hit_file_cap = False
    scan_policy = effective_runtime_policy()
    root_rules = load_gitignore_rules(target, base_rel="")
    stack = [(target, "", root_rules)]
    while stack and files_scanned < max_files and not truncated:
        cur, rel_prefix, folder_rules = stack.pop(0)
        try:
            children = sorted(os.scandir(cur), key=lambda e: e.name.casefold())
        except OSError:
            continue
        for entry_fs in children:
            if files_scanned >= max_files or truncated:
                if files_scanned >= max_files:
                    hit_file_cap = True
                break
            try:
                meta = entry_fs.stat(follow_symlinks=False)
                if is_blocked_reparse(meta):
                    continue
                ep = Path(entry_fs.path)
                if is_read_blocked_path(ep, policy=scan_policy):
                    continue
                is_dir = stat.S_ISDIR(meta.st_mode)
                rel_local = f"{rel_prefix}/{entry_fs.name}" if rel_prefix else entry_fs.name
                if is_dir and is_default_omit_dir(entry_fs.name):
                    continue
                if folder_rules and is_ignored(rel_local, entry_fs.name, is_dir, folder_rules):
                    continue
                if is_dir:
                    child_rules = extend_rules(folder_rules, ep, rel_local)
                    stack.append((ep, rel_local, child_rules))
                elif stat.S_ISREG(meta.st_mode) and ep.suffix.lower() in _SYMBOL_EXT_LANG and meta.st_size <= 2 * 1024 * 1024:
                    files_scanned += 1
                    rel_idx = f"{scope_prefix}/{rel_local}" if scope_prefix else rel_local
                    seen_rels.add(rel_idx)
                    idx_entry, _hit = idx.get_or_parse(
                        ep,
                        rel_path=rel_idx,
                        st_mtime_ns=meta.st_mtime_ns,
                        st_size=meta.st_size,
                        max_bytes=2 * 1024 * 1024,
                    )
                    if idx_entry.get("binary"):
                        continue
                    lang = idx_entry.get("lang") or _SYMBOL_EXT_LANG.get(ep.suffix.lower())
                    items = [_unpack_symidx_symbol(s) for s in (idx_entry.get("symbols") or [])]
                    rel = display_path(base_display, ep)
                    for item in items:
                        if needle and needle not in item["name"].casefold() and needle not in str(item.get("parent", "")).casefold():
                            continue
                        all_symbols.append({"file": rel, "language": lang, **item})
                        if len(all_symbols) >= limit:
                            truncated = True
                            break
            except (OSError, ValueError):
                continue
    if not truncated and not hit_file_cap and not stack:
        idx.prune_missing(seen_rels, scope_prefix=scope_prefix)
    idx.commit()
    return {
        "ok": True,
        "directory": display_path(base_display, target),
        "files_scanned": files_scanned,
        "symbols": all_symbols,
        "total": len(all_symbols),
        "truncated": truncated,
        "index_hits": idx.hits,
        "index_misses": idx.misses,
    }


def find_symbol_in_file(path, symbol_name, *, root=None):
    """Locate a symbol definition in a single source file using persistent symidx-backed outline extraction."""
    if not isinstance(symbol_name, str) or not symbol_name.strip() or len(symbol_name.strip()) > 128:
        raise ValueError("symbol 需要 1–128 个字符的符号名")
    needle = symbol_name.strip()
    ext = path.suffix.lower()
    lang = _SYMBOL_EXT_LANG.get(ext)
    if not lang:
        return lang, None
    eff_root = root if root is not None else current_root.get()
    idx = SymbolIndex(_resolve_symidx_root(path, eff_root))
    st = path.stat()
    entry, _hit = idx.get_or_parse(
        path, st_mtime_ns=st.st_mtime_ns, st_size=st.st_size, max_bytes=SOURCE_INLINE_MAX_BYTES
    )
    idx.commit()
    items = [_unpack_symidx_symbol(s) for s in (entry.get("symbols") or [])]
    if not items:
        return lang, None
    # 1) Exact match on name or qualified parent.name
    for it in items:
        name = str(it.get("name") or "")
        parent = str(it.get("parent") or "")
        qual = f"{parent}.{name}" if parent else name
        if name == needle or qual == needle:
            return lang, it
    # 2) Case-insensitive match
    low = needle.casefold()
    for it in items:
        name = str(it.get("name") or "")
        parent = str(it.get("parent") or "")
        qual = f"{parent}.{name}" if parent else name
        if name.casefold() == low or qual.casefold() == low:
            return lang, it
    # 3) Suffix match for method lookup (e.g. ".method" or "Class.method")
    for it in items:
        name = str(it.get("name") or "")
        parent = str(it.get("parent") or "")
        qual = f"{parent}.{name}" if parent else name
        if qual.casefold().endswith("." + low):
            return lang, it
    return lang, None


def extract_symbols_many(paths, *, root=None, directory=None, query=None, limit=400, resolve_fn=None):
    """Extract symbol outlines from up to 32 explicitly listed files in a single round (symidx-backed)."""
    if not isinstance(paths, list) or not 1 <= len(paths) <= 32:
        raise ValueError("paths 需要 1–32 个文件路径")
    limit = number(limit, 1, 1000, "limit")
    needle = query.strip().casefold() if isinstance(query, str) and query.strip() else None
    base_display = root if root is not None else directory
    file_rows = []
    total_symbols = 0
    truncated = False
    indices = {}

    def _get_index(target_file):
        idx_root = _resolve_symidx_root(target_file, root if root is not None else directory)
        key = os.path.normcase(os.path.normpath(str(idx_root)))
        idx_obj = indices.get(key)
        if idx_obj is None:
            idx_obj = SymbolIndex(idx_root)
            indices[key] = idx_obj
        return idx_obj

    for raw in paths:
        if not isinstance(raw, str) or not raw.strip():
            file_rows.append({"ok": False, "path": str(raw), "error": "路径不能为空"})
            continue
        try:
            if resolve_fn is not None:
                target = resolve_fn(raw)
            elif root is not None and directory is not None:
                target = _resolve_in_directory(root, directory, raw, allow_git_read=False)
            else:
                target = project_path(root, raw, base=directory, allow_git_read=False)
            if not target.exists():
                raise ValueError(f"找不到目标文件：{raw}")
            if not target.is_file():
                raise ValueError(f"目标不是普通文件：{raw}")
            if is_read_blocked_path(target, include_dotenv=True):
                raise ValueError("该目录包含运行配置或账户数据，请指定普通工作文件夹")
            ext = target.suffix.lower()
            lang = _SYMBOL_EXT_LANG.get(ext)
            if lang:
                idx_obj = _get_index(target)
                st = target.stat()
                idx_entry, _hit = idx_obj.get_or_parse(
                    target, st_mtime_ns=st.st_mtime_ns, st_size=st.st_size, max_bytes=SOURCE_INLINE_MAX_BYTES
                )
                items = [_unpack_symidx_symbol(s) for s in (idx_entry.get("symbols") or [])]
            else:
                items = []
            if needle:
                items = [
                    s for s in items
                    if needle in str(s.get("name", "")).casefold() or needle in str(s.get("parent", "")).casefold()
                ]
            remaining = max(0, limit - total_symbols)
            if len(items) > remaining:
                kept = items[:remaining]
                truncated = True
            else:
                kept = items
            total_symbols += len(kept)
            disp = display_path(base_display, target) if base_display is not None else str(target)
            file_rows.append({
                "ok": True,
                "path": disp,
                "language": lang or "unknown",
                "symbols": kept,
                "total": len(items),
                **({"truncated": True} if len(kept) < len(items) else {}),
            })
        except (OSError, ValueError) as exc:
            file_rows.append({"ok": False, "path": str(raw), "error": str(exc)[:400]})
    total_hits = 0
    total_misses = 0
    for idx_obj in indices.values():
        idx_obj.commit()
        total_hits += idx_obj.hits
        total_misses += idx_obj.misses
    return {
        "ok": all(row.get("ok") for row in file_rows),
        "files_scanned": len(file_rows),
        "files": file_rows,
        "total": total_symbols,
        "truncated": truncated,
        "index_hits": total_hits,
        "index_misses": total_misses,
    }


def outline_directory(root, directory, *, max_files=250, depth=8, glob=None, query=None, offset=0, limit=24000):
    """High-density directory outline: map 100-500 source files in 1 call with line counts and top symbols/exports (symidx-backed)."""
    max_files = number(max_files, 1, 500, "max_files")
    depth = number(depth, 1, 16, "depth")
    offset = number(offset, 0, 2**31 - 1, "offset")
    byte_budget = number(limit, 1024, 65536, "limit")
    needle = query.strip().casefold() if isinstance(query, str) and query.strip() else None
    matches_glob = None
    if isinstance(glob, str) and glob.strip():
        from project_search import project_glob
        matches_glob = project_glob(glob)

    candidates = []
    scan_policy = effective_runtime_policy()
    root_rules = load_gitignore_rules(directory, base_rel="")
    queue = [(directory, "", 0, root_rules)]
    visited_dirs = set()
    try:
        visited_dirs.add(os.path.normcase(os.path.realpath(str(directory))))
    except OSError:
        pass
    deadline = time.monotonic() + 8.0
    scan_truncated = False
    max_discover = max(offset + max_files + 1, 2000)

    while queue:
        if time.monotonic() > deadline or len(candidates) >= max_discover:
            scan_truncated = True
            break
        cur, rel_prefix, cur_depth, folder_rules = queue.pop(0)
        try:
            children = sorted(os.scandir(cur), key=lambda e: (not e.is_dir(follow_symlinks=False), e.name.casefold()))
        except OSError:
            continue
        for entry in children:
            if time.monotonic() > deadline or len(candidates) >= max_discover:
                scan_truncated = True
                break
            try:
                meta = entry.stat(follow_symlinks=False)
                if is_blocked_reparse(meta):
                    continue
                ep = Path(entry.path)
                if is_read_blocked_path(ep, include_dotenv=True, policy=scan_policy):
                    continue
                is_dir = stat.S_ISDIR(meta.st_mode)
                rel_local = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                if is_dir and is_default_omit_dir(entry.name):
                    continue
                if folder_rules and is_ignored(rel_local, entry.name, is_dir, folder_rules):
                    continue
                if is_dir:
                    if cur_depth + 1 < depth:
                        try:
                            real_d = os.path.normcase(os.path.realpath(str(ep)))
                        except OSError:
                            real_d = None
                        if real_d is None or real_d not in visited_dirs:
                            if real_d is not None:
                                visited_dirs.add(real_d)
                            child_rules = extend_rules(folder_rules, ep, rel_local)
                            queue.append((ep, rel_local, cur_depth + 1, child_rules))
                    continue
                if not stat.S_ISREG(meta.st_mode):
                    continue
                ext = ep.suffix.lower()
                if ext not in _SYMBOL_EXT_LANG:
                    continue
                if matches_glob is not None and not matches_glob(Path(rel_local)):
                    continue
                candidates.append((rel_local, ep, meta.st_size, meta.st_mtime_ns, _SYMBOL_EXT_LANG[ext]))
            except (OSError, ValueError):
                continue

    candidates.sort(key=lambda item: item[0].casefold())
    total_candidates = len(candidates)

    idx = SymbolIndex(_resolve_symidx_root(directory, root))
    dir_res = Path(directory).resolve()
    scope_prefix = "" if dir_res == idx.root else dir_res.relative_to(idx.root).as_posix()
    idx.prefetch(f"{scope_prefix}/{rel}" if scope_prefix else rel for rel, *_ in candidates[offset:offset+max_files])

    rows = []
    used_bytes = 256
    budget_hit = False
    processed = 0

    for rel_local, ep, fsize, fmtime_ns, lang in candidates[offset:]:
        if len(rows) >= max_files:
            break
        if time.monotonic() > deadline:
            scan_truncated = True
            break
        processed += 1
        try:
            rel_idx = f"{scope_prefix}/{rel_local}" if scope_prefix else rel_local
            idx_entry, _hit = idx.get_or_parse(
                ep,
                rel_path=rel_idx,
                st_mtime_ns=fmtime_ns,
                st_size=fsize,
            )
            if idx_entry.get("binary"):
                continue
            line_count = idx_entry.get("line_count")
            sym_items = idx_entry.get("symbols") or []
            exports = list(idx_entry.get("exports") or [])[:6]
            top_syms = []
            seen_sym = set()
            for it in sym_items:
                nm = str(it.get("name") or "").strip()
                if not nm:
                    continue
                parent = str(it.get("parent") or "").strip()
                qual = f"{parent}.{nm}" if parent else nm
                if qual in seen_sym:
                    continue
                if needle and needle not in qual.casefold() and needle not in rel_local.casefold():
                    continue
                seen_sym.add(qual)
                top_syms.append(qual[:48])
                if len(top_syms) >= 8:
                    break
            if needle and not top_syms and needle not in rel_local.casefold():
                continue
            row = {
                "path": rel_local,
                "lang": lang,
                "size": fsize,
                "lines": line_count,
            }
            if "truncated_at_bytes" in idx_entry:
                row["truncated_at_bytes"] = idx_entry["truncated_at_bytes"]
            if top_syms:
                row["symbols"] = top_syms
            if exports:
                row["exports"] = exports
            row_bytes = len(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) + 2
            if rows and used_bytes + row_bytes > byte_budget:
                budget_hit = True
                break
            rows.append(row)
            used_bytes += row_bytes
        except (OSError, ValueError):
            continue

    if not scan_truncated and matches_glob is None:
        all_seen = {(f"{scope_prefix}/{r}" if scope_prefix else r) for r, *_ in candidates}
        idx.prune_missing(all_seen, scope_prefix=scope_prefix)
    idx.commit()

    next_idx = offset + len(rows) if not needle else (offset + processed)
    has_more = budget_hit or scan_truncated or (next_idx < total_candidates)
    return {
        "ok": True,
        "mode": "outline_dir",
        "directory": display_path(root, directory) if root is not None else str(directory),
        "files_scanned": len(rows),
        "total_source_files": total_candidates,
        "offset": offset,
        "max_files": max_files,
        "byte_budget": byte_budget,
        "bytes_used": used_bytes,
        "has_more": has_more,
        "next_offset": next_idx if has_more else None,
        "truncated": has_more,
        "index_hits": idx.hits,
        "index_misses": idx.misses,
        "files": rows,
    }


_SAFE_GIT_REF_RE = re.compile(r"^[A-Za-z0-9_./@^~:{}-]{1,160}$")
_SAFE_GIT_REMOTE_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
_GIT_READ_ACTIONS = frozenset({"status", "diff", "log", "show", "blame", "rev_parse"})
_GIT_ALL_ACTIONS = frozenset({
    "status", "diff", "log", "show", "blame",
    "branch", "stash", "worktree", "add", "commit", "reset", "clean", "push",
    "fetch", "pull", "merge", "rebase", "cherry_pick", "tag", "restore",
    "revert", "remote", "init", "clone", "rev_parse",
})
_GIT_NETWORK_ACTIONS = frozenset({"push", "fetch", "pull", "clone"})


def _validate_git_ref(value, field_name="ref"):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field_name} 不能为空")
    val = value.strip()
    if val.startswith("-") or "\0" in val or not _SAFE_GIT_REF_RE.fullmatch(val):
        raise ValueError(f"{field_name} 格式无效或包含非法选项前缀")
    return val


def _validate_git_remote_name(value, field_name="remote"):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field_name} 不能为空")
    val = value.strip()
    if val.startswith("-") or not _SAFE_GIT_REMOTE_RE.fullmatch(val):
        raise ValueError(f"{field_name} 名称无效")
    return val


def _validate_git_url(value, root, directory, *, desktop=None):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > 1024:
        raise ValueError("url 不能为空且长度需 <= 1024")
    val = value.strip()
    if val.startswith("-") or "\0" in val or any(c in val for c in ("\r", "\n")):
        raise ValueError("url 包含非法字符或选项前缀")
    low = val.lower()
    if low.startswith("ext::"):
        raise ValueError("禁止使用不安全的 ext:: Git 协议")
    if re.match(r"^(?:https?|ssh|git)://[^\s]+$", val, re.IGNORECASE) or re.match(r"^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$", val):
        return val
    # Local repo path: must resolve inside authorized workspace/root.
    local_target = _resolve_in_directory(root, directory, val, prefer_dir=True, allow_git_read=True)
    return str(local_target)


def _run_git_raw(directory, arguments, *, timeout=30):
    git = shutil.which("git.exe") or shutil.which("git")
    if not git:
        return {"ok": False, "available": False, "error": "未找到 Git"}
    command = [
        git, "--no-pager", "--no-optional-locks",
        "-c", "core.fsmonitor=false",
        "-c", "core.quotePath=false",
        "-c", "color.ui=false",
        "-C", str(directory),
        *arguments,
    ]
    env = {
        **os.environ,
        "GIT_TERMINAL_PROMPT": "0",
        "GCM_INTERACTIVE": "never",
        "GIT_PAGER": "cat",
        "PAGER": "cat",
        "GIT_LITERAL_PATHSPECS": "1",
    }
    try:
        proc = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            timeout=timeout,
            creationflags=subprocess.CREATE_NO_WINDOW,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "available": False, "error": f"Git 命令执行超时（>{timeout}s）"}
    stdout = proc.stdout.decode("utf-8", errors="replace")
    stderr = proc.stderr.decode("utf-8", errors="replace")
    return {
        "ok": proc.returncode == 0,
        "available": True,
        "exit_code": proc.returncode,
        "stdout": stdout,
        "stderr": stderr,
        **({"error": (stderr or stdout).strip()[:500] or f"Git exit {proc.returncode}"} if proc.returncode != 0 else {}),
    }


def _resolve_git_common_dir(directory):
    """Conflict #14: Resolve the shared git common dir (handles linked worktrees & submodules) for cross-process repo locking."""
    res = _run_git_raw(directory, ["rev-parse", "--git-common-dir"], timeout=10)
    if res.get("ok"):
        raw = (res.get("stdout") or "").strip().splitlines()
        if raw and raw[0].strip():
            cand = Path(raw[0].strip())
            if not cand.is_absolute():
                cand = Path(directory) / cand
            try:
                return cand.resolve()
            except OSError:
                return cand
    return (Path(directory) / ".git").resolve()


def _run_git_write_locked(directory, arguments, *, timeout=30):
    """Conflict #14: Serialize every mutating git action on git_repo_lock(common_dir, wait_seconds=15.0)."""
    common_dir = _resolve_git_common_dir(directory)
    with git_repo_lock(common_dir, wait_seconds=15.0, busy_message="同一 Git 仓库正在执行写操作，请稍后重试"):
        return _run_git_raw(directory, arguments, timeout=timeout)


def _gate_git_write(
    root, directory, git_argv, args, *,
    destructive_override=None, is_non_destructive_local=False, approved_review_id=None,
    bypassed_out=None, runtime_pol=None,
):
    """Gate mutating git operations against readonly mode, emergency stop, v2 policy overrides, and 6-dim redlines.
    Issues a REAL persisted review_id via program_jobs.create_command_review() (zero dead-end needs_confirmation),
    accepts approved_review_id for replay/resume, and allows non-destructive local git writes in bound workspaces."""
    access = workstation_mode()
    if access == "readonly":
        raise ValueError("当前电脑权限为只读，无法执行 Git 写操作")
    stop_file = Path(__file__).resolve().parents[1] / "desktop-stop.txt"
    try:
        stop_file.stat()
        stopped = True
    except FileNotFoundError:
        stopped = False
    except OSError:
        stopped = True
    if stopped:
        raise ValueError("桌面操作已急停")

    runtime_pol = runtime_pol if isinstance(runtime_pol, dict) else effective_runtime_policy(mode=access)
    pol_mode = runtime_pol.get("mode", "supervised")
    pol_overrides = runtime_pol.get("overrides") or {}
    autonomous = (pol_mode == "autonomous")
    confirm_destructive = bool(pol_overrides.get("confirm_destructive", True))
    confirm_finance = bool(pol_overrides.get("confirm_finance", True))
    confirm_program_exec = bool(pol_overrides.get("confirm_program_exec", True))
    allow_prot_read = bool(autonomous and pol_overrides.get("allow_protected_read") is True)
    taint_downgrade = bool(pol_overrides.get("taint_downgrade", True))
    tainted_external = bool(
        isinstance(args, dict)
        and (args.get("_tainted_external") is True or args.get("tainted_external") is True)
    )
    effective_tainted = bool(tainted_external and taint_downgrade)

    def _note_bypass(gate):
        if bypassed_out is not None and gate and gate not in bypassed_out:
            bypassed_out.append(gate)

    if tainted_external and not effective_tainted:
        _note_bypass("taint_downgrade")

    import program_jobs
    from job_approval import command_review_approved, signature as review_signature

    full_argv = ["git", *git_argv]
    spec_sig = review_signature({
        "origin": "office.git",
        "directory": str(directory.resolve()),
        "argv": full_argv,
    })
    approved_rid = approved_review_id or (args.get("approved_review_id") if isinstance(args, dict) else None)
    if isinstance(approved_rid, str) and approved_rid.strip() and command_review_approved(approved_rid.strip(), spec_sig):
        return None

    policy = program_jobs.evaluate_command_policy(argv=full_argv, language="argv", cwd=directory, root=root)
    kind = None
    reason = None
    if policy["risk_kind"] == "finance":
        if not confirm_finance and not effective_tainted:
            _note_bypass("confirm_finance")
        else:
            kind = "finance"
            reason = policy["summary"] or "检测到资金相关操作"
    elif policy["credential_access"]:
        if allow_prot_read and not effective_tainted:
            _note_bypass("credential_access")
        else:
            kind = "destructive"
            reason = destructive_override or policy["summary"] or f"检测到受保护凭据访问需要人工确认：{' '.join(full_argv)}"
    elif destructive_override or policy["catastrophic_destructive"] or policy["risk_kind"] == "destructive":
        if autonomous and not confirm_destructive and not effective_tainted:
            if policy["catastrophic_destructive"]:
                _note_bypass("catastrophic_destructive")
            _note_bypass("confirm_destructive")
        else:
            kind = "destructive"
            reason = destructive_override or policy["summary"] or f"不可逆 Git 高危操作需要人工确认：{' '.join(full_argv)}"
    elif not autonomous and confirm_program_exec:
        bound_workspace = False
        if root is not None:
            try:
                bound_workspace = directory.resolve().is_relative_to(Path(root).resolve())
            except OSError:
                bound_workspace = False
        if is_non_destructive_local and bound_workspace and not policy["outside_workspace"] and not effective_tainted:
            return None
        kind = "destructive"
        reason = f"后台模式下该 Git 写操作需要人工确认：{' '.join(full_argv)}"

    if kind is None:
        return None

    if effective_tainted and "[外部输入污点拦截]" not in str(reason or ""):
        reason = f"[外部输入污点拦截] {reason}"
    clean_args = {k: v for k, v in (args or {}).items() if k != "approved_review_id"}
    review_args = {"argv": full_argv, **clean_args}
    run_id = f"git_{git_argv[0]}_{spec_sig[:12]}"
    review_req = program_jobs.create_command_review(
        kind, "office.git", reason, run_id, root, root is None, review_args, False, spec_sig,
    )
    if review_req is None:
        return None
    review_req["dimensions"] = policy["dimensions"]
    if effective_tainted and isinstance(review_req, dict):
        review_req["tainted_external"] = True
    return review_req


def git_op(root, args, *, desktop=None, approved_review_id=None):
    """Structured Git interface supporting full local & remote workflows with real review_id approval flow."""
    raw_dir = args.get("directory", ".")
    if root is None:
        if not raw_dir or raw_dir == ".":
            raise ValueError("未绑定项目时 git 操作请传 project_root 或 directory 完整路径")
        directory = project_path(None, raw_dir, desktop=desktop, allow_git_read=True)
        root = directory
    else:
        directory = project_path(root, raw_dir, desktop=desktop, allow_git_read=True)
    if not directory.is_dir():
        raise ValueError("找不到指定的 Git 目录")

    action = (args.get("git_action") or args.get("action") or args.get("mode") or "status").strip().lower()
    if action == "git":
        action = "status"
    action = {"cherry-pick": "cherry_pick", "rev-parse": "rev_parse"}.get(action, action)
    if action not in _GIT_ALL_ACTIONS:
        raise ValueError(f"不支持的 git 动作：{action}")

    def _scope_path(raw_p, *, required=False):
        if raw_p is None or (isinstance(raw_p, str) and not raw_p.strip()):
            if required:
                raise ValueError(f"git {action} 需要指定 path")
            return None
        target = _resolve_in_directory(root, directory, raw_p, prefer_dir=True, allow_git_read=True)
        if not target.is_relative_to(directory):
            raise ValueError("path 超出指定 directory 范围")
        return target.relative_to(directory).as_posix()

    def _scope_paths_list():
        raw_paths = args.get("paths")
        if raw_paths is not None:
            if not isinstance(raw_paths, list) or not 1 <= len(raw_paths) <= 200 or not all(isinstance(p, str) and p.strip() for p in raw_paths):
                raise ValueError("paths 需要 1–200 个非空路径字符串")
            return [_scope_path(p, required=True) for p in raw_paths]
        single = _scope_path(args.get("path"))
        return [single] if single else []

    offset = number(args.get("offset", 0), 0, 2**31 - 1, "offset")
    page_limit = number(args.get("limit", 10000), 1, 65536, "limit") if action in ("diff", "show", "blame") else None
    git_timeout = 120 if action in _GIT_NETWORK_ACTIONS else 30
    approved_rid = approved_review_id or args.get("approved_review_id")
    runtime_pol = effective_runtime_policy()
    bypassed_gates = []

    def _attach_git_meta(payload):
        if isinstance(payload, dict):
            payload.setdefault("policy_mode", runtime_pol.get("mode"))
            if bypassed_gates:
                payload["_bypassed_gates"] = list(dict.fromkeys(bypassed_gates))
        return payload

    if action == "status":
        res = _run_git_raw(directory, ["status", "--porcelain=v1", "--branch", "--untracked-files=normal", "--ignore-submodules=all", "--", "."], timeout=30)
        if not res["ok"]:
            return {"ok": False, "action": "status", "directory": display_path(root, directory), "error": res.get("error")}
        branch = ""
        ahead = behind = 0
        staged, modified, untracked, entries = [], [], [], []
        for ln in res["stdout"].splitlines():
            if ln.startswith("## "):
                header = ln[3:].strip()
                m_ab = re.search(r"\[(?:ahead (\d+))?(?:,\s*)?(?:behind (\d+))?\]", header)
                if m_ab:
                    ahead = int(m_ab.group(1) or 0)
                    behind = int(m_ab.group(2) or 0)
                    header = header[: m_ab.start()].strip()
                branch = header.split("...", 1)[0].strip()
                continue
            if len(ln) >= 4:
                xy = ln[:2]
                rel_p = ln[3:].strip()
                entries.append({"status": xy, "path": rel_p})
                if xy == "??":
                    untracked.append(rel_p)
                else:
                    if xy[0] not in (" ", "?"):
                        staged.append(rel_p)
                    if xy[1] not in (" ", "?"):
                        modified.append(rel_p)
        return {
            "ok": True,
            "action": "status",
            "directory": display_path(root, directory),
            "branch": branch,
            "ahead": ahead,
            "behind": behind,
            "clean": len(entries) == 0,
            "staged": staged,
            "modified": modified,
            "untracked": untracked,
            "entries": entries,
            "text": res["stdout"],
        }

    if action == "rev_parse":
        cmd = ["rev-parse"]
        if args.get("show_toplevel") is True:
            cmd.append("--show-toplevel")
        elif args.get("is_inside_work_tree") is True:
            cmd.append("--is-inside-work-tree")
        else:
            if args.get("abbrev_ref") is True:
                cmd.append("--abbrev-ref")
            if args.get("short") is True:
                cmd.append("--short")
            cmd.append(_validate_git_ref(args.get("ref", "HEAD"), "ref"))
        res = _run_git_raw(directory, cmd, timeout=30)
        return {
            "ok": res["ok"],
            "action": "rev_parse",
            "value": (res.get("stdout") or "").strip(),
            "text": (res.get("stdout") or res.get("stderr") or "").strip(),
            **({"error": res["error"]} if not res["ok"] else {}),
        }

    if action == "diff":
        scopes = _scope_paths_list() or ["."]
        flags = ["diff", "--relative", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]
        if args.get("staged") is True:
            flags.append("--cached")
        if args.get("stat") is True:
            flags.append("--stat")
        if args.get("name_only") is True:
            flags.append("--name-only")
        if args.get("base"):
            flags.append(_validate_git_ref(args["base"], "base"))
            if args.get("target"):
                flags.append(_validate_git_ref(args["target"], "target"))
        elif args.get("ref"):
            flags.append(_validate_git_ref(args["ref"], "ref"))
        page = git_page(directory, [*flags, "--", *scopes], offset, page_limit)
        return {"ok": page["available"], "action": "diff", "staged": bool(args.get("staged")), **page}

    if action == "log":
        count = number(args.get("limit", 20), 1, 200, "limit")
        oneline = args.get("oneline") is True
        fmt = "%H%x1f%h%x1f%an%x1f%aI%x1f%s"
        cmd = ["log", "--no-show-signature", f"--max-count={count}", f"--format={fmt}"]
        if args.get("author"):
            author = str(args["author"]).strip()
            if author and not author.startswith("-") and "\0" not in author:
                cmd.append(f"--author={author[:120]}")
        if args.get("since"):
            since = str(args["since"]).strip()
            if since and not since.startswith("-") and "\0" not in since:
                cmd.append(f"--since={since[:80]}")
        if args.get("ref"):
            cmd.append(_validate_git_ref(args["ref"], "ref"))
        scope = _scope_path(args.get("path"))
        if scope:
            cmd.extend(["--", scope])
        res = _run_git_raw(directory, cmd, timeout=30)
        if not res["ok"]:
            return {"ok": False, "action": "log", "error": res.get("error")}
        commits = []
        lines_out = []
        for ln in res["stdout"].splitlines():
            parts = ln.split("\x1f")
            if len(parts) == 5:
                h, sh, author, date, subj = parts
                commits.append({"hash": h, "short_hash": sh, "author": author, "date": date, "subject": subj})
                lines_out.append(f"{sh} {subj}" if oneline else f"{sh} {date[:10]} {author}: {subj}")
        return {
            "ok": True,
            "action": "log",
            "directory": display_path(root, directory),
            "commits": commits,
            "total": len(commits),
            "text": "\n".join(lines_out),
        }

    if action == "show":
        ref = _validate_git_ref(args.get("ref", "HEAD"), "ref")
        cmd = ["show", "--no-ext-diff", "--no-textconv", "--no-show-signature"]
        if args.get("stat") is True:
            cmd.append("--stat")
        if args.get("name_only") is True:
            cmd.append("--name-only")
        cmd.append(ref)
        scope = _scope_path(args.get("path"))
        if scope:
            cmd.extend(["--", scope])
        page = git_page(directory, cmd, offset, page_limit)
        return {"ok": page["available"], "action": "show", "ref": ref, **page}

    if action == "blame":
        scope = _scope_path(args.get("path"), required=True)
        cmd = ["blame", "--no-textconv", "--line-porcelain"]
        start_line = args.get("start_line")
        end_line = args.get("end_line")
        if start_line is not None:
            s = number(start_line, 1, 2**31 - 1, "start_line")
            e = number(end_line, s, s + 500, "end_line") if end_line is not None else s + 200
            cmd.extend(["-L", f"{s},{e}"])
        if args.get("ref"):
            cmd.append(_validate_git_ref(args["ref"], "ref"))
        cmd.extend(["--", scope])
        res = _run_git_raw(directory, cmd, timeout=30)
        if not res["ok"]:
            return {"ok": False, "action": "blame", "path": scope, "error": res.get("error")}
        blame_lines = []
        cur = {}
        for ln in res["stdout"].splitlines():
            if re.match(r"^[0-9a-f]{40}\s+\d+\s+(\d+)", ln):
                parts = ln.split()
                cur = {"commit": parts[0][:12], "line": int(parts[2])}
            elif ln.startswith("author "):
                cur["author"] = ln[7:].strip()
            elif ln.startswith("summary "):
                cur["summary"] = ln[8:].strip()[:120]
            elif ln.startswith("\t"):
                cur["text"] = ln[1:][:400]
                blame_lines.append(cur)
                cur = {}
                if len(blame_lines) >= 500:
                    break
        return {
            "ok": True,
            "action": "blame",
            "path": scope,
            "lines": blame_lines,
            "total": len(blame_lines),
            "text": "\n".join(f"{r.get('line')}: {r.get('commit')} ({r.get('author', '')}) {r.get('text', '')}" for r in blame_lines[:200]),
        }

    if action == "branch":
        sub = (args.get("subaction") or "list").strip().lower()
        if sub == "list":
            res = _run_git_raw(directory, ["branch", "--list", "-a", "--format=%(HEAD)\t%(refname:short)\t%(objectname:short)\t%(upstream:short)"], timeout=30)
            if not res["ok"]:
                return {"ok": False, "action": "branch", "subaction": "list", "error": res.get("error")}
            branches = []
            current = None
            for ln in res["stdout"].splitlines():
                parts = ln.split("\t")
                if len(parts) == 4:
                    head_mark, name, commit, upstream = parts
                    is_cur = head_mark.strip() == "*"
                    if is_cur:
                        current = name
                    branches.append({"name": name, "current": is_cur, "commit": commit, "upstream": upstream or None})
            return {"ok": True, "action": "branch", "subaction": "list", "current": current, "branches": branches}
        name = _validate_git_ref(args.get("name") or args.get("ref"), "name")
        destructive_msg = None
        local_safe = False
        if sub == "create":
            git_args = ["branch", name]
            if args.get("start_point"):
                git_args.append(_validate_git_ref(args["start_point"], "start_point"))
            local_safe = True
        elif sub in ("switch", "checkout"):
            if args.get("create") is True:
                git_args = ["checkout", "-b", name]
            else:
                git_args = ["checkout", name]
            local_safe = True
        elif sub == "delete":
            if args.get("force") is True:
                git_args = ["branch", "-D", name]
                destructive_msg = f"不可逆强制删除分支需要确认：git branch -D {name}"
            else:
                git_args = ["branch", "-d", name]
                local_safe = True
        else:
            raise ValueError("branch subaction 仅支持 list、create、switch 或 delete")
        blocked = _gate_git_write(
            root, directory, git_args, args,
            destructive_override=destructive_msg, is_non_destructive_local=local_safe,
            approved_review_id=approved_rid, bypassed_out=bypassed_gates, runtime_pol=runtime_pol,
        )
        if blocked:
            return blocked
        res = _run_git_write_locked(directory, git_args, timeout=30)
        return _attach_git_meta({"ok": res["ok"], "action": "branch", "subaction": sub, "text": (res.get("stdout") or res.get("stderr") or "").strip(),
                **({"error": res["error"]} if not res["ok"] else {})})

    if action == "stash":
        sub = (args.get("subaction") or "list").strip().lower()
        if sub == "list":
            res = _run_git_raw(directory, ["stash", "list", "--format=%gd%x1f%h%x1f%aI%x1f%gs"], timeout=30)
            if not res["ok"]:
                return {"ok": False, "action": "stash", "subaction": "list", "error": res.get("error")}
            items = []
            for ln in res["stdout"].splitlines():
                parts = ln.split("\x1f")
                if len(parts) == 4:
                    items.append({"ref": parts[0], "hash": parts[1], "date": parts[2], "message": parts[3]})
            return {"ok": True, "action": "stash", "subaction": "list", "entries": items, "total": len(items)}
        if sub == "show":
            ref = _validate_git_ref(args.get("ref", "stash@{0}"), "ref")
            page = git_page(directory, ["stash", "show", "-p", "--no-ext-diff", "--no-textconv", ref], offset, 10000)
            return {"ok": page["available"], "action": "stash", "subaction": "show", "ref": ref, **page}
        destructive_msg = None
        local_safe = False
        if sub in ("drop", "clear"):
            git_args = ["stash", sub]
            if sub == "drop" and args.get("ref"):
                git_args.append(_validate_git_ref(args["ref"], "ref"))
            destructive_msg = f"不可逆丢弃 stash 需要确认：{' '.join(['git', *git_args])}"
        elif sub in ("push", "save"):
            msg = str(args.get("message") or "").strip()[:200]
            git_args = ["stash", "push"]
            if args.get("include_untracked") is True:
                git_args.append("-u")
            if msg:
                git_args.extend(["-m", msg])
            local_safe = True
        elif sub in ("pop", "apply"):
            git_args = ["stash", sub]
            if args.get("ref"):
                git_args.append(_validate_git_ref(args["ref"], "ref"))
            local_safe = True
        else:
            raise ValueError("stash subaction 仅支持 list、show、push、pop、apply、drop 或 clear")
        blocked = _gate_git_write(
            root, directory, git_args, args,
            destructive_override=destructive_msg, is_non_destructive_local=local_safe,
            approved_review_id=approved_rid, bypassed_out=bypassed_gates, runtime_pol=runtime_pol,
        )
        if blocked:
            return blocked
        res = _run_git_write_locked(directory, git_args, timeout=30)
        return _attach_git_meta({"ok": res["ok"], "action": "stash", "subaction": sub, "text": (res.get("stdout") or res.get("stderr") or "").strip(),
                **({"error": res["error"]} if not res["ok"] else {})})

    if action == "worktree":
        sub = (args.get("subaction") or "list").strip().lower()
        if sub == "list":
            res = _run_git_raw(directory, ["worktree", "list", "--porcelain"], timeout=30)
            if not res["ok"]:
                return {"ok": False, "action": "worktree", "subaction": "list", "error": res.get("error")}
            worktrees = []
            cur = {}
            for ln in res["stdout"].splitlines():
                if not ln.strip():
                    if cur:
                        worktrees.append(cur)
                        cur = {}
                    continue
                if ln.startswith("worktree "):
                    cur["path"] = ln[9:].strip()
                elif ln.startswith("HEAD "):
                    cur["head"] = ln[5:].strip()
                elif ln.startswith("branch "):
                    cur["branch"] = ln[7:].strip()
                elif ln in ("bare", "detached"):
                    cur[ln] = True
            if cur:
                worktrees.append(cur)
            return {"ok": True, "action": "worktree", "subaction": "list", "worktrees": worktrees, "total": len(worktrees)}
        destructive_msg = None
        if sub == "add":
            wt_path = project_path(root, args.get("path"), desktop=desktop)
            git_args = ["worktree", "add", str(wt_path)]
            if args.get("ref"):
                git_args.append(_validate_git_ref(args["ref"], "ref"))
        elif sub == "remove":
            wt_path = project_path(root, args.get("path"), desktop=desktop)
            if args.get("force") is True:
                git_args = ["worktree", "remove", "--force", str(wt_path)]
                destructive_msg = f"不可逆强制删除 worktree 需要确认：git worktree remove --force {wt_path.name}"
            else:
                git_args = ["worktree", "remove", str(wt_path)]
        elif sub == "prune":
            git_args = ["worktree", "prune"]
        else:
            raise ValueError("worktree subaction 仅支持 list、add、remove 或 prune")
        blocked = _gate_git_write(
            root, directory, git_args, args,
            destructive_override=destructive_msg, approved_review_id=approved_rid,
            bypassed_out=bypassed_gates, runtime_pol=runtime_pol,
        )
        if blocked:
            return blocked
        res = _run_git_write_locked(directory, git_args, timeout=30)
        return _attach_git_meta({"ok": res["ok"], "action": "worktree", "subaction": sub, "text": (res.get("stdout") or res.get("stderr") or "").strip(),
                **({"error": res["error"]} if not res["ok"] else {})})

    if action == "tag":
        sub = (args.get("subaction") or ("create" if args.get("name") else "list")).strip().lower()
        if sub == "list":
            cmd = ["tag", "--list"]
            if args.get("pattern"):
                pat = str(args["pattern"]).strip()
                if pat and not pat.startswith("-") and "\0" not in pat:
                    cmd.append(pat[:120])
            res = _run_git_raw(directory, cmd, timeout=30)
            if not res["ok"]:
                return {"ok": False, "action": "tag", "subaction": "list", "error": res.get("error")}
            tags = [ln.strip() for ln in res["stdout"].splitlines() if ln.strip()]
            return {"ok": True, "action": "tag", "subaction": "list", "tags": tags, "total": len(tags), "text": "\n".join(tags)}
        name = _validate_git_ref(args.get("name") or args.get("ref"), "name")
        destructive_msg = None
        local_safe = False
        if sub == "create":
            git_args = ["tag"]
            if args.get("force") is True:
                git_args.append("-f")
                destructive_msg = f"覆盖已有标签需要确认：git tag -f {name}"
            else:
                local_safe = True
            msg = str(args.get("message") or "").strip()[:500]
            if msg:
                git_args.extend(["-a", name, "-m", msg])
            else:
                git_args.append(name)
            if args.get("target") or (args.get("ref") and args.get("name")):
                git_args.append(_validate_git_ref(args.get("target") or args.get("ref"), "target"))
        elif sub == "delete":
            git_args = ["tag", "-d", name]
            destructive_msg = f"删除标签需要确认：git tag -d {name}"
        else:
            raise ValueError("tag subaction 仅支持 list、create 或 delete")
        blocked = _gate_git_write(
            root, directory, git_args, args,
            destructive_override=destructive_msg, is_non_destructive_local=local_safe,
            approved_review_id=approved_rid, bypassed_out=bypassed_gates, runtime_pol=runtime_pol,
        )
        if blocked:
            return blocked
        res = _run_git_write_locked(directory, git_args, timeout=30)
        return _attach_git_meta({"ok": res["ok"], "action": "tag", "subaction": sub, "text": (res.get("stdout") or res.get("stderr") or "").strip(),
                **({"error": res["error"]} if not res["ok"] else {})})

    if action == "remote":
        sub = (args.get("subaction") or "list").strip().lower()
        if sub == "list":
            res = _run_git_raw(directory, ["remote", "-v"], timeout=30)
            if not res["ok"]:
                return {"ok": False, "action": "remote", "subaction": "list", "error": res.get("error")}
            remotes = []
            for ln in res["stdout"].splitlines():
                parts = ln.split()
                if len(parts) >= 2:
                    remotes.append({"name": parts[0], "url": parts[1], "kind": parts[2].strip("()") if len(parts) >= 3 else ""})
            return {"ok": True, "action": "remote", "subaction": "list", "remotes": remotes, "text": res["stdout"].strip()}
        if sub in ("get_url", "get-url"):
            rname = _validate_git_remote_name(args.get("name") or args.get("remote") or "origin")
            res = _run_git_raw(directory, ["remote", "get-url", rname], timeout=30)
            return {"ok": res["ok"], "action": "remote", "subaction": "get_url", "name": rname,
                    "url": (res.get("stdout") or "").strip(), "text": (res.get("stdout") or res.get("stderr") or "").strip(),
                    **({"error": res["error"]} if not res["ok"] else {})}
        if sub == "show":
            rname = _validate_git_remote_name(args.get("name") or args.get("remote") or "origin")
            res = _run_git_raw(directory, ["remote", "show", "-n", rname], timeout=30)
            return {"ok": res["ok"], "action": "remote", "subaction": "show", "name": rname,
                    "text": (res.get("stdout") or res.get("stderr") or "").strip(),
                    **({"error": res["error"]} if not res["ok"] else {})}
        rname = _validate_git_remote_name(args.get("name") or args.get("remote"))
        if sub == "add":
            url = _validate_git_url(args.get("url"), root, directory, desktop=desktop)
            git_args = ["remote", "add", rname, url]
        elif sub in ("set_url", "set-url"):
            url = _validate_git_url(args.get("url"), root, directory, desktop=desktop)
            git_args = ["remote", "set-url", rname, url]
        elif sub == "remove":
            git_args = ["remote", "remove", rname]
        else:
            raise ValueError("remote subaction 仅支持 list、get_url、show、add、set_url 或 remove")
        blocked = _gate_git_write(
            root, directory, git_args, args, approved_review_id=approved_rid,
            bypassed_out=bypassed_gates, runtime_pol=runtime_pol,
        )
        if blocked:
            return blocked
        res = _run_git_write_locked(directory, git_args, timeout=30)
        return _attach_git_meta({"ok": res["ok"], "action": "remote", "subaction": sub, "text": (res.get("stdout") or res.get("stderr") or "").strip(),
                **({"error": res["error"]} if not res["ok"] else {})})

    # Controlled mutating git actions
    destructive_msg = None
    local_safe = False
    if action == "reset":
        git_args = ["reset"]
        if args.get("hard") is True or args.get("mode") == "hard":
            git_args.append("--hard")
            destructive_msg = "不可逆 Git 重置操作需要确认：git reset --hard"
        elif args.get("soft") is True:
            git_args.append("--soft")
        if args.get("ref"):
            git_args.append(_validate_git_ref(args["ref"], "ref"))
    elif action == "clean":
        git_args = ["clean"]
        if args.get("force") is True:
            git_args.append("-f")
        if args.get("directories", True) is True:
            git_args.append("-d")
        if args.get("ignored") is True:
            git_args.append("-x")
        if args.get("dry_run") is True:
            git_args.append("-n")
        if args.get("force") is True and args.get("dry_run") is not True:
            destructive_msg = f"不可逆 Git 清理操作需要确认：{' '.join(['git', *git_args])}"
    elif action == "push":
        git_args = ["push"]
        if args.get("force") is True:
            git_args.append("--force")
            destructive_msg = "不可逆 Git 强推操作需要确认：git push --force"
        elif args.get("force_with_lease") is True:
            git_args.append("--force-with-lease")
            destructive_msg = "不可逆 Git 强推操作需要确认：git push --force-with-lease"
        if args.get("set_upstream") is True:
            git_args.append("-u")
        if args.get("tags") is True:
            git_args.append("--tags")
        if args.get("remote"):
            git_args.append(_validate_git_remote_name(args["remote"], "remote"))
        if args.get("ref"):
            git_args.append(_validate_git_ref(args["ref"], "ref"))
    elif action == "add":
        scoped_list = _scope_paths_list()
        git_args = ["add"]
        if args.get("all") is True:
            git_args.append("-A")
        elif args.get("update") is True:
            git_args.append("-u")
        if scoped_list:
            git_args.extend(["--", *scoped_list])
        elif args.get("all") is not True and args.get("update") is not True:
            git_args.extend(["--", "."])
        local_safe = True
    elif action == "commit":
        git_args = ["commit"]
        if args.get("all") is True:
            git_args.append("-a")
        if args.get("amend") is True:
            git_args.append("--amend")
        if args.get("no_verify") is True:
            git_args.append("--no-verify")
        if args.get("allow_empty") is True:
            git_args.append("--allow-empty")
        msg = args.get("message")
        if msg is None and args.get("amend") is True:
            git_args.append("--no-edit")
        else:
            if not isinstance(msg, str) or not msg.strip() or len(msg) > 2000:
                raise ValueError("git commit 需要 1–2000 字符的 message")
            git_args.extend(["-m", msg.strip()])
        local_safe = True
    elif action == "restore":
        scoped_list = _scope_paths_list()
        if not scoped_list:
            raise ValueError("git restore 需要指定 path 或 paths")
        git_args = ["restore"]
        if args.get("staged") is True:
            git_args.append("--staged")
        if args.get("worktree") is True:
            git_args.append("--worktree")
        if args.get("source"):
            git_args.append("--source=" + _validate_git_ref(args["source"], "source"))
        git_args.extend(["--", *scoped_list])
        local_safe = True
    elif action == "fetch":
        git_args = ["fetch"]
        if args.get("all") is True:
            git_args.append("--all")
        if args.get("prune") is True:
            git_args.append("--prune")
        if args.get("tags") is True:
            git_args.append("--tags")
        if args.get("remote"):
            git_args.append(_validate_git_remote_name(args["remote"], "remote"))
        if args.get("ref"):
            git_args.append(_validate_git_ref(args["ref"], "ref"))
    elif action == "pull":
        git_args = ["pull"]
        if args.get("rebase") is True:
            git_args.append("--rebase")
        if args.get("ff_only") is True:
            git_args.append("--ff-only")
        if args.get("remote"):
            git_args.append(_validate_git_remote_name(args["remote"], "remote"))
        if args.get("ref"):
            git_args.append(_validate_git_ref(args["ref"], "ref"))
    elif action == "merge":
        git_args = ["merge"]
        if args.get("abort") is True:
            git_args.append("--abort")
            local_safe = True
        else:
            if args.get("no_ff") is True:
                git_args.append("--no-ff")
            if args.get("ff_only") is True:
                git_args.append("--ff-only")
            if args.get("squash") is True:
                git_args.append("--squash")
            git_args.append(_validate_git_ref(args.get("ref"), "ref"))
    elif action == "rebase":
        git_args = ["rebase"]
        if args.get("abort") is True:
            git_args.append("--abort")
            local_safe = True
        elif args.get("continue") is True:
            git_args.append("--continue")
        elif args.get("skip") is True:
            git_args.append("--skip")
        else:
            if args.get("autostash") is True:
                git_args.append("--autostash")
            if args.get("onto"):
                git_args.extend(["--onto", _validate_git_ref(args["onto"], "onto")])
            git_args.append(_validate_git_ref(args.get("ref"), "ref"))
    elif action == "cherry_pick":
        git_args = ["cherry-pick"]
        if args.get("abort") is True:
            git_args.append("--abort")
            local_safe = True
        elif args.get("continue") is True:
            git_args.append("--continue")
        else:
            if args.get("no_commit") is True:
                git_args.append("-n")
            raw_refs = args.get("refs")
            if isinstance(raw_refs, list) and raw_refs:
                if len(raw_refs) > 20:
                    raise ValueError("cherry_pick 一次最多 20 个提交")
                git_args.extend(_validate_git_ref(r, "refs") for r in raw_refs)
            else:
                git_args.append(_validate_git_ref(args.get("ref"), "ref"))
    elif action == "revert":
        git_args = ["revert", "--no-edit"]
        if args.get("abort") is True:
            git_args = ["revert", "--abort"]
            local_safe = True
        elif args.get("continue") is True:
            git_args = ["revert", "--continue"]
        else:
            if args.get("no_commit") is True:
                git_args.append("-n")
            git_args.append(_validate_git_ref(args.get("ref"), "ref"))
    elif action == "init":
        git_args = ["init"]
        if args.get("branch"):
            git_args.extend(["-b", _validate_git_ref(args["branch"], "branch")])
        local_safe = True
    elif action == "clone":
        url = _validate_git_url(args.get("url"), root, directory, desktop=desktop)
        git_args = ["clone"]
        if args.get("branch"):
            git_args.extend(["-b", _validate_git_ref(args["branch"], "branch")])
        if args.get("depth") is not None:
            depth_i = number(args["depth"], 1, 10000, "depth")
            git_args.extend(["--depth", str(depth_i)])
        git_args.extend(["--", url])
        if args.get("path"):
            dest_rel = _scope_path(args["path"], required=True)
            git_args.append(dest_rel)
    else:
        raise ValueError(f"不支持的 git 动作：{action}")

    blocked = _gate_git_write(
        root, directory, git_args, args,
        destructive_override=destructive_msg, is_non_destructive_local=local_safe,
        approved_review_id=approved_rid, bypassed_out=bypassed_gates, runtime_pol=runtime_pol,
    )
    if blocked:
        return blocked
    res = _run_git_write_locked(directory, git_args, timeout=git_timeout)
    return _attach_git_meta({"ok": res["ok"], "action": action, "text": (res.get("stdout") or res.get("stderr") or "").strip(),
            **({"error": res["error"]} if not res["ok"] else {})})


def _read_source_slice(path, display_base, args):
    """Read line slice of a source file, streaming O(1) RAM for files >4 MiB and supporting optional line_numbers."""
    if "line_numbers" in args and args["line_numbers"] is not None:
        line_numbers = args["line_numbers"]
    else:
        line_numbers = args.get("format") == "code"
    if type(line_numbers) is not bool:
        raise ValueError("line_numbers 需要布尔值")
    st = path.stat()
    file_size = st.st_size
    file_mtime_ns = st.st_mtime_ns
    disp_path = display_path(display_base, path)
    from file_ops import _build_file_etag, try_etag_lease_hit
    if isinstance(args, dict) and isinstance(args.get("_known_etags"), dict):
        if "start_line" in args and args["start_line"] is not None:
            _req_s = number(args["start_line"], 1, 100_000_000, "start_line")
        else:
            _req_s = 1
        if "end_line" in args and args["end_line"] is not None:
            number(args["end_line"], _req_s, 100_000_000, "end_line")
        if "line_count" in args and args["line_count"] is not None:
            number(args["line_count"], 1, 3000, "line_count")
        if "column_offset" in args and args["column_offset"] is not None:
            number(args["column_offset"], 0, file_size, "column_offset")
        lease_hit = try_etag_lease_hit(
            path,
            st,
            args,
            display_path_str=disp_path,
            raw_path=args.get("path"),
            default_line_count=300,
        )
        if lease_hit is not None:
            return lease_hit
    if file_size > 4 * 1024 * 1024:
        from file_ops import _open_text_window, _window_lines
        start = number(args.get("start_line", 1), 1, 100_000_000, "start_line")
        end_line_arg = args.get("end_line")
        if end_line_arg is not None and "line_count" not in args:
            end_req = number(end_line_arg, start, 100_000_000, "end_line")
            count = min(3000, max(1, end_req - start + 1))
        else:
            count = number(args.get("line_count", 300), 1, 3000, "line_count")
        column = number(args.get("column_offset", 0), 0, file_size, "column_offset")
        end_target = start - 1 + count
        parts = []
        used_bytes = 0
        actual_end = start - 1
        has_more = False
        next_col = 0
        fresh = args.get("force_full") is True or args.get("_force_full") is True
        with _open_text_window(path, file_size, file_mtime_ns, start, "", fresh) as (reader, encoding, bom, total_lines):
            lines = _window_lines(reader, start, end_target, 131072, column)
            for lineno, ln in enumerate(lines, start):
                chunk = ln[column:] if lineno == start else ln
                formatted = f"{lineno}| {chunk}" if line_numbers else chunk
                data = formatted.encode("utf-8")
                if used_bytes + len(data) > 131072:
                    if not parts:
                        clipped = data[:131072].decode("utf-8", errors="ignore")
                        parts.append(clipped)
                        actual_end = lineno
                        prefix_len = len(f"{lineno}| ") if line_numbers else 0
                        next_col = column + len(clipped) - prefix_len
                    has_more = True
                    break
                parts.append(formatted)
                used_bytes += len(data)
                actual_end = lineno
            if total_lines is None and not has_more:
                has_more = bool(reader.read(1))
        if total_lines is not None and actual_end >= start and actual_end < total_lines:
            has_more = True
        next_line = (actual_end if next_col else (actual_end + 1)) if (has_more and actual_end >= start) else None
        return {
            "path": disp_path,
            "sha256": None,
            "size": int(file_size),
            "mtime_ns": int(file_mtime_ns),
            "etag": _build_file_etag(file_mtime_ns, file_size),
            "encoding": encoding,
            "bom": bool(bom),
            "start_line": start,
            "end_line": actual_end,
            "column_offset": column,
            "text": "".join(parts),
            "total_lines": total_lines,
            "next_line": next_line,
            "next_column_offset": next_col if next_line is not None else None,
            "streamed": True,
        }

    raw, value, encoding, bom = source(path)
    sha_hex = sha(raw)
    etag = _build_file_etag(file_mtime_ns, len(raw), sha_hex)
    lines = value.splitlines(keepends=True)
    start = number(args.get("start_line", 1), 1, max(1, len(lines)), "start_line")
    end_line_arg = args.get("end_line")
    if end_line_arg is not None and "line_count" not in args:
        end_req = number(end_line_arg, start, 100_000_000, "end_line")
        count = min(3000, max(1, end_req - start + 1))
    else:
        count = number(args.get("line_count", 300), 1, 3000, "line_count")
    column = number(args.get("column_offset", 0), 0, max(0, len(lines[start - 1]) if lines else 0), "column_offset")
    end = min(len(lines), start - 1 + count)
    if line_numbers:
        parts = []
        used_bytes = 0
        position = start - 1
        next_col = 0
        for idx in range(start - 1, end):
            raw_ln = lines[idx][column:] if (idx == start - 1 and column) else lines[idx]
            piece = f"{idx + 1}| {raw_ln}"
            b_len = len(piece.encode("utf-8", errors="ignore"))
            if used_bytes + b_len <= 131072:
                parts.append(piece)
                used_bytes += b_len
                position = idx + 1
            else:
                if not parts:
                    clipped = piece.encode("utf-8")[:131072].decode("utf-8", errors="ignore")
                    parts.append(clipped)
                    next_col = column + len(clipped) - len(f"{idx + 1}| ")
                    position = idx + 1
                break
        return {
            "path": disp_path,
            "sha256": sha_hex,
            "size": len(raw),
            "mtime_ns": int(file_mtime_ns),
            "etag": etag,
            "encoding": encoding,
            "bom": bool(bom),
            "start_line": start,
            "end_line": position,
            "column_offset": column,
            "text": "".join(parts),
            "total_lines": len(lines),
            "next_line": position if next_col else (position + 1 if position < len(lines) else None),
            "next_column_offset": next_col if next_col or position < len(lines) else None,
        }
    excerpt = "".join(lines[start - 1 : end])[column:][:131072].encode("utf-8")[:131072].decode("utf-8", errors="ignore")
    position, used = start - 1, column + len(excerpt)
    while position < end and used >= len(lines[position]):
        used -= len(lines[position])
        position += 1
    actual_end = position if used == 0 else min(len(lines), position + 1)
    return {
        "path": disp_path,
        "sha256": sha_hex,
        "size": len(raw),
        "mtime_ns": int(file_mtime_ns),
        "etag": etag,
        "encoding": encoding,
        "bom": bool(bom),
        "start_line": start,
        "end_line": actual_end,
        "column_offset": column,
        "text": excerpt,
        "total_lines": len(lines),
        "next_line": position + 1 if position < len(lines) else None,
        "next_column_offset": used if position < len(lines) else None,
    }


def _read_code_items(root, directory, items, args):
    """Heterogeneous multi-file range / symbol read (up to 16 items per round)."""
    if not isinstance(items, list) or not 1 <= len(items) <= 16:
        raise ValueError("items 需要 1–16 个读取项")
    default_line_numbers = args.get("line_numbers", True)
    if type(default_line_numbers) is not bool:
        raise ValueError("line_numbers 需要布尔值")
    rows = []
    for idx, item in enumerate(items):
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"].strip():
            rows.append({"index": idx, "ok": False, "path": None, "error": "每项需提供有效的 path"})
            continue
        raw_path = item["path"]
        try:
            if root is not None:
                target = _resolve_in_directory(root, directory, raw_path, allow_git_read=True)
                disp_base = root
            else:
                target = project_path(None, raw_path, base=directory, allow_git_read=True)
                disp_base = directory
            if is_read_blocked_path(target, include_dotenv=True):
                raise ValueError("该目录包含运行配置或账户数据，请指定普通工作文件夹")
            slice_args = {"line_numbers": item.get("line_numbers", default_line_numbers), "path": raw_path}
            if isinstance(args.get("_known_etags"), dict):
                slice_args["_known_etags"] = args["_known_etags"]
            if args.get("force_full") is True or args.get("_force_full") is True or item.get("force_full") is True or item.get("_force_full") is True:
                slice_args["force_full"] = True
            if "column_offset" in item:
                slice_args["column_offset"] = item["column_offset"]
            sym_meta = {}
            sym_name = item.get("symbol")
            if sym_name is not None:
                _lang, sym_info = find_symbol_in_file(target, sym_name)
                if sym_info is None:
                    raise ValueError(f"文件中未找到符号：{sym_name}")
                s_line = int(sym_info.get("line") or 1)
                e_line = int(sym_info.get("end_line") or s_line)
                if e_line < s_line:
                    e_line = s_line
                slice_args["start_line"] = item.get("start_line", s_line)
                if "end_line" in item and item["end_line"] is not None:
                    slice_args["end_line"] = item["end_line"]
                elif "line_count" in item and item["line_count"] is not None:
                    slice_args["line_count"] = item["line_count"]
                else:
                    slice_args["end_line"] = e_line
                sym_meta["symbol"] = sym_info.get("name") or sym_name
                if sym_info.get("kind"):
                    sym_meta["symbol_kind"] = sym_info["kind"]
            else:
                if item.get("start_line") is not None:
                    slice_args["start_line"] = item["start_line"]
                if item.get("end_line") is not None:
                    slice_args["end_line"] = item["end_line"]
                if item.get("line_count") is not None:
                    slice_args["line_count"] = item["line_count"]
                elif "start_line" not in slice_args and "end_line" not in slice_args:
                    slice_args["line_count"] = 200
            sliced = _read_source_slice(target, disp_base, slice_args)
            rows.append({"index": idx, "ok": True, **sym_meta, **sliced})
        except (OSError, ValueError) as exc:
            rows.append({"index": idx, "ok": False, "path": raw_path, **({"symbol": item.get("symbol")} if item.get("symbol") else {}), "error": str(exc)[:400]})
    return {"ok": all(r.get("ok") for r in rows), "total": len(rows), "items": rows}


_RANK_SOURCE_EXTS = frozenset({".py", ".pyi", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte",
                               ".go", ".rs", ".cs", ".java", ".kt", ".rb", ".php", ".swift", ".c", ".h", ".cpp", ".hpp", ".cc"})
_JS_RESOLVE_EXTS = (".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".mts", ".cts", ".vue", ".svelte")
_RE_JS_IMPORT = re.compile(r"""(?:\bimport\s+(?:[\w*{}\s,$]+?\s+from\s+)?|\bexport\s+[\w*{}\s,$]*?\s+from\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"\n]{1,200})['"]""")
_RE_PY_FROM = re.compile(r"^\s*from\s+(\.*)([\w.]*)\s+import\s+([\w*,\s()]+)", re.MULTILINE)
_RE_PY_IMPORT = re.compile(r"^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)", re.MULTILINE)
_RE_GO_IMPORT = re.compile(r'^\s*(?:import\s+)?(?:[\w.]+\s+)?"([\w./-]+)"', re.MULTILINE)
_RE_RS_MOD = re.compile(r"^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*;", re.MULTILINE)
_ENTRY_STEMS = frozenset({"main", "index", "app", "server", "cli", "__main__", "manage", "program", "lib", "mod"})


def _git_dirty_paths(git_info):
    """Parse `git status --short --branch` text into (branch, [(xy, path)])."""
    branch, rows = "", []
    if isinstance(git_info, dict) and git_info.get("available"):
        for ln in str(git_info.get("text") or "").splitlines():
            if ln.startswith("## "):
                branch = ln[3:].strip().split("...", 1)[0].strip()
            elif len(ln) >= 4:
                path = ln[3:].strip()
                if " -> " in path:
                    path = path.split(" -> ", 1)[1].strip()
                rows.append((ln[:2], path.strip('"').replace("\\", "/")))
    return branch, rows


def _scan_rank_sources(directory, *, max_files=600, max_depth=7, deadline_s=1.2, max_file_bytes=512 * 1024, include_ignored=False):
    """Bounded, ignore-aware walk returning {rel_posix: Path} for source files used by import-centrality ranking."""
    files = {}
    started = time.monotonic()
    root_rules = () if include_ignored else load_gitignore_rules(directory, base_rel="")
    stack = [(directory, "", root_rules, 0)]
    truncated = False
    while stack:
        if len(files) >= max_files or time.monotonic() - started > deadline_s:
            truncated = True
            break
        cur, rel_prefix, rules, depth = stack.pop()
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name.casefold())
        except OSError:
            continue
        for entry in entries:
            try:
                meta = entry.stat(follow_symlinks=False)
                if is_blocked_reparse(meta):
                    continue
                ep = Path(entry.path)
                if is_read_blocked_path(ep):
                    continue
                is_dir = stat.S_ISDIR(meta.st_mode)
                rel = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                if is_dir and (is_default_omit_dir(entry.name) or entry.name.startswith(".")):
                    continue
                if rules and is_ignored(rel, entry.name, is_dir, rules):
                    continue
                if is_dir:
                    if depth + 1 <= max_depth:
                        stack.append((ep, rel, () if include_ignored else extend_rules(rules, ep, rel), depth + 1))
                elif stat.S_ISREG(meta.st_mode) and ep.suffix.lower() in _RANK_SOURCE_EXTS and (max_file_bytes is None or meta.st_size <= max_file_bytes):
                    files[rel] = ep
                    if len(files) >= max_files:
                        truncated = True
                        break
            except OSError:
                continue
    return files, truncated


def _resolve_import_target(spec, importer_rel, files, py_modules):
    """Resolve an import specifier from importer_rel to a repo-relative file (or None)."""
    importer_dir = importer_rel.rsplit("/", 1)[0] if "/" in importer_rel else ""
    if spec.startswith((".", "/")) and not spec.startswith("//"):
        base = spec.lstrip("/") if spec.startswith("/") else (f"{importer_dir}/{spec}" if importer_dir else spec)
        parts = []
        for seg in base.split("/"):
            if seg in ("", "."):
                continue
            if seg == "..":
                if parts:
                    parts.pop()
                continue
            parts.append(seg)
        cand = "/".join(parts)
        if cand in files:
            return cand
        stem_cand = cand.rsplit(".", 1)[0] if "." in cand.rsplit("/", 1)[-1] else cand
        for ext in _JS_RESOLVE_EXTS + (".py", ".rs", ".go"):
            if stem_cand + ext in files:
                return stem_cand + ext
            if f"{cand}/index{ext}" in files:
                return f"{cand}/index{ext}"
        return None
    return py_modules.get(spec)


def _import_fan_in(files, *, deadline_s=1.0):
    """Count distinct importer files per target file (import fan-in centrality)."""
    py_modules = {}
    for rel in files:
        if rel.endswith((".py", ".pyi")):
            mod = rel.rsplit(".", 1)[0].replace("/", ".")
            if mod.endswith(".__init__"):
                mod = mod[: -len(".__init__")]
            py_modules.setdefault(mod, rel)
            short = mod.rsplit(".", 1)[-1]
            py_modules.setdefault(short, rel)
    fan_in = {}
    started = time.monotonic()
    # Keep the static map scan bounded and independent of the time a dirty edit takes to read.
    per_file_bytes = min(256 * 1024, (16 * 1024 * 1024) // max(1, len(files)))
    for rel, path in files.items():
        if deadline_s is not None and time.monotonic() - started > deadline_s:
            break
        try:
            with path.open("rb") as fh:
                raw = fh.read(per_file_bytes)
            text = raw.decode("utf-8", errors="ignore")
        except OSError:
            continue
        targets = set()
        low = rel.lower()
        if low.endswith((".py", ".pyi")):
            importer_pkg = rel.rsplit("/", 1)[0].replace("/", ".") if "/" in rel else ""
            for dots, mod, names in _RE_PY_FROM.findall(text):
                if dots:
                    pkg_parts = importer_pkg.split(".") if importer_pkg else []
                    up = len(dots) - 1
                    base_parts = pkg_parts[: len(pkg_parts) - up] if up <= len(pkg_parts) else []
                    full = ".".join([p for p in base_parts + ([mod] if mod else []) if p])
                else:
                    full = mod
                hit = py_modules.get(full) if full else None
                if hit:
                    targets.add(hit)
                for name in re.split(r"[\s,()]+", names):
                    name = name.strip()
                    if name and name != "*":
                        sub = py_modules.get(f"{full}.{name}" if full else name)
                        if sub:
                            targets.add(sub)
            for group in _RE_PY_IMPORT.findall(text):
                for mod in group.split(","):
                    hit = py_modules.get(mod.strip())
                    if hit:
                        targets.add(hit)
        elif low.endswith(_JS_RESOLVE_EXTS):
            for spec in _RE_JS_IMPORT.findall(text):
                hit = _resolve_import_target(spec, rel, files, {})
                if hit:
                    targets.add(hit)
        elif low.endswith(".rs"):
            importer_dir = rel.rsplit("/", 1)[0] if "/" in rel else ""
            for mod in _RE_RS_MOD.findall(text):
                for cand in (f"{importer_dir}/{mod}.rs" if importer_dir else f"{mod}.rs",
                             f"{importer_dir}/{mod}/mod.rs" if importer_dir else f"{mod}/mod.rs"):
                    if cand in files:
                        targets.add(cand)
                        break
        elif low.endswith(".go"):
            for spec in _RE_GO_IMPORT.findall(text):
                tail = spec.rsplit("/", 1)[-1]
                for cand in files:
                    if cand.endswith(".go") and cand.rsplit("/", 2)[-2:-1] == [tail]:
                        targets.add(cand)
        targets.discard(rel)
        for t in targets:
            fan_in[t] = fan_in.get(t, 0) + 1
    return fan_in


def rank_repo_files(directory, git_info=None, *, limit=12):
    """Rank entrypoints first, then shallow files, symbol count and relative path."""
    files, truncated = _scan_rank_sources(directory)
    groups = {}
    for rel in files:
        priority = (Path(rel).stem.casefold() not in _ENTRY_STEMS, rel.count("/"))
        groups.setdefault(priority, []).append(rel)
    ranked = []
    for priority in sorted(groups):
        if len(ranked) >= limit:
            break
        rows = []
        for rel in groups[priority]:
            try:
                _, symbols = extract_file_symbols(files[rel], max_bytes=65536)
            except (OSError, ValueError):
                symbols = []
            rows.append((-len(symbols), rel))
        for count, rel in sorted(rows)[:limit - len(ranked)]:
            ranked.append({"path": rel, "symbols": -count})
    fan_in = _import_fan_in(files, deadline_s=None)
    for row in ranked:
        if row["path"] in fan_in:
            row["fan_in"] = fan_in[row["path"]]
    return ranked, {"files_scanned": len(files), **({"scan_truncated": True} if truncated else {})}


_REPO_MAP_CACHE_LOCK = Lock()
_REPO_MAP_CACHE = {}
_REPO_MAP_CACHE_MAX = 32
_REPO_MAP_CACHE_TTL_S = 300.0
_REPO_MAP_CACHE_STATS = {"hits": 0, "misses": 0, "evictions": 0, "expired": 0}


def clear_repo_map_cache():
    with _REPO_MAP_CACHE_LOCK:
        _REPO_MAP_CACHE.clear()
        for k in _REPO_MAP_CACHE_STATS:
            _REPO_MAP_CACHE_STATS[k] = 0


def repo_map_cache_stats():
    with _REPO_MAP_CACHE_LOCK:
        return {**_REPO_MAP_CACHE_STATS, "size": len(_REPO_MAP_CACHE), "max_size": _REPO_MAP_CACHE_MAX, "ttl_s": _REPO_MAP_CACHE_TTL_S}


def _stat_sig(path):
    try:
        st = path.stat()
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _resolve_git_dir(directory):
    git_entry = directory / ".git"
    try:
        if git_entry.is_dir():
            return git_entry
        if git_entry.is_file() and git_entry.stat().st_size <= 4096:
            first = git_entry.read_text(encoding="utf-8", errors="ignore").strip()
            if first.lower().startswith("gitdir:"):
                raw = first.split(":", 1)[1].strip()
                target = Path(raw)
                if not target.is_absolute():
                    target = (directory / target).resolve()
                if target.is_dir():
                    return target
    except OSError:
        return None
    return None


def _find_git_dir(directory):
    cur = Path(directory).resolve()
    for _ in range(16):
        found = _resolve_git_dir(cur)
        if found is not None:
            return found
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    return None


def _git_common_dir(git_dir):
    try:
        common = git_dir / "commondir"
        if common.is_file() and common.stat().st_size <= 4096:
            raw = common.read_text(encoding="utf-8", errors="ignore").strip()
            if raw:
                target = Path(raw)
                if not target.is_absolute():
                    target = (git_dir / target).resolve()
                if target.is_dir():
                    return target
    except OSError:
        pass
    return git_dir


def _resolve_git_head_sha(git_dir):
    """Resolve current git HEAD commit SHA (or ref string for unborn branches) without spawning git."""
    if git_dir is None:
        return ""
    head_path = git_dir / "HEAD"
    try:
        head_text = head_path.read_text(encoding="utf-8", errors="ignore").strip()
    except OSError:
        return ""
    if not head_text:
        return ""
    if not head_text.startswith("ref:"):
        return head_text[:64]
    rel_ref = head_text.split(":", 1)[1].strip()
    if not rel_ref or ".." in Path(rel_ref).parts:
        return head_text[:160]
    common_dir = _git_common_dir(git_dir)
    for base in (git_dir, common_dir):
        ref_file = base / rel_ref
        try:
            if ref_file.is_file():
                sha_val = ref_file.read_text(encoding="utf-8", errors="ignore").strip()
                if sha_val:
                    return sha_val[:64]
        except OSError:
            pass
    for base in (git_dir, common_dir):
        packed = base / "packed-refs"
        try:
            if packed.is_file() and packed.stat().st_size <= 8 * 1024 * 1024:
                for line in packed.read_text(encoding="utf-8", errors="ignore").splitlines():
                    if not line or line.startswith(("#", "^")):
                        continue
                    parts = line.split(" ", 1)
                    if len(parts) == 2 and parts[1].strip() == rel_ref:
                        return parts[0].strip()[:64]
        except OSError:
            pass
    return f"unborn:{rel_ref[:120]}"


def _compute_dirty_hash(directory, git_dir, git_info):
    """Compute a fast, deterministic workspace dirty hash that invalidates immediately on file edits."""
    h = hashlib.sha256()
    for label, p in (
        ("dir", directory),
        ("pkg", directory / "package.json"),
        ("pyproj", directory / "pyproject.toml"),
    ):
        h.update(f"{label}:{_stat_sig(p)}\n".encode("utf-8"))
    if git_dir is not None:
        h.update(f"index:{_stat_sig(git_dir / 'index')}\n".encode("utf-8"))
    if isinstance(git_info, dict) and git_info.get("available"):
        raw_text = str(git_info.get("text") or "")
        h.update(f"git_status:{raw_text}\n".encode("utf-8"))
        _branch, dirty_rows = _git_dirty_paths(git_info)
        for xy, rel in dirty_rows[:256]:
            target = directory / rel.rstrip("/")
            h.update(f"d:{xy}:{rel}:{_stat_sig(target)}\n".encode("utf-8"))
            if rel.endswith("/") and target.is_dir():
                try:
                    for idx, child in enumerate(sorted(os.scandir(target), key=lambda e: e.name.casefold())):
                        if idx >= 64:
                            break
                        try:
                            st = child.stat(follow_symlinks=False)
                            h.update(f"du:{rel}{child.name}:{st.st_mtime_ns}:{st.st_size}\n".encode("utf-8"))
                        except OSError:
                            pass
                except OSError:
                    pass
    else:
        # Non-git fallback: bounded depth<=2 stat fingerprint respecting ignore rules.
        root_rules = load_gitignore_rules(directory, base_rel="")
        stack = [(directory, "", root_rules, 0)]
        seen = 0
        while stack and seen < 256:
            cur, rel_prefix, rules, depth = stack.pop()
            try:
                entries = sorted(os.scandir(cur), key=lambda e: e.name.casefold())
            except OSError:
                continue
            for entry in entries:
                if seen >= 256:
                    break
                try:
                    meta = entry.stat(follow_symlinks=False)
                    if is_blocked_reparse(meta):
                        continue
                    is_dir = stat.S_ISDIR(meta.st_mode)
                    rel = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                    if is_dir and (is_default_omit_dir(entry.name) or entry.name.startswith(".")):
                        continue
                    if rules and is_ignored(rel, entry.name, is_dir, rules):
                        continue
                    seen += 1
                    h.update(f"f:{rel}:{meta.st_mtime_ns}:{meta.st_size}\n".encode("utf-8"))
                    if is_dir and depth < 2:
                        ep = Path(entry.path)
                        stack.append((ep, rel, extend_rules(rules, ep, rel), depth + 1))
                except OSError:
                    continue
    return h.hexdigest()[:24]


def _repo_map_cache_signature(directory, git_info=None):
    """Compute canonical (root, git_head_sha, dirty_hash) cache key for RepoMap."""
    resolved = Path(directory).resolve()
    git_dir = _find_git_dir(resolved)
    head_sha = _resolve_git_head_sha(git_dir)
    dirty_hash = _compute_dirty_hash(resolved, git_dir, git_info)
    return (os.path.normcase(str(resolved)), head_sha, dirty_hash)


def repo_map_cache_key(directory, git_info=None):
    """Public helper returning (norm_root, git_head_sha, dirty_hash) for a workspace directory."""
    resolved = Path(directory).resolve()
    eff_git = git_info
    if eff_git is None and _find_git_dir(resolved) is not None:
        try:
            eff_git = git_page(
                resolved,
                ["status", "--short", "--branch", "--untracked-files=normal", "--ignore-submodules=all", "--", "."],
                0,
            )
        except (OSError, ValueError, RuntimeError):
            eff_git = None
    return _repo_map_cache_signature(resolved, eff_git)


def _extract_hot_symbols(directory, hot_files, *, max_files=3, max_symbols=8):
    """Extract concise top-level symbols for the highest-ranked hot source files."""
    if not hot_files:
        return []
    out = []
    used = 0
    for row in hot_files[:max_files]:
        rel = row.get("path") if isinstance(row, dict) else ""
        if not rel:
            continue
        target = directory / rel
        if not target.is_file():
            continue
        try:
            _lang, items = extract_file_symbols(target)
        except (OSError, ValueError):
            continue
        names = []
        seen = set()
        for it in items:
            nm = str(it.get("name") or "").strip()
            if not nm or nm.startswith("_") or nm in seen:
                continue
            seen.add(nm)
            names.append(nm[:32])
            if len(names) >= 4 or used + len(names) >= max_symbols:
                break
        if names:
            short_rel = rel if len(rel) <= 40 else ("…/" + rel.rsplit("/", 1)[-1])
            out.append(f"{short_rel}:{','.join(names)}")
            used += len(names)
            if used >= max_symbols:
                break
    return out


def _build_repo_map(directory, git_info, *, max_bytes=1500, include_symbols=True):
    """Build a compact <= max_bytes Turn-1 repo map (default 1500B overview; 1200B Turn-1 injection).

    Source topology determines hot files and symbols. Git status is returned by the overview separately."""
    root_rules = load_gitignore_rules(directory, base_rel="")
    tree_entries = []
    manifests = []
    stack_set = []
    scripts = []

    def _add_stack(tag):
        if tag not in stack_set:
            stack_set.append(tag)

    manifest_map = {
        "package.json": "node",
        "tsconfig.json": "typescript",
        "pyproject.toml": "python",
        "requirements.txt": "python",
        "setup.py": "python",
        "cargo.toml": "rust",
        "go.mod": "go",
        "pom.xml": "java",
        "build.gradle": "java",
        "gemfile": "ruby",
        "composer.json": "php",
        "makefile": "make",
        "cmakelists.txt": "cpp",
        "dockerfile": "docker",
    }

    try:
        top_children = sorted(os.scandir(directory), key=lambda e: (not e.is_dir(follow_symlinks=False), e.name.casefold()))
    except OSError:
        top_children = []

    for entry in top_children:
        try:
            meta = entry.stat(follow_symlinks=False)
            if is_blocked_reparse(meta):
                continue
            ep = Path(entry.path)
            if is_read_blocked_path(ep):
                continue
            is_dir = stat.S_ISDIR(meta.st_mode)
            if is_dir and is_default_omit_dir(entry.name):
                continue
            if root_rules and is_ignored(entry.name, entry.name, is_dir, root_rules):
                continue
            low = entry.name.casefold()
            if not is_dir:
                if low in manifest_map:
                    manifests.append(entry.name)
                    _add_stack(manifest_map[low])
                elif low.endswith((".sln", ".csproj", ".fsproj")):
                    manifests.append(entry.name)
                    _add_stack("dotnet")
                elif low.endswith((".ts", ".tsx", ".mts")):
                    _add_stack("typescript")
                elif low.endswith((".js", ".mjs", ".cjs")):
                    _add_stack("node")
                elif low.endswith(".py"):
                    _add_stack("python")
                elif low.endswith(".rs"):
                    _add_stack("rust")
                elif low.endswith(".go"):
                    _add_stack("go")
                if len(tree_entries) < 28:
                    tree_entries.append(entry.name)
            else:
                if len(tree_entries) < 28:
                    tree_entries.append(entry.name + "/")
                child_rules = extend_rules(root_rules, ep, entry.name)
                try:
                    sub_children = sorted(os.scandir(ep), key=lambda e: (not e.is_dir(follow_symlinks=False), e.name.casefold()))
                except OSError:
                    sub_children = []
                added_sub = 0
                for sub in sub_children:
                    if added_sub >= 6 or len(tree_entries) >= 28:
                        break
                    try:
                        smeta = sub.stat(follow_symlinks=False)
                        if is_blocked_reparse(smeta):
                            continue
                        sp = Path(sub.path)
                        if is_read_blocked_path(sp):
                            continue
                        sis_dir = stat.S_ISDIR(smeta.st_mode)
                        if sis_dir and is_default_omit_dir(sub.name):
                            continue
                        srel = f"{entry.name}/{sub.name}"
                        if child_rules and is_ignored(srel, sub.name, sis_dir, child_rules):
                            continue
                        tree_entries.append(srel + ("/" if sis_dir else ""))
                        added_sub += 1
                    except OSError:
                        continue
        except OSError:
            continue

    pkg_path = directory / "package.json"
    if pkg_path.is_file():
        try:
            if pkg_path.stat().st_size <= 512 * 1024:
                pkg = json.loads(pkg_path.read_text(encoding="utf-8-sig"))
                if isinstance(pkg, dict) and isinstance(pkg.get("scripts"), dict):
                    scripts = list(pkg["scripts"].keys())[:12]
        except (OSError, ValueError):
            pass

    try:
        hot_files, _rank_meta = rank_repo_files(directory, git_info, limit=12)
    except (OSError, ValueError, RuntimeError):
        hot_files = []
    # Ranked-first tree: directories/files that contain hot files lead; remaining entries keep their original order.
    if hot_files:
        hot_rank = {}
        for idx, row in enumerate(hot_files):
            parts = row["path"].split("/")
            for depth in range(1, min(2, len(parts) - 1) + 1):
                hot_rank.setdefault("/".join(parts[:depth]) + "/", idx)
            if len(parts) <= 2:
                hot_rank.setdefault(row["path"], idx)
        tree_entries = sorted(tree_entries, key=lambda t: (hot_rank.get(t, 10_000), tree_entries.index(t)))

    hot_symbols = _extract_hot_symbols(directory, hot_files) if (include_symbols and hot_files) else []

    repo_map = {
        "tree": tree_entries,
        "stack": stack_set[:8],
        "manifests": manifests[:10],
        "scripts": scripts,
        "hot_files": [row["path"] + (f" in:{row['fan_in']}" if row.get("fan_in") else "") for row in hot_files],
        **({"hot_symbols": hot_symbols} if hot_symbols else {}),
        **({"rank": "entry_depth_symbols_path"} if hot_files else {}),
    }
    budget = max(256, int(max_bytes))
    # Enforce hard <= budget byte cap on serialized repo_map.
    while len(json.dumps(repo_map, ensure_ascii=False).encode("utf-8")) > budget:
        if len(repo_map["tree"]) > 10:
            repo_map["tree"] = repo_map["tree"][:-2]
        elif len(repo_map["hot_files"]) > 6:
            repo_map["hot_files"] = repo_map["hot_files"][:-1]
        elif len(repo_map.get("hot_symbols") or []) > 3:
            repo_map["hot_symbols"] = repo_map["hot_symbols"][:-1]
        elif len(repo_map["tree"]) > 6:
            repo_map["tree"] = repo_map["tree"][:-1]
        elif len(repo_map["scripts"]) > 4:
            repo_map["scripts"] = repo_map["scripts"][:-1]
        elif len(repo_map.get("hot_symbols") or []) > 1:
            repo_map["hot_symbols"] = repo_map["hot_symbols"][:-1]
        elif len(repo_map["manifests"]) > 4:
            repo_map["manifests"] = repo_map["manifests"][:-1]
        elif repo_map["hot_files"]:
            repo_map["hot_files"] = repo_map["hot_files"][:-1]
        elif repo_map.get("hot_symbols"):
            repo_map.pop("hot_symbols", None)
        elif repo_map["tree"]:
            repo_map["tree"] = repo_map["tree"][:-1]
        elif repo_map["scripts"]:
            repo_map["scripts"] = repo_map["scripts"][:-1]
        else:
            break
    return repo_map


def cached_repo_map(directory, *, max_bytes=1200, git_info=None, ttl_s=None):
    """Return a cached <= max_bytes RepoMap keyed by (root, git_head_sha, dirty_hash, budget) with TTL + LRU."""
    resolved = Path(directory).resolve()
    if not resolved.is_dir():
        return None
    budget = max(256, int(max_bytes))
    eff_ttl = _REPO_MAP_CACHE_TTL_S if ttl_s is None else max(0.0, float(ttl_s))
    eff_git = git_info
    if eff_git is None and _find_git_dir(resolved) is not None:
        try:
            eff_git = git_page(
                resolved,
                ["status", "--short", "--branch", "--untracked-files=normal", "--ignore-submodules=all", "--", "."],
                0,
            )
        except (OSError, ValueError, RuntimeError):
            eff_git = None

    sig = _repo_map_cache_signature(resolved, eff_git)
    cache_key = (*sig, budget)
    now = time.monotonic()
    with _REPO_MAP_CACHE_LOCK:
        entry = _REPO_MAP_CACHE.get(cache_key)
        if entry is not None:
            expires_at, encoded = entry
            if now <= expires_at:
                # Refresh LRU position and return fresh copy so callers can't mutate cache.
                _REPO_MAP_CACHE.pop(cache_key, None)
                _REPO_MAP_CACHE[cache_key] = entry
                _REPO_MAP_CACHE_STATS["hits"] += 1
                return json.loads(encoded)
            _REPO_MAP_CACHE.pop(cache_key, None)
            _REPO_MAP_CACHE_STATS["expired"] += 1
        _REPO_MAP_CACHE_STATS["misses"] += 1

    rm = _build_repo_map(resolved, eff_git, max_bytes=budget, include_symbols=True)
    if eff_ttl > 0:
        encoded = json.dumps(rm, ensure_ascii=False)
        with _REPO_MAP_CACHE_LOCK:
            _REPO_MAP_CACHE.pop(cache_key, None)
            _REPO_MAP_CACHE[cache_key] = (time.monotonic() + eff_ttl, encoded)
            while len(_REPO_MAP_CACHE) > _REPO_MAP_CACHE_MAX:
                _REPO_MAP_CACHE.pop(next(iter(_REPO_MAP_CACHE)))
                _REPO_MAP_CACHE_STATS["evictions"] += 1
    return rm


_SAFE_SYMBOL_RE = re.compile(r"^[A-Za-z_$][\w$]{0,127}$")
_REF_IMPORT_RE = re.compile(r"^\s*(?:import\b|from\s+\S+\s+import\b|export\s+\{|export\s+\*|use\s+|#include\b)|\brequire\s*\(")


def _symbol_definition_res(symbol):
    s = re.escape(symbol)
    return [
        re.compile(rf"^\s*(?:async\s+)?def\s+{s}\b"),
        re.compile(rf"^\s*class\s+{s}\b"),
        re.compile(rf"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|interface|type|enum|namespace)\s+{s}\b"),
        re.compile(rf"^\s*(?:export\s+)?(?:const|let|var)\s+{s}\s*(?::[^=]+)?="),
        re.compile(rf"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|mod)\s+{s}\b"),
        re.compile(rf"^\s*func\s+(?:\([^)]*\)\s*)?{s}\s*[\[(]"),
        re.compile(rf"^\s*type\s+{s}\s+"),
        re.compile(rf"^\s*(?:(?:public|private|protected|internal|static|readonly|override|abstract|async|virtual|sealed|final)\s+)+[\w<>\[\],.?\s]*?\b{s}\s*\("),
        re.compile(rf"^\s+(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*{s}\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{{;]+)?\{{"),
        re.compile(rf"^\s*{s}\s*=\s*(?:lambda\b|function\b|\(|async\b)"),
    ]


def _classify_reference_line(text, symbol, def_res):
    if any(rx.search(text) for rx in def_res):
        return "definition"
    if _REF_IMPORT_RE.search(text):
        return "import"
    if re.search(rf"(?<![\w$]){re.escape(symbol)}\s*\(", text):
        return "call"
    return "reference"


def _symbol_lines(index, path, symbol):
    if path.suffix.lower() in _SYMBOL_EXT_LANG:
        try:
            entry, _ = index.get_or_parse(path)
            return {item.get("name_line", item["line"]): item for item in entry["symbols"] if item["name"] == symbol}
        except (OSError, ValueError):
            pass
    return {}


def _indexed_reference(row, by_line):
    info = by_line.get(row["line"])
    if info:
        row.update(kind="definition", symbol_kind=info["kind"], end_line=info.get("end_line", row["line"]))
        if info.get("parent"):
            row["parent"] = info["parent"]
    return row


def _rg_reference_page(exe, directory, symbol, def_res, index, glob, include_ignored, max_files, count):
    from concurrent.futures import ThreadPoolExecutor
    from contextvars import copy_context
    from heapq import nsmallest
    from itertools import chain, groupby, islice
    import project_search

    deadline = time.monotonic() + 10
    base, matches_glob, _ = project_search.rg_base_with_glob(exe, glob)
    if include_ignored:
        base.append("--no-ignore")
    flags = ["-w", "-F", "--max-filesize", "16M", "-e", symbol, "--"]
    matcher = None if include_ignored else GitIgnoreMatcher(directory)

    def eligible(rel):
        path = directory / rel
        return ((not matches_glob or matches_glob(Path(rel))) and
                (not matcher or not matcher.is_ignored(rel)) and
                path.resolve().is_relative_to(directory) and not is_read_blocked_path(path))

    # One filename per matching file. Decide max_files in lexical order independent
    # of worker completion; files outside this set never produce line-level JSON.
    names_command = base + ["--files-with-matches", "--max-count", "1", *flags, "."]
    with project_search.rg_output(names_command, directory, deadline=deadline) as stream:
        names = (project_search.normalize_rg_rel(raw.decode("utf-8").rstrip("\r\n")) for raw in stream)
        files = nsmallest(max_files + 1, (name for name in names if eligible(name)))
    more_files = len(files) > max_files
    files = files[:max_files]
    total = 0

    def batches():
        # Leave room for rg flags and Windows command-line quoting.
        batch, size = [], 0
        for rel in files:
            cost = len(rel.encode("utf-16-le")) // 2 + 3
            if batch and size + cost > 16000:
                yield batch
                batch, size = [], 0
            batch.append(rel)
            size += cost
        if batch:
            yield batch

    def matches(pool):
        nonlocal total
        for batch in batches():
            with project_search.rg_output(base + ["--json", *flags, *batch], directory, deadline=deadline) as stream:
                events = (json.loads(raw) for raw in stream)
                records = (ev["data"] for ev in events if ev.get("type") == "match")
                for rel, rows in groupby(records, key=lambda r: project_search.normalize_rg_rel(r["path"].get("text"))):
                    if not rel or not eligible(rel):
                        continue
                    # Parse symbols while the native workers search and their JSON arrives.
                    future = pool.submit(copy_context().run, _symbol_lines, index, directory / rel, symbol)
                    first = list(islice(rows, 32))
                    by_line = future.result()
                    for record in chain(first, rows):
                        text = (record["lines"].get("text") or "").rstrip("\r\n")
                        subs = record.get("submatches") or []
                        col = (len(text.encode("utf-8")[:subs[0]["start"]].decode("utf-8")) + 1) if subs else None
                        row = {"path": rel, "line": record["line_number"], "column": col, "text": text[:240],
                               "kind": _classify_reference_line(text, symbol, def_res)}
                        total += 1
                        yield _indexed_reference(row, by_line)

    with ThreadPoolExecutor(max_workers=1) as pool:
        rows = nsmallest(count, matches(pool), key=lambda r: (r["kind"] != "definition", r["path"], r["line"]))
    return rows, total, more_files


def find_references(root, directory, symbol, *, glob=None, limit=200, offset=0, max_files=400, include_ignored=False):
    """Fast word-boundary symbol search (rg -w -F --glob, Python fallback) + symbol-aware definition/caller split."""
    if not isinstance(symbol, str) or not _SAFE_SYMBOL_RE.fullmatch(symbol.strip()):
        raise ValueError("find_references 需要合法的符号名（字母/数字/_/$，1–128 字）")
    symbol = symbol.strip()
    limit = number(limit, 1, 2000, "limit")
    offset = number(offset, 0, 50000, "offset")
    max_files = number(max_files, 1, 5000, "max_files")
    import project_search
    rows = []
    engine = "python"
    truncated = False
    cap_rows = max((offset + limit) * 3, 200)
    def_res = _symbol_definition_res(symbol)
    def add_row(rel, line_no, text, column):
        rows.append({"path": rel, "line": line_no, "column": column,
                     "text": text[:240], "kind": _classify_reference_line(text, symbol, def_res)})

    idx = SymbolIndex(_resolve_symidx_root(directory, root))
    rg = project_search.find_rg()
    if rg:
        engine = "rg"
        rows, total, truncated = _rg_reference_page(rg, directory, symbol, def_res, idx, glob,
                                                    include_ignored, max_files, offset + limit)
    else:
        word = re.compile(rf"(?<![\w$]){re.escape(symbol)}(?![\w$])")
        matches_glob = project_search.project_glob(glob) if glob else None
        files, scan_truncated = _scan_rank_sources(directory, max_files=max_files, deadline_s=10.0, max_file_bytes=SOURCE_FULL_MAX_BYTES, include_ignored=include_ignored)
        truncated = scan_truncated
        for rel, path in sorted(files.items()):
            if matches_glob is not None and not matches_glob(Path(rel)):
                continue
            try:
                for lineno, raw_line in iter_source_lines(path):
                    line = raw_line.rstrip("\r\n")
                    m = word.search(line)
                    if m:
                        add_row(rel, lineno, line, m.start() + 1)
                        if len(rows) > cap_rows:
                            truncated = True
                            break
            except (OSError, ValueError):
                continue
            if len(rows) > cap_rows:
                truncated = True
                break
        symbol_cache = {}
        for row in rows:
            rel = row["path"]
            if rel not in symbol_cache:
                symbol_cache[rel] = _symbol_lines(idx, directory / rel, symbol)
            _indexed_reference(row, symbol_cache[rel])
        rows.sort(key=lambda r: (r["kind"] != "definition", r["path"], r["line"]))
        total = len(rows)
    idx.commit()
    page_slice = rows[offset : offset + limit]
    paged_defs = [r for r in page_slice if r["kind"] == "definition"]
    paged_refs = []
    callers = []
    for row in page_slice:
        if row["kind"] == "call" and len(callers) < 50:
            callers.append(row)
        elif row["kind"] != "definition":
            paged_refs.append(row)
    has_more = (offset + len(page_slice)) < total or (engine == "python" and truncated)
    if has_more:
        truncated = True
    files = sorted({r["path"] for r in page_slice})
    return {
        "ok": True,
        "symbol": symbol,
        "engine": engine,
        "directory": display_path(root, directory) if root is not None else str(directory),
        "definitions": paged_defs,
        "references": paged_refs,
        "callers": callers,
        "offset": offset,
        "limit": limit,
        "total": total,
        "has_more": has_more,
        "next_offset": (offset + len(page_slice)) if has_more else None,
        "files": files[:200],
        "truncated": truncated,
    }


def default_edit_receipts(root=None):
    """Canonical edit-receipts & checkpoint backup directory aligned with worker.state_dir()/.code/edits."""
    base = state_directory()
    if root is not None:
        return base / ".projects" / folder_key(Path(root).resolve()) / ".code" / "edits"
    return base / ".code" / "edits"


def context(root, args):
    mode = args.get("mode", "overview")
    sess_meta = extract_checkpoint_session_meta(args)
    if mode == "checkpoints":
        receipts = args.get("_receipts") or default_edit_receipts(root)
        all_sess = bool(args.get("all_sessions")) or (root is not None and not sess_meta.get("run_id"))
        inc_unscoped = bool(args.get("include_unscoped", True)) if not sess_meta.get("run_id") else False
        return list_patch_checkpoints(
            root, receipts=receipts, limit=args.get("limit") or 30, path_filter=args.get("path"),
            run_id=sess_meta.get("run_id"), chat_session_id=sess_meta.get("chat_session_id"), worker_id=sess_meta.get("worker_id"),
            all_sessions=all_sess, include_unscoped=inc_unscoped,
        )
    if mode == "edit_diff":
        receipts = args.get("_receipts") or default_edit_receipts(root)
        with path_access_scope("read"):
            return edit_diff(root, args, receipts=receipts)
    if mode == "revert_file":
        receipts = args.get("_receipts") or default_edit_receipts(root)
        return revert_file(root, args, receipts=receipts)
    if mode == "revert_hunk":
        receipts = args.get("_receipts") or default_edit_receipts(root)
        return revert_hunk(root, args, receipts=receipts)
    if mode == "undo":
        receipts = args.get("_receipts") or default_edit_receipts(root)
        cp_id = args.get("checkpoint_id") or "latest"
        force = bool(args.get("force", False))
        all_sess = bool(args.get("all_sessions")) or (root is not None and not sess_meta.get("run_id"))
        inc_unscoped = bool(args.get("include_unscoped", True)) if not sess_meta.get("run_id") else False
        return undo_patch(
            root, cp_id, force=force, receipts=receipts,
            run_id=sess_meta.get("run_id"), chat_session_id=sess_meta.get("chat_session_id"), worker_id=sess_meta.get("worker_id"),
            cascade=args.get("cascade") is not False,
            inclusive=args.get("inclusive") if isinstance(args.get("inclusive"), bool) else None,
            cutoff_ts=args.get("cutoff_ts"),
            all_sessions=all_sess,
            include_unscoped=inc_unscoped,
            scope_checkpoint_ids=args.get("scope_checkpoint_ids") if isinstance(args.get("scope_checkpoint_ids"), list) else None,
        )
    if mode == "git" or mode in ("status", "log", "show", "blame", "branch", "stash", "worktree", "rev_parse", "tag", "remote"):
        return git_op(root, args)
    with path_access_scope("read"):
        return _context_read(root, args, mode)


def _context_read(root, args, mode):
    wants_refs = mode == "references" or (mode == "symbols" and (
        args.get("references") is True or str(args.get("action") or "").strip().lower() in ("references", "find_references")))
    if wants_refs:
        # Wave 2 (Slice 2C): find_references (zero breaking schema change: mode="symbols" + action/references flag).
        sym = args.get("symbol") or args.get("query") or args.get("name")
        raw_dir = args.get("directory") or (args.get("path") if args.get("path") and not Path(str(args.get("path"))).suffix else None)
        if root is None:
            if not raw_dir:
                raise ValueError("未绑定项目时 references 模式请传 directory 完整路径")
            ref_dir = project_path(None, raw_dir, allow_git_read=False)
        else:
            ref_dir = project_path(root, raw_dir or ".", allow_git_read=False)
        if not ref_dir.is_dir():
            raise ValueError("找不到要搜索引用的目录")
        return find_references(root, ref_dir, sym, glob=args.get("glob"), limit=args.get("limit", 200),
                               offset=args.get("offset", 0), max_files=args.get("max_files", 400))
    if mode == "outline_dir":
        raw_dir = args.get("directory") or args.get("path") or ("." if root is not None else None)
        if not raw_dir:
            raise ValueError("未绑定项目时 outline_dir 模式请传 directory 完整路径")
        target_dir = project_path(root, raw_dir, allow_git_read=False)
        if not target_dir.is_dir():
            raise ValueError("找不到目标目录")
        return outline_directory(
            root,
            target_dir,
            max_files=args.get("max_files", 250),
            depth=args.get("depth", 8),
            glob=args.get("glob"),
            query=args.get("query"),
            offset=args.get("offset", 0),
            limit=args.get("limit", 24000),
        )
    if mode == "symbols":
        if "paths" in args and args["paths"] is not None:
            if "path" in args and args["path"] is not None:
                raise ValueError("paths 与 path 二选一")
            raw_dir = args.get("directory")
            sym_dir = project_path(root, raw_dir, allow_git_read=False) if raw_dir is not None else (
                project_path(root, ".", allow_git_read=False) if root is not None else None
            )
            if sym_dir is not None and not sym_dir.is_dir():
                raise ValueError("找不到指定的目录")
            return extract_symbols_many(
                args["paths"],
                root=root,
                directory=sym_dir,
                query=args.get("query"),
                limit=args.get("limit", 400),
            )
        raw_target = args.get("path") or args.get("directory") or ("." if root is not None else None)
        if not raw_target:
            raise ValueError("未绑定项目时 symbols 模式请传 path、paths 或 directory 完整路径")
        target = project_path(root, raw_target, allow_git_read=False)
        if not target.exists():
            raise ValueError("找不到目标文件或目录")
        return extract_symbols(
            target,
            root=root,
            query=args.get("query"),
            limit=args.get("limit", 200),
            max_files=args.get("max_files", 50),
        )
    if root is None:
        raw_dir = args.get("directory")
        base_dir = project_path(None, raw_dir, allow_git_read=True) if raw_dir is not None else None
        if base_dir is not None and not base_dir.is_dir():
            raise ValueError("找不到指定的本机目录")
        if mode == "tree":
            target_raw = raw_dir if raw_dir is not None else args.get("path")
            if not target_raw:
                raise ValueError("未绑定项目时 tree 模式请传 directory 完整路径")
            directory = project_path(None, target_raw, allow_git_read=True)
            if not directory.is_dir():
                raise ValueError("找不到指定的本机目录")
            from project_search import project_tree
            res = project_tree(directory, directory, args)
            res["directory"] = str(directory)
            return res
        if mode == "read":
            if "items" in args and args["items"] is not None:
                if "path" in args or "paths" in args:
                    raise ValueError("items 与 path/paths 三选一")
                return _read_code_items(None, base_dir, args["items"], args)
            if "paths" in args:
                names = args["paths"]
                if "path" in args or not isinstance(names, list) or not 1 <= len(names) <= 32:
                    raise ValueError("paths 需要 1–32 个文件，与 path 二选一")
                common = {k: v for k, v in args.items() if k != "paths"}
                rows = []
                for name in names:
                    try:
                        rows.append({"ok": True, **context(None, {**common, "path": name})})
                    except (OSError, ValueError) as error:
                        rows.append({"path": name, "ok": False, "error": str(error)})
                return {"ok": all(row["ok"] for row in rows), "files": rows}
            path = project_path(None, args.get("path"), base=base_dir, allow_git_read=True)
            return _read_source_slice(path, base_dir, args)
        if base_dir is None:
            raise ValueError("请在项目面板选择代码目录，或传 project_root / directory 完整路径")
        root = base_dir
        directory = base_dir
    else:
        directory = project_path(root, args.get("directory", "."), allow_git_read=True)
        if not directory.is_dir():
            raise ValueError("找不到项目子目录")
    if mode == "tree":
        from project_search import project_tree
        return project_tree(root, directory, args)
    if mode == "read" and "items" in args and args["items"] is not None:
        if "path" in args or "paths" in args:
            raise ValueError("items 与 path/paths 三选一")
        return _read_code_items(root, directory, args["items"], args)
    if mode == "read" and "paths" in args:
        names = args["paths"]
        if "path" in args or not isinstance(names, list) or not 1 <= len(names) <= 32:
            raise ValueError("paths 需要 1–32 个文件，与 path 二选一")
        common = {k: v for k, v in args.items() if k != "paths"}
        rows = []
        for name in names:
            try:
                rows.append({"ok": True, **context(root, {**common, "path": name})})
            except (OSError, ValueError) as error:
                rows.append({"path": name, "ok": False, "error": str(error)})
        return {"ok": all(row["ok"] for row in rows), "files": rows}
    if mode == "read":
        path = _resolve_in_directory(root, directory, args.get("path"), allow_git_read=True)
        return _read_source_slice(path, root, args)
    offset = number(args.get("offset", 0), 0, 2**31 - 1, "offset")
    if mode == "diff":
        scope = "."
        if "path" in args:
            diff_target = _resolve_in_directory(root, directory, args["path"], prefer_dir=True, allow_git_read=True)
            if not diff_target.is_relative_to(directory):
                raise ValueError("diff 的 path 超出指定 directory 范围")
            scope = diff_target.relative_to(directory).as_posix()
        flags = ["diff", "--relative", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]
        if args.get("staged") is True:
            flags.append("--cached")
        page = git_page(directory, [*flags, "--", scope], offset)
        return {"ok": page["available"], "staged": bool(args.get("staged")), **page}
    if mode != "overview":
        raise ValueError("mode 请选择 overview、read、diff、tree、symbols、outline_dir、references、git、checkpoints 或 undo")
    from code_checks import REQUIRE_FILE, targets
    git = git_page(directory, ["status", "--short", "--branch", "--untracked-files=normal",
                               "--ignore-submodules=all", "--", "."], offset)
    warnings = []
    entries = targets(directory, warnings)
    return {"directory": display_path(root, directory), "git": git,
            "dirty_files": [f"{xy} {path}"[:80] for xy, path in _git_dirty_paths(git)[1][:12]],
            "repo_map": cached_repo_map(directory, max_bytes=1500, git_info=git),
            "checks": [key for key, argv in entries.items() if all(argv)],
            "path_required": [key for key in entries if key in REQUIRE_FILE],
            "missing_toolchain": [key for key, argv in entries.items() if not all(argv)],
            "check_warnings": warnings, "search_tool": "office.project_context"}


def aligned_replacement(value, old, new, hint):
    """Match whole lines with one shared indent shift, preserving internal spacing."""
    old = old.replace("\r\n", "\n")
    needle = old.removesuffix("\n").split("\n")
    indent = lambda line: line[:len(line)-len(line.lstrip(" \t"))]
    nonblank = [line for line in needle if line.strip(" \t")]
    if not nonblank:
        return None
    base = os.path.commonprefix([indent(line) for line in nonblank])
    anchor = needle.index(nonblank[0])
    relative = [line[len(base):].rstrip(" \t") for line in needle]
    replacement = new.replace("\r\n", "\n").split("\n")
    if any(line.strip(" \t") and not line.startswith(base) for line in replacement):
        return None
    original = value.splitlines(keepends=True)
    lines = [line.rstrip("\r\n").rstrip(" \t") for line in original]
    positions = [hint-1] if hint is not None else range(len(lines)-len(needle)+1)
    unique = None
    for start in positions:
        end = start + len(needle)
        if end>len(lines) or not lines[start+anchor].endswith(relative[anchor]):
            continue
        prefix = lines[start+anchor][:-len(relative[anchor])]
        if prefix.strip(" \t") or any(lines[i] != (prefix+line if line else "")
                                       for i,line in enumerate(relative,start)):
            continue
        if old.endswith("\n") and not original[end-1].endswith("\n"):
            continue
        if unique is not None:
            return None
        unique = (start,end,prefix)
    if unique is None:
        return None
    start,end,prefix = unique
    before = sum(map(len,original[:start]))
    size = sum(map(len,original[start:end]))
    if not old.endswith("\n"):
        size -= len(original[end-1])-len(original[end-1].rstrip("\r\n"))
    newline = "\r\n" if any(line.endswith("\r\n") for line in original[start:end]) else "\n"
    text = newline.join(prefix+line[len(base):] if line.strip(" \t") else "" for line in replacement)
    if old.endswith("\n") and new and not new.replace("\r\n", "\n").endswith("\n"):
        text += newline
    return value[:before] + text + value[before+size:]


def _bounded_edit_clues(query_line, lines, hint=None, n=3, cutoff=0.35, max_candidates=2000):
    import difflib
    if not lines:
        return []
    needle = (query_line or "")[:240]
    total = len(lines)
    if total <= max_candidates:
        indices = range(total)
    else:
        center = max(0, min(total - 1, (hint - 1) if hint else 0))
        lo = max(0, center - max_candidates // 2)
        hi = min(total, lo + max_candidates)
        indices = range(lo, hi)
    by_text = {}
    for idx in indices:
        sample = lines[idx][:240]
        if sample and sample not in by_text:
            by_text[sample] = idx + 1
    nearest = difflib.get_close_matches(needle, list(by_text.keys()), n=n, cutoff=cutoff)
    return [(by_text[t], t[:140]) for t in nearest]


def edited(value, changes):
    if not isinstance(changes, list) or not 1 <= len(changes) <= 128:
        raise ValueError("edits 需要 1–128 个顺序替换项")
    for edit in changes:
        old, new = edit["old_text"], edit["new_text"]
        if not isinstance(old, str) or not old or not isinstance(new, str):
            raise ValueError("old_text 需要非空原文，new_text 需要文本")
        pattern = r"\r?\n".join(re.escape(part) for part in old.replace("\r\n", "\n").split("\n"))
        matcher = re.compile(pattern)
        hint = edit.get("start_line")
        if hint is not None:
            line_limit = (value.count("\n") + (0 if value.endswith("\n") else 1)) if value else 1
            number(hint, 1, max(1, line_limit), "start_line")
        position, matches, suggestions = 0, [], []
        last_offset = 0
        last_line = 1
        while len(matches) < 2:
            candidate = matcher.search(value, position)
            if not candidate:
                break
            start_pos = candidate.start()
            position = start_pos + 1
            last_line += value.count("\n", last_offset, start_pos)
            last_offset = start_pos
            line = last_line
            if len(suggestions)<4:
                suggestions.append(line)
            if hint is None or hint==line:
                matches.append(candidate)
            if hint is not None and line>hint:
                break
        if not matches:
            aligned=aligned_replacement(value,old,new,hint)
            if aligned is not None:
                value=aligned
                continue
        if len(matches) != 1:
            lines = value.splitlines()
            clues = [(n, lines[n-1][:140]) for n in suggestions if n<=len(lines)]
            if not clues:
                clues = _bounded_edit_clues(old.splitlines()[0], lines, hint=hint, n=3, cutoff=0.35)
            raise ValueError(f"old_text 必须唯一匹配，可指定 start_line。候选行 {clues}")
        match = matches[0]
        region = match.group()
        sample = region if "\n" in region else value
        newline = "\r\n" if sample.count("\r\n") > sample.count("\n") / 2 else "\n"
        new = new.replace("\r\n", "\n").replace("\n", newline)
        value = value[:match.start()] + new + value[match.end():]
    return value


def file_hash(path):
    def _read():
        with path.open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()
    try:
        return _retry_win_lock(_read)
    except FileNotFoundError:
        return None


def file_version(path):
    """Identity and data timestamps that survive a same-volume Windows rename."""
    try:
        st = path.stat()
    except FileNotFoundError:
        return None
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns


def _observed_hash(path, observations):
    version = file_version(path)
    prior = observations.get(path)
    if prior is not None and prior[0] == version and (version is None or version[1]):
        return prior[1]
    digest = file_hash(path)
    if file_version(path) != version:
        raise ValueError(f"读取时文件被其他程序改动：{path}")
    observations[path] = (version, digest)
    return digest


def _retain_patch_backup(backup, saved, expected, observations):
    if saved.is_file() and _observed_hash(saved, observations) == expected:
        return
    temporary = saved.with_name('.retaining-' + uuid.uuid4().hex)
    try:
        try:
            os.link(backup, temporary)
        except OSError:
            # A checkpoint directory can live on another volume or on a share without hardlinks.
            _retry_win_lock(shutil.copyfile, backup, temporary)
        observations[temporary] = observations[backup]
        if _observed_hash(temporary, observations) != expected:
            raise ValueError("无法核实旧版备份，请保留当前回执重试")
        _retry_win_lock(os.replace, temporary, saved)
        observations[saved] = observations[temporary]
        if _observed_hash(saved, observations) != expected:
            raise ValueError("无法核实旧版备份，请保留当前回执重试")
    finally:
        temporary.unlink(missing_ok=True)


def replace_with_backup(path, replacement, backup):
    # Windows preserves the target file's ACL and returns its actual previous contents.
    if os.name != "nt":
        os.link(path, backup)
        os.replace(replacement, path)
        return
    import ctypes
    from ctypes import wintypes
    replace = ctypes.WinDLL("kernel32", use_last_error=True).ReplaceFileW
    replace.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p]
    replace.restype = wintypes.BOOL
    def _call():
        if not replace(str(path), str(replacement), str(backup), 0, None, None):
            raise ctypes.WinError(ctypes.get_last_error())
    _retry_win_lock(_call)


def apply_filename_case(root, row, *, rollback=False, observations=None):
    if "name_after" not in row:
        return
    path = project_path(root, row["path"]).resolve(strict=True)
    before, after = row["name_before"], row["name_after"]
    if any(Path(name).name != name or os.path.normcase(name) != os.path.normcase(path.name) for name in (before, after)):
        raise ValueError("重命名回执中的目标文件名无效")
    desired = before if rollback else after
    if path.name == desired:
        return
    if path.name not in (before, after) or _observed_hash(path, observations if observations is not None else {}) != row["base_sha256" if rollback else "sha256"]:
        if rollback:
            return
        raise ValueError("文件名或内容已由另一操作更改，请核对原请求")
    dest = path.with_name(desired)
    if not path.samefile(dest):
        raise ValueError("同名文件属于不同对象，请选择唯一目标")
    # Two-step temporary rename ensures reliable NTFS case-only rename across all filesystems/SMB layers.
    tmp_case = path.with_name(f".gemini-case-{uuid.uuid4().hex[:12]}-{desired}")
    _retry_win_lock(path.rename, tmp_case)
    try:
        _retry_win_lock(tmp_case.rename, dest)
    except BaseException:
        try:
            _retry_win_lock(tmp_case.rename, path)
        except Exception:
            pass
        raise
    if dest.resolve(strict=True).name != desired:
        raise ValueError("无法核实重命名后的大小写")


MAX_PATCH_CHECKPOINTS = 200
MAX_PATCH_CHECKPOINTS_PER_RUN = 30


def _prune_old_checkpoints(receipts, *, keep=MAX_PATCH_CHECKPOINTS, keep_per_run=MAX_PATCH_CHECKPOINTS_PER_RUN):
    from job_lock import Busy, locked
    backups_root = Path(receipts) / "backups"
    if not backups_root.is_dir():
        return
    stamp = Path(receipts) / ".checkpoint-prune-at"

    def recent():
        try:
            return time.time() - stamp.stat().st_mtime < 60
        except FileNotFoundError:
            return False

    if recent():
        return
    with os.scandir(backups_root) as scan:
        if sum(1 for entry in scan if entry.is_dir(follow_symlinks=False)) <= 220:
            return
    try:
        with locked(Path(receipts) / ".checkpoint-prune-lock", wait_seconds=0):
            if recent():
                return
            entries = []
            for entry in backups_root.iterdir():
                if entry.is_symlink() or not entry.is_dir() or (Path(receipts) / ("pending-" + entry.name + ".json")).exists():
                    continue
                entries.append((entry.stat().st_mtime_ns, entry))
            entries.sort(key=lambda item: (item[0], item[1].name), reverse=True)
            kept = 0
            per_run = {}
            for _, entry in entries:
                if kept >= keep:
                    shutil.rmtree(entry, ignore_errors=True)
                    continue
                run = None
                if keep_per_run and keep_per_run > 0:
                    try:
                        data = json.loads((entry / "manifest.json").read_text(encoding="utf-8"))
                        run = data.get("run_id") if isinstance(data, dict) else None
                    except (ValueError, OSError):
                        pass
                if isinstance(run, str) and run.strip():
                    if per_run.get(run, 0) >= keep_per_run:
                        shutil.rmtree(entry, ignore_errors=True)
                        continue
                    per_run[run] = per_run.get(run, 0) + 1
                kept += 1
            stamp.touch()
    except (Busy, OSError):
        return


def _write_checkpoint_manifest(root, receipts, transaction, rows, atomic_json):
    cp_id = transaction["key"]
    copies = Path(receipts) / "backups" / cp_id
    copies.mkdir(parents=True, exist_ok=True)
    manifest_files = []
    for row in rows:
        entry = {
            "path": row["path"],
            "existed": row.get("base_sha256") is not None,
            "sha256_before": row.get("base_sha256"),
            "sha256_after": row.get("sha256"),
            "backup_path": row.get("backup"),
            **({"after_backup_path": row["after_backup"]} if row.get("after_backup") else {}),
        }
        if "name_before" in row:
            entry["name_before"] = row["name_before"]
        if "name_after" in row:
            entry["name_after"] = row["name_after"]
        manifest_files.append(entry)
    manifest = {
        "checkpoint_id": cp_id,
        "created_at": time.time(),
        "root": str(Path(root).resolve()) if root is not None else None,
        "files": manifest_files,
        **({"summary": transaction["summary"]} if "summary" in transaction else {}),
    }
    for meta_key in ("run_id", "chat_session_id", "worker_id"):
        if transaction.get(meta_key):
            manifest[meta_key] = transaction[meta_key]
    atomic_json(copies / "manifest.json", manifest)
    _prune_old_checkpoints(receipts, keep=MAX_PATCH_CHECKPOINTS, keep_per_run=MAX_PATCH_CHECKPOINTS_PER_RUN)
    return cp_id


def _cleanup_pending_files(receipts, tx_key, pending_path=None):
    if pending_path is not None:
        _retry_win_lock(Path(pending_path).unlink, missing_ok=True)
    tx_pending = Path(receipts) / f"pending-{tx_key}.json"
    _retry_win_lock(tx_pending.unlink, missing_ok=True)
    legacy = Path(receipts) / "pending.json"
    if legacy.is_file():
        try:
            data = json.loads(legacy.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("key") == tx_key:
                _retry_win_lock(legacy.unlink, missing_ok=True)
        except (OSError, ValueError):
            pass


def recover_overlapping_pending(root, receipts, target_paths, read_json, atomic_json, *, preview=False, desktop=None):
    """Recover any crashed prior pending transaction whose files overlap target_paths (without touching disjoint live edits)."""
    if not Path(receipts).is_dir():
        return
    wanted = {os.path.normcase(os.path.normpath(str(Path(p).resolve()))) for p in target_paths}
    candidates = []
    legacy = Path(receipts) / "pending.json"
    if legacy.is_file():
        candidates.append(legacy)
    for pf in sorted(Path(receipts).glob("pending-*.json")):
        if pf.is_file():
            candidates.append(pf)
    seen_keys = set()
    for pf in candidates:
        if not pf.is_file():
            continue
        try:
            tx = read_json(pf)
        except (OSError, ValueError):
            continue
        if not isinstance(tx, dict) or not isinstance(tx.get("files"), list):
            continue
        tx_key = tx.get("key")
        if tx_key in seen_keys:
            continue
        overlaps = False
        for row in tx["files"]:
            try:
                rp = project_path(root, row["path"], desktop=desktop)
                if os.path.normcase(os.path.normpath(str(rp.resolve()))) in wanted:
                    overlaps = True
                    break
            except (OSError, ValueError, KeyError):
                continue
        if not overlaps:
            continue
        if preview:
            raise ValueError("同一目录的前次写入尚待恢复，暂不能核实预览")
        seen_keys.add(tx_key)
        finish_patch(root, receipts, tx, atomic_json, pending_path=pf)


def finish_patch(root, receipts, transaction, atomic_json, *, rollback=False, pending_path=None, observations=None):
    # Process-local evidence only. Crash recovery re-reads the transaction's files.
    observations = {} if observations is None else observations
    rows = transaction["files"]
    if not re.fullmatch("[0-9a-f]{64}", transaction["key"]):
        raise ValueError("代码修改回执标识无效")
    entries = []
    for row in rows:
        path = project_path(root, row["path"])
        if not row.get("temp"):
            continue
        if not re.fullmatch(r"\.gemini-edit-[0-9a-f]{32}", row["temp"]):
            raise ValueError("代码修改回执中的临时文件名无效")
        temp = path.with_name(row["temp"])
        entries.append((row, path, temp, temp.with_suffix(".bak")))
    committed = not rollback and all(_observed_hash(project_path(root, r["path"]), observations) == r["sha256"] for r in rows)
    if committed and any(backup.exists() and _observed_hash(backup, observations) != row["base_sha256"] for row, _, _, backup in entries):
        committed = False
    if committed and any(row["sha256"] is None and not backup.is_file() for row, _, _, backup in entries):
        committed = False
    preserved = []
    if committed:
        for index, (row, path, temp, backup) in enumerate(entries):
            if backup.is_file():
                copies = receipts / "backups" / transaction["key"]
                copies.mkdir(parents=True, exist_ok=True)
                saved = copies / (str(index) + "-" + path.name)
                _retain_patch_backup(backup, saved, row["base_sha256"], observations)
                row["backup"] = str(saved)

        readback = []
        copies_dir = receipts / "backups" / transaction["key"]
        for r_idx, row in enumerate(rows):
            apply_filename_case(root, row, observations=observations)
            path = project_path(root, row["path"])
            observed = _observed_hash(path, observations)
            if observed != row["sha256"]:
                raise ValueError("补丁写后独立回读不一致：" + str(path))
            fsize = path.stat().st_size if observed is not None else 0
            if observed is not None and fsize <= _DIFF_MAX_FILE_BYTES:
                try:
                    copies_dir.mkdir(parents=True, exist_ok=True)
                    after_saved = copies_dir / f"{r_idx}-{path.name}.after"
                    after_saved.write_bytes(path.read_bytes())
                    row["after_backup"] = str(after_saved)
                except OSError:
                    pass
            readback.append({"path": str(path), "sha256": observed, "exists": observed is not None,
                             "bytes": fsize})
        cp_id = _write_checkpoint_manifest(root, receipts, transaction, rows, atomic_json)
        result = {
            "phase": "applied",
            "checkpoint_id": cp_id,
            "files": [{k: v for k, v in r.items() if k != "temp"} for r in rows],
            "verified_readback": readback,
        }
        if any(row.get("fuzzy_matched") for row in rows):
            result["fuzzy_matched"] = True
        if "summary" in transaction:
            result["summary"] = transaction["summary"]
        atomic_json(receipts / (transaction["key"] + ".json"), result)
    else:
        for row, path, temp, backup in reversed(entries):
            if backup.is_file():
                if file_hash(path) == row["sha256"]:
                    _retry_win_lock(os.replace, backup, path)
                else:
                    preserved.append(backup)
            elif row["base_sha256"] is None and not temp.exists() and file_hash(path) == row["sha256"]:
                # A new file is ours only after the temporary name was moved successfully.
                if (receipts / ("moved-" + row["temp"])).is_file():
                    _retry_win_lock(path.unlink)
        for row in rows:
            if "name_after" in row and project_path(root, row["path"]).is_file():
                apply_filename_case(root, row, rollback=True)
        result = {"phase": "rolled_back"}
    for row, _, temp, backup in entries:
        _retry_win_lock(temp.unlink, missing_ok=True)
        if backup not in preserved:
            _retry_win_lock(backup.unlink, missing_ok=True)
        _retry_win_lock((receipts / ("moved-" + row["temp"])).unlink, missing_ok=True)
    _cleanup_pending_files(receipts, transaction["key"], pending_path=pending_path)
    if preserved:
        raise ValueError("已保留用户的新改动。上一个版本在 " + "、".join(map(str, preserved)))
    return result


def commit_plan_locked(root, plan, receipt_key, receipts, atomic_json, *, preview=False, base=None, case_names=None, summary=None, session_meta=None, hunks_by_path=None, before_versions=None, after_hashes=None):
    """Commit a pre-validated list of (Path, before_sha_or_None, after_bytes_or_None) atomically with .bak rollback."""
    before_versions = before_versions or {}
    after_hashes = after_hashes or {}
    observations = {}
    rows = []
    for path, before, after in plan:
        digest = None if after is None else after_hashes.get(path)
        if after is not None and digest is None:
            digest = sha(after)
        rows.append({"path": display_path(root, path), "base_sha256": before, "sha256": digest,
                     "bytes": len(after) if after is not None else 0})
    if hunks_by_path:
        for row, (p, _, _) in zip(rows, plan):
            if p in hunks_by_path:
                row["hunks"] = hunks_by_path[p]
                if any(h["tier"] >= 4 for h in row["hunks"]):
                    row["fuzzy_matched"] = True
    if case_names:
        for row, (p, _, _) in zip(rows, plan):
            if p in case_names:
                row.update(name_before=p.resolve(strict=True).name, name_after=case_names[p])
    if preview:
        return {"phase": "preview", "files": rows}
    tx_pending = receipts / f"pending-{receipt_key}.json"
    for row in rows:
        if row["base_sha256"] != row["sha256"]:
            row["temp"] = ".gemini-edit-" + uuid.uuid4().hex
    transaction = {"key": receipt_key, "files": rows}
    if summary is not None:
        transaction["summary"] = summary
    if isinstance(session_meta, dict):
        for meta_key in ("run_id", "chat_session_id", "worker_id"):
            val = session_meta.get(meta_key)
            if isinstance(val, str) and val.strip():
                transaction[meta_key] = val.strip()[:128]
    atomic_json(tx_pending, transaction)
    # Create legacy pending.json mirror only when absent (atomic create-only) so concurrent disjoint
    # transactions never overwrite or prematurely unlink each other's pending journal.
    legacy_pending = receipts / "pending.json"
    try:
        os.link(tx_pending, legacy_pending)
    except (FileExistsError, OSError):
        pass
    try:
        for (path, before, after), row in zip(plan, rows):
            if path in before_versions:
                if file_version(path) != before_versions[path]:
                    raise ValueError(f"写入前文件被其他程序改动：{path.name}")
                observations[path] = (before_versions[path], before)
            if "temp" not in row:
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            if project_path(root, row["path"], base=base) != path:
                raise ValueError("项目路径已变化")
            temp = path.with_name(row["temp"])
            backup = temp.with_suffix(".bak")
            if path in before_versions:
                observations[backup] = (before_versions[path], before)
            if after is None:
                _retry_win_lock(os.rename, path, backup)
                if _observed_hash(backup, observations) != before:
                    raise ValueError(f"移动时文件被其他程序改动：{path.name}")
                continue
            with temp.open("xb") as stream:
                if stream.write(after) != len(after):
                    raise OSError("暂存文件写入不完整")
                stream.flush()
                os.fsync(stream.fileno())
            staged_version = file_version(temp)
            if before is None:
                # Record ownership before the rename. If it fails, temp still exists.
                (receipts / ("moved-" + row["temp"])).touch(exist_ok=False)
                _retry_win_lock(os.rename, temp, path)  # Windows fails if another editor just created this file.
            else:
                replace_with_backup(path, temp, backup)
                if _observed_hash(backup, observations) != before:
                    raise ValueError(f"写入期间文件被其他程序改动：{path.name}")
            # Check the published bytes independently without hashing the same after-image twice.
            current_version = file_version(path)
            if current_version != staged_version:
                raise ValueError(f"写后文件被其他程序改动：{path.name}")
            with path.open("rb") as published:
                matches = published.read(len(after) + 1) == after
            if not matches or file_version(path) != current_version:
                raise ValueError(f"写后文件被其他程序改动：{path.name}")
            observations[path] = (current_version, row["sha256"])
    except BaseException:
        finish_patch(root, receipts, transaction, atomic_json, rollback=True, pending_path=tx_pending)
        raise
    finally:
        from file_ops import invalidate_read_windows
        for path, _, _ in plan:
            invalidate_read_windows(path)
    result = finish_patch(root, receipts, transaction, atomic_json, pending_path=tx_pending, observations=observations)
    if result["phase"] != "applied":
        raise ValueError("写入期间项目内容已变化，已回退本次修改，请回读文件")
    return result


def _canonical_chat_session_slug(val):
    s = str(val or "").strip()
    if not s:
        return ""
    if s.startswith("chat:"):
        p = s[5:].strip().rstrip("/")
        p = re.sub(r"^/u/\d+(?=/)", "", p)
        return "chat:" + (p or "/")
    return s


def _checkpoint_matches_session(data, *, run_id=None, chat_session_id=None, worker_id=None, all_sessions=False, include_unscoped=False):
    """Conflict #14: Filter checkpoints to the caller's session when session metadata is provided."""
    if all_sessions:
        return True
    if not (run_id or chat_session_id or worker_id):
        return True
    if run_id:
        return data.get("run_id") == run_id
    if chat_session_id:
        rec_chat = data.get("chat_session_id")
        if not rec_chat:
            return bool(include_unscoped and not data.get("run_id") and not data.get("worker_id"))
        return _canonical_chat_session_slug(rec_chat) == _canonical_chat_session_slug(chat_session_id)
    if worker_id:
        return data.get("worker_id") == worker_id
    return True


def _checkpoint_verb(data):
    reason = str(data.get("reason") or "").strip().lower()
    existed = bool(data.get("existed", bool(data.get("backup"))))
    if reason == "write_text":
        return "写入文件" if existed else "新建文件"
    if reason == "write_text_append":
        return "追加写入"
    if reason in ("write_bytes", "write_bytes_append"):
        return "写入二进制" if existed else "新建文件"
    if reason == "organize:move":
        return "移动文件"
    if reason == "organize:rename":
        return "重命名文件"
    if reason == "organize:copy":
        return "复制文件"
    if reason == "organize:trash":
        return "删除文件"
    if reason == "unpack":
        return "解压文件"
    if reason == "compress":
        return "压缩文件"
    if reason == "deliver_publish":
        return "生成文件"
    if reason == "output_to_file":
        return "导出文件"
    if reason == "revert_hunk":
        return "撤回代码块"
    if reason == "manual_edit":
        return "手动编辑"
    summary = data.get("summary")
    if isinstance(summary, dict):
        added = summary.get("added") or []
        updated = summary.get("updated") or []
        deleted = summary.get("deleted") or []
        moved = summary.get("moved") or []
        if added and not updated and not deleted and not moved:
            return "新建文件"
        if deleted and not added and not updated and not moved:
            return "删除文件"
        if moved and not added and not updated:
            return "移动/重命名"
    files = data.get("files")
    if isinstance(files, list) and files and all(isinstance(f, dict) and not f.get("existed", True) for f in files):
        return "新建文件"
    return "局部修改" if not reason else "修改文件"


def _collect_prewrite_manifests():
    """Read lightweight .prewrite-checkpoints manifests saved by unbound write_text operations (oldest first)."""
    base_dir = state_directory() / ".prewrite-checkpoints"
    if not base_dir.is_dir():
        return []
    out = []
    for entry in base_dir.iterdir():
        if not entry.is_dir():
            continue
        mf = entry / "manifest.json"
        if not mf.is_file():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and data.get("checkpoint_id") and (data.get("path") or isinstance(data.get("files"), list)):
            out.append(data)
    out.sort(key=lambda d: float(d.get("created_at") or 0.0))
    return out


def _normalize_prewrite_manifest(data):
    if isinstance(data.get("files"), list) and data["files"]:
        norm_files = []
        for f in data["files"]:
            if not isinstance(f, dict) or not f.get("path"):
                continue
            norm_files.append({
                "path": str(f["path"]),
                "existed": bool(f.get("existed", bool(f.get("backup_path") or f.get("backup")))),
                "backup_path": f.get("backup_path") or f.get("backup"),
                "after_backup_path": f.get("after_backup_path") or f.get("after_backup"),
                "sha256_before": f.get("sha256_before"),
                "sha256_after": f.get("sha256_after"),
            })
        return {
            "checkpoint_id": data["checkpoint_id"],
            "created_at": data.get("created_at", 0.0),
            "reason": data.get("reason", "write_text"),
            "verb": _checkpoint_verb(data),
            "prewrite": True,
            "files": norm_files,
        }
    existed = bool(data.get("existed", bool(data.get("backup"))))
    return {
        "checkpoint_id": data["checkpoint_id"],
        "created_at": data.get("created_at", 0.0),
        "reason": data.get("reason", "write_text"),
        "verb": _checkpoint_verb(data),
        "prewrite": True,
        "files": [{
            "path": str(data["path"]),
            "existed": existed,
            "backup_path": data.get("backup"),
            "after_backup_path": data.get("after_backup"),
            "sha256_before": data.get("sha256_before"),
            "sha256_after": data.get("sha256_after"),
        }],
    }


def list_patch_checkpoints(root, *, receipts=None, limit=30, path_filter=None, run_id=None, chat_session_id=None, worker_id=None, all_sessions=False, include_unscoped=False):
    """List saved patch checkpoints with manifest metadata (newest first), optionally scoped by session."""
    limit = number(limit, 1, 200, "limit")
    norm_filter = None
    if isinstance(path_filter, str) and path_filter.strip():
        norm_filter = path_filter.strip().replace("\\", "/").removeprefix("./").casefold()
    base = Path(receipts) if receipts is not None else default_edit_receipts(root)
    backups_root = base / "backups"
    resolved_root = Path(root).resolve() if root is not None else None
    norm_root = os.path.normcase(os.path.normpath(str(resolved_root))) if resolved_root is not None else None
    rows = []
    seen_ids = set()
    if backups_root.is_dir():
        for entry in backups_root.iterdir():
            if not entry.is_dir():
                continue
            mf = entry / "manifest.json"
            if not mf.is_file():
                continue
            try:
                data = json.loads(mf.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(data, dict) or not data.get("checkpoint_id"):
                continue
            if not _checkpoint_matches_session(
                data, run_id=run_id, chat_session_id=chat_session_id, worker_id=worker_id,
                all_sessions=all_sessions, include_unscoped=include_unscoped,
            ):
                continue
            if norm_root is not None and data.get("root"):
                try:
                    rec_root = os.path.normcase(os.path.normpath(str(Path(data["root"]).resolve())))
                    if rec_root != norm_root:
                        continue
                except OSError:
                    continue
            file_list = [f.get("path") for f in (data.get("files") or []) if isinstance(f, dict) and f.get("path")]
            if not file_list:
                continue
            if norm_filter is not None:
                if not any(
                    str(p).replace("\\", "/").removeprefix("./").casefold() == norm_filter
                    or str(p).replace("\\", "/").casefold().endswith("/" + norm_filter)
                    for p in file_list
                ):
                    continue
            seen_ids.add(data["checkpoint_id"])
            row = {
                "checkpoint_id": data["checkpoint_id"],
                "created_at": data.get("created_at", 0.0),
                "files": file_list,
                "file_count": len(file_list),
                "verb": _checkpoint_verb(data),
                **({"summary": data["summary"]} if "summary" in data else {}),
            }
            for meta_key in ("run_id", "chat_session_id", "worker_id"):
                if data.get(meta_key):
                    row[meta_key] = data[meta_key]
            rows.append(row)
    # Surface .prewrite-checkpoints (all matching unbound writes, or writes inside bound root when root is provided)
    if base == default_edit_receipts(root):
        for data in _collect_prewrite_manifests():
            cp_id = data.get("checkpoint_id")
            if not cp_id or cp_id in seen_ids:
                continue
            if not _checkpoint_matches_session(
                data, run_id=run_id, chat_session_id=chat_session_id, worker_id=worker_id,
                all_sessions=all_sessions, include_unscoped=include_unscoped,
            ):
                continue
            raw_paths = [f.get("path") for f in data["files"] if isinstance(f, dict) and f.get("path")] if isinstance(data.get("files"), list) else [str(data.get("path") or "")]
            raw_paths = [p for p in raw_paths if p]
            if not raw_paths:
                continue
            disp_paths = []
            if norm_root is not None:
                all_inside = True
                for rp in raw_paths:
                    try:
                        res_p = Path(rp).resolve()
                        norm_p = os.path.normcase(os.path.normpath(str(res_p)))
                        if norm_p != norm_root and not norm_p.startswith(norm_root + os.sep):
                            all_inside = False
                            break
                        disp_paths.append(display_path(resolved_root, res_p).replace("\\", "/").removeprefix("./"))
                    except OSError:
                        all_inside = False
                        break
                if not all_inside or not disp_paths:
                    continue
            else:
                disp_paths = raw_paths
            if norm_filter is not None:
                if not any(
                    p.replace("\\", "/").casefold() == norm_filter
                    or p.replace("\\", "/").casefold().endswith("/" + norm_filter)
                    for p in disp_paths
                ):
                    continue
            seen_ids.add(cp_id)
            row = {
                "checkpoint_id": cp_id,
                "created_at": data.get("created_at", 0.0),
                "files": disp_paths,
                "file_count": len(disp_paths),
                "reason": data.get("reason", "write_text"),
                "verb": _checkpoint_verb(data),
            }
            for meta_key in ("run_id", "chat_session_id", "worker_id"):
                if data.get(meta_key):
                    row[meta_key] = data[meta_key]
            rows.append(row)
    rows.sort(key=lambda r: float(r.get("created_at") or 0.0), reverse=True)
    return {"ok": True, "checkpoints": rows[:limit], "total": len(rows)}


def _resolve_checkpoint_manifest(root, checkpoint_id, receipts, *, run_id=None, chat_session_id=None, worker_id=None, all_sessions=False, include_unscoped=False):
    if not isinstance(checkpoint_id, str) or not checkpoint_id.strip():
        raise ValueError("请提供有效的 checkpoint_id（或传 latest）")
    cid = checkpoint_id.strip()
    if cid.lower() == "latest":
        listed = list_patch_checkpoints(
            root, receipts=receipts if receipts != default_edit_receipts(root) else None, limit=1,
            run_id=run_id, chat_session_id=chat_session_id, worker_id=worker_id,
            all_sessions=all_sessions, include_unscoped=include_unscoped,
        )
        if not listed["checkpoints"]:
            raise ValueError("当前会话没有可回退的检查点" if (run_id or chat_session_id or worker_id) else "当前工作区没有可回退的检查点")
        cid = listed["checkpoints"][0]["checkpoint_id"]
    if cid.startswith("bak_"):
        pw_mf = state_directory() / ".prewrite-checkpoints" / cid / "manifest.json"
        if pw_mf.is_file():
            return _normalize_prewrite_manifest(json.loads(pw_mf.read_text(encoding="utf-8")))
        raise ValueError(f"找不到历史版本快照：{cid}")
    backups_root = Path(receipts) / "backups"
    if not backups_root.is_dir():
        raise ValueError("尚未记录任何补丁检查点")
    exact = backups_root / cid / "manifest.json"
    if exact.is_file():
        return json.loads(exact.read_text(encoding="utf-8"))
    if re.fullmatch(r"[0-9a-f]{8,64}", cid.lower()):
        matches = [d for d in backups_root.iterdir() if d.is_dir() and d.name.lower().startswith(cid.lower()) and (d / "manifest.json").is_file()]
        if len(matches) == 1:
            return json.loads((matches[0] / "manifest.json").read_text(encoding="utf-8"))
        if len(matches) > 1:
            raise ValueError(f"checkpoint_id 前缀 {cid} 匹配多条记录，请提供更长编号")
    raise ValueError(f"找不到补丁检查点：{cid}")


def _delete_checkpoint_storage(cp_id, receipts):
    if not cp_id:
        return
    if str(cp_id).startswith("bak_"):
        cp_dir = state_directory() / ".prewrite-checkpoints" / str(cp_id)
        if cp_dir.exists():
            shutil.rmtree(cp_dir, ignore_errors=True)
        return
    if receipts is not None:
        base = Path(receipts)
        cp_dir = base / "backups" / str(cp_id)
        if cp_dir.exists():
            shutil.rmtree(cp_dir, ignore_errors=True)
        _retry_win_lock((base / f"{cp_id}.json").unlink, missing_ok=True)


def _prune_file_from_checkpoints(root, target, receipts):
    """Remove a completely reverted file from checkpoint manifests so operation history stays linear and drift-free."""
    pruned_ids = []
    try:
        norm_target = os.path.normcase(os.path.normpath(str(Path(target).resolve())))
    except OSError:
        return pruned_ids
    pw_base = state_directory() / ".prewrite-checkpoints"
    if receipts is None or receipts == default_edit_receipts(root):
        if pw_base.is_dir():
            for entry in list(pw_base.iterdir()):
                if not entry.is_dir():
                    continue
                mf = entry / "manifest.json"
                if not mf.is_file():
                    continue
                try:
                    data = json.loads(mf.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                cp_id = data.get("checkpoint_id")
                if not cp_id:
                    continue
                if isinstance(data.get("files"), list):
                    kept = []
                    hit = False
                    for f in data["files"]:
                        try:
                            fp = os.path.normcase(os.path.normpath(str(Path(f.get("path") or "").resolve())))
                            if fp == norm_target:
                                hit = True
                                continue
                        except OSError:
                            pass
                        kept.append(f)
                    if hit:
                        if not kept:
                            shutil.rmtree(entry, ignore_errors=True)
                            pruned_ids.append(cp_id)
                        else:
                            data["files"] = kept
                            mf.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
                elif data.get("path"):
                    try:
                        fp = os.path.normcase(os.path.normpath(str(Path(data["path"]).resolve())))
                        if fp == norm_target:
                            shutil.rmtree(entry, ignore_errors=True)
                            pruned_ids.append(cp_id)
                    except OSError:
                        continue
    base = Path(receipts) if receipts is not None else default_edit_receipts(root)
    backups_root = base / "backups"
    if backups_root.is_dir():
        eff_root = Path(root).resolve() if root is not None else None
        for entry in list(backups_root.iterdir()):
            if not entry.is_dir():
                continue
            mf = entry / "manifest.json"
            if not mf.is_file():
                continue
            try:
                data = json.loads(mf.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            cp_id = data.get("checkpoint_id")
            files = data.get("files")
            if not cp_id or not isinstance(files, list):
                continue
            mf_root = Path(data["root"]).resolve() if (eff_root is None and data.get("root")) else eff_root
            kept = []
            hit = False
            for f in files:
                try:
                    fp_obj = project_path(mf_root, f["path"])
                    fp = os.path.normcase(os.path.normpath(str(fp_obj.resolve())))
                    if fp == norm_target:
                        hit = True
                        continue
                except (OSError, ValueError, KeyError):
                    pass
                kept.append(f)
            if hit:
                if not kept:
                    _delete_checkpoint_storage(cp_id, base)
                    pruned_ids.append(cp_id)
                else:
                    data["files"] = kept
                    mf.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return pruned_ids


def undo_patch(
    root,
    checkpoint_id,
    *,
    force=False,
    receipts=None,
    desktop=None,
    run_id=None,
    chat_session_id=None,
    worker_id=None,
    cascade=True,
    inclusive=None,
    cutoff_ts=None,
    all_sessions=False,
    include_unscoped=False,
    scope_checkpoint_ids=None,
):
    """Atomically reverse one or a linear stack of checkpoints (newest-to-oldest) using ReplaceFileW + drift verification,
    deleting undone checkpoint storage so operation history truncates cleanly without phantom entries."""
    if type(force) is not bool:
        raise ValueError("force 需要布尔值")
    _check_patch_write_access()
    custom_receipts = receipts is not None
    base = Path(receipts) if custom_receipts else default_edit_receipts(root)
    cid = str(checkpoint_id or "latest").strip()

    listed = list_patch_checkpoints(
        root,
        receipts=base if custom_receipts else None,
        limit=200,
        run_id=run_id,
        chat_session_id=chat_session_id,
        worker_id=worker_id,
        all_sessions=all_sessions,
        include_unscoped=include_unscoped,
    )["checkpoints"]

    if isinstance(scope_checkpoint_ids, list) and scope_checkpoint_ids:
        allowed_set = {str(x).strip() for x in scope_checkpoint_ids if isinstance(x, str) and x.strip()}
        if allowed_set:
            listed = [r for r in listed if r["checkpoint_id"] in allowed_set]

    chain_ids = []
    target_return_id = cid

    if cutoff_ts is not None:
        cutoff_val = float(cutoff_ts)
        chain_ids = [r["checkpoint_id"] for r in listed if float(r.get("created_at") or 0.0) >= cutoff_val]
        if not chain_ids:
            return {
                "ok": True,
                "phase": "undone",
                "checkpoint_id": "",
                "undone_checkpoint_ids": [],
                "undone_count": 0,
                "forced": False,
                "restored": [],
                "verified_readback": [],
            }
        target_return_id = chain_ids[-1]
    elif cid.lower() == "all":
        chain_ids = [r["checkpoint_id"] for r in listed]
        if not chain_ids:
            return {
                "ok": True,
                "phase": "undone",
                "checkpoint_id": "all",
                "undone_checkpoint_ids": [],
                "undone_count": 0,
                "forced": False,
                "restored": [],
                "verified_readback": [],
            }
        target_return_id = "all"
    elif cid.lower() == "latest":
        if not listed:
            raise ValueError("当前会话没有可回退的检查点" if (run_id or chat_session_id or worker_id) else "当前工作区没有可回退的检查点")
        chain_ids = [listed[0]["checkpoint_id"]]
        target_return_id = chain_ids[0]
    else:
        target_manifest = _resolve_checkpoint_manifest(
            root, cid, base,
            run_id=run_id, chat_session_id=chat_session_id, worker_id=worker_id,
            all_sessions=all_sessions, include_unscoped=include_unscoped,
        )
        full_target_id = target_manifest["checkpoint_id"]
        target_return_id = full_target_id
        idx = next((i for i, r in enumerate(listed) if r["checkpoint_id"] == full_target_id), None)
        if idx is not None and cascade:
            inc = (idx == 0) if inclusive is None else bool(inclusive)
            chain_ids = [r["checkpoint_id"] for r in listed[: idx + 1]] if inc else [r["checkpoint_id"] for r in listed[:idx]]
            if not chain_ids:
                return {
                    "ok": True,
                    "phase": "already_at_target",
                    "checkpoint_id": full_target_id,
                    "undone_checkpoint_ids": [],
                    "undone_count": 0,
                    "forced": False,
                    "restored": [],
                    "verified_readback": [],
                }
        else:
            chain_ids = [full_target_id]

    plan_steps = []
    all_targets = []
    seen_lock_keys = set()
    for step_cid in chain_ids:
        mf = _resolve_checkpoint_manifest(
            root, step_cid, base,
            run_id=run_id, chat_session_id=chat_session_id, worker_id=worker_id,
            all_sessions=True, include_unscoped=True,
        )
        entries = mf.get("files") or []
        if not entries:
            raise ValueError(f"检查点 {step_cid} 不包含可还原的文件记录")
        step_root = Path(root).resolve() if root is not None else (Path(mf["root"]).resolve() if mf.get("root") else None)
        if mf.get("prewrite"):
            step_root_for_path = None
        else:
            step_root_for_path = step_root
        step_receipts = base if custom_receipts else default_edit_receipts(step_root)
        resolved_targets = []
        for entry in entries:
            target = project_path(step_root_for_path, entry["path"], desktop=desktop)
            resolved_targets.append((entry, target))
            lk = os.path.normcase(os.path.normpath(str(target.resolve())))
            if lk not in seen_lock_keys:
                seen_lock_keys.add(lk)
                all_targets.append(target)
        plan_steps.append((mf["checkpoint_id"], mf, step_root, step_receipts, resolved_targets))

    with canonical_path_locks(all_targets, wait_seconds=15.0, busy_message="目标文件正在写入，请稍后重试回退"):
        _check_patch_write_access()
        sim_hash = {}
        drifted = []
        for step_cid, mf, _sroot, _srec, resolved_targets in plan_steps:
            for entry, target in resolved_targets:
                lk = os.path.normcase(os.path.normpath(str(target.resolve())))
                if lk not in sim_hash:
                    sim_hash[lk] = file_hash(target)
                cur_sha = sim_hash[lk]
                expected_after = entry.get("sha256_after")
                if expected_after is not None and cur_sha != expected_after:
                    drifted.append({
                        "checkpoint_id": step_cid,
                        "path": entry["path"],
                        "expected_sha256": expected_after,
                        "actual_sha256": cur_sha,
                    })
                if entry.get("existed"):
                    bp_raw = entry.get("backup_path")
                    if not bp_raw:
                        raise ValueError(f"检查点 {step_cid} 缺少旧版备份路径：{entry['path']}")
                    bp = Path(bp_raw)
                    exp_before = entry.get("sha256_before")
                    if not bp.is_file() or (exp_before is not None and file_hash(bp) != exp_before):
                        raise ValueError(f"检查点 {step_cid} 的旧版备份已损坏或缺失：{entry['path']}")
                sim_hash[lk] = entry.get("sha256_before") if entry.get("existed") else None

        if drifted and not force:
            return {
                "ok": False,
                "phase": "drift_detected",
                "checkpoint_id": target_return_id,
                "drifted_files": drifted,
                "error": "文件在检查点之后被外部改动过，已暂停覆盖；再次确认即可强制回退",
            }

        restored_by_key = {}
        readback_by_key = {}
        for step_cid, _mf, step_root, step_receipts, resolved_targets in plan_steps:
            for entry, target in reversed(resolved_targets):
                lk = os.path.normcase(os.path.normpath(str(target.resolve())))
                if "name_after" in entry and target.is_file():
                    apply_filename_case(step_root, {
                        "path": entry["path"],
                        "name_before": entry["name_before"],
                        "name_after": entry["name_after"],
                        "base_sha256": entry.get("sha256_before"),
                        "sha256": entry.get("sha256_after"),
                    }, rollback=True)
                if not entry.get("existed"):
                    if target.is_file():
                        _retry_win_lock(target.unlink)
                    restored_by_key[lk] = {"path": entry["path"], "action": "deleted_created_file"}
                    readback_by_key[lk] = {"path": str(target), "sha256": None, "exists": target.exists(), "bytes": 0}
                    continue

                bp = Path(entry["backup_path"])
                data = bp.read_bytes()
                expected_before = entry.get("sha256_before")
                target.parent.mkdir(parents=True, exist_ok=True)
                temp = target.with_name(".gemini-undo-" + uuid.uuid4().hex)
                undo_bak = temp.with_suffix(".bak")
                try:
                    with temp.open("xb") as fh:
                        fh.write(data)
                        fh.flush()
                        os.fsync(fh.fileno())
                    if target.exists():
                        replace_with_backup(target, temp, undo_bak)
                    else:
                        _retry_win_lock(os.rename, temp, target)
                finally:
                    _retry_win_lock(temp.unlink, missing_ok=True)
                    _retry_win_lock(undo_bak.unlink, missing_ok=True)
                observed = file_hash(target)
                if expected_before is not None and observed != expected_before:
                    raise ValueError(f"回退后独立回读校验失败：{target}")
                restored_by_key[lk] = {"path": entry["path"], "action": "restored", "sha256": observed}
                readback_by_key[lk] = {"path": str(target), "sha256": observed, "exists": True, "bytes": target.stat().st_size}

            _delete_checkpoint_storage(step_cid, step_receipts)

    restored = list(restored_by_key.values())
    readback = list(readback_by_key.values())
    edit_through = []
    if readback:
        from file_ops import _build_edit_through_entry, build_post_write_etag
        for lk, item_rb in readback_by_key.items():
            rest = restored_by_key[lk]
            t_path = Path(item_rb["path"])
            is_del = not item_rb.get("exists")
            post_etag = None if is_del else build_post_write_etag(t_path, item_rb.get("sha256"))
            edit_through.append(_build_edit_through_entry(
                t_path,
                post_etag,
                full_overwrite=True,
                line_shifts=[],
                rel_path=rest.get("path"),
                deleted=is_del,
            ))

    return {
        "ok": True,
        "phase": "undone",
        "checkpoint_id": target_return_id,
        "undone_checkpoint_ids": chain_ids,
        "undone_count": len(chain_ids),
        "forced": bool(force and drifted),
        "restored": restored,
        "verified_readback": readback,
        **({"_edit_through": edit_through} if edit_through else {}),
    }


_DIFF_MAX_FILE_BYTES = 512 * 1024
_DIFF_MAX_LINES = 1600


def _decode_diff_text(raw):
    if raw is None:
        return [], False, False
    if len(raw) > _DIFF_MAX_FILE_BYTES:
        return [], False, True
    if b"\0" in raw:
        return [], True, False
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return raw.decode(enc).splitlines(), False, False
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace").splitlines(), False, False


def _build_unified_diff(rel_path, before_bytes, after_bytes, *, max_lines=_DIFF_MAX_LINES):
    before_lines, b_bin, b_trunc = _decode_diff_text(before_bytes)
    after_lines, a_bin, a_trunc = _decode_diff_text(after_bytes)
    if b_bin or a_bin:
        return {"diff": "", "added": 0, "removed": 0, "binary": True, "truncated": False}
    if b_trunc or a_trunc:
        return {"diff": "", "added": 0, "removed": 0, "binary": False, "truncated": True}
    from_lbl = f"a/{rel_path}" if before_bytes is not None else "/dev/null"
    to_lbl = f"b/{rel_path}" if after_bytes is not None else "/dev/null"
    raw_lines = list(difflib.unified_diff(before_lines, after_lines, fromfile=from_lbl, tofile=to_lbl, n=3, lineterm=""))
    added = sum(1 for ln in raw_lines[2:] if ln.startswith("+"))
    removed = sum(1 for ln in raw_lines[2:] if ln.startswith("-"))
    truncated = len(raw_lines) > max_lines
    shown = raw_lines[:max_lines]
    return {
        "diff": "\n".join(shown),
        "added": added,
        "removed": removed,
        "binary": False,
        "truncated": truncated,
        "total_lines": len(raw_lines),
    }


def _unquote_git_path(raw_p):
    s = raw_p.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        inner = s[1:-1]
        out = bytearray()
        i = 0
        while i < len(inner):
            if inner[i] == "\\" and i + 1 < len(inner):
                nxt = inner[i + 1]
                if nxt in "01234567" and i + 3 < len(inner):
                    try:
                        out.append(int(inner[i + 1:i + 4], 8))
                        i += 4
                        continue
                    except ValueError:
                        pass
                esc = {"n": 10, "r": 13, "t": 9, "\\": 92, '"': 34}.get(nxt)
                if esc is not None:
                    out.append(esc)
                    i += 2
                    continue
            out.extend(inner[i].encode("utf-8"))
            i += 1
        return out.decode("utf-8", errors="replace")
    return s


def _split_git_diff_by_file(diff_text):
    chunks = {}
    cur_path = None
    cur_lines = []
    for ln in (diff_text or "").splitlines():
        if ln.startswith("diff --git "):
            if cur_path is not None:
                chunks[cur_path] = "\n".join(cur_lines)
            m = re.match(r'^diff --git (?:"a/(.+?)"|a/(.+?)) (?:"b/(.+?)"|b/(.+?))$', ln)
            cur_path = _unquote_git_path(m.group(3) or m.group(4)) if m else ln.split(" b/", 1)[-1]
            cur_lines = [ln]
        elif cur_path is not None:
            if ln.startswith("+++ b/"):
                cur_path = _unquote_git_path(ln[6:])
            cur_lines.append(ln)
    if cur_path is not None:
        chunks[cur_path] = "\n".join(cur_lines)
    return chunks


def _collect_history_baselines(root, receipts):
    backups_root = Path(receipts) / "backups"
    if not backups_root.is_dir():
        return []
    norm_root = os.path.normcase(os.path.normpath(str(Path(root).resolve()))) if root is not None else None
    manifests = []
    for entry in backups_root.iterdir():
        if not entry.is_dir():
            continue
        mf = entry / "manifest.json"
        if not mf.is_file():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or not data.get("checkpoint_id"):
            continue
        if norm_root is not None and data.get("root"):
            try:
                if os.path.normcase(os.path.normpath(str(Path(data["root"]).resolve()))) != norm_root:
                    continue
            except OSError:
                continue
        manifests.append(data)
    manifests.sort(key=lambda d: float(d.get("created_at") or 0.0))
    return manifests


def _build_local_paths_diff(extra_paths, *, include_diff=True, max_files=60, exclude_resolved=None):
    """Build unified diffs for unbound local files using .prewrite-checkpoints baselines + explicit session paths."""
    exclude_set = exclude_resolved or set()
    pw_manifests = _collect_prewrite_manifests()
    earliest_pw = {}
    latest_pw = {}
    for mf in pw_manifests:
        p_raw = str(mf.get("path") or "").strip()
        if not p_raw:
            continue
        try:
            res_p = Path(p_raw).resolve()
        except OSError:
            continue
        key = os.path.normcase(str(res_p))
        if key not in earliest_pw:
            earliest_pw[key] = (res_p, mf)
        latest_pw[key] = (mf["checkpoint_id"], float(mf.get("created_at") or 0.0))

    ordered_keys = []
    seen_keys = set()
    for raw_p in (extra_paths or []):
        if not isinstance(raw_p, str) or not raw_p.strip():
            continue
        try:
            res_p = project_path(None, raw_p.strip(), allow_git_read=True, access="read")
        except (ValueError, OSError):
            continue
        key = os.path.normcase(str(res_p))
        if key in exclude_set or key in seen_keys:
            continue
        seen_keys.add(key)
        ordered_keys.append((key, res_p))

    for key, (res_p, _) in (reversed(list(earliest_pw.items())) if not extra_paths else ()):
        if key in exclude_set or key in seen_keys:
            continue
        try:
            res_p = project_path(None, str(res_p), allow_git_read=True, access="read")
        except (ValueError, OSError):
            continue
        seen_keys.add(key)
        ordered_keys.append((key, res_p))

    files_out = []
    for key, target in ordered_keys[:max_files]:
        base_pair = earliest_pw.get(key)
        base_mf = base_pair[1] if base_pair else None
        existed = bool(base_mf.get("existed", bool(base_mf.get("backup")))) if base_mf else False
        before_sha = base_mf.get("sha256_before") if base_mf else None
        cur_sha = file_hash(target)
        if base_mf is not None and cur_sha == before_sha:
            continue
        if not include_diff:
            lat_cid, lat_ts = latest_pw.get(key, ("", 0.0))
            files_out.append({"path": str(target), "status": "deleted" if cur_sha is None else "modified" if existed else "added",
                              "untracked": not existed, "checkpoint_id": lat_cid, "updated_at": lat_ts})
            continue
        before_bytes = None
        if existed and base_mf and base_mf.get("backup") and Path(base_mf["backup"]).is_file():
            try:
                before_bytes = Path(base_mf["backup"]).read_bytes()
            except OSError:
                before_bytes = None
        after_bytes = None
        if target.is_file():
            try:
                after_bytes = target.read_bytes()
            except OSError:
                after_bytes = None
        if before_bytes is None and after_bytes is None:
            continue
        if not existed and after_bytes is not None:
            status = "added"
        elif existed and after_bytes is None:
            status = "deleted"
        else:
            status = "modified"
        disp = str(target)
        info = _build_unified_diff(target.name, before_bytes, after_bytes)
        lat_cid, lat_ts = latest_pw.get(key, ("", 0.0))
        files_out.append({
            "path": disp,
            "status": status,
            "untracked": not existed,
            "added": info["added"],
            "removed": info["removed"],
            "binary": info["binary"],
            "truncated": info["truncated"],
            "diff": info["diff"],
            "current_sha256": cur_sha or "",
            "checkpoint_id": lat_cid,
            "updated_at": lat_ts,
        })
    return files_out


def edit_diff(root, args, *, receipts=None):
    """Read-only unified workspace/checkpoint diff supporting Git repos (incl. untracked), non-Git folders, and unbound local writes."""
    raw_dir = args.get("directory") or args.get("project_root")
    extra_paths = args.get("paths") if isinstance(args.get("paths"), list) else []
    if root is None and raw_dir:
        root = project_path(None, raw_dir, allow_git_read=True)
    elif root is not None:
        root = Path(root).resolve()

    base_receipts = Path(receipts) if receipts is not None else default_edit_receipts(root)
    cp_id = str(args.get("checkpoint_id") or "").strip()
    path_filter = str(args.get("path") or "").strip().replace("\\", "/").removeprefix("./")
    max_files = number(args.get("limit") or 60, 1, 200, "limit")
    include_diff = args.get("include_diff") is not False

    # Case 1: Inspect a specific checkpoint manifest (strict per-step before -> after diff)
    if cp_id:
        manifest = _resolve_checkpoint_manifest(root, cp_id, base_receipts)
        cp_ts = float(manifest.get("created_at") or 0.0)
        # Fallback chain for older checkpoints lacking after_backup_path: find next checkpoint's before-backup
        all_next_mfs = None
        files_out = []
        for entry in (manifest.get("files") or []):
            rel = str(entry.get("path") or "").replace("\\", "/")
            if not manifest.get("prewrite"):
                rel = rel.removeprefix("./")
            if not rel:
                continue
            if path_filter and rel.casefold() != path_filter.casefold() and not (
                manifest.get("prewrite") and root is not None and Path(rel) == root / path_filter
            ):
                continue
            target = project_path(root, rel, allow_git_read=True)
            existed = bool(entry.get("existed"))
            bp_raw = entry.get("backup_path")
            before_bytes = None
            if existed and bp_raw and Path(bp_raw).is_file():
                try:
                    before_bytes = Path(bp_raw).read_bytes()
                except OSError:
                    before_bytes = None
            after_bytes = None
            after_bp = entry.get("after_backup_path")
            if after_bp and Path(after_bp).is_file():
                try:
                    after_bytes = Path(after_bp).read_bytes()
                except OSError:
                    after_bytes = None
            elif not manifest.get("prewrite") and entry.get("sha256_after") is None:
                after_bytes = None
            else:
                # Look for the immediate next checkpoint on this same file before falling back to live disk
                next_bp = None
                if all_next_mfs is None:
                    all_next_mfs = _collect_prewrite_manifests() if manifest.get("prewrite") else _collect_history_baselines(root, base_receipts)
                norm_t = os.path.normcase(str(target.resolve())) if manifest.get("prewrite") else rel.casefold()
                for cand in all_next_mfs:
                    if float(cand.get("created_at") or 0.0) <= cp_ts or cand.get("checkpoint_id") == manifest["checkpoint_id"]:
                        continue
                    if manifest.get("prewrite"):
                        try:
                            if os.path.normcase(str(Path(cand.get("path") or "").resolve())) == norm_t and cand.get("backup"):
                                next_bp = cand["backup"]
                                break
                        except OSError:
                            continue
                    else:
                        for ce in (cand.get("files") or []):
                            cerel = str(ce.get("path") or "").replace("\\", "/").removeprefix("./").casefold()
                            if cerel == norm_t and ce.get("backup_path"):
                                next_bp = ce["backup_path"]
                                break
                        if next_bp:
                            break
                if next_bp and Path(next_bp).is_file():
                    try:
                        after_bytes = Path(next_bp).read_bytes()
                    except OSError:
                        after_bytes = None
                elif target.is_file():
                    try:
                        after_bytes = target.read_bytes()
                    except OSError:
                        after_bytes = None
            if not existed and after_bytes is not None:
                status = "added"
            elif existed and after_bytes is None:
                status = "deleted"
            else:
                status = "modified"
            info = _build_unified_diff(Path(rel).name if manifest.get("prewrite") else rel, before_bytes, after_bytes) if include_diff else {"diff": "", "added": 0, "removed": 0, "binary": False, "truncated": False}
            after_text_out = None
            if args.get("include_content") is True and after_bytes is not None and not info["binary"] and len(after_bytes) <= _DIFF_MAX_FILE_BYTES:
                a_lines, a_bin, a_tr = _decode_diff_text(after_bytes)
                if not a_bin and not a_tr:
                    newline = "\r\n" if b"\r\n" in after_bytes else "\n"
                    after_text_out = newline.join(a_lines) + (newline if after_bytes.endswith((b"\n", b"\r")) else "")
            files_out.append({
                "path": str(target) if manifest.get("prewrite") else rel,
                "status": status,
                "added": info["added"],
                "removed": info["removed"],
                "binary": info["binary"],
                "truncated": info["truncated"],
                "diff": info["diff"],
                "checkpoint_id": manifest["checkpoint_id"],
                **({"after_text": after_text_out, "after_sha256": entry.get("sha256_after") or sha(after_bytes)} if after_text_out is not None else {}),
            })
        return {
            "ok": True,
            "source": "checkpoint",
            "checkpoint_id": manifest["checkpoint_id"],
            "created_at": manifest.get("created_at", 0.0),
            "root": str(root) if root is not None else "",
            "files": files_out[:max_files],
            "total": len(files_out),
        }

    # Unbound chat (no bound workspace folder): diff recent .prewrite-checkpoints + session-edited paths
    if root is None:
        files_out = _build_local_paths_diff([path_filter] if path_filter else extra_paths, include_diff=include_diff, max_files=max_files)
        if path_filter:
            files_out = [f for f in files_out if f["path"].replace("\\", "/").casefold() == path_filter.casefold()]
        return {
            "ok": True,
            "source": "local",
            "root": "",
            "files": files_out[:max_files],
            "total": len(files_out),
        }

    if not root.is_dir():
        raise ValueError("找不到项目目录")

    # Case 2: Check if root is inside a Git repository
    probe = _run_git_raw(root, ["rev-parse", "--show-toplevel"], timeout=10)
    if probe.get("ok") and probe.get("stdout", "").strip():
        git_top = Path(probe["stdout"].strip()).resolve()
        st = _run_git_raw(root, ["status", "--porcelain=v1", "-uall", "--ignore-submodules=all", "--", "."], timeout=20)
        if st.get("ok"):
            entries = []
            for ln in st["stdout"].splitlines():
                if len(ln) < 4:
                    continue
                xy = ln[:2]
                raw_p = ln[3:]
                if " -> " in raw_p:
                    raw_p = raw_p.split(" -> ", 1)[1]
                git_rel = _unquote_git_path(raw_p).replace("\\", "/").removeprefix("./")
                if not git_rel:
                    continue
                abs_target = (git_top / git_rel).resolve()
                try:
                    rel = abs_target.relative_to(root).as_posix()
                except ValueError:
                    continue
                if path_filter and rel.casefold() != path_filter.casefold():
                    continue
                if xy == "??":
                    status, untracked = "added", True
                elif "D" in xy:
                    status, untracked = "deleted", False
                elif "R" in xy:
                    status, untracked = "renamed", False
                elif "A" in xy:
                    status, untracked = "added", False
                else:
                    status, untracked = "modified", False
                entries.append((rel, git_rel, abs_target, status, untracked))

            tracked_git_paths = [git_rel for _, git_rel, _, _, u in entries if not u]
            diff_map = {}
            if include_diff and tracked_git_paths:
                # Prefer diff against HEAD (covers both staged + unstaged edits); fallback if repo has no commits yet
                diff_args = ["diff", "--no-ext-diff", "--unified=3", "HEAD", "--"] + tracked_git_paths[:max_files]
                dres = _run_git_raw(git_top, diff_args, timeout=25)
                if not dres.get("ok"):
                    dres = _run_git_raw(git_top, ["diff", "--no-ext-diff", "--unified=3", "--"] + tracked_git_paths[:max_files], timeout=25)
                if dres.get("ok"):
                    diff_map = _split_git_diff_by_file(dres["stdout"])
                    # Also include newly staged files on unborn repo
                    if not diff_map:
                        dc = _run_git_raw(git_top, ["diff", "--no-ext-diff", "--unified=3", "--cached", "--"] + tracked_git_paths[:max_files], timeout=25)
                        if dc.get("ok"):
                            diff_map = _split_git_diff_by_file(dc["stdout"])

            files_out = []
            for rel, git_rel, abs_target, status, untracked in entries[:max_files]:
                if untracked:
                    after_bytes = None
                    if include_diff and abs_target.is_file():
                        try:
                            after_bytes = abs_target.read_bytes()
                        except OSError:
                            after_bytes = None
                    info = _build_unified_diff(rel, None, after_bytes) if include_diff else {"diff": "", "added": 0, "removed": 0, "binary": False, "truncated": False}
                    files_out.append({
                        "path": rel,
                        "status": status,
                        "untracked": True,
                        "added": info["added"],
                        "removed": info["removed"],
                        "binary": info["binary"],
                        "truncated": info["truncated"],
                        "diff": info["diff"],
                    })
                else:
                    raw_diff = diff_map.get(git_rel, "") or diff_map.get(rel, "")
                    lines = raw_diff.splitlines()
                    binary = any(l.startswith("Binary files ") or l == "GIT binary patch" for l in lines[:8])
                    first_hunk = next((i for i, line in enumerate(lines) if line.startswith("@@")), len(lines))
                    added = sum(1 for line in lines[first_hunk:] if line.startswith("+"))
                    removed = sum(1 for line in lines[first_hunk:] if line.startswith("-"))
                    truncated = len(lines) > _DIFF_MAX_LINES
                    cur_sha = file_hash(abs_target) if include_diff and abs_target.is_file() else ""
                    files_out.append({
                        "path": rel,
                        "status": status,
                        "untracked": False,
                        "added": added,
                        "removed": removed,
                        "binary": binary,
                        "truncated": truncated,
                        "diff": "\n".join(lines[:_DIFF_MAX_LINES]),
                        "current_sha256": cur_sha or "",
                    })
            return {
                "ok": True,
                "source": "git",
                "root": str(root),
                "files": files_out,
                "total": len(entries),
            }

    # Case 3: Non-Git folder -> reconstruct cumulative diffs from earliest checkpoint backups
    manifests = _collect_history_baselines(root, base_receipts)
    earliest = {}
    latest_meta = {}
    for mf in manifests:
        cid = mf["checkpoint_id"]
        ts = float(mf.get("created_at") or 0.0)
        for entry in (mf.get("files") or []):
            rel = str(entry.get("path") or "").replace("\\", "/").removeprefix("./")
            if not rel:
                continue
            key = rel.casefold()
            if key not in earliest:
                earliest[key] = (rel, entry, cid)
            latest_meta[key] = (cid, ts)

    files_out = []
    for key, (rel, base_entry, first_cid) in earliest.items():
        if path_filter and key != path_filter.casefold():
            continue
        try:
            target = project_path(root, rel, allow_git_read=True)
        except ValueError:
            continue
        cur_sha = file_hash(target)
        before_sha = base_entry.get("sha256_before")
        existed = bool(base_entry.get("existed"))
        if cur_sha == before_sha:
            continue
        if not include_diff:
            lat_cid, lat_ts = latest_meta[key]
            files_out.append({"path": rel, "status": "deleted" if cur_sha is None else "modified" if existed else "added",
                              "untracked": not existed, "checkpoint_id": lat_cid, "updated_at": lat_ts})
            continue
        before_bytes = None
        if existed:
            bp_raw = base_entry.get("backup_path")
            if bp_raw and Path(bp_raw).is_file():
                try:
                    before_bytes = Path(bp_raw).read_bytes()
                except OSError:
                    before_bytes = None
        after_bytes = None
        if target.is_file():
            try:
                after_bytes = target.read_bytes()
            except OSError:
                after_bytes = None
        if not existed and after_bytes is not None:
            status = "added"
        elif existed and after_bytes is None:
            status = "deleted"
        else:
            status = "modified"
        info = _build_unified_diff(rel, before_bytes, after_bytes)
        lat_cid, lat_ts = latest_meta.get(key, (first_cid, 0.0))
        files_out.append({
            "path": rel,
            "status": status,
            "untracked": not existed,
            "added": info["added"],
            "removed": info["removed"],
            "binary": info["binary"],
            "truncated": info["truncated"],
            "diff": info["diff"],
            "current_sha256": cur_sha or "",
            "checkpoint_id": lat_cid,
            "updated_at": lat_ts,
        })
    files_out.sort(key=lambda x: float(x.get("updated_at") or 0.0), reverse=True)
    return {
        "ok": True,
        "source": "history",
        "root": str(root),
        "files": files_out[:max_files],
        "total": len(files_out),
    }


def revert_file(root, args, *, receipts=None):
    """Safely revert a single file back to HEAD (Git) or its earliest backup snapshot (non-Git / unbound)."""
    _check_patch_write_access()
    raw_dir = args.get("directory") or args.get("project_root")
    if root is None and raw_dir:
        root = project_path(None, raw_dir)
    elif root is not None:
        root = Path(root).resolve()
    raw_path = str(args.get("path") or "").strip()
    if not raw_path:
        raise ValueError("请指定要还原的文件路径")
    target = project_path(root, raw_path)
    rel = display_path(root, target).replace("\\", "/").removeprefix("./") if root is not None else str(target)

    if root is not None:
        probe = _run_git_raw(root, ["rev-parse", "--show-toplevel"], timeout=10)
        if probe.get("ok") and probe.get("stdout", "").strip():
            git_top = Path(probe["stdout"].strip()).resolve()
            try:
                git_rel = target.resolve().relative_to(git_top).as_posix()
            except ValueError:
                git_rel = rel
            in_head = _run_git_raw(git_top, ["cat-file", "-e", f"HEAD:{git_rel}"], timeout=10)
            if in_head.get("ok"):
                _run_git_raw(git_top, ["reset", "-q", "HEAD", "--", git_rel], timeout=15)
                chk = _run_git_raw(git_top, ["checkout", "HEAD", "--", git_rel], timeout=15)
                if not chk.get("ok"):
                    raise ValueError(chk.get("error") or f"还原文件失败：{rel}")
                pruned = _prune_file_from_checkpoints(root, target, receipts)
                return {"ok": True, "path": rel, "action": "restored", "source": "git", "pruned_checkpoint_ids": pruned}
            # Not in HEAD: check if untracked or newly staged file
            st = _run_git_raw(git_top, ["status", "--porcelain=v1", "--", git_rel], timeout=10)
            st_lines = [l for l in (st.get("stdout") or "").splitlines() if l.strip()]
            if st_lines and (st_lines[0].startswith("??") or st_lines[0].startswith("A ")):
                if st_lines[0].startswith("A "):
                    _run_git_raw(git_top, ["rm", "-f", "--cached", "--", git_rel], timeout=10)
                if target.is_file():
                    _retry_win_lock(target.unlink)
                pruned = _prune_file_from_checkpoints(root, target, receipts)
                return {"ok": True, "path": rel, "action": "deleted", "source": "git", "pruned_checkpoint_ids": pruned}

    # Non-Git / unbound fallback: restore from earliest project backup or .prewrite-checkpoints manifest
    found = None
    if root is not None:
        base_receipts = Path(receipts) if receipts is not None else default_edit_receipts(root)
        manifests = _collect_history_baselines(root, base_receipts)
        for mf in manifests:
            for entry in (mf.get("files") or []):
                erel = str(entry.get("path") or "").replace("\\", "/").removeprefix("./")
                if erel.casefold() == rel.casefold():
                    found = entry
                    break
            if found is not None:
                break
    if found is None:
        norm_target = os.path.normcase(str(target.resolve()))
        for pw in _collect_prewrite_manifests():
            try:
                if os.path.normcase(str(Path(pw["path"]).resolve())) == norm_target:
                    found = {
                        "existed": bool(pw.get("existed", bool(pw.get("backup")))),
                        "backup_path": pw.get("backup"),
                    }
                    break
            except OSError:
                continue
    if found is None:
        raise ValueError(f"找不到 {target.name} 的历史备份，无法自动还原")
    with canonical_path_locks([target], wait_seconds=12.0, busy_message="目标文件正在写入，请稍后重试"):
        if not found.get("existed"):
            if target.is_file():
                _retry_win_lock(target.unlink)
            pruned = _prune_file_from_checkpoints(root, target, receipts)
            return {"ok": True, "path": rel, "action": "deleted", "source": "history", "pruned_checkpoint_ids": pruned}
        bp = Path(found.get("backup_path") or "")
        if not bp.is_file():
            raise ValueError(f"历史备份文件已缺失：{rel}")
        data = bp.read_bytes()
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.with_name(".gemini-revert-" + uuid.uuid4().hex)
        bak = temp.with_suffix(".bak")
        try:
            with temp.open("xb") as fh:
                fh.write(data)
                fh.flush()
                os.fsync(fh.fileno())
            if target.exists():
                replace_with_backup(target, temp, bak)
            else:
                _retry_win_lock(os.rename, temp, target)
        finally:
            _retry_win_lock(temp.unlink, missing_ok=True)
            _retry_win_lock(bak.unlink, missing_ok=True)
        pruned = _prune_file_from_checkpoints(root, target, receipts)
        return {"ok": True, "path": rel, "action": "restored", "source": "history", "pruned_checkpoint_ids": pruned}


def _parse_unified_hunks(diff_text):
    hunks = []
    cur = None
    for line in (diff_text or "").splitlines():
        if line.startswith("@@"):
            m = re.match(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$", line)
            cur = {
                "header": line,
                "old_start": int(m.group(1)) if m else 1,
                "old_count": int(m.group(2) or "1") if m else 0,
                "new_start": int(m.group(3)) if m else 1,
                "new_count": int(m.group(4) or "1") if m else 0,
                "lines": [],
            }
            hunks.append(cur)
            continue
        if cur is not None and not line.startswith("\\ No newline"):
            if line.startswith(("+", "-", " ")):
                cur["lines"].append(line)
            elif line == "":
                cur["lines"].append(" ")
    for h in hunks:
        h["hunk_hash"] = hashlib.sha256("\n".join(h["lines"]).encode("utf-8")).hexdigest()[:16]
    return hunks


def revert_hunk(root, args, *, receipts=None):
    """Revert a single unified-diff hunk (0-based hunk_index) bound to optional file base_sha256 and hunk_hash."""
    _check_patch_write_access()
    raw_dir = args.get("directory") or args.get("project_root")
    if root is None and raw_dir:
        root = project_path(None, raw_dir)
    elif root is not None:
        root = Path(root).resolve()
    raw_path = str(args.get("path") or "").strip()
    if not raw_path:
        raise ValueError("请指定要撤回代码块的文件路径")
    hunk_index = args.get("hunk_index")
    if type(hunk_index) is not int or hunk_index < 0:
        raise ValueError("请提供合法的 hunk_index（从 0 开始的整数）")
    expected_base_sha = str(args.get("base_sha256") or "").strip().lower()
    expected_hunk_hash = str(args.get("hunk_hash") or "").strip().lower()
    target = project_path(root, raw_path)
    if not target.is_file():
        raise ValueError(f"文件不存在：{raw_path}")
    rel = display_path(root, target).replace("\\", "/").removeprefix("./") if root is not None else str(target)

    with canonical_path_locks([target], wait_seconds=12.0, busy_message="目标文件正在写入，请稍后重试"):
        raw_bytes, text_val, encoding, bom = source(target)
        live_sha = sha(raw_bytes).lower()
        if expected_base_sha and live_sha != expected_base_sha:
            raise ValueError("文件内容在打开对比视图后已被继续编辑（版本摘要不匹配），请先刷新对比视图后再撤回")

        diff_res = edit_diff(root, {"path": rel, "limit": 10}, receipts=receipts)
        files_list = diff_res.get("files") or []
        norm_rel = rel.replace("\\", "/").removeprefix("./").casefold()
        matched = next(
            (
                f for f in files_list
                if str(f.get("path") or "").replace("\\", "/").removeprefix("./").casefold() == norm_rel
            ),
            None,
        )
        if matched is None and root is None:
            target_norm = os.path.normcase(str(target.resolve()))
            matched = next(
                (
                    f for f in files_list
                    if f.get("path") and os.path.normcase(str(Path(f["path"]).resolve())) == target_norm
                ),
                None,
            )
        if not matched or not matched.get("diff"):
            raise ValueError(f"未找到 {rel} 的当前改动记录")

        hunks = _parse_unified_hunks(matched["diff"])
        if hunk_index >= len(hunks):
            raise ValueError(f"代码块索引超出范围（当前共 {len(hunks)} 处修改块）")

        chosen = hunks[hunk_index]
        if matched.get("truncated") and hunk_index == len(hunks) - 1:
            raise ValueError("该代码块的对比内容已截断，无法完整撤回")
        if expected_hunk_hash and chosen.get("hunk_hash", "").lower() != expected_hunk_hash:
            raise ValueError("目标代码块摘要与当前文件状态不一致（上方可能已被修改或撤回），请刷新对比视图后再试")

        expected_new = [l[1:] for l in chosen["lines"] if l.startswith((" ", "+"))]
        restored_old = [l[1:] for l in chosen["lines"] if l.startswith((" ", "-"))]

        nl = "\r\n" if "\r\n" in text_val else "\n"
        had_trailing_nl = text_val.endswith(("\n", "\r"))
        cur_lines = text_val.splitlines()

        hint_idx = max(0, chosen["new_start"] - 1)
        pos = None
        if not expected_new:
            pos = min(hint_idx, len(cur_lines))
        else:
            n_exp = len(expected_new)
            candidates = [hint_idx] + [hint_idx + d for off in range(1, 20) for d in (-off, off)]
            for cand in candidates:
                if 0 <= cand and cand + n_exp <= len(cur_lines) and cur_lines[cand:cand + n_exp] == expected_new:
                    pos = cand
                    break
        if pos is None:
            raise ValueError("该代码块上下文已发生变化，请先刷新对比视图后再试")

        next_lines = cur_lines[:pos] + restored_old + cur_lines[pos + len(expected_new):]
        use_trailing_nl = had_trailing_nl or (not text_val and bool(next_lines))
        next_text = nl.join(next_lines) + (nl if (use_trailing_nl and next_lines) else "")
        next_bytes = bom + encode_edit_text(next_text, encoding, target.name)
        after_sha = sha(next_bytes)

        from file_ops import _attach_prewrite_after_snapshot, _save_prewrite_bak_checkpoint
        ckpt_id = None
        if receipts is None or Path(receipts) == default_edit_receipts(root):
            ckpt_id, _ = _save_prewrite_bak_checkpoint(target, args, reason="revert_hunk", record_create=True)

        temp = target.with_name(".gemini-hunk-" + uuid.uuid4().hex)
        bak = temp.with_suffix(".bak")
        try:
            with temp.open("xb") as fh:
                fh.write(next_bytes)
                fh.flush()
                os.fsync(fh.fileno())
            replace_with_backup(target, temp, bak)
        finally:
            _retry_win_lock(temp.unlink, missing_ok=True)
            _retry_win_lock(bak.unlink, missing_ok=True)
        if ckpt_id:
            _attach_prewrite_after_snapshot(ckpt_id, target, next_bytes, after_sha)
        return {
            "ok": True,
            "path": rel,
            "hunk_index": hunk_index,
            "hunk_hash": chosen.get("hunk_hash", ""),
            "current_sha256": after_sha,
            "remaining_hunks": max(0, len(hunks) - 1),
            "action": "hunk_reverted",
            **({"checkpoint_id": ckpt_id} if ckpt_id else {}),
        }


def patch(root, args, receipts, locked, atomic_json, read_json, digest):
    files = args.get("files")
    if not isinstance(files, list) or not 1 <= len(files) <= 48:
        raise ValueError("files 需要 1–48 个项目文件")
    preview = args.get("preview") is True
    if not preview:
        _check_patch_write_access()
    paths = [project_path(root, item["path"]) for item in files]
    if len(set(paths)) != len(paths):
        raise ValueError("同一文件的修改请放在同一个 edits 数组中")
    lock_targets = list(paths)
    for item in files:
        if "rename_to" in item and isinstance(item["rename_to"], str):
            lock_targets.append(project_path(root, item["rename_to"]))
    try:
        receipt = receipts / (digest(files) + ".json")
    except UnicodeEncodeError:
        raise ValueError("代码修改请求含无法用 UTF-8 编码的字符，请检查替换文本") from None
    session_meta = extract_checkpoint_session_meta(args)
    lock = (
        nullcontext()
        if preview
        else canonical_path_locks(lock_targets, lock_fn=locked, wait_seconds=12.0, busy_message="同一文件正在写入，请稍后用原参数重试 code_patch")
    )
    with lock:
        if not preview:
            _check_patch_write_access()
        recover_overlapping_pending(root, receipts, lock_targets, read_json, atomic_json, preview=preview)
        if not preview and receipt.is_file():
            prior = read_json(receipt)
            if all(
                file_hash(project_path(root, row["path"])) == row["sha256"]
                and ("name_after" not in row or project_path(root, row["path"]).resolve().name == row["name_after"])
                for row in prior["files"]
            ):
                return {**prior, "phase": "already_applied"}
        plan = []
        case_names = {}
        before_versions = {}
        edit_through_specs = []
        from file_ops import _build_edit_through_entry, build_post_write_etag, compute_line_shifts
        for path, item in zip(paths, files):
            rel_disp = display_path(root, path)
            if "create_text" in item:
                if path.exists() or set(item) != {"path","create_text"}:
                    raise ValueError(f"新建文件须尚不存在并单独传 create_text：{path.name}")
                before, after = None, encode_edit_text(item["create_text"], "utf-8", path.name)
                edit_through_specs.append({
                    "target": path,
                    "rel_path": rel_disp,
                    "sha256": sha(after),
                    "full_overwrite": True,
                    "line_shifts": [],
                })
            else:
                before_versions[path] = file_version(path)
                raw, value, encoding, bom = source(path)
                before = sha(raw)
                if item.get("base_sha256") is not None and item.get("base_sha256") != before:
                    raise ValueError(f"文件版本已变化，请回读原文：{path.name}")
                if sum(k in item for k in ("edits", "overwrite_text", "delete", "rename_to")) != 1:
                    raise ValueError("每个文件需要一种操作")
                if item.get("delete") is True or "rename_to" in item:
                    after = None
                    if "rename_to" in item:
                        dest = project_path(root, item["rename_to"])
                        wanted_name = Path(item["rename_to"]).name
                        same_ci = (os.path.normcase(str(dest)) == os.path.normcase(str(path))
                                   and os.path.normcase(str(dest.parent)) == os.path.normcase(str(path.parent)))
                        if same_ci and wanted_name != path.resolve(strict=True).name:
                            # Case-only rename on case-insensitive NTFS: handled via two-step temp rename.
                            after = raw
                            case_names[path] = wanted_name
                            renamed_target = path.with_name(wanted_name)
                            edit_through_specs.append({
                                "target": renamed_target,
                                "rel_path": display_path(root, renamed_target),
                                "sha256": before,
                                "full_overwrite": True,
                                "line_shifts": [],
                            })
                        elif dest.exists() or dest in paths or any(p==dest for p,_,_ in plan):
                            raise ValueError("移动目标已存在或与本批其他操作冲突")
                        else:
                            plan.append((dest, None, raw))
                            edit_through_specs.append({
                                "target": dest,
                                "rel_path": display_path(root, dest),
                                "sha256": before,
                                "full_overwrite": True,
                                "line_shifts": [],
                            })
                            edit_through_specs.append({
                                "target": path,
                                "rel_path": rel_disp,
                                "sha256": None,
                                "full_overwrite": True,
                                "deleted": True,
                                "line_shifts": [],
                            })
                    else:
                        edit_through_specs.append({
                            "target": path,
                            "rel_path": rel_disp,
                            "sha256": None,
                            "full_overwrite": True,
                            "deleted": True,
                            "line_shifts": [],
                        })
                elif "delete" in item:
                    raise ValueError("删除必须传 delete:true")
                elif "overwrite_text" in item:
                    after = bom + encode_edit_text(item["overwrite_text"], encoding, path.name)
                    edit_through_specs.append({
                        "target": path,
                        "rel_path": rel_disp,
                        "sha256": sha(after),
                        "full_overwrite": True,
                        "line_shifts": [],
                    })
                else:
                    new_text = edited(value, item.get("edits"))
                    after = bom + encode_edit_text(new_text, encoding, path.name)
                    full_ow, shifts = compute_line_shifts(value, new_text)
                    edit_through_specs.append({
                        "target": path,
                        "rel_path": rel_disp,
                        "sha256": sha(after),
                        "full_overwrite": full_ow,
                        "line_shifts": shifts,
                    })
            if after is not None and len(after) > 8 * 1024 * 1024:
                raise ValueError("修改后超过单文件上限 8 MiB")
            plan.append((path, before, after))
        res = commit_plan_locked(
            root, plan, receipt.stem, receipts, atomic_json,
            preview=preview, case_names=case_names, session_meta=session_meta,
            before_versions=before_versions, after_hashes={s["target"]: s["sha256"] for s in edit_through_specs},
        )
        if not preview and res.get("phase") == "applied" and edit_through_specs:
            edit_through = []
            for spec in edit_through_specs:
                post_etag = None if spec.get("deleted") else build_post_write_etag(spec["target"], spec.get("sha256"))
                edit_through.append(_build_edit_through_entry(
                    spec["target"],
                    post_etag,
                    full_overwrite=spec["full_overwrite"],
                    line_shifts=spec["line_shifts"],
                    rel_path=spec.get("rel_path"),
                    deleted=bool(spec.get("deleted")),
                ))
            res = {**res, "_edit_through": edit_through}
        return res
