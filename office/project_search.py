"""Bounded, read-only literal search within a selected project directory."""
import base64
import json
import os
import shutil
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from contextvars import copy_context
from heapq import nsmallest
from itertools import islice
from fnmatch import fnmatchcase
import re
import stat
from collections import deque
from pathlib import Path
from time import monotonic

from ignore_rules import (DEFAULT_OMIT_DIRS, GitIgnoreMatcher, extend_rules, is_default_omit_dir,
                          is_ignored, load_gitignore_rules, rg_default_ignore_globs)
from project_space import display_path, is_blocked_reparse, is_protected_path, ordinary_path, working_path


TEXT_SUFFIXES = set(".txt .md .rst .log .csv .tsv .json .jsonl .xml .yaml .yml .toml .ini .cfg .py .js .mjs .jsx .ts .tsx .mts .cts .css .html .sql .ps1 .sh .cs .java .go .rs .cpp .c .h .vue .svelte .rb .php .kt .swift".split())
OMIT_DIRS = set(DEFAULT_OMIT_DIRS)


def decode_text(data):
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16")
    if b"\x00" in data:
        raise ValueError("二进制文件")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("gb18030")


def search_project(root, args, limit):
    term = args["search"]
    if not isinstance(term, str) or not 1 <= len(term.strip()) <= 256:
        raise ValueError("search 需要 1–256 个字符的文件名或原文关键词")
    mode = args.get("search_in", "both")
    if mode not in ("both", "names", "text"):
        raise ValueError("search_in 请选择 both、names 或 text")
    directory = ordinary_path(working_path(root, args.get("directory", ".")), recursive=True)
    if not directory.is_dir():
        raise ValueError("找不到要搜索的项目子文件夹")
    executable = find_rg()
    if executable:
        return rg_search(executable, root, directory, args, limit)
    if any(args.get(k) for k in ("regex", "glob", "context_lines", "context", "multiline", "hidden", "case_sensitive", "files_with_matches")):
        return python_advanced_search(root, directory, args, limit)
    pattern = re.compile(re.escape(term.strip()), re.IGNORECASE)
    root_rules = load_gitignore_rules(directory, base_rel="")
    hits, pending = [], deque([(directory, "", root_rules)])
    report = {"directory": display_path(root, directory), "matches": hits, "visited_entries": 0,
              "text_files_read": 0, "skipped_files": 0, "partial": False,
              "scope": "递归文件名与常见文本正文，跳过链接、版本库和依赖目录。Office/PDF 按文件名找，再用 inspect 等工具读取。"}
    deadline, remaining = monotonic() + 3, 24 * 1024 * 1024

    def add(hit):
        if len(hits) < limit:
            hits.append(hit)
            return True
        report.update(partial=True, reason="命中超过 limit，可增大 limit、指定子目录或缩小关键词")
        return False

    while pending:
        folder, rel_prefix, folder_rules = pending.popleft()
        try:
            with os.scandir(working_path(root, str(folder))) as entries:
                for entry in entries:
                    if report["visited_entries"] >= 5000 or monotonic() > deadline:
                        report.update(partial=True, reason="本次扫描已达上限，请指定更小的 directory")
                        return report
                    report["visited_entries"] += 1
                    try:
                        meta = entry.stat(follow_symlinks=False)
                        if is_blocked_reparse(meta):
                            continue
                        path = Path(entry.path)
                        if is_protected_path(path):
                            continue
                        is_dir = stat.S_ISDIR(meta.st_mode)
                        if is_dir and is_default_omit_dir(entry.name, omit_dirs=OMIT_DIRS):
                            continue
                        if not is_dir and not stat.S_ISREG(meta.st_mode):
                            continue
                        rel_local = (rel_prefix + "/" + entry.name) if rel_prefix else entry.name
                        if folder_rules and is_ignored(rel_local, entry.name, is_dir, folder_rules):
                            continue
                        relative = display_path(root, path)
                        if mode != "text" and pattern.search(entry.name):
                            if not add({"path": relative, "kind": "directory" if is_dir else "name"}):
                                return report
                        if is_dir:
                            child_rules = extend_rules(folder_rules, path, rel_local)
                            pending.append((path, rel_local, child_rules))
                            continue
                        if mode == "names" or path.suffix.lower() not in TEXT_SUFFIXES:
                            continue
                        if meta.st_size > min(8 * 1024 * 1024, remaining):
                            report["skipped_files"] += 1
                            continue
                        with working_path(root, str(path)).open("rb") as stream:
                            data = stream.read(min(8 * 1024 * 1024, remaining) + 1)
                        if len(data) > meta.st_size:
                            report["skipped_files"] += 1
                            continue
                        remaining -= len(data)
                        content = decode_text(data)
                        report["text_files_read"] += 1
                        for line_no, line in enumerate(content.splitlines(), 1):
                            hit = pattern.search(line)
                            if hit and not add({"path": relative, "line": line_no,
                                                "excerpt": line[max(0, hit.start()-70):hit.end()+110].strip()}):
                                return report
                    except (OSError, ValueError, RuntimeError):
                        report["skipped_files"] += 1
        except (OSError, ValueError, RuntimeError):
            report["skipped_files"] += 1
    if report["skipped_files"]:
        report.update(partial=True, reason="部分文件过大、无法读取或暂不可用，可指定子目录或直接读取目标文件")
    return report


def find_rg():
    bundled = Path(__file__).parent / "vendor" / "rg.exe"
    if bundled.is_file():
        return str(bundled)
    installed = Path(os.environ.get("LOCALAPPDATA", "")) / "GeminiOffice" / "office" / "vendor" / "rg.exe"
    return str(installed) if installed.is_absolute() and installed.is_file() else shutil.which("rg")


def project_glob(pattern):
    if pattern is None or pattern == "":
        return None
    if not isinstance(pattern, str) or len(pattern) > 256:
        raise ValueError("glob 需要 1–256 个字符")
    exclude = pattern.startswith("!")
    if exclude:
        pattern = pattern[1:]
    pattern = pattern.replace("\\", "/").casefold()
    anchored = pattern.startswith(("/", "./"))
    pattern = pattern.removeprefix("./")
    if not pattern.strip("/"):
        raise ValueError("glob 缺少文件匹配模式")
    alternatives = [pattern.lstrip("/")]
    choices = []
    # Expand brace alternatives once per search, with a bound on generated patterns.
    while alternatives:
        option = alternatives.pop()
        group = re.search(r"\{([^{}]*,[^{}]*)\}", option)
        if group:
            alternatives.extend(option[:group.start()] + part + option[group.end():] for part in group[1].split(","))
            if len(alternatives) + len(choices) > 128:
                raise ValueError("glob 的组合过多，请缩小筛选条件")
        else:
            choices.append(option.split("/"))

    def matches(path):
        parts = tuple(p.casefold() for p in path.parts)
        if not parts:
            return False
        for choice in choices:
            if not anchored and len(choice) == 1:
                found = fnmatchcase(parts[-1], choice[0])
            else:
                positions = {0}
                for segment in choice:
                    if segment == "**":
                        positions = set(range(min(positions), len(parts) + 1))
                    else:
                        positions = {i+1 for i in positions if i < len(parts) and fnmatchcase(parts[i], segment)}
                    if not positions:
                        break
                found = len(parts) in positions
            if found:
                return not exclude
        return exclude
    return matches


def normalize_rg_rel(raw_rel):
    """Normalize a relative path from ripgrep without stripping leading dots from dotfiles like .env."""
    cleaned = str(raw_rel or "").replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned.lstrip("/")


def rg_base(executable):
    command = [executable, "--no-config", "--no-require-git"]
    command.extend(rg_default_ignore_globs(omit_dirs=OMIT_DIRS))
    return command


def rg_base_with_glob(executable, raw_glob=None, *, hidden=False):
    """Build native rg command prefix passing --glob directly to rg while keeping default omit dirs excluded.

    Returns (command, matches_glob_fn, is_positive_glob).
    """
    matches_glob = project_glob(raw_glob)
    head = [executable, "--no-config", "--no-require-git", "--threads", str(min(8, os.cpu_count() or 1))]
    omits = rg_default_ignore_globs(omit_dirs=OMIT_DIRS)
    is_positive_glob = False
    if raw_glob is not None and raw_glob != "":
        norm = raw_glob.replace("\\", "/")
        exclude = norm.startswith("!")
        body = norm[1:] if exclude else norm
        if body.startswith("./"):
            body = "/" + body[2:]
        rg_pat = ("!" + body) if exclude else body
        if exclude:
            command = head + omits + ["--glob-case-insensitive", "--glob", rg_pat]
        else:
            # Place positive --glob BEFORE default omit globs so node_modules/.venv/.git remain excluded natively.
            command = head + ["--glob-case-insensitive", "--glob", rg_pat] + omits
            is_positive_glob = True
    else:
        command = head + omits
    if hidden:
        command.append("--hidden")
    return command, matches_glob, is_positive_glob


class SearchTimeout(ValueError):
    pass


@contextmanager
def rg_output(command, directory, *, deadline=None):
    if deadline is not None and deadline <= monotonic():
        raise SearchTimeout("搜索超时，请缩小目录或 glob")
    with subprocess.Popen(command, cwd=directory, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW) as process:
        timed_out=threading.Event()
        def expire():
            timed_out.set()
            process.kill()
        budget = 10 if deadline is None else max(0, min(10, deadline - monotonic()))
        timer=threading.Timer(budget, expire)
        timer.start()
        try:
            exhausted=False
            def lines():
                nonlocal exhausted
                try:
                    yield from process.stdout
                    exhausted=True
                finally:
                    if not exhausted:
                        timer.cancel()
                        if process.poll() is None:
                            process.kill()
            yield lines()
            if exhausted:
                process.wait()
            if timed_out.is_set():
                raise SearchTimeout("搜索超时，请缩小目录或 glob")
            if exhausted and process.returncode not in (0,1):
                raise ValueError("rg 搜索失败，请核对表达式与目录")
        finally:
            timer.cancel()
            if process.poll() is None:
                process.kill()


def _gitignore_rules(directory, base_rel=""):
    return load_gitignore_rules(directory, base_rel=base_rel)


def _ignored(relative_posix, name, rules, *, is_dir=False):
    return is_ignored(relative_posix, name, is_dir, rules)


_PY_MAX_FILES = 5000


def python_advanced_search(root, directory, args, limit):
    term = args["search"].strip()
    mode = args.get("search_in", "both")
    radius = args.get("context", args.get("context_lines", 0))
    if type(radius) is not int or not 0 <= radius <= 8:
        raise ValueError("context / context_lines 范围为 0–8")
    multiline = args.get("multiline", False)
    hidden = args.get("hidden", False)
    case_sensitive = args.get("case_sensitive", False)
    files_with_matches = args.get("files_with_matches", False)
    if not all(type(flag) is bool for flag in (multiline, hidden, case_sensitive, files_with_matches)):
        raise ValueError("multiline、hidden、case_sensitive 和 files_with_matches 需要布尔值")
    matches_glob = project_glob(args.get("glob"))
    re_flags = 0 if case_sensitive else re.IGNORECASE
    if multiline:
        re_flags |= re.MULTILINE | re.DOTALL
    try:
        pattern = re.compile(term if args.get("regex") else re.escape(term), re_flags)
    except re.error as exc:
        raise ValueError("正则表达式无效：" + str(exc)) from exc
    root_rules = load_gitignore_rules(directory, base_rel="")
    hits, files = [], []
    deadline = monotonic() + 6
    answer = {"directory": display_path(root, directory), "engine": "python", "matches": hits, "partial": False}
    limit_reached = False

    def walk(folder, rel_prefix, folder_rules):
        nonlocal limit_reached
        if monotonic() > deadline or len(files) >= _PY_MAX_FILES:
            answer["partial"] = True
            return
        try:
            with os.scandir(working_path(root, str(folder))) as it:
                entries = sorted(it, key=lambda e: e.name.casefold())
        except (OSError, ValueError):
            return
        for entry in entries:
            if monotonic() > deadline or len(files) >= _PY_MAX_FILES or limit_reached:
                answer["partial"] = True
                return
            try:
                meta = entry.stat(follow_symlinks=False)
                if is_blocked_reparse(meta):
                    continue
                path = Path(entry.path)
                if is_protected_path(path):
                    continue
                is_dir = stat.S_ISDIR(meta.st_mode)
                rel = (rel_prefix + "/" + entry.name) if rel_prefix else entry.name
                if is_dir and is_default_omit_dir(entry.name, omit_dirs=OMIT_DIRS):
                    continue
                if not hidden and entry.name.startswith("."):
                    continue
                if folder_rules and is_ignored(rel, entry.name, is_dir, folder_rules):
                    continue
                if is_dir:
                    if not files_with_matches and mode in ("names", "both") and (not matches_glob or matches_glob(Path(rel))) and pattern.search(entry.name):
                        if len(hits) == limit:
                            answer["partial"] = True
                            limit_reached = True
                            return
                        hits.append({"path": display_path(root, path), "kind": "directory"})
                    child_rules = extend_rules(folder_rules, path, rel)
                    walk(path, rel, child_rules)
                elif stat.S_ISREG(meta.st_mode):
                    if matches_glob and not matches_glob(Path(rel)):
                        continue
                    if not files_with_matches and mode in ("names", "both") and pattern.search(entry.name):
                        if len(hits) == limit:
                            answer["partial"] = True
                            limit_reached = True
                            return
                        hits.append({"path": display_path(root, path), "kind": "name"})
                    if mode != "names" and meta.st_size <= 8 * 1024 * 1024:
                        files.append((path, rel))
            except (OSError, ValueError):
                continue

    walk(directory, "", root_rules)
    if mode == "names" or limit_reached or monotonic() > deadline:
        return answer
    for path, _ in files:
        if monotonic() > deadline:
            answer["partial"] = True
            break
        try:
            raw = working_path(root, str(path)).read_bytes()
            text = decode_text(raw).replace("\r\n", "\n").replace("\r", "\n")
        except (OSError, ValueError, UnicodeDecodeError):
            continue
        lines = text.splitlines()
        reported = display_path(root, path)
        if multiline:
            for m in pattern.finditer(text):
                if len(hits) == limit:
                    answer["partial"] = True
                    if files_with_matches:
                        answer["files"] = [h["path"] for h in hits]
                    return answer
                if files_with_matches:
                    hits.append({"path": reported, "kind": "file"})
                    break
                line_no = text.count("\n", 0, m.start()) + 1
                hit = {"path": reported, "line": line_no, "excerpt": m.group(0).strip()[:800]}
                if radius and lines:
                    lo = max(1, line_no - radius)
                    hi = min(len(lines), line_no + radius)
                    hit["context"] = [{"line": n, "text": lines[n - 1][:600]} for n in range(lo, hi + 1)]
                hits.append(hit)
            continue
        for idx, line in enumerate(lines, 1):
            if not pattern.search(line):
                continue
            if len(hits) == limit:
                answer["partial"] = True
                if files_with_matches:
                    answer["files"] = [h["path"] for h in hits]
                return answer
            if files_with_matches:
                hits.append({"path": reported, "kind": "file"})
                break
            hit = {"path": reported, "line": idx, "excerpt": line.strip()[:800]}
            if radius:
                lo = max(1, idx - radius)
                hi = min(len(lines), idx + radius)
                hit["context"] = [{"line": n, "text": lines[n - 1][:600]} for n in range(lo, hi + 1)]
            hits.append(hit)
    if files_with_matches:
        answer["files"] = [h["path"] for h in hits]
    return answer


def project_tree(root, directory, args):
    ordinary_path(directory, recursive=True)
    depth = args.get("depth", 3)
    limit = args.get("limit", 200)
    offset = args.get("offset", 0)
    if type(depth) is not int or not 1 <= depth <= 8 or type(limit) is not int or not 1 <= limit <= 500:
        raise ValueError("depth 范围为 1–8，limit 范围为 1–500")
    if type(offset) is not int or not 0 <= offset <= 10_000_000:
        raise ValueError("offset 范围为 0–10000000")
    need = offset + limit + 1
    exe = find_rg()
    if not exe:
        entries = {}
        root_rules = load_gitignore_rules(directory, base_rel="")
        def walk_tree(folder, rel_prefix, level, folder_rules):
            if len(entries) >= need:
                return
            try:
                with os.scandir(working_path(root, str(folder))) as it:
                    children = sorted(it, key=lambda e: e.name.casefold())
            except (OSError, ValueError):
                return
            for entry in children:
                if len(entries) >= need:
                    return
                try:
                    meta = entry.stat(follow_symlinks=False)
                    if is_blocked_reparse(meta):
                        continue
                    is_dir = stat.S_ISDIR(meta.st_mode)
                    rel = (rel_prefix + "/" + entry.name) if rel_prefix else entry.name
                    if is_dir and is_default_omit_dir(entry.name, omit_dirs=OMIT_DIRS):
                        continue
                    if folder_rules and is_ignored(rel, entry.name, is_dir, folder_rules):
                        continue
                    if is_dir:
                        entries[rel] = "directory"
                        if level < depth:
                            child_rules = extend_rules(folder_rules, Path(entry.path), rel)
                            walk_tree(Path(entry.path), rel, level + 1, child_rules)
                    elif stat.S_ISREG(meta.st_mode):
                        entries[rel] = "file"
                except (OSError, ValueError):
                    continue
        walk_tree(directory, "", 1, root_rules)
        items = list(entries.items())
        page_items = items[offset : offset + limit]
        has_more = len(items) > offset + limit
        return {
            "directory": display_path(root, directory),
            "offset": offset,
            "partial": has_more,
            "entries": [{"path": k, "kind": v} for k, v in page_items],
            **({"next_offset": offset + limit} if has_more else {}),
        }
    entries = {}
    # Numeric continuations use the original flat byte-path order. rg sorts by
    # component, which puts A/x ahead of A-1 on Windows and moves page boundaries.
    preview = offset == 0 and args.get("strict_order") is False
    with rg_output(rg_base(exe) + ["--files", "--max-depth", str(depth), "."], directory) as stream:
        candidates = islice(stream, limit * 4) if preview else stream
        for raw in nsmallest(need, candidates):
            path = Path(raw.decode("utf-8").strip())
            for part in reversed(path.parents):
                if part != Path("."):
                    entries.setdefault(part.as_posix(), "directory")
            entries[path.as_posix()] = "file"
            if len(entries) >= need:
                break
    items = list(entries.items())
    page_items = items[offset : offset + limit]
    has_more = len(items) > offset + limit
    return {
        "directory": display_path(root, directory),
        "offset": offset,
        "partial": has_more,
        "entries": [{"path": k, "kind": v} for k, v in page_items],
        **({"next_offset": offset + limit} if has_more and not preview else {}),
    }


def _rg_multiline_pattern(term, is_regex):
    """Ensure rg --multiline patterns match both LF and Windows CRLF line endings."""
    if not is_regex:
        if "\n" in term or "\r" in term:
            escaped = re.escape(term.replace("\r\n", "\n").replace("\r", "\n"))
            return escaped.replace("\\\n", r"\r?\n"), True
        return term, False
    out = []
    i = 0
    in_class = False
    n = len(term)
    while i < n:
        ch = term[i]
        if ch == "\\" and i + 1 < n:
            nxt = term[i + 1]
            if not in_class and nxt == "n":
                prev = "".join(out[-3:])
                if not prev.endswith(r"\r?") and not prev.endswith(r"\r"):
                    out.append(r"\r?\n")
                    i += 2
                    continue
            out.append(ch)
            out.append(nxt)
            i += 2
            continue
        if ch == "[" and not in_class:
            in_class = True
            out.append(ch)
            i += 1
            continue
        if ch == "]" and in_class:
            in_class = False
            out.append(ch)
            i += 1
            continue
        if ch == "\n" and not in_class:
            out.append(r"\r?\n")
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out), True


def _rg_hits(stream, authorize, *, radius, files_only, excerpt_limit=600):
    """rg groups JSON events by file even when it searches files in parallel."""
    current = reported = None
    before = deque(maxlen=radius)
    pending = []
    for raw in stream:
        packet = json.loads(raw)
        kind = packet.get("type")
        if kind not in ("match", "context"):
            continue
        record = packet["data"]
        rel = record["path"].get("text")
        if rel is None:
            continue
        if rel != current:
            current = rel
            reported = authorize(normalize_rg_rel(rel))
            before.clear()
            yield from pending
            pending.clear()
        if reported is None:
            continue
        if files_only:
            if kind == "match":
                yield {"relative_path": reported}
                reported = None
            continue
        num = record["line_number"]
        line = record["lines"]
        text = line["text"] if "text" in line else decode_text(base64.b64decode(line["bytes"]))
        text = text.rstrip("\r\n")
        ctx = {"line": num, "text": text[:600]}
        if radius:
            while pending and num > pending[0]["line"] + radius:
                yield pending.pop(0)
            for hit in pending:
                hit["context"].append(ctx)
        if kind == "match":
            hit = {"relative_path": reported, "line": num, "text": text[:excerpt_limit]}
            if radius:
                hit["context"] = [p for p in before if p["line"] >= num-radius] + [ctx]
                pending.append(hit)
            else:
                yield hit
        if radius:
            before.append(ctx)
    yield from pending


def ordered_rg_hits(stream, authorize, count, *, sample_limit=None, **options):
    hits = _rg_hits(stream, authorize, **options)
    if sample_limit is not None:
        hits = islice(hits, sample_limit)
    try:
        return nsmallest(count, hits, key=lambda hit: (hit["relative_path"], hit.get("line", 0)))
    finally:
        if sample_limit is not None and hasattr(stream, "close"):
            stream.close()


def rg_search(exe,root,directory,args,limit):
    term=args["search"].strip()
    mode=args.get("search_in","both")
    radius=args.get("context", args.get("context_lines", 0))
    if type(radius) is not int or not 0<=radius<=8:
        raise ValueError("context / context_lines 范围为 0–8")
    multiline=args.get("multiline", False)
    hidden=args.get("hidden", False)
    case_sensitive=args.get("case_sensitive", False)
    files_with_matches=args.get("files_with_matches", False)
    if not all(type(flag) is bool for flag in (multiline, hidden, case_sensitive, files_with_matches)):
        raise ValueError("multiline、hidden、case_sensitive 和 files_with_matches 需要布尔值")
    base, matches_glob, is_positive_glob = rg_base_with_glob(exe, args.get("glob"), hidden=hidden)
    gitignore_matcher = GitIgnoreMatcher(directory) if is_positive_glob else None
    offset = args.get("offset", 0)
    if type(offset) is not int or offset < 0:
        raise ValueError("offset 需要非负整数")
    need = offset + limit + 1
    strict = offset > 0 or args.get("strict_order", "offset" in args) is True
    sample_limit = None if strict else max(need, limit * 4)

    def name_hits(stream):
        pattern = re.compile(term if args.get("regex") else re.escape(term), 0 if case_sensitive else re.IGNORECASE)
        first = {}
        for line in stream:
            rel = normalize_rg_rel(line.decode("utf-8").rstrip("\r\n"))
            path = Path(rel)
            matches = [p for p in (*reversed(path.parents), path)
                       if p != Path(".") and pattern.search(p.name) and (not matches_glob or matches_glob(p))]
            if not matches or (gitignore_matcher and gitignore_matcher.is_ignored(rel, is_dir=False)):
                continue
            candidate_path = directory / path
            if not candidate_path.resolve().is_relative_to(directory) or is_protected_path(candidate_path):
                continue
            for index, candidate in enumerate(matches):
                key = (rel, index)
                if candidate not in first or key < first[candidate][0]:
                    first[candidate] = (key, "name" if candidate == path else "directory")
            if sample_limit is not None and len(first) >= sample_limit:
                break
        return [{"path": display_path(root, directory / p), "kind": first[p][1]}
                for p in nsmallest(need, first, key=lambda p: first[p][0])]

    command = base + ["--json", "--max-filesize", "8M", "--max-count", str(1 if files_with_matches else need)]
    command.append("--case-sensitive" if case_sensitive else "-i")
    rg_term = term
    use_regex = bool(args.get("regex"))
    if multiline:
        command.extend(["--multiline", "--crlf"])
        rg_term, use_regex = _rg_multiline_pattern(term, use_regex)
    if radius and not files_with_matches:
        command.extend(["--context", str(radius)])
    if not use_regex:
        command.append("--fixed-strings")
    content_ignores = GitIgnoreMatcher(directory) if is_positive_glob else None
    def authorize(rel):
        if content_ignores and content_ignores.is_ignored(rel, is_dir=False):
            return None
        try:
            cand = working_path(root, str(directory / rel))
            if cand.is_relative_to(directory) and not is_protected_path(cand):
                return display_path(root, cand)
        except (ValueError, OSError):
            pass
        return None

    def text_hits(stream):
        rows = ordered_rg_hits(stream, authorize, need, sample_limit=sample_limit, radius=radius,
                               files_only=files_with_matches, excerpt_limit=800)
        for row in rows:
            row["path"] = row.pop("relative_path")
            if files_with_matches:
                row["kind"] = "file"
            else:
                row["excerpt"] = row.pop("text").strip()
        return rows

    command.extend(["-e", rg_term, "."])
    hits = []
    with ExitStack() as lifetime:
        if mode == "both" and not files_with_matches:
            # Unwind process handles before joining the reader on early return or cancellation.
            pool = lifetime.enter_context(ThreadPoolExecutor(max_workers=1))
            names = lifetime.enter_context(rg_output(base + ["--files", "."], directory))
            content = lifetime.enter_context(rg_output(command, directory))
            text = pool.submit(copy_context().run, text_hits, content)
            hits = name_hits(names)
            if hasattr(names, "close"):
                names.close()
            if len(hits) < need:
                hits.extend(text.result())
        elif mode == "names":
            if not files_with_matches:
                hits = name_hits(lifetime.enter_context(rg_output(base + ["--files", "."], directory)))
        else:
            hits = text_hits(lifetime.enter_context(rg_output(command, directory)))
    page = hits[offset:offset + limit]
    answer = {"directory": display_path(root, directory), "engine": "rg", "matches": page,
              "partial": len(hits) > offset + limit}
    if files_with_matches:
        answer["files"] = [h["path"] for h in page]
    return answer
