"""Ordinary Windows files, recoverable deletion, and bounded ZIP/TAR extraction."""
import base64
import binascii
import codecs
import datetime as dt
import difflib
import errno
import fnmatch
import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time
import uuid
import zipfile
from collections import OrderedDict, deque
from array import array
from itertools import chain, islice
from threading import RLock
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path, PurePosixPath

from artifact_io import check_write, publish, read_action_receipt, work_path, write_once
from ignore_rules import (DEFAULT_OMIT_DIRS, GitIgnoreMatcher, extend_rules, is_default_omit_dir,
                          is_ignored, load_gitignore_rules)
from job_lock import locked, locked_paths
from project_space import (IO_REPARSE_TAG_APPEXECLINK, IO_REPARSE_TAG_LX_SYMLINK,
                           IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK, REPARSE_FLAG,
                           _hard_read_path, _resolved_credential_path, _read_location_roots, protected_locations, protected_prefixes,
                           policy_allows_protected_read, access_revision, allows_finance_auto, authorized_unbound_path,
                           canonical_path_locks, current_root, effective_runtime_policy,
                           folder_key, is_blocked_reparse, is_protected_path,
                           is_read_blocked_path, is_revision_downgraded, local_path,
                           ordinary_path, ordinary_read_path, ordinary_write_path,
                           path_access_scope, state_directory, working_path)
from reports import checked, digest

MAX_ENTRIES = 20000
MAX_EXTRACT = 512*1024*1024
MAX_READ_TEXT_BYTES = 16 * 1024 * 1024
STREAM_TEXT_THRESHOLD = 4 * 1024 * 1024
MAX_WRITE_TEXT_BYTES = 4 * 1024 * 1024
MAX_WRITE_TEXT_APPEND_TOTAL_BYTES = 16 * 1024 * 1024
MAX_READ_BYTES_CHUNK = 512 * 1024
MAX_WRITE_BYTES_CHUNK = 3 * 1024 * 1024
MAX_PREWRITE_BAK_BYTES = 16 * 1024 * 1024
MAX_PREWRITE_CHECKPOINTS = 200
MAX_PREWRITE_CHECKPOINTS_PER_RUN = 30
CANDIDATE_ENTRIES = 2000
CANDIDATE_SECONDS = 2.0
COMPACT_LISTING_THRESHOLD = 8
COMPACT_GREP_THRESHOLD = 4
_READ_ONLY_SYMLINK_SCOPE = ContextVar("_ro_symlink_scope", default=None)
_BENIGN_LINK_TAGS = frozenset({
    IO_REPARSE_TAG_SYMLINK,
    IO_REPARSE_TAG_MOUNT_POINT,
    IO_REPARSE_TAG_APPEXECLINK,
    IO_REPARSE_TAG_LX_SYMLINK,
})


_TRANSIENT_WINERRORS = (5, 32, 33)


def _retry_win_lock(fn, *args, attempts=6, **kwargs):
    for attempt in range(attempts):
        try:
            return fn(*args, **kwargs)
        except (PermissionError, OSError) as exc:
            if attempt == attempts - 1 or getattr(exc, "winerror", None) not in _TRANSIENT_WINERRORS:
                raise
            time.sleep(0.02 * (attempt + 1))


def _same_volume(src, dst_parent):
    try:
        return os.stat(src).st_dev == os.stat(dst_parent).st_dev
    except OSError:
        return os.path.splitdrive(str(src))[0].casefold() == os.path.splitdrive(str(dst_parent))[0].casefold()


def _move_or_copy(src, dst):
    try:
        _retry_win_lock(os.replace, src, dst)
    except OSError as exc:
        if getattr(exc, "errno", None) == errno.EXDEV:
            shutil.copyfile(src, dst)
        else:
            raise


def _extract_session_meta(args):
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


def _prune_prewrite_checkpoints(base_dir):
    if not base_dir.is_dir():
        return
    entries = []
    for entry in base_dir.iterdir():
        if not entry.is_dir():
            continue
        mf = entry / "manifest.json"
        ts = None
        rec_run = None
        if mf.is_file():
            try:
                data = json.loads(mf.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    ts = float(data.get("created_at") or 0)
                    raw_run = data.get("run_id")
                    if isinstance(raw_run, str) and raw_run.strip():
                        rec_run = raw_run.strip()
            except (OSError, ValueError, TypeError):
                ts = None
        if ts is None:
            try:
                ts = entry.stat().st_mtime
            except OSError:
                ts = 0.0
        entries.append((ts, rec_run, entry))
    entries.sort(key=lambda item: item[0], reverse=True)
    kept = []
    per_run = {}
    to_delete = []
    for ts, rec_run, entry in entries:
        if rec_run is not None:
            cnt = per_run.get(rec_run, 0)
            if cnt >= MAX_PREWRITE_CHECKPOINTS_PER_RUN:
                to_delete.append(entry)
                continue
            per_run[rec_run] = cnt + 1
        kept.append(entry)
    if len(kept) > MAX_PREWRITE_CHECKPOINTS:
        to_delete.extend(kept[MAX_PREWRITE_CHECKPOINTS:])
    for old in to_delete:
        try:
            shutil.rmtree(old, ignore_errors=True)
        except OSError:
            pass


def _save_prewrite_bak_checkpoint(target, args=None, *, reason="write", record_create=False):
    """Persist a lightweight pre-write .bak checkpoint before overwriting (or creating) a file <= 16 MiB."""
    existed = False
    raw = b""
    before_sha = None
    try:
        if target.is_file():
            st = target.stat()
            if st.st_size > MAX_PREWRITE_BAK_BYTES:
                return None, None
            raw = target.read_bytes()
            if len(raw) > MAX_PREWRITE_BAK_BYTES:
                return None, None
            existed = True
            before_sha = hashlib.sha256(raw).hexdigest()
        elif not record_create:
            return None, None
    except OSError:
        return None, None
    cp_id = "bak_" + hashlib.sha256(
        f"{os.path.normcase(str(target))}|{before_sha or 'new'}|{time.time_ns()}|{uuid.uuid4().hex}".encode("utf-8")
    ).hexdigest()[:24]
    base_dir = state_directory() / ".prewrite-checkpoints"
    cp_dir = base_dir / cp_id
    cp_dir.mkdir(parents=True, exist_ok=True)
    bak_path = None
    if existed:
        safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", target.name)[:80] or "file"
        bak_path = cp_dir / f"{safe_name}.bak"
        tmp_bak = cp_dir / f".{uuid.uuid4().hex[:8]}.tmp"
        try:
            with tmp_bak.open("wb") as fh:
                fh.write(raw)
                fh.flush()
                os.fsync(fh.fileno())
            _retry_win_lock(os.replace, tmp_bak, bak_path)
        finally:
            tmp_bak.unlink(missing_ok=True)
    manifest = {
        "checkpoint_id": cp_id,
        "created_at": time.time(),
        "reason": reason,
        "existed": existed,
        "path": str(target),
        "backup": str(bak_path) if bak_path is not None else None,
        "bytes": len(raw),
        "sha256_before": before_sha,
        **_extract_session_meta(args),
    }
    mf_path = cp_dir / "manifest.json"
    tmp_mf = cp_dir / f".mf-{uuid.uuid4().hex[:8]}.tmp"
    try:
        tmp_mf.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        _retry_win_lock(os.replace, tmp_mf, mf_path)
    finally:
        tmp_mf.unlink(missing_ok=True)
    _prune_prewrite_checkpoints(base_dir)
    return cp_id, (str(bak_path) if bak_path is not None else None)


def _attach_prewrite_after_snapshot(cp_id, target, after_bytes, after_sha=None):
    """Record exact post-write bytes (<= 512 KiB) on a .prewrite-checkpoints entry so each step diffs independently."""
    if not cp_id or not isinstance(after_bytes, (bytes, bytearray)) or len(after_bytes) > 512 * 1024:
        return
    try:
        cp_dir = state_directory() / ".prewrite-checkpoints" / cp_id
        mf_path = cp_dir / "manifest.json"
        if not mf_path.is_file():
            return
        safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", target.name)[:80] or "file"
        after_path = cp_dir / f"{safe_name}.after"
        tmp = cp_dir / f".aft-{uuid.uuid4().hex[:8]}.tmp"
        try:
            with tmp.open("wb") as fh:
                fh.write(after_bytes)
                fh.flush()
                os.fsync(fh.fileno())
            _retry_win_lock(os.replace, tmp, after_path)
        finally:
            tmp.unlink(missing_ok=True)
        manifest = json.loads(mf_path.read_text(encoding="utf-8"))
        manifest["after_backup"] = str(after_path)
        if after_sha:
            manifest["sha256_after"] = after_sha
        tmp_mf = cp_dir / f".mf-{uuid.uuid4().hex[:8]}.tmp"
        try:
            tmp_mf.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
            _retry_win_lock(os.replace, tmp_mf, mf_path)
        finally:
            tmp_mf.unlink(missing_ok=True)
    except (OSError, ValueError):
        return


_STAGED_INPUT_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{4,64}\.txt$")


def _is_staged_user_input_file(value):
    """True strictly for non-symlink regular .txt files directly under office-jobs/.inputs/."""
    if not isinstance(value, (str, Path)):
        return False
    raw = str(value).strip()
    if not raw:
        return False
    try:
        cand = Path(raw)
        if not cand.is_absolute():
            return False
        inputs_root = state_directory() / ".inputs"
        if not cand.is_relative_to(inputs_root):
            return False
        if cand.parent != inputs_root or not _STAGED_INPUT_NAME_RE.fullmatch(cand.name):
            raise ValueError("暂存输入须直接指定有效的文本文件名")
        info = cand.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or is_blocked_reparse(info)
                or is_blocked_reparse(inputs_root.lstat()) or cand.resolve(strict=True) != cand):
            raise ValueError("暂存输入须是已核实的普通文本文件")
        return True
    except (OSError, RuntimeError) as exc:
        raise ValueError("无法核实暂存输入文件") from exc


def _file_path(value, desktop, *, recursive=False, access="write"):
    if access == "read" and not recursive and _is_staged_user_input_file(value):
        return Path(str(value).strip()).resolve()
    root = current_root.get()
    if root is None:
        return authorized_unbound_path(value, desktop=desktop, recursive=recursive, access=access)
    if isinstance(value, str) and value.lower().startswith(("documents:", "temp:")):
        target = working_path(root, value, desktop, access=access)
    else:
        with path_access_scope(access):
            target = work_path(value, desktop)
    if recursive:
        if access == "read":
            ordinary_read_path(target, recursive=True)
        else:
            ordinary_write_path(target, recursive=True)
    return target


def _check_not_downgraded(revision):
    checked(not is_revision_downgraded(revision, access_revision()), "运行期间权限已降低，已停止后续写入")
    check_write()


def _is_benign_reparse_link(info):
    if stat.S_ISLNK(info.st_mode):
        return True
    attrs = getattr(info, "st_file_attributes", 0)
    if attrs & REPARSE_FLAG:
        return getattr(info, "st_reparse_tag", 0) in _BENIGN_LINK_TAGS
    return False


@contextmanager
def _readonly_symlink_scope(root=None):
    bound = current_root.get()
    ws = bound if bound is not None else root
    resolved = None
    if ws is not None:
        try:
            resolved = Path(ws).resolve()
        except OSError:
            resolved = None
    token = _READ_ONLY_SYMLINK_SCOPE.set(resolved)
    try:
        yield resolved
    finally:
        _READ_ONLY_SYMLINK_SCOPE.reset(token)


def safe_node(path, root=None, *, access=None, lstat_info=None, policy=None):
    info = path.lstat() if lstat_info is None else lstat_info
    reparse_strict = is_blocked_reparse(info, allow_autonomous=False)
    check_ordinary = ordinary_read_path if access == "read" else (ordinary_write_path if access == "write" else ordinary_path)
    if reparse_strict:
        ro_scope = _READ_ONLY_SYMLINK_SCOPE.get()
        if ro_scope is not None and _is_benign_reparse_link(info):
            try:
                real_target = Path(os.path.realpath(str(path))).resolve(strict=True)
            except OSError:
                raise ValueError("符号链接目标不存在或无法访问") from None
            check_ordinary(real_target, policy=policy)
            checked(real_target.is_relative_to(ro_scope), "符号链接目标超出工作区范围")
            return path.stat()
    checked(not is_blocked_reparse(info, allow_autonomous=True), "请指定普通文件或文件夹")
    resolved = check_ordinary(path, policy=policy)
    if root is not None and not (reparse_strict and allows_finance_auto()):
        checked(resolved.is_relative_to(root), "条目已经移出搜索范围")
    if reparse_strict and allows_finance_auto():
        info = path.stat()
    return info


def scan(root, depth, *, complete=False, name_matches=None, state=None, include_ignored=None, rg_files=None):
    checked(root.is_dir(), f"目标不是目录：{root}")
    checked(type(depth) is int and 1 <= depth <= 32, "列目录深度需在 1 到 32 之间")
    skip_ignored = (not complete) if include_ignored is None else (not bool(include_ignored))
    queue = deque([(root, 1, "", (), False)])
    visited_dirs = set()
    try:
        visited_dirs.add(os.path.normcase(os.path.realpath(str(root))))
    except OSError:
        pass
    scan_policy = None if complete else effective_runtime_policy()
    allow_read = not complete and policy_allows_protected_read(scan_policy)
    protected = None if complete or allow_read else protected_prefixes(tuple(protected_locations()))
    location_roots = None if complete or allow_read else _read_location_roots()
    count = 0
    scope_ctx = _readonly_symlink_scope(root) if not complete else _readonly_symlink_scope(None)
    access_ctx = path_access_scope("write" if complete else "read")
    with access_ctx, scope_ctx:
        while queue:
            folder, level, rel_prefix, folder_rules, via_link = queue.popleft()
            canonical_folder = None
            try:
                scandir_ctx = os.scandir(folder)
            except OSError:
                if complete or folder == root:
                    raise
                if state is not None:
                    state["unreadable"] = state.get("unreadable", 0) + 1
                continue
            with scandir_ctx as entries:
                if skip_ignored:
                    # Most directories have only a few entries and no .gitignore.
                    head = list(islice(entries, 128))
                    if len(head) == 128 or any(e.name.casefold() == ".gitignore" for e in head):
                        folder_rules = extend_rules(folder_rules, folder, rel_prefix)
                    entries = chain(head, entries)
                for entry in entries:
                    try:
                        is_dir_nofollow = entry.is_dir(follow_symlinks=False)
                    except OSError:
                        is_dir_nofollow = False
                    rel = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                    if skip_ignored:
                        if is_dir_nofollow and is_default_omit_dir(entry.name):
                            continue
                        if folder_rules and is_ignored(rel, entry.name, is_dir_nofollow, folder_rules):
                            continue
                    count += 1
                    if count > MAX_ENTRIES:
                        if complete:
                            raise ValueError("目录超过 20000 项，请分开归档")
                        if state is not None:
                            state["truncated"] = True
                            state["scanned_entries"] = MAX_ENTRIES
                            return
                        raise ValueError("目录超过 20000 项，请缩小排序范围或用 scan_mode=candidates 分页找候选")
                    try:
                        info = entry.stat(follow_symlinks=False)
                        reparse = getattr(info, "st_file_attributes", 0) & REPARSE_FLAG
                        if (rg_files is not None and not via_link and not is_dir_nofollow
                                and rel not in rg_files and not reparse and not stat.S_ISLNK(info.st_mode)):
                            continue
                        path = Path(entry.path)
                        link = is_blocked_reparse(info, allow_autonomous=False)
                        if name_matches and not name_matches(path) and (level >= depth or not (is_dir_nofollow or link)):
                            continue
                        if not complete and canonical_folder is None:
                            canonical_folder = Path(os.path.realpath(folder, strict=True))
                        if complete:
                            if is_protected_path(path):
                                raise ValueError("不能访问受保护目录")
                            info = safe_node(path, root, lstat_info=info)
                        elif link or canonical_folder != folder or reparse:
                            if is_read_blocked_path(path, policy=scan_policy):
                                continue
                            info = safe_node(path, root, access="read", lstat_info=info, policy=scan_policy)
                        elif _hard_read_path(path) or (not allow_read and _resolved_credential_path(
                                path, location_roots=location_roots, protected=protected)):
                            continue
                    except (OSError, ValueError):
                        if complete:
                            raise
                        continue
                    is_dir = stat.S_ISDIR(info.st_mode)
                    if skip_ignored and is_dir and not is_dir_nofollow:
                        if is_default_omit_dir(entry.name) or (folder_rules and is_ignored(rel, entry.name, True, folder_rules)):
                            continue
                    yield path, info, is_dir
                    if is_dir and level < depth:
                        try:
                            real_dir = os.path.normcase(str(path) if canonical_folder == folder and not link else os.path.realpath(path))
                        except OSError:
                            real_dir = None
                        if real_dir is None or real_dir not in visited_dirs:
                            if real_dir is not None:
                                visited_dirs.add(real_dir)
                            queue.append((path, level + 1, rel, folder_rules, link or canonical_folder != folder))
                    elif is_dir and complete and next(path.iterdir(), None) is not None:
                        raise ValueError("压缩目录超过 32 层，请分开归档")
    if state is not None:
        state["scanned_entries"] = count


def page_bounds(args):
    offset, limit = args.get("offset", 0), args.get("limit", 100)
    checked(type(offset) is int and offset >= 0, "offset 需要是非负整数")
    checked(type(limit) is int and 1 <= limit <= 500, "limit 需要是 1 到 500 之间的整数")
    return offset, limit


def page(items, offset, limit):
    return {"ok": True, "total": len(items), "items": items[offset:offset+limit],
            "next_offset": offset+limit if offset+limit < len(items) else None}


def candidate_page(root, depth, limit, cursor, scope, name_matches, make_row, *, checkpoints=False, visit_folder=None,
                   budget_share=1, include_ignored=False):
    """Resume a depth-first directory stream with a bounded number of metadata reads."""
    skip_ignored = not bool(include_ignored)

    def open_folder(folder, rel_prefix="", parent_rules=()):
        stamp = folder.stat().st_mtime_ns
        rules = extend_rules(parent_rules, folder, rel_prefix) if skip_ignored else ()
        return {"path": folder, "entries": os.scandir(folder), "index": 0, "stamp": stamp,
                "prefix": hashlib.blake2s(digest_size=12), "rel": rel_prefix, "rules": rules}

    def consume(frame, entry):
        frame["index"] += 1
        frame["prefix"].update(os.fsencode(entry.name) + b"\0")

    def checkpoint():
        positions = []
        for frame in stack:
            checked(frame["path"].stat().st_mtime_ns == frame["stamp"], "目录已变化，请从头查找")
            positions.append([frame["index"], frame["stamp"], frame["prefix"].hexdigest()])
        return base64.urlsafe_b64encode(json.dumps([scope, positions, unreadable]).encode("ascii")).decode("ascii")

    root = root.resolve()
    stack = [open_folder(root)]
    rows = []
    scanned = unreadable = 0
    reason = next_cursor = None
    deadline = time.monotonic() + CANDIDATE_SECONDS / budget_share
    try:
        with _readonly_symlink_scope(root):
            if cursor is not None:
                checked(isinstance(cursor, str) and 0 < len(cursor) <= 8192, "候选续查位置无效")
                try:
                    bound, positions, unreadable = json.loads(base64.b64decode(cursor, altchars=b"-_", validate=True))
                except (ValueError, TypeError):
                    raise ValueError("候选续查位置无效") from None
                checked(bound == scope and isinstance(positions, list) and 1 <= len(positions) <= depth
                        and type(unreadable) is int and unreadable >= 0, "候选续查的查询或位置已改变")
                for level, pos in enumerate(positions):
                    frame = stack[-1]
                    checked(isinstance(pos, list) and len(pos) == 3 and type(pos[0]) is int and pos[0] >= 0
                            and pos[1] == frame["stamp"], "目录已变化，请从头查找")
                    last = None
                    for _ in range(pos[0]):
                        last = next(frame["entries"], None)
                        checked(last is not None, "目录已变化，请从头查找")
                        consume(frame, last)
                    checked(frame["prefix"].hexdigest() == pos[2], "目录顺序已变化，请从头查找")
                    if level + 1 < len(positions):
                        checked(last is not None, "候选续查位置无效")
                        child = Path(last.path)
                        checked(stat.S_ISDIR(safe_node(child, root).st_mode), "目录已变化，请从头查找")
                        child_rel = f"{frame['rel']}/{last.name}" if frame["rel"] else last.name
                        stack.append(open_folder(child, child_rel, frame["rules"]))

            while stack:
                frame = stack[-1]
                try:
                    entry = next(frame["entries"], None)
                except OSError:
                    unreadable += 1
                    entry = None
                if entry is None:
                    checked(frame["path"].stat().st_mtime_ns == frame["stamp"], "目录已变化，请从头查找")
                    frame["entries"].close()
                    stack.pop()
                    continue
                if len(rows) >= limit or scanned >= max(1, CANDIDATE_ENTRIES // budget_share) or (scanned and time.monotonic() >= deadline):
                    reason = "page_full" if len(rows) >= limit else "scan_budget"
                    break
                consume(frame, entry)
                try:
                    is_dir_nofollow = entry.is_dir(follow_symlinks=False)
                except OSError:
                    is_dir_nofollow = False
                rel = f"{frame['rel']}/{entry.name}" if frame["rel"] else entry.name
                if skip_ignored:
                    if is_dir_nofollow and is_default_omit_dir(entry.name):
                        continue
                    if frame["rules"] and is_ignored(rel, entry.name, is_dir_nofollow, frame["rules"]):
                        continue
                scanned += 1
                path = Path(entry.path)
                try:
                    match = name_matches(path)
                    if not match and (len(stack) >= depth or not is_dir_nofollow):
                        continue
                    try:
                        info = safe_node(path, root)
                    except ValueError:
                        continue  # Protected paths and reparse points are outside the search scope.
                    folder = stat.S_ISDIR(info.st_mode)
                    if match:
                        row = make_row(path, info, folder)
                        if row is not None:
                            if checkpoints:
                                row["_resume_after"] = checkpoint()
                            rows.append(row)
                    if folder and len(stack) < depth and (visit_folder is None or visit_folder(path)):
                        stack.append(open_folder(path, rel, frame["rules"]))
                except OSError:
                    unreadable += 1
            if stack:
                next_cursor = checkpoint()
    finally:
        for frame in stack:
            frame["entries"].close()
    complete = not stack and not unreadable
    return {"ok": True, "phase": "completed" if complete else "partial", "complete": complete,
            "scan_mode": "candidates", "items": rows, "scanned_entries": scanned, "unreadable": unreadable,
            "stop_reason": reason or ("unreadable_entries" if unreadable else "end"), "next_cursor": next_cursor}


def _compact_rel_path(path_str, root_resolved):
    try:
        rel = Path(path_str).relative_to(root_resolved).as_posix()
    except ValueError:
        try:
            rel = Path(path_str).resolve().relative_to(root_resolved).as_posix()
        except (OSError, ValueError):
            rel = str(path_str).replace("\\", "/")
    return rel.replace("\t", " ").replace("\r", "").replace("\n", "")


def _compact_iso_mtime(raw_mt):
    text = str(raw_mt or "")
    if len(text) >= 16 and text[4] == "-" and text[10] in ("T", " "):
        return text[2:10] + " " + text[11:16]
    return text[:16]


def _format_compact_listing(root, payload):
    """Encode large directory listings into shared root + TSV rows (cols: type\\tsize\\tmtime\\trel)."""
    items = payload.get("items")
    if not isinstance(items, list) or len(items) < COMPACT_LISTING_THRESHOLD:
        return payload
    root_resolved = root.resolve()
    root_posix = root_resolved.as_posix()
    lines = []
    for row in items:
        raw_type = row.get("type", "file")
        rtype = "dir" if raw_type == "directory" else str(raw_type)
        size = row.get("size", 0)
        mtime = _compact_iso_mtime(row.get("mtime", ""))
        rel = _compact_rel_path(row.get("path", row.get("name", "")), root_resolved)
        lines.append(f"{rtype}\t{size}\t{mtime}\t{rel}")
    out = {k: v for k, v in payload.items() if k != "items"}
    out["root"] = root_posix
    out["cols"] = "type\tsize\tmtime\trel"
    out["rows"] = "\n".join(lines)
    return out


def _format_compact_grep(directory, payload, *, radius=0, files_with_matches=False):
    """Encode large plain grep hits into shared root + compact TSV rows."""
    matches = payload.get("matches")
    if not isinstance(matches, list) or len(matches) < COMPACT_GREP_THRESHOLD:
        return payload
    root_resolved = directory.resolve()
    root_posix = root_resolved.as_posix()
    if files_with_matches:
        out = {k: v for k, v in payload.items() if k != "matches"}
        out["root"] = root_posix
        out["files"] = [
            m.get("relative_path") or _compact_rel_path(m.get("path", ""), root_resolved)
            for m in matches
        ]
        return out
    if radius:
        out = dict(payload)
        out["root"] = root_posix
        out["matches"] = [{k: v for k, v in m.items() if k != "path"} for m in matches]
        return out
    lines = []
    for m in matches:
        rel = str(m.get("relative_path") or _compact_rel_path(m.get("path", ""), root_resolved)).replace("\t", " ").replace("\r", "").replace("\n", "")
        line_no = m.get("line", "")
        txt = str(m.get("text", "")).replace("\t", " ").replace("\r", " ").replace("\n", " ")
        lines.append(f"{rel}\t{line_no}\t{txt}")
    out = {k: v for k, v in payload.items() if k != "matches"}
    out["root"] = root_posix
    out["cols"] = "rel\tline\ttext"
    out["rows"] = "\n".join(lines)
    return out


def listing(root, args):
    with path_access_scope("read"):
        return _listing_impl(root, args)


def _listing_impl(root, args):
    offset, limit = page_bounds(args)
    key = args.get("sort_by", "name")
    checked(key in ("name","size","mtime"), "sort_by 需要是 name、size 或 mtime")
    include_ignored = args.get("include_ignored", False)
    checked(type(include_ignored) is bool, "include_ignored 需要布尔值")
    rows = []
    pattern, keyword = args.get("pattern", "*"), args.get("keyword", "")
    checked(isinstance(pattern, str) and isinstance(keyword, str), "pattern 和 keyword 需要是文本")
    pattern, keyword = pattern.casefold(), keyword.casefold()
    extensions = args.get("extensions", [])
    checked(isinstance(extensions, list) and all(isinstance(s, str) for s in extensions),
            "extensions 需要是扩展名数组")
    extensions = {s.lstrip(".").casefold() for s in extensions}
    since = dt.datetime.fromisoformat(args["modified_after"]).timestamp() if args.get("modified_after") else None
    def matches_leaf(name):
        name = name.casefold()
        return (fnmatch.fnmatchcase(name, pattern) and keyword in name
                and (not extensions or Path(name).suffix[1:] in extensions))

    def name_matches(path):
        return matches_leaf(path.name)
    def make_row(path, info, folder):
        if since is not None and info.st_mtime < since:
            return None
        return {"path": str(path), "name": path.name, "type": "directory" if folder else path.suffix.lower() or "file",
                "size": 0 if folder else info.st_size, "mtime": dt.datetime.fromtimestamp(info.st_mtime).astimezone().isoformat()}

    checked(root.is_dir(), f"目标不是目录：{root}")
    depth = args.get("depth", 8 if args["action"] == "find" else 1)
    if type(depth) is int and depth == 0:
        depth = 1
    checked(type(depth) is int and 1 <= depth <= 32, "列目录深度需在 1 到 32 之间")
    explicit_mode = "scan_mode" in args
    mode = args.get("scan_mode", "sorted")
    checked(mode in ("sorted", "candidates"), "scan_mode 需要是 sorted 或 candidates")
    identity = [str(current_root.get()), str(root.resolve()), args["action"], depth, pattern, keyword, sorted(extensions), since, include_ignored]
    scope = hashlib.sha256(json.dumps(identity, ensure_ascii=True).encode("ascii")).hexdigest()
    if mode == "candidates":
        checked(not offset and "sort_by" not in args, "候选模式用 cursor 续查；需要全局排序时使用 sorted")
        res = candidate_page(root, depth, limit, args.get("cursor"), scope, name_matches, make_row, include_ignored=include_ignored)
        return _format_compact_listing(root, res)
    checked("cursor" not in args, "cursor 需配合候选模式使用")
    scan_state = {"truncated": False, "scanned_entries": 0, "unreadable": 0}
    rg_files = None
    if args["action"] == "find" and not include_ignored and since is None and key == "name":
        from project_search import find_rg, normalize_rg_rel, rg_base, rg_output
        exe = find_rg()
        if exe:
            # rg omits empty dirs and links. The directory walk still owns traversal,
            # ignore rules, authorization, reparse resolution and the entry budget.
            cmd = rg_base(exe) + ["--files", "--no-ignore", "--hidden", "--max-depth", str(depth), "."]
            try:
                with rg_output(cmd, root) as stream:
                    candidates = set()
                    for index, raw in enumerate(stream):
                        if index >= MAX_ENTRIES:
                            break
                        rel = normalize_rg_rel(raw.decode("utf-8").rstrip("\r\n"))
                        if (pattern == "*" and not extensions and not keyword) or matches_leaf(rel.rsplit("/", 1)[-1]):
                            candidates.add(rel)
                    else:
                        rg_files = candidates
            except (ValueError, OSError):
                pass
    for path, info, folder in scan(root, depth, name_matches=name_matches, state=scan_state,
                                   include_ignored=include_ignored, rg_files=rg_files):
        if not name_matches(path):
            continue
        if key == "name" and since is None:
            rows.append((path, info, folder))
        else:
            row = make_row(path, info, folder)
            if row is not None:
                rows.append(row)
    if key == "name" and since is None:
        rows.sort(key=lambda r: (r[0].name.casefold(), str(r[0]).casefold()))
        result = page(rows, offset, limit)
        result["items"] = [make_row(*r) for r in result["items"]]
    else:
        rows.sort(key=lambda r: r["path"].casefold())
        rows.sort(key=lambda r: r[key].casefold() if key == "name" else r[key], reverse=key != "name")
        result = page(rows, offset, limit)
    if scan_state["truncated"]:
        result["truncated"] = True
        result["complete"] = False
        result["scanned_entries"] = scan_state["scanned_entries"]
        result["hint"] = "目录超过 20000 项，已截断返回前 20000 项中的匹配结果；如需游标续查可传 scan_mode=\"candidates\" 或缩小目录/深度。"
    if scan_state["unreadable"]:
        result["unreadable"] = scan_state["unreadable"]
    return _format_compact_listing(root, result)


def recycle(path):
    import pythoncom
    import win32api
    import win32file
    from win32com.shell import shell, shellcon
    with path_access_scope("write"), canonical_path_locks([path], wait_seconds=12.0, busy_message="目标文件正在操作，请稍后重试"):
        checked(path.parent != path and win32file.GetDriveType(path.anchor) == win32file.DRIVE_FIXED,
                "此路径没有可核实的本机回收站")
        checked(not path.is_dir() or ordinary_write_path(path, recursive=True, reject_ancestors=True) == path, "不能回收受保护目录")
        # IFileOperation's FOFX_RECYCLEONDELETE explicitly requests the Recycle Bin.
        flags = shellcon.FOF_NOCONFIRMATION | shellcon.FOF_NOERRORUI | shellcon.FOF_SILENT | 0x00080000 | shellcon.FOF_ALLOWUNDO
        pythoncom.CoInitialize()
        try:
            operation = pythoncom.CoCreateInstance(shell.CLSID_FileOperation, None, pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IFileOperation)
            operation.SetOperationFlags(flags)
            operation.DeleteItem(shell.SHCreateItemFromParsingName(str(path), None, shell.IID_IShellItem))
            operation.PerformOperations()
            checked(not operation.GetAnyOperationsAborted() and not path.exists(), "文件未移入回收站")
        finally:
            pythoncom.CoUninitialize()


def _copy_directory_safe(src, dst, *, overwrite, revision):
    """Safely copy a directory tree without following blocked reparse points, respecting overwrite."""
    ordinary_path(src, recursive=True)
    ordinary_path(dst, recursive=True)
    if dst.exists():
        safe_node(dst)
        checked(dst.is_dir(), f"目标已存在且不是目录：{dst}")
        checked(overwrite, f"目标目录已存在，明确覆盖时请传 overwrite:true：{dst}")
    entries = list(scan(src, 32, complete=True))
    checked(len(entries) <= MAX_ENTRIES, "目录条目数量超过安全上限")
    dst.mkdir(parents=True, exist_ok=True)
    copied_files = 0
    for child, meta, _ in entries:
        _check_not_downgraded(revision)
        rel = child.relative_to(src)
        target = ordinary_path(dst / rel)
        checked(target.is_relative_to(dst), "目标目录越界")
        if stat.S_ISDIR(meta.st_mode):
            if target.exists():
                safe_node(target)
                checked(target.is_dir(), f"同名文件阻塞目录创建：{target}")
            else:
                target.mkdir(parents=True, exist_ok=True)
        else:
            if target.exists():
                safe_node(target)
                checked(target.is_file(), f"同名目录阻塞文件复制：{target}")
                checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
            stamp = digest(child)
            res = publish(target, lambda out_p, s=child: shutil.copy2(s, out_p), precomputed_sha256=stamp, overwrite=overwrite)
            checked(res["sha256"] == stamp == digest(child), "复制期间源文件发生改变")
            copied_files += 1
    return copied_files


def organize(args, desktop):
    action = args["action"]
    default_overwrite = args.get("overwrite", False)
    checked(type(default_overwrite) is bool, "overwrite 需要布尔值")
    items = args.get("items", [args])
    checked(isinstance(items, list) and 1 <= len(items) <= 64, "一次最多处理 64 项")
    pairs = []
    for item in items:
        item_overwrite = item.get("overwrite", default_overwrite)
        checked(type(item_overwrite) is bool, "overwrite 需要布尔值")
        src = _file_path(item.get("source") or item.get("path"), desktop)
        safe_node(src)
        if action == "trash":
            pairs.append((src, None, False, item_overwrite))
            continue
        checked(src.is_file() or src.is_dir(), "复制、移动和重命名需要普通文件或目录")
        if src.is_dir():
            ordinary_path(src, recursive=True, reject_ancestors=(action in ("move", "rename")))
        if action == "rename" and item.get("new_name"):
            name = local_path(item["new_name"])
            checked(len(name.parts) == 1 and name.name not in (".", ".."), "新名称不能含目录")
            dst = src.with_name(name.name)
        else:
            dst = _file_path(item["destination"], desktop)
            if dst.is_dir() and not (action == "rename" and os.path.normcase(str(src)) == os.path.normcase(str(dst))):
                dst /= src.name
        case_only = (action == "rename" and str(src) != str(dst) and dst.exists() and os.path.samefile(src, dst))
        checked(case_only or (src != dst and not (dst.exists() and os.path.samefile(src, dst))), "源文件与目标文件相同")
        if src.is_dir() and not case_only:
            checked(not dst.is_relative_to(src), "不能将目录复制或移动到自身内部")
        pairs.append((src, dst, case_only, item_overwrite))
    sources = {s for s, _, _, _ in pairs}
    targets = [d for _, d, case_only, _ in pairs if d and not case_only]
    checked(len(sources) == len(pairs) and len(set(targets)) == len(targets) and sources.isdisjoint(targets),
            "批量项目的源或目标路径发生冲突")
    completed = []
    revision = access_revision()
    lock_targets = [p for s, d, _, _ in pairs for p in (s, d) if p is not None]
    last_ckpt_id = None
    with path_access_scope("write"), canonical_path_locks(lock_targets, wait_seconds=12.0, busy_message="目标文件正在操作，请稍后重试"):
        for src, dst, case_only, item_overwrite in pairs:
            try:
                _check_not_downgraded(revision)
                if action == "trash":
                    recycle(src)
                    completed.append({"source": str(src), "recycled": True})
                elif case_only:
                    is_dir = src.is_dir()
                    stamp = None if is_dir else digest(src)
                    tmp = src.with_name(src.name + ".ren-" + uuid.uuid4().hex[:8])
                    _retry_win_lock(os.rename, src, tmp)
                    try:
                        _retry_win_lock(os.rename, tmp, dst)
                    except BaseException:
                        try:
                            if tmp.exists() and not src.exists():
                                _retry_win_lock(os.rename, tmp, src)
                        except OSError:
                            pass
                        raise
                    if is_dir:
                        completed.append({"source": str(src), "path": str(dst), "directory": True, "case_renamed": True})
                    else:
                        completed.append({"source": str(src), "path": str(dst), "sha256": stamp, "size": dst.stat().st_size, "case_renamed": True})
                elif src.is_dir():
                    if dst.exists():
                        safe_node(dst)
                        checked(dst.is_dir(), f"目标已存在且不是目录：{dst}")
                        checked(item_overwrite, f"目标目录已存在，明确覆盖时请传 overwrite:true：{dst}")
                    if action in ("move", "rename") and not dst.exists():
                        dst.parent.mkdir(parents=True, exist_ok=True)
                        ordinary_write_path(dst)
                        if _same_volume(src, dst.parent):
                            try:
                                _check_not_downgraded(revision)
                                _retry_win_lock(os.rename, src, dst)
                                checked(dst.is_dir(), "移动后目标目录核验失败")
                                completed.append({"source": str(src), "path": str(dst), "directory": True, "renamed": True})
                                continue
                            except FileExistsError:
                                checked(item_overwrite, f"目标目录已存在，明确覆盖时请传 overwrite:true：{dst}")
                            except OSError as exc:
                                if getattr(exc, "errno", None) != errno.EXDEV:
                                    raise
                    copied_count = _copy_directory_safe(src, dst, overwrite=item_overwrite, revision=revision)
                    if action in ("move", "rename"):
                        _check_not_downgraded(revision)
                        _retry_win_lock(shutil.rmtree, src)
                    completed.append({"source": str(src), "path": str(dst), "directory": True, "files_copied": copied_count})
                else:
                    ckpt_id, ckpt_bak = None, None
                    if dst.exists():
                        safe_node(dst)
                        checked(dst.is_file(), f"目标已存在且不是普通文件：{dst}")
                        checked(item_overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{dst}")
                        ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(dst, args, reason=f"organize:{action}")
                    elif action == "copy":
                        ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(dst, args, reason="organize:copy", record_create=True)
                    if action in ("move", "rename") and not dst.exists():
                        dst.parent.mkdir(parents=True, exist_ok=True)
                        ordinary_write_path(dst)
                        if _same_volume(src, dst.parent):
                            try:
                                src_stat = src.stat()
                                _check_not_downgraded(revision)
                                _retry_win_lock(os.rename, src, dst)
                                dst_stat = dst.stat()
                                checked(dst.is_file() and dst_stat.st_size == src_stat.st_size, "移动后目标文件核验失败")
                                completed.append({"source": str(src), "path": str(dst), "bytes": dst_stat.st_size, "renamed": True})
                                continue
                            except FileExistsError:
                                checked(item_overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{dst}")
                            except OSError as exc:
                                if getattr(exc, "errno", None) != errno.EXDEV:
                                    raise
                    stamp = digest(src)
                    result = publish(dst, lambda target: shutil.copy2(src, target), precomputed_sha256=stamp, overwrite=item_overwrite)
                    checked(result["sha256"] == stamp == digest(src), "复制期间源文件发生改变")
                    if ckpt_id and dst.is_file() and dst.stat().st_size <= 512 * 1024:
                        _attach_prewrite_after_snapshot(ckpt_id, dst, dst.read_bytes(), stamp)
                    if action in ("move", "rename"):
                        _check_not_downgraded(revision)
                        _retry_win_lock(src.unlink)
                    entry_out = {"source": str(src), **result}
                    if ckpt_id:
                        entry_out["checkpoint_id"] = ckpt_id
                        entry_out.setdefault("backup", ckpt_bak)
                        last_ckpt_id = ckpt_id
                    completed.append(entry_out)
            except (ValueError, OSError) as exc:
                return {"ok": False, "phase": "needs_review", "completed": completed, "source": str(src), "error": str(exc)}
            finally:
                if action != "copy":
                    invalidate_read_windows(src)
                if dst is not None:
                    invalidate_read_windows(dst)
    out = {"ok": True, "completed": completed}
    if last_ckpt_id:
        out["checkpoint_id"] = last_ckpt_id
    return out


def archive_name(raw):
    cleaned = raw.replace("\\","/").rstrip("/")
    parts = cleaned.split("/")
    checked(cleaned and not any(p in ("", ".", "..") or ":" in p for p in parts),
            "压缩包条目路径不安全")
    for p in parts:
        local_path(p)
    return PurePosixPath(*parts)


@contextmanager
def _open_archive(src):
    if src.suffix.lower() not in (".7z", ".rar"):
        with (zipfile.ZipFile(src) if zipfile.is_zipfile(src) else tarfile.open(src, "r:*")) as archive:
            yield archive
        return
    # Convert to a bounded tar stream, never extract external archive paths with a CLI.
    # -P preserves original absolute names for archive_name to reject.
    tar = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "tar.exe"
    checked(tar.is_file(), "读取 .7z/.rar 需要 Windows bsdtar (System32/tar.exe)")
    with tempfile.TemporaryFile() as spool:
        cmd = [str(tar), "-cPf", "-", "--format", "pax", "@" + str(src)]
        with subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            try:
                while chunk := proc.stdout.read(65536):
                    checked(spool.tell() + len(chunk) <= MAX_EXTRACT + MAX_ENTRIES * 2048,
                            "压缩包超出解压限制")
                    spool.write(chunk)
                checked(proc.wait() == 0, "无法读取 .7z/.rar，请检查格式、密码或分卷")
            finally:
                if proc.poll() is None:
                    proc.kill()
        spool.seek(0)
        with tarfile.open(fileobj=spool, mode="r:") as archive:
            yield archive


def unpack(src, args, desktop):
    with _open_archive(src) as archive:
        is_zip = isinstance(archive,zipfile.ZipFile)
        rows, names, total = [], set(), 0
        for member in (archive.infolist() if is_zip else archive):
            raw = member.filename if is_zip else member.name
            if raw in (".","./") and not is_zip and member.isdir():
                continue
            while raw.startswith("./"):
                raw = raw[2:]
            name = archive_name(raw)
            size = member.file_size if is_zip else member.size
            is_dir = member.is_dir() if is_zip else member.isdir()
            checked((not stat.S_ISLNK(member.external_attr >> 16)) if is_zip else (is_dir or member.isfile()), "压缩包包含链接或特殊文件")
            checked(str(name).casefold() not in names, "压缩包包含同名条目")
            names.add(str(name).casefold())
            total += size
            checked(len(names) <= MAX_ENTRIES and total <= MAX_EXTRACT, "压缩包超出解压限制")
            rows.append((member,name,size,is_dir))
        if args["action"] == "archive_list":
            return page([{"name":str(n),"size":s,"directory":d} for _,n,s,d in rows], *page_bounds(args))
        overwrite = args.get("overwrite", False)
        checked(type(overwrite) is bool, "overwrite 需要布尔值")
        dest = _file_path(args["destination"], desktop)
        # Validate all destinations and extract into a private staging tree before publishing.
        for _, name, _, is_dir in rows:
            target = ordinary_path(dest / name)
            checked(target.is_relative_to(dest) and target != src and (not target.exists() or target.is_dir() == is_dir),
                    "解压路径冲突或超出目标目录")
            if not is_dir and target.exists():
                checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
        receipt = []
        revision = access_revision()
        extracted_total = 0
        file_digests = {}
        stage_parent = dest if dest.is_dir() else (dest.parent if dest.parent.is_dir() else None)
        with tempfile.TemporaryDirectory(prefix=".gemini-unpack-", dir=stage_parent) as tmp:
            staged = Path(tmp)
            for member, name, size, is_dir in rows:
                if is_dir:
                    continue
                path = staged / name
                path.parent.mkdir(parents=True, exist_ok=True)
                written = 0
                hasher = hashlib.sha256()
                with (archive.open(member) if is_zip else archive.extractfile(member)) as inp, path.open("xb") as out:
                    while True:
                        chunk = inp.read(65536)
                        if not chunk:
                            break
                        written += len(chunk)
                        extracted_total += len(chunk)
                        checked(written <= size and extracted_total <= MAX_EXTRACT, "压缩包解压实际大小超出声明或安全上限")
                        out.write(chunk)
                        hasher.update(chunk)
                checked(written == size, "解压条目长度不一致")
                file_digests[name] = (hasher.hexdigest(), written)
            file_targets = [dest / name for _, name, _, is_dir in rows if not is_dir]
            batch_lock_targets = [dest, *file_targets] if len(file_targets) <= 128 else [dest]
            per_file_lock = len(file_targets) > 128
            last_ckpt_id = None
            with path_access_scope("write"), canonical_path_locks(batch_lock_targets, wait_seconds=12.0, busy_message="解压目标正在写入，请稍后重试"):
                for _, name, size, is_dir in rows:
                    _check_not_downgraded(revision)
                    target = ordinary_write_path(dest / name)
                    checked(target.is_relative_to(dest), "解压目录在写入前发生改变")
                    if is_dir:
                        target.mkdir(parents=True, exist_ok=True)
                        continue
                    staged_file = staged / name
                    file_sha, file_size = file_digests[name]
                    def _write_one_extracted():
                        nonlocal last_ckpt_id
                        if target.exists():
                            checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
                            ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="unpack")
                            pub_row = publish(target, lambda p, s=staged_file: _move_or_copy(s, p), precomputed_sha256=file_sha, overwrite=overwrite)
                            if ckpt_id:
                                pub_row["checkpoint_id"] = ckpt_id
                                pub_row.setdefault("backup", ckpt_bak)
                                last_ckpt_id = ckpt_id
                            receipt.append(pub_row)
                            return
                        target.parent.mkdir(parents=True, exist_ok=True)
                        moved = False
                        if _same_volume(staged_file, target.parent):
                            try:
                                _retry_win_lock(os.rename, staged_file, target)
                                moved = True
                            except FileExistsError:
                                checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
                                ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="unpack")
                                pub_row = publish(target, lambda p, s=staged_file: _move_or_copy(s, p), precomputed_sha256=file_sha, overwrite=overwrite)
                                if ckpt_id:
                                    pub_row["checkpoint_id"] = ckpt_id
                                    pub_row.setdefault("backup", ckpt_bak)
                                    last_ckpt_id = ckpt_id
                                receipt.append(pub_row)
                                return
                            except OSError as exc:
                                if getattr(exc, "errno", None) != errno.EXDEV:
                                    raise
                        if moved:
                            checked(target.is_file() and target.stat().st_size == file_size, "解压文件落盘核验失败")
                            receipt.append({"path": str(target), "bytes": file_size, "sha256": file_sha})
                        else:
                            receipt.append(publish(target, lambda p, s=staged_file: shutil.copyfile(s, p), precomputed_sha256=file_sha, overwrite=overwrite))
                    if per_file_lock:
                        with canonical_path_locks([target], wait_seconds=12.0, busy_message="解压目标正在写入，请稍后重试"):
                            _write_one_extracted()
                    else:
                        _write_one_extracted()
                    invalidate_read_windows(target)
        out = {"ok": True, "files": receipt}
        if last_ckpt_id:
            out["checkpoint_id"] = last_ckpt_id
        return out


def compress(args, desktop):
    overwrite = args.get("overwrite", False)
    checked(type(overwrite) is bool, "overwrite 需要布尔值")
    values = args.get("sources") or [args.get("source") or args.get("path")]
    checked(1 <= len(values) <= 64, "压缩输入最多 64 项")
    with path_access_scope("write"):
        dest = _file_path(args["destination"], desktop, access="write")
        names, entries = set(), []
        def add(path, name):
            checked(name.casefold() not in names and len(entries) < MAX_ENTRIES, "压缩条目重名或数量超限")
            names.add(name.casefold())
            entries.append((path, name))
        for value in values:
            src = _file_path(value, desktop, access="write")
            safe_node(src)
            checked(dest != src and not dest.is_relative_to(src), "压缩目标不能位于源内")
            add(src, src.name)
            if src.is_dir():
                ordinary_write_path(src, recursive=True)
                for child, _, _ in scan(src, 32, complete=True):
                    add(child, child.relative_to(src.parent).as_posix())
        suffix = dest.name.lower()
        def produce(path):
            if suffix.endswith(".zip"):
                with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
                    for src, name in entries:
                        archive.write(src, name)
            else:
                checked(suffix.endswith((".tar", ".tar.gz", ".tgz")), "请选择 .zip、.tar 或 .tar.gz")
                with tarfile.open(path, "w" if suffix.endswith(".tar") else "w:gz") as archive:
                    for src, name in entries:
                        archive.add(src, name, recursive=False)
        with canonical_path_locks([dest], wait_seconds=12.0, busy_message="压缩目标正在写入，请稍后重试"):
            ckpt_id, ckpt_bak = None, None
            if dest.exists():
                safe_node(dest)
                checked(dest.is_file(), f"目标不是普通文件：{dest}")
                checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{dest}")
                ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(dest, args, reason="compress")
            out = {"ok": True, **publish(dest, produce, overwrite=overwrite), "entries": len(entries)}
            invalidate_read_windows(dest)
            if ckpt_id:
                out["checkpoint_id"] = ckpt_id
                out.setdefault("backup", ckpt_bak)
            return out


def _binary_hint(name):
    ext = Path(name).suffix.lower()
    if ext in (".zip", ".tar", ".gz", ".tgz", ".rar", ".7z"):
        return "；请使用 office.files(action=archive_list) 查看归档"
    return "；文档或图片请使用 office.inspect"


def _check_text_signature(raw, name):
    if raw.startswith((b"%PDF-", b"\x89PNG\r\n", b"PK\x03\x04", b"7z\xbc\xaf\x27\x1c", b"Rar!\x1a\x07")):
        raise ValueError(f"{name} 不是支持的文本文件{_binary_hint(name)}")


def _decode_text_bytes(raw, name):
    _check_text_signature(raw, name)
    for bom, enc in (
        (codecs.BOM_UTF8, "utf-8"),
        (codecs.BOM_UTF16_LE, "utf-16-le"),
        (codecs.BOM_UTF16_BE, "utf-16-be"),
        (b"", "utf-8"),
        (b"", "gb18030"),
    ):
        if raw.startswith(bom):
            try:
                text = raw[len(bom) :].decode(enc)
            except UnicodeDecodeError:
                if bom:
                    raise
                continue
            if "\0" not in text:
                return text, enc
    raise ValueError(f"{name} 不是支持的文本文件{_binary_hint(name)}")


def _detect_stream_encoding(path, sample=None):
    """Detect (encoding, bom_bytes) from a bounded 64 KiB prefix."""
    if sample is None:
        with path.open("rb") as fh:
            sample = fh.read(65536)
    _check_text_signature(sample, path.name)
    for bom, enc in (
        (codecs.BOM_UTF8, "utf-8"),
        (codecs.BOM_UTF16_LE, "utf-16-le"),
        (codecs.BOM_UTF16_BE, "utf-16-be"),
    ):
        if sample.startswith(bom):
            payload = sample[len(bom):]
            if enc.startswith("utf-16") and len(payload) % 2 == 1:
                payload = payload[:-1]
            decoded = payload.decode(enc, errors="replace")
            if "\0" in decoded:
                raise ValueError(f"{path.name} 不是支持的文本文件{_binary_hint(path.name)}")
            return enc, bom
    if b"\x00" in sample:
        raise ValueError(f"{path.name} 不是支持的文本文件{_binary_hint(path.name)}")
    # Trim up to 3 trailing incomplete UTF-8 continuation bytes at the 64 KiB boundary.
    trimmed = sample
    for cut in range(4):
        cand = sample[:-cut] if cut else sample
        try:
            cand.decode("utf-8")
            return "utf-8", b""
        except UnicodeDecodeError as exc:
            if exc.end == len(cand) and cut < 3:
                continue
            break
    try:
        trimmed.decode("gb18030", errors="strict")
        return "gb18030", b""
    except UnicodeDecodeError:
        return "gb18030", b""


def _fast_count_lines(path, encoding, bom_len):
    """Count lines in O(1) memory using 1 MiB chunks."""
    is_utf16 = encoding in ("utf-16-le", "utf-16-be")
    nl_token = b"\n\x00" if encoding == "utf-16-le" else (b"\x00\n" if encoding == "utf-16-be" else b"\n")
    count = 0
    total_payload = 0
    last_ends_nl = False
    with path.open("rb") as fh:
        if bom_len:
            fh.seek(bom_len)
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            total_payload += len(chunk)
            if is_utf16:
                # Count aligned 2-byte newline units.
                idx = 0
                while True:
                    pos = chunk.find(nl_token, idx)
                    if pos < 0:
                        break
                    if pos % 2 == 0:
                        count += 1
                    idx = pos + 1
                last_ends_nl = len(chunk) >= 2 and chunk[-2:] == nl_token
            else:
                count += chunk.count(b"\n")
                last_ends_nl = chunk.endswith(b"\n")
    if total_payload == 0:
        return 0
    return count if last_ends_nl else (count + 1)


_WINDOW_CACHE = OrderedDict()
_SPARSE_WINDOWS = OrderedDict()
_SPARSE_MAX_SIZE = 64 * 1024 * 1024
_SPARSE_STRIDE = 128
_WINDOW_LOCK = RLock()


def invalidate_read_windows(target):
    # Mutation callers pass the canonical target established by path authorization.
    path = Path(target)
    with _WINDOW_LOCK:
        for cache in (_WINDOW_CACHE, _SPARSE_WINDOWS):
            for key in list(cache):
                if key[0] == path or key[0].is_relative_to(path):
                    del cache[key]


if os.name == "nt":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    class _FileBasicInfo(ctypes.Structure):
        _fields_ = [("creation", ctypes.c_int64), ("access", ctypes.c_int64),
                    ("write", ctypes.c_int64), ("change", ctypes.c_int64),
                    ("attributes", wintypes.DWORD)]


def _change_stamp(fh, st):
    if os.name != "nt":
        return st.st_ctime_ns
    # Python on Windows exposes creation time as ctime. NTFS ChangeTime also
    # changes when an outside editor restores the original LastWriteTime.
    info = _FileBasicInfo()
    handle = wintypes.HANDLE(msvcrt.get_osfhandle(fh.fileno()))
    if ctypes.windll.kernel32.GetFileInformationByHandleEx(handle, 0, ctypes.byref(info), ctypes.sizeof(info)):
        return info.change
    return None


def _read_identity(st):
    return st.st_dev, st.st_ino, st.st_ctime_ns, st.st_mtime_ns, st.st_size


def _sparse_line_index(path, fh, st, stamp, fresh):
    key = (path, st.st_mtime_ns, st.st_size)
    identity = (_read_identity(st), stamp)
    with _WINDOW_LOCK:
        cached = _SPARSE_WINDOWS.get(key)
        if not fresh and stamp is not None and cached and cached[0] == identity:
            _SPARSE_WINDOWS.move_to_end(key)
            return cached[1]
    encoding, bom = _detect_stream_encoding(path, fh.read(65536))
    cr, lf = "\r".encode(encoding), "\n".encode(encoding)
    unit = len(lf)
    endings = re.compile(cr + lf + b"|" + cr + b"|" + lf)
    fh.seek(len(bom))
    offsets, long_spans = array("I", [len(bom)]), {}
    breaks, last_end, last_anchor = 0, len(bom), len(bom)
    carry = b""
    while fh.tell() < st.st_size:
        block = fh.read(min(1024 * 1024, st.st_size - fh.tell()))
        checked(block, "文件在读取期间发生变化，请重读")
        data = carry + block
        base = fh.tell() - len(data)
        carry = b""
        if fh.tell() < st.st_size and data.endswith(cr):
            carry, data = cr, data[:-unit]
        for match in endings.finditer(data):
            if unit == 2 and (base + match.start() - len(bom)) % 2:
                continue
            breaks += 1
            last_end = base + match.end()
            group, remainder = divmod(breaks, _SPARSE_STRIDE)
            if not remainder:
                offsets.append(last_end)
                last_anchor = last_end
            elif last_end - last_anchor >= 64 * 1024:
                # A single very long row must not force every later lookup to scan it again.
                long_spans.setdefault(group, []).append((breaks, last_end))
                last_anchor = last_end
    after = os.fstat(fh.fileno())
    checked(identity == (_read_identity(after), _change_stamp(fh, after)), "文件在读取期间发生变化，请重读")
    index = (encoding, bom, offsets, long_spans, breaks + (last_end < st.st_size))
    if stamp is not None:
        with _WINDOW_LOCK:
            _SPARSE_WINDOWS[key] = (identity, index)
            _SPARSE_WINDOWS.move_to_end(key)
            if len(_SPARSE_WINDOWS) > 32:
                _SPARSE_WINDOWS.popitem(last=False)
    return index


@contextmanager
def _open_text_window(path, size, mtime_ns, start, newline, fresh=False):
    with path.open("rb") as fh:
        st = os.fstat(fh.fileno())
        checked(st.st_size == size and (mtime_ns is None or st.st_mtime_ns == mtime_ns),
                "文件在读取期间发生变化，请重读")
        stamp = _change_stamp(fh, st) if size <= _SPARSE_MAX_SIZE else None
        if size <= _SPARSE_MAX_SIZE:
            encoding, bom, offsets, spans, total = _sparse_line_index(path, fh, st, stamp, fresh)
            wanted = min(start - 1, total)
            group = min(wanted // _SPARSE_STRIDE, len(offsets) - 1)
            row, position = group * _SPARSE_STRIDE, offsets[group]
            for candidate, offset in spans.get(group, ()):
                if candidate > wanted:
                    break
                row, position = candidate, offset
            if wanted == total:
                row, position = wanted, size
        else:
            encoding, bom = _detect_stream_encoding(path, fh.read(65536))
            total, row, position, wanted = None, 0, len(bom), start - 1
        fh.seek(position)
        reader = io.TextIOWrapper(fh, encoding=encoding, errors="replace", newline=newline)
        try:
            for _ in range(wanted - row):
                if not reader.readline():
                    break
            yield reader, encoding, bom, total
        finally:
            reader.detach()
        after = os.fstat(fh.fileno())
        checked(_read_identity(st) == _read_identity(after) == _read_identity(path.stat())
                and (stamp is None or stamp == _change_stamp(fh, after)),
                "文件在读取期间发生变化，请重读")


def _window_lines(reader, start, end, limit, column):
    number = start
    while end is None or number <= end:
        # A clipped first line already fills the response budget.
        line = reader.readline(limit + (column if number == start else 0) + 2)
        if not line:
            break
        yield line
        number += 1


def _window_index(target, fh, st, stamp, fresh=False):
    key = (target, st.st_mtime_ns, st.st_size)
    identity = (_read_identity(st), stamp)
    with _WINDOW_LOCK:
        cached = _WINDOW_CACHE.get(key)
        if stamp is not None and cached and cached[0] == identity and not fresh:
            _WINDOW_CACHE.move_to_end(key)
            return cached[1]
        raw = fh.read(STREAM_TEXT_THRESHOLD + 1)
        checked(len(raw) == st.st_size, "文件在读取期间发生变化，请重读")
        text, encoding = _decode_text_bytes(raw, target.name)
        bom_len = next((len(b) for b in (codecs.BOM_UTF8, codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)
                        if raw.startswith(b)), 0)
        offsets = array("I", [bom_len])
        for line in text.splitlines(keepends=True):
            offsets.append(offsets[-1] + len(line.encode(encoding)))
        sha = hashlib.sha256(raw).hexdigest()
        index = (encoding, len(text), offsets, sha, _build_file_etag(st.st_mtime_ns, st.st_size, sha))
        after = os.fstat(fh.fileno())
        checked(identity == (_read_identity(after), _change_stamp(fh, after)), "文件在读取期间发生变化，请重读")
        if stamp is not None:
            _WINDOW_CACHE[key] = (identity, index)
            _WINDOW_CACHE.move_to_end(key)
            if len(_WINDOW_CACHE) > 64:
                _WINDOW_CACHE.popitem(last=False)
        return index


def _format_line_window(lines, start, limit, numbered, column):
    parts = []
    used = 0
    end = start - 1
    for num, line in enumerate(lines, start):
        skip = column if num == start else 0
        prefix = f"{num}| " if numbered else ""
        body = line[skip:]
        if used + len(prefix) + len(body) > limit:
            if parts:
                return "".join(parts), end, 0, True
            available = limit - len(prefix)
            checked(available > 0, "limit 过小，请增大 limit 或关闭 line_numbers")
            return prefix + body[:available], num, skip + available, True
        piece = prefix + body
        parts.append(piece)
        used += len(piece)
        end = num
    return "".join(parts), end, 0, False


def _indexed_window(target, st, start, end, limit, numbered, column, fresh):
    with target.open("rb") as fh:
        current = os.fstat(fh.fileno())
        checked((current.st_mtime_ns, current.st_size) == (st.st_mtime_ns, st.st_size),
                "文件在读取期间发生变化，请重读")
        stamp = _change_stamp(fh, current)
        encoding, chars, offsets, sha, etag = _window_index(target, fh, current, stamp, fresh)
        total = len(offsets) - 1
        left, right = min(start - 1, total), min(end, total)
        fh.seek(offsets[left])
        block = fh.read(offsets[right] - offsets[left]).decode(encoding)
        lines = block.replace("\r\n", "\n").replace("\r", "\n").splitlines(keepends=True)
        text, actual, next_col, clipped = _format_line_window(lines, start, limit, numbered, column)
        after = os.fstat(fh.fileno())
        checked(_read_identity(current) == _read_identity(after) == _read_identity(target.stat())
                and (stamp is None or stamp == _change_stamp(fh, after)), "文件在读取期间发生变化，请重读")
    next_line = actual if next_col else (actual + 1 if actual < total else None)
    return {"ok": True, "path": str(target), "encoding": encoding, "bytes": st.st_size,
            "size": st.st_size, "mtime_ns": st.st_mtime_ns, "etag": etag, "sha256": sha,
            "total_chars": chars, "total_lines": total, "start_line": start, "end_line": actual,
            "next_line": next_line, "next_column_offset": next_col if next_line is not None else None,
            "text": text, "next_offset": None, **({"truncated": True} if clipped else {})}


def _build_file_etag(mtime_ns, size, sha256=None):
    """Compact (mtime_ns, size, sha256) ETag fingerprint for frontend read-cache dedup."""
    m = int(mtime_ns) if mtime_ns is not None else 0
    sz = int(size) if size is not None else 0
    if isinstance(sha256, str) and sha256:
        return f"{m}:{sz}:{sha256[:16]}"
    return f"{m}:{sz}"


def _normalize_etag_path(path_value):
    if not path_value:
        return ""
    raw = str(path_value).strip().replace("\\", "/")
    while raw.startswith("./"):
        raw = raw[2:]
    return os.path.normcase(raw).replace("\\", "/").rstrip("/")


def _etag_matches_stat(known_entry, mtime_ns, size):
    """Compare client _known_etags entry against stat() (mtime_ns, size) without reading file bytes."""
    if not isinstance(known_entry, dict):
        return False, ""
    stat_m = int(mtime_ns) if mtime_ns is not None else 0
    stat_sz = int(size) if size is not None else 0
    stat_etag = _build_file_etag(stat_m, stat_sz)

    raw_etag = known_entry.get("etag")
    etag_str = ""
    explicit_m = known_entry.get("mtime_ns")
    explicit_sz = known_entry.get("size")
    if isinstance(raw_etag, dict):
        if isinstance(raw_etag.get("etag"), str) and raw_etag["etag"].strip():
            etag_str = raw_etag["etag"].strip()
        if explicit_m is None and raw_etag.get("mtime_ns") is not None:
            explicit_m = raw_etag.get("mtime_ns")
        if explicit_sz is None and (raw_etag.get("size") is not None or raw_etag.get("bytes") is not None):
            explicit_sz = raw_etag.get("size") if raw_etag.get("size") is not None else raw_etag.get("bytes")
        if not etag_str and explicit_m is not None and explicit_sz is not None:
            etag_str = _build_file_etag(explicit_m, explicit_sz, raw_etag.get("sha256"))
    elif isinstance(raw_etag, str) and raw_etag.strip():
        etag_str = raw_etag.strip()
    elif explicit_m is not None and explicit_sz is not None:
        etag_str = _build_file_etag(explicit_m, explicit_sz, known_entry.get("sha256"))

    if not etag_str:
        return False, ""
    if explicit_m is not None:
        try:
            if int(explicit_m) != stat_m:
                return False, ""
        except (TypeError, ValueError):
            return False, ""
    if explicit_sz is not None:
        try:
            if int(explicit_sz) != stat_sz:
                return False, ""
        except (TypeError, ValueError):
            return False, ""
    if etag_str == stat_etag or etag_str.startswith(stat_etag + ":"):
        return True, etag_str
    return False, ""


def _merge_line_ranges(raw_ranges):
    if not isinstance(raw_ranges, (list, tuple)):
        return []
    pairs = []
    for item in raw_ranges:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            continue
        s, e = item[0], item[1]
        if type(s) is not int or type(e) is not int or s < 1 or e < s:
            continue
        pairs.append((s, e))
    if not pairs:
        return []
    pairs.sort()
    merged = [pairs[0]]
    for s, e in pairs[1:]:
        prev_s, prev_e = merged[-1]
        if s <= prev_e + 1:
            if e > prev_e:
                merged[-1] = (prev_s, e)
        else:
            merged.append((s, e))
    return merged


def _ranges_cover(merged_ranges, req_start, req_end):
    if req_start < 1 or req_end < req_start:
        return False
    for s, e in merged_ranges:
        if s <= req_start and e >= req_end:
            return True
    return False


def try_etag_lease_hit(
    target,
    st,
    args,
    *,
    display_path_str=None,
    raw_path=None,
    default_line_count=None,
    default_offset=0,
    read_gap=None,
):
    """Zero-disk-read ETag lease check (Wave 6B C-08).
    Returns compact lease-hit payload (no `text`) if stat() matches `_known_etags`
    and the span is covered. With read_gap, partial hits read just missing windows."""
    if not isinstance(args, dict):
        return None
    if args.get("force_full") is True or args.get("_force_full") is True:
        return None
    known_etags = args.get("_known_etags")
    if not isinstance(known_etags, dict) or not known_etags:
        return None

    candidates = []
    for cand in (str(target), display_path_str, raw_path):
        norm = _normalize_etag_path(cand)
        if norm and norm not in candidates:
            candidates.append(norm)
    try:
        resolved_norm = _normalize_etag_path(str(Path(target).resolve()))
        if resolved_norm and resolved_norm not in candidates:
            candidates.insert(1, resolved_norm)
    except OSError:
        pass

    entry = None
    for cand in candidates:
        if cand in known_etags and isinstance(known_etags[cand], dict):
            entry = known_etags[cand]
            break
    if entry is None:
        norm_map = {}
        for k, v in known_etags.items():
            if isinstance(k, str) and isinstance(v, dict):
                nk = _normalize_etag_path(k)
                if nk and nk not in norm_map:
                    norm_map[nk] = v
        for cand in candidates:
            if cand in norm_map:
                entry = norm_map[cand]
                break
    if entry is None:
        return None

    matched, canonical_etag = _etag_matches_stat(entry, st.st_mtime_ns, st.st_size)
    if not matched:
        return None

    col_off = args.get("column_offset", 0)
    if type(col_off) is int and col_off > 0:
        return None
    start_line = args.get("start_line")
    end_line = args.get("end_line")
    line_count = args.get("line_count")
    offset = args.get("offset", default_offset)
    if start_line is None and end_line is None and line_count is None and default_line_count is None:
        if type(offset) is int and offset > 0:
            return None

    merged = _merge_line_ranges(entry.get("ranges"))
    full_file = entry.get("full_file") is True
    raw_total_lines = entry.get("total_lines")
    known_total_lines = raw_total_lines if (type(raw_total_lines) is int and raw_total_lines >= 0) else None

    if start_line is not None or end_line is not None or line_count is not None or default_line_count is not None:
        req_start = start_line if start_line is not None else 1
        if end_line is not None:
            if end_line < req_start:
                return None
            req_end = end_line
        elif line_count is not None:
            req_end = req_start + line_count - 1
        elif start_line is None and default_line_count is not None:
            req_end = req_start + default_line_count - 1
        elif known_total_lines is not None:
            req_end = max(req_start, known_total_lines)
        elif full_file and merged:
            req_end = max(req_start, merged[-1][1])
        else:
            return None
        eff_end = min(req_end, known_total_lines) if known_total_lines is not None and req_start <= known_total_lines else req_end
        if known_total_lines == 0:
            if st.st_size:
                return None
            hit_start, hit_end = req_start, 0
        elif _ranges_cover(merged, req_start, eff_end):
            hit_start, hit_end = req_start, eff_end
        elif full_file and ((not merged and known_total_lines is not None) or
                            (merged and merged[0][0] == 1 and req_start <= merged[-1][1])):
            hit_start = req_start
            hit_end = eff_end if known_total_lines is not None else min(eff_end, merged[-1][1])
        elif read_gap is not None:
            covered = [[max(a, req_start), min(b, eff_end)] for a, b in merged if b >= req_start and a <= eff_end]
            if not covered:
                return None
            cursor = req_start
            gaps = []
            for a, b in covered:
                if cursor < a:
                    gaps.append((cursor, a-1))
                cursor = b+1
            if cursor <= eff_end:
                gaps.append((cursor, eff_end))
            segments = []
            remaining = args.get("limit", 12000)
            next_line = next_col = None
            for a, b in gaps:
                if not remaining:
                    next_line = a
                    break
                row = read_gap(a, b, remaining)
                if known_total_lines is None:
                    known_total_lines = row.get("total_lines")
                if row["end_line"] < a:
                    break
                segments.append({k: row[k] for k in ("start_line", "end_line", "text")})
                remaining -= len(row["text"])
                if row.get("truncated"):
                    next_line, next_col = row["next_line"], row["next_column_offset"]
                    break
            if not segments:
                return None
            out = {"ok": True, "path": str(target), "etag": canonical_etag, "covered_ranges": covered,
                   "uncovered_ranges": [[p["start_line"], p["end_line"]] for p in segments],
                   "next_line": next_line or (eff_end + 1 if known_total_lines and eff_end < known_total_lines else None),
                   "next_column_offset": next_col}
            if len(segments) == 1:
                out.update(segments[0])
            else:
                out["segments"] = segments
            return out
        else:
            return None
    else:
        # Whole-file read_text with offset == 0
        if known_total_lines is not None and known_total_lines == 0 and st.st_size == 0:
            hit_start, hit_end = 1, 0
        elif known_total_lines is not None and known_total_lines >= 1 and _ranges_cover(merged, 1, known_total_lines):
            hit_start, hit_end = 1, known_total_lines
        elif full_file and (not merged or merged[0][0] == 1):
            hit_start = 1
            hit_end = known_total_lines if known_total_lines is not None else (merged[-1][1] if merged else 0)
        else:
            return None

    return {
        "ok": True,
        "path": display_path_str if display_path_str is not None else str(target),
        "start_line": hit_start,
        "end_line": hit_end,
        "etag": canonical_etag,
        "etag_lease_hit": True,
        "unchanged": True,
    }


def _count_lines_in_bytes(raw_bytes):
    if not raw_bytes:
        return 0
    if b"\r" not in raw_bytes:
        return raw_bytes.count(b"\n") + (0 if raw_bytes.endswith(b"\n") else 1)
    norm = raw_bytes.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    return norm.count(b"\n") + (0 if norm.endswith(b"\n") else 1)


def build_post_write_etag(target, after_sha=None):
    """Compute post-write ETag from on-disk stat() + SHA-256 for Edit-Through Cache."""
    invalidate_read_windows(target)
    try:
        st = Path(target).stat()
    except OSError:
        return None
    return _build_file_etag(st.st_mtime_ns, st.st_size, after_sha)


def compute_line_shifts(before_text, after_text, *, max_mid_lines=8000, max_shifts=256):
    """Compute minimal 1-based line_shifts [{old_start, old_count, new_start, new_count}]
    between before_text and after_text. Returns (full_overwrite, line_shifts)."""
    a = (before_text or "").replace("\r\n", "\n").replace("\r", "\n").splitlines()
    b = (after_text or "").replace("\r\n", "\n").replace("\r", "\n").splitlines()
    n_a, n_b = len(a), len(b)
    p = 0
    while p < n_a and p < n_b and a[p] == b[p]:
        p += 1
    s = 0
    while s < (n_a - p) and s < (n_b - p) and a[n_a - 1 - s] == b[n_b - 1 - s]:
        s += 1
    a_mid = a[p : n_a - s]
    b_mid = b[p : n_b - s]
    if not a_mid and not b_mid:
        return False, []
    if len(a_mid) + len(b_mid) > max_mid_lines:
        return True, []
    matcher = difflib.SequenceMatcher(None, a_mid, b_mid, autojunk=False)
    shifts = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        shifts.append({
            "old_start": p + i1 + 1,
            "old_count": i2 - i1,
            "new_start": p + j1 + 1,
            "new_count": j2 - j1,
        })
        if len(shifts) > max_shifts:
            return True, []
    return False, shifts


def _build_append_line_shifts(existing_raw, combined_raw):
    old_lines = _count_lines_in_bytes(existing_raw)
    new_lines = _count_lines_in_bytes(combined_raw)
    if not existing_raw:
        if new_lines > 0:
            return [{"old_start": 1, "old_count": 0, "new_start": 1, "new_count": new_lines}]
        return []
    if existing_raw == combined_raw:
        return []
    if existing_raw.endswith((b"\n", b"\r")):
        added = max(0, new_lines - old_lines)
        if added > 0:
            return [{"old_start": old_lines + 1, "old_count": 0, "new_start": old_lines + 1, "new_count": added}]
        return []
    # Existing file lacked trailing newline, so its final line was modified/extended.
    new_span = max(1, new_lines - old_lines + 1)
    return [{"old_start": old_lines, "old_count": 1, "new_start": old_lines, "new_count": new_span}]


def _build_edit_through_entry(target, post_etag, *, full_overwrite, line_shifts, rel_path=None, deleted=False):
    entry = {
        "path": str(target),
        "post_etag": post_etag,
        "full_overwrite": bool(full_overwrite),
        "line_shifts": list(line_shifts or []),
    }
    if rel_path and rel_path != str(target):
        entry["rel_path"] = rel_path
    if deleted:
        entry["deleted"] = True
    return entry


def _stream_read_text(target, file_size, *, offset, limit, start_line, end_line, line_count, line_numbers, mtime_ns=None, column_offset=0, fresh=False):
    """Seek to a cached line checkpoint, or stream very large files without an index."""
    etag = _build_file_etag(mtime_ns, file_size)
    sha_hex = None
    if offset == 0 and start_line is None and end_line is None and line_count is None:
        digest = hashlib.sha256()
        with target.open("rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        sha_hex = digest.hexdigest()
    if start_line is not None or end_line is not None or line_count is not None:
        s = start_line if start_line is not None else 1
        if end_line is not None:
            checked(end_line >= s, "end_line 不能小于 start_line")
            e = end_line
        elif line_count is not None:
            e = s - 1 + line_count
        else:
            e = None
        with _open_text_window(target, file_size, mtime_ns, s, None, fresh) as (wrapper, encoding, _, total_lines):
            window = _window_lines(wrapper, s, e, limit, min(column_offset, file_size))
            text, actual_end, next_col, truncated = _format_line_window(window, s, limit, line_numbers, column_offset)
            has_more = truncated or (actual_end < total_lines if total_lines is not None else bool(wrapper.read(1)))
        next_line = actual_end if next_col else (actual_end + 1 if has_more and actual_end >= s else None)
        return {
            "ok": True,
            "path": str(target),
            "encoding": encoding,
            "bytes": file_size,
            "size": file_size,
            **({"mtime_ns": int(mtime_ns)} if mtime_ns is not None else {}),
            "etag": etag,
            "sha256": sha_hex,
            "total_chars": None,
            "total_lines": total_lines,
            "start_line": s,
            "end_line": actual_end,
            "next_line": next_line,
            "offset": offset,
            "text": text,
            "next_column_offset": next_col if next_line is not None else None,
            "next_offset": None,
            "streamed": True,
            **({"truncated": True} if truncated else {}),
        }
    # Stream character offset/limit slice on large file without loading full contents into RAM.
    collected = []
    remaining_skip = offset
    remaining_read = limit + 1
    with _open_text_window(target, file_size, mtime_ns, 1, None, fresh) as (wrapper, encoding, _, total_lines):
        while remaining_skip > 0:
            skipped = wrapper.read(min(remaining_skip, 65536))
            if not skipped:
                break
            remaining_skip -= len(skipped)
        while remaining_read > 0:
            chunk = wrapper.read(min(remaining_read, 65536))
            if not chunk:
                break
            collected.append(chunk)
            remaining_read -= len(chunk)
    joined = "".join(collected)
    has_more = len(joined) > limit
    text_slice = joined[:limit]
    return {
        "ok": True,
        "path": str(target),
        "encoding": encoding,
        "bytes": file_size,
        "size": file_size,
        **({"mtime_ns": int(mtime_ns)} if mtime_ns is not None else {}),
        "etag": etag,
        "sha256": sha_hex,
        "total_chars": None,
        "total_lines": total_lines,
        "offset": offset,
        "text": text_slice,
        "next_offset": (offset + len(text_slice)) if has_more else None,
        "streamed": True,
    }


def read_ranges(args, desktop):
    """Read up to 64 heterogeneous (path, start_line/end_line/line_count/symbol) slices in one call."""
    with path_access_scope("read"):
        return _read_ranges_impl(args, desktop)


def _read_ranges_impl(args, desktop):
    items = args.get("items")
    checked(isinstance(items, list) and 1 <= len(items) <= 64, "items 需要 1–64 个读取项")
    checked("paths" not in args, "items 与 paths 二选一")
    default_line_numbers = args.get("line_numbers", True)
    checked(type(default_line_numbers) is bool, "line_numbers 需要布尔值")
    default_limit = args.get("limit", 12000)
    checked(type(default_limit) is int and 1 <= default_limit <= MAX_READ_BYTES_CHUNK, f"limit 需在 1–{MAX_READ_BYTES_CHUNK} 之间")
    rows = []
    for idx, item in enumerate(items):
        if isinstance(item, dict) and "path" not in item:
            item = {**item, "path": args.get("path")}
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"].strip():
            rows.append({"index": idx, "ok": False, "path": None, "error": "每项需提供有效的 path"})
            continue
        raw_path = item["path"]
        try:
            sub_args = {
                "path": raw_path,
                "limit": item.get("limit", default_limit),
                "line_numbers": item.get("line_numbers", default_line_numbers),
            }
            if "column_offset" in item or "column_offset" in args:
                sub_args["column_offset"] = item.get("column_offset", args.get("column_offset"))
            if isinstance(args.get("_known_etags"), dict):
                sub_args["_known_etags"] = args["_known_etags"]
            if args.get("force_full") is True or args.get("_force_full") is True or item.get("force_full") is True or item.get("_force_full") is True:
                sub_args["force_full"] = True
            sym_meta = {}
            sym_name = item.get("symbol")
            if sym_name is not None:
                from code_project import find_symbol_in_file
                target, _ = _text_file_stat(raw_path, desktop)
                _lang, sym_info = find_symbol_in_file(target, sym_name)
                checked(sym_info is not None, f"文件中未找到符号：{sym_name}")
                s_line = int(sym_info.get("line") or 1)
                e_line = int(sym_info.get("end_line") or s_line)
                if e_line < s_line:
                    e_line = s_line
                sub_args["start_line"] = item.get("start_line", s_line)
                if item.get("end_line") is not None:
                    sub_args["end_line"] = item["end_line"]
                elif item.get("line_count") is not None:
                    sub_args["line_count"] = item["line_count"]
                else:
                    sub_args["end_line"] = e_line
                sym_meta["symbol"] = sym_info.get("name") or sym_name
                if sym_info.get("kind"):
                    sym_meta["symbol_kind"] = sym_info["kind"]
            else:
                if item.get("start_line") is not None:
                    sub_args["start_line"] = item["start_line"]
                if item.get("end_line") is not None:
                    sub_args["end_line"] = item["end_line"]
                if item.get("line_count") is not None:
                    sub_args["line_count"] = item["line_count"]
                if "start_line" not in sub_args and "end_line" not in sub_args and "line_count" not in sub_args:
                    sub_args["start_line"] = 1
                    sub_args["line_count"] = 200
            sliced = read_text(sub_args, desktop)
            rows.append({"index": idx, **sym_meta, **sliced})
        except (OSError, ValueError) as exc:
            rows.append({
                "index": idx,
                "ok": False,
                "path": raw_path,
                **({"symbol": item.get("symbol")} if item.get("symbol") else {}),
                "error": str(exc)[:400],
            })
    return {"ok": all(row.get("ok") for row in rows), "total": len(rows), "items": rows}


def _text_file_stat(raw_path, desktop):
    target = _file_path(raw_path, desktop, access="read")
    try:
        st = target.lstat()
    except FileNotFoundError:
        raise ValueError(f"找不到本机文件：{target}") from None
    # _file_path already authorized the resolved location. Revalidate any link and
    # reject a parent retargeted between authorization and this metadata read.
    checked(target.resolve() == target, "文件路径在读取期间发生变化，请重读")
    if is_blocked_reparse(st, allow_autonomous=False):
        if _is_staged_user_input_file(target):
            raise ValueError("请指定普通文件或文件夹")
        with _readonly_symlink_scope():
            st = safe_node(target, lstat_info=st)
    checked(stat.S_ISREG(st.st_mode), f"目标不是普通文件：{target}")
    return target, st


def read_text(args, desktop):
    with path_access_scope("read"):
        return _read_text_impl(args, desktop)


def _read_text_impl(args, desktop):
    if "items" in args and args.get("items") is not None:
        return read_ranges(args, desktop)
    if "paths" in args and args.get("paths") is not None:
        names = args["paths"]
        checked("path" not in args and isinstance(names, list) and 1 <= len(names) <= 32, "paths 需要 1–32 个文件，与 path 二选一")
        common = {k: v for k, v in args.items() if k != "paths"}
        rows = []
        for name in names:
            try:
                rows.append(read_text({**common, "path": name}, desktop))
            except (OSError, ValueError) as exc:
                rows.append({"ok": False, "path": str(name), "error": str(exc)[:400]})
        return {"ok": all(row.get("ok") for row in rows), "files": rows}
    target, st = _text_file_stat(args.get("path"), desktop)
    offset = args.get("offset", 0)
    limit = args.get("limit", 12000)
    checked(type(offset) is int and offset >= 0, "offset 需为非负整数")
    checked(type(limit) is int and 1 <= limit <= MAX_READ_BYTES_CHUNK, f"limit 需在 1–{MAX_READ_BYTES_CHUNK} 之间")
    start_line = args.get("start_line")
    end_line = args.get("end_line")
    line_count = args.get("line_count")
    if "line_numbers" in args and args["line_numbers"] is not None:
        line_numbers = args["line_numbers"]
    else:
        line_numbers = args.get("format") == "code"
    checked(type(line_numbers) is bool, "line_numbers 需要布尔值")
    if start_line is not None:
        checked(type(start_line) is int and start_line >= 1, "start_line 需为 >= 1 的整数")
    if end_line is not None:
        checked(type(end_line) is int and end_line >= 1, "end_line 需为 >= 1 的整数")
    if start_line is not None and end_line is not None:
        checked(end_line >= start_line, "end_line 不能小于 start_line")
    if line_count is not None:
        checked(type(line_count) is int and 1 <= line_count <= 5000, "line_count 需在 1–5000 之间")
    column = args.get("column_offset", 0)
    checked(type(column) is int and column >= 0, "column_offset 需为非负整数")
    fresh = args.get("force_full") is True or args.get("_force_full") is True
    def window(start, end, budget):
        if st.st_size > STREAM_TEXT_THRESHOLD:
            return _stream_read_text(target, st.st_size, offset=offset, limit=budget, start_line=start,
                                     end_line=end, line_count=None, line_numbers=line_numbers,
                                     mtime_ns=st.st_mtime_ns, column_offset=column, fresh=fresh)
        row = _indexed_window(target, st, start, end if end is not None else st.st_size + 1,
                              budget, line_numbers, column, fresh)
        row["offset"] = offset
        return row
    lease_hit = try_etag_lease_hit(target, st, args, raw_path=args.get("path"), read_gap=window)
    if lease_hit is not None:
        return lease_hit
    if start_line is not None or end_line is not None or line_count is not None:
        start = start_line or 1
        return window(start, end_line if end_line is not None else (start + line_count - 1 if line_count else None), limit)
    file_size = st.st_size
    file_mtime_ns = st.st_mtime_ns
    if file_size > STREAM_TEXT_THRESHOLD:
        return _stream_read_text(
            target, file_size,
            offset=offset, limit=limit,
            start_line=start_line, end_line=end_line,
            line_count=line_count, line_numbers=line_numbers,
            mtime_ns=file_mtime_ns,
        )
    with target.open("rb") as stream:
        raw = stream.read(STREAM_TEXT_THRESHOLD + 1)
    if len(raw) > STREAM_TEXT_THRESHOLD:
        st_latest = target.stat()
        return _stream_read_text(
            target, st_latest.st_size,
            offset=offset, limit=limit,
            start_line=start_line, end_line=end_line,
            line_count=line_count, line_numbers=line_numbers,
            mtime_ns=st_latest.st_mtime_ns,
        )
    text, encoding = _decode_text_bytes(raw, target.name)
    total_chars = len(text)
    sha_hex = hashlib.sha256(raw).hexdigest()
    etag = _build_file_etag(file_mtime_ns, len(raw), sha_hex)
    if line_numbers:
        normalized_text = text.replace("\r\n", "\n").replace("\r", "\n")
        numbered = "".join(f"{idx}| {ln}" for idx, ln in enumerate(normalized_text.splitlines(keepends=True), 1))
        end = min(len(numbered), offset + limit)
        return {
            "ok": True,
            "path": str(target),
            "encoding": encoding,
            "bytes": len(raw),
            "size": len(raw),
            "mtime_ns": int(file_mtime_ns),
            "etag": etag,
            "sha256": sha_hex,
            "total_chars": len(numbered),
            "total_lines": text.count("\n") + (1 if text else 0),
            "offset": offset,
            "text": numbered[offset:end],
            "next_offset": end if end < len(numbered) else None,
        }
    end = min(total_chars, offset + limit)
    return {
        "ok": True,
        "path": str(target),
        "encoding": encoding,
        "bytes": len(raw),
        "size": len(raw),
        "mtime_ns": int(file_mtime_ns),
        "etag": etag,
        "sha256": sha_hex,
        "total_chars": total_chars,
        "total_lines": text.count("\n") + (1 if text else 0),
        "offset": offset,
        "text": text[offset:end],
        "next_offset": end if end < total_chars else None,
    }


_SYNTAX_CHECK_EXTS = frozenset({
    ".py", ".pyw", ".pyi", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".json", ".html", ".htm"
})


def _attach_write_syntax_check(out, target, encoded, *, root, on_disk):
    if target.suffix.lower() not in _SYNTAX_CHECK_EXTS:
        return out
    try:
        from apply_patch import check_post_edit_syntax
        warnings = check_post_edit_syntax([(target, None, encoded)], root=root, on_disk=on_disk)
    except Exception:
        warnings = []
    if warnings:
        first = warnings[0]
        out["syntax_warnings"] = warnings
        out["syntax_warning"] = first
        out["syntax_error"] = first
    return out


def write_text(args, desktop):
    with path_access_scope("write"):
        return _write_text_impl(args, desktop)


def _append_chunk(content, existing, encoding_arg, name):
    if encoding_arg is not None:
        encoding = codecs.lookup(encoding_arg.strip()).name
        if existing and encoding == "utf-8-sig":
            encoding = "utf-8"
        elif existing and encoding == "utf-16":
            encoding = "utf-16-be" if existing.startswith(codecs.BOM_UTF16_BE) else "utf-16-le"
    elif not existing:
        encoding = "utf-8"
    elif b"\0" in existing and not existing.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        # BOM-less UTF-16 can be inferred for text with consistent ASCII code units.
        even, odd = existing[::2].count(0), existing[1::2].count(0)
        checked(len(existing) % 2 == 0 and (even == 0) != (odd == 0),
                "无法确定现有文件编码，请显式指定 encoding")
        encoding = "utf-16-be" if even else "utf-16-le"
        existing.decode(encoding)
    else:
        _, encoding = _decode_text_bytes(existing, name)
    try:
        chunk = content.encode(encoding)
    except UnicodeEncodeError as exc:
        raise ValueError(f"{name} 的追加内容无法用 {encoding} 编码（字符位置 {exc.start + 1}）") from None
    checked(len(chunk) <= MAX_WRITE_TEXT_BYTES, "write_text 内容超过 4 MiB 上限")
    checked(len(existing) + len(chunk) <= MAX_WRITE_TEXT_APPEND_TOTAL_BYTES, "write_text 追加后总大小超过 16 MiB 上限")
    return chunk


def _write_text_impl(args, desktop):
    check_write()
    target = _file_path(args.get("path"), desktop, access="write")
    content = args.get("content")
    overwrite = args.get("overwrite", False)
    append = args.get("append", False)
    expected_offset = args.get("expected_offset")
    encoding_arg = args.get("encoding")
    base_sha256 = args.get("base_sha256")
    checked(isinstance(content, str), "write_text 需要字符串类型的 content")
    checked(type(overwrite) is bool, "overwrite 需要布尔值")
    checked(type(append) is bool, "append 需要布尔值")
    if expected_offset is not None:
        checked(type(expected_offset) is int and expected_offset >= 0, "expected_offset 需为非负整数")
    if base_sha256 is not None:
        checked(isinstance(base_sha256, str) and bool(re.fullmatch(r"[0-9a-fA-F]{64}", base_sha256)), "base_sha256 格式无效")
        base_sha256 = base_sha256.lower()
    if encoding_arg is not None:
        checked(isinstance(encoding_arg, str) and encoding_arg.strip(), "encoding 需为有效的编码名称")
        try:
            codecs.lookup(encoding_arg.strip())
        except LookupError:
            raise ValueError(f"不支持的编码：{encoding_arg}") from None

    bound_root = current_root.get()
    in_bound_project = False
    if bound_root is not None:
        try:
            in_bound_project = target.resolve().is_relative_to(Path(bound_root).resolve())
        except OSError:
            in_bound_project = False
    session_meta = _extract_session_meta(args)

    if append:
        revision = access_revision()
        if in_bound_project:
            from code_project import (commit_plan_locked, default_edit_receipts, file_version,
                                      recover_overlapping_pending, sha)
            from project_space import display_path
            from worker import atomic_json, canonical_digest, read_json
            receipts = default_edit_receipts(bound_root)
            with canonical_path_locks([target], lock_fn=locked, wait_seconds=12.0, busy_message="目标文件正在写入，请稍后重试"):
                check_write(revision)
                recover_overlapping_pending(bound_root, receipts, [target], read_json, atomic_json, desktop=desktop)
                before_version = file_version(target)
                existed = target.exists()
                if existed:
                    safe_node(target)
                    checked(target.is_file(), f"目标不是普通文件：{target}")
                    checked(target.stat().st_size <= MAX_WRITE_TEXT_APPEND_TOTAL_BYTES, "追加目标超过 16 MiB")
                    existing_raw = target.read_bytes()
                    cur_size = len(existing_raw)
                    before_sha = sha(existing_raw)
                    if expected_offset is not None:
                        checked(cur_size == expected_offset, f"目标文件当前大小 {cur_size} 与 expected_offset {expected_offset} 不一致")
                    if base_sha256 is not None and before_sha != base_sha256:
                        raise ValueError(f"文件版本已变化，请回读原文：{target.name}")
                else:
                    if expected_offset is not None:
                        checked(expected_offset == 0, "新文件追加时 expected_offset 必须为 0")
                    if base_sha256 is not None:
                        raise ValueError(f"目标文件尚不存在，无法校验 base_sha256：{target}")
                    existing_raw = b""
                    cur_size = 0
                    before_sha = None
                chunk_bytes = _append_chunk(content, existing_raw, encoding_arg, target.name)
                chunk_sha = hashlib.sha256(chunk_bytes).hexdigest()
                combined = existing_raw + chunk_bytes
                after_sha = sha(combined)
                rel_disp = display_path(bound_root, target)
                if existed and before_sha == after_sha:
                    checked(file_version(target) == before_version, f"文件版本已变化，请回读原文：{target.name}")
                    post_etag = build_post_write_etag(target, after_sha)
                    return {
                        "ok": True,
                        "path": str(target),
                        "append": True,
                        "previous_bytes": cur_size,
                        "appended_bytes": 0,
                        "bytes": cur_size,
                        "next_offset": cur_size,
                        "sha256": after_sha,
                        "chunk_sha256": chunk_sha,
                        "post_etag": post_etag,
                        "_edit_through": [_build_edit_through_entry(
                            target, post_etag, full_overwrite=False, line_shifts=[], rel_path=rel_disp,
                        )],
                        "unchanged": True,
                    }
                append_shifts = _build_append_line_shifts(existing_raw, combined)
                summary = {"added": [rel_disp], "updated": [], "moved": [], "deleted": []} if before_sha is None else {
                    "added": [], "updated": [rel_disp], "moved": [], "deleted": [],
                }
                receipt_key = canonical_digest({
                    "op": "write_text_append",
                    "path": rel_disp,
                    "before": before_sha,
                    "after": after_sha,
                    "nonce": uuid.uuid4().hex,
                })
                res = commit_plan_locked(
                    bound_root,
                    [(target, before_sha, combined)],
                    receipt_key,
                    receipts,
                    atomic_json,
                    summary=summary,
                    session_meta=session_meta,
                    before_versions={target: before_version}, after_hashes={target: after_sha},
                )
                row = (res.get("files") or [{}])[0]
                post_etag = build_post_write_etag(target, after_sha)
                out = {
                    "ok": True,
                    "path": str(target),
                    "append": True,
                    "previous_bytes": cur_size,
                    "appended_bytes": len(chunk_bytes),
                    "bytes": len(combined),
                    "next_offset": len(combined),
                    "sha256": after_sha,
                    "chunk_sha256": chunk_sha,
                    "post_etag": post_etag,
                    "_edit_through": [_build_edit_through_entry(
                        target, post_etag, full_overwrite=False, line_shifts=append_shifts, rel_path=rel_disp,
                    )],
                    "checkpoint_id": res.get("checkpoint_id"),
                    "verified_readback": res.get("verified_readback"),
                }
                if row.get("backup"):
                    out["backup"] = row["backup"]
                return _attach_write_syntax_check(out, target, combined, root=bound_root, on_disk=not args.get("_background_diagnostics"))

        target = ordinary_write_path(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        ckpt_id, ckpt_bak = None, None
        with canonical_path_locks([target], lock_fn=locked, wait_seconds=12.0, busy_message="目标文件正在写入，请稍后重试"):
            check_write(revision)
            if target.exists():
                safe_node(target)
                checked(target.is_file(), f"目标不是普通文件：{target}")
                checked(target.stat().st_size <= MAX_WRITE_TEXT_APPEND_TOTAL_BYTES, "追加目标超过 16 MiB")
                existing_raw = target.read_bytes()
                cur_size = len(existing_raw)
                before_sha = hashlib.sha256(existing_raw).hexdigest()
                if expected_offset is not None:
                    checked(cur_size == expected_offset, f"目标文件当前大小 {cur_size} 与 expected_offset {expected_offset} 不一致")
                if base_sha256 is not None:
                    checked(before_sha == base_sha256, f"文件版本已变化，请回读原文：{target.name}")
            else:
                if expected_offset is not None:
                    checked(expected_offset == 0, "新文件追加时 expected_offset 必须为 0")
                if base_sha256 is not None:
                    raise ValueError(f"目标文件尚不存在，无法校验 base_sha256：{target}")
                existing_raw = b""
                cur_size = 0
            chunk_bytes = _append_chunk(content, existing_raw, encoding_arg, target.name)
            chunk_sha = hashlib.sha256(chunk_bytes).hexdigest()
            combined = existing_raw + chunk_bytes
            append_shifts = _build_append_line_shifts(existing_raw, combined)
            ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="write_text_append", record_create=True)
            check_write(revision)
            tmp_path = target.parent / f".{target.name}.{uuid.uuid4().hex[:8]}.tmp"
            try:
                with tmp_path.open("wb") as fh:
                    fh.write(combined)
                    fh.flush()
                    os.fsync(fh.fileno())
                _retry_win_lock(os.replace, tmp_path, target)
            finally:
                tmp_path.unlink(missing_ok=True)
            after_sha = hashlib.sha256(combined).hexdigest()
            if ckpt_id:
                _attach_prewrite_after_snapshot(ckpt_id, target, combined, after_sha)
            post_etag = build_post_write_etag(target, after_sha)
        out = {
            "ok": True,
            "path": str(target),
            "append": True,
            "previous_bytes": cur_size,
            "appended_bytes": len(chunk_bytes),
            "bytes": len(combined),
            "next_offset": len(combined),
            "sha256": after_sha,
            "chunk_sha256": chunk_sha,
            "post_etag": post_etag,
            "_edit_through": [_build_edit_through_entry(
                target, post_etag, full_overwrite=False, line_shifts=append_shifts,
            )],
        }
        if ckpt_id:
            out["checkpoint_id"] = ckpt_id
            out["backup"] = ckpt_bak
        return _attach_write_syntax_check(out, target, combined, root=bound_root, on_disk=not args.get("_background_diagnostics"))

    if expected_offset is not None:
        checked(expected_offset == 0, "非追加写入时 expected_offset 仅支持 0")
    preserve_bom = False
    if target.exists():
        safe_node(target)
        checked(target.is_file(), f"目标不是普通文件：{target}")
        checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
        if encoding_arg is None:
            try:
                with target.open("rb") as fh:
                    preserve_bom = fh.read(3) == codecs.BOM_UTF8
            except OSError:
                preserve_bom = False
    elif base_sha256 is not None:
        raise ValueError(f"目标文件尚不存在，无法校验 base_sha256：{target}")
    if encoding_arg is not None:
        encoded = content.encode(encoding_arg.strip())
    else:
        raw_utf8 = content.encode("utf-8")
        encoded = (codecs.BOM_UTF8 + raw_utf8) if (preserve_bom and not raw_utf8.startswith(codecs.BOM_UTF8)) else raw_utf8
    checked(len(encoded) <= MAX_WRITE_TEXT_BYTES, "write_text 内容超过 4 MiB 上限")

    if in_bound_project:
        from code_project import (commit_plan_locked, default_edit_receipts, file_hash, file_version,
                                  recover_overlapping_pending, sha)
        from project_space import display_path
        from worker import atomic_json, canonical_digest, read_json
        revision = access_revision()
        receipts = default_edit_receipts(bound_root)
        with canonical_path_locks([target], lock_fn=locked, wait_seconds=12.0, busy_message="目标文件正在写入，请稍后重试"):
            check_write(revision)
            recover_overlapping_pending(bound_root, receipts, [target], read_json, atomic_json, desktop=desktop)
            before_version = file_version(target)
            existed = target.exists()
            if existed:
                safe_node(target)
                checked(target.is_file(), f"目标不是普通文件：{target}")
                checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
                before_sha = file_hash(target)
                if base_sha256 is not None and before_sha != base_sha256:
                    raise ValueError(f"文件版本已变化，请回读原文：{target.name}")
            else:
                if base_sha256 is not None:
                    raise ValueError(f"目标文件尚不存在，无法校验 base_sha256：{target}")
                before_sha = None
            after_sha = sha(encoded)
            rel_disp = display_path(bound_root, target)
            if existed and before_sha == after_sha:
                checked(file_version(target) == before_version, f"文件版本已变化，请回读原文：{target.name}")
                post_etag = build_post_write_etag(target, after_sha)
                return {
                    "ok": True,
                    "path": str(target),
                    "bytes": len(encoded),
                    "sha256": after_sha,
                    "post_etag": post_etag,
                    "_edit_through": [_build_edit_through_entry(
                        target, post_etag, full_overwrite=False, line_shifts=[], rel_path=rel_disp,
                    )],
                    "unchanged": True,
                }
            summary = {"added": [rel_disp], "updated": [], "moved": [], "deleted": []} if before_sha is None else {
                "added": [], "updated": [rel_disp], "moved": [], "deleted": [],
            }
            receipt_key = canonical_digest({
                "op": "write_text",
                "path": rel_disp,
                "before": before_sha,
                "after": after_sha,
                "nonce": uuid.uuid4().hex,
            })
            res = commit_plan_locked(
                bound_root,
                [(target, before_sha, encoded)],
                receipt_key,
                receipts,
                atomic_json,
                summary=summary,
                session_meta=session_meta,
                before_versions={target: before_version}, after_hashes={target: after_sha},
            )
            row = (res.get("files") or [{}])[0]
            post_etag = build_post_write_etag(target, after_sha)
            out = {
                "ok": True,
                "path": str(target),
                "bytes": len(encoded),
                "sha256": after_sha,
                "post_etag": post_etag,
                "_edit_through": [_build_edit_through_entry(
                    target, post_etag, full_overwrite=True, line_shifts=[], rel_path=rel_disp,
                )],
                "checkpoint_id": res.get("checkpoint_id"),
                "verified_readback": res.get("verified_readback"),
            }
            if row.get("backup"):
                out["backup"] = row["backup"]
            return _attach_write_syntax_check(out, target, encoded, root=bound_root, on_disk=not args.get("_background_diagnostics"))

    ckpt_id, ckpt_bak = None, None
    with canonical_path_locks([target], lock_fn=locked, wait_seconds=12.0, busy_message="目标文件正在写入，请稍后重试"):
        if base_sha256 is not None:
            cur_sha = digest(target) if target.is_file() else None
            checked(cur_sha == base_sha256, f"文件版本已变化，请回读原文：{target.name}")
        if target.exists():
            safe_node(target)
            checked(target.is_file(), f"目标不是普通文件：{target}")
            checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
            ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="write_text", record_create=True)
        else:
            ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="write_text", record_create=True)
        receipt = publish(target, lambda staged: staged.write_bytes(encoded), overwrite=overwrite)
        if ckpt_id:
            _attach_prewrite_after_snapshot(ckpt_id, target, encoded, receipt.get("sha256"))
        post_etag = build_post_write_etag(target, receipt.get("sha256"))
    out = {
        "ok": True,
        **receipt,
        "post_etag": post_etag,
        "_edit_through": [_build_edit_through_entry(
            target, post_etag, full_overwrite=True, line_shifts=[],
        )],
    }
    if ckpt_id:
        out["checkpoint_id"] = ckpt_id
        out.setdefault("backup", ckpt_bak)
    return _attach_write_syntax_check(out, target, encoded, root=bound_root, on_disk=not args.get("_background_diagnostics"))


def read_bytes(args, desktop):
    with path_access_scope("read"):
        target = _file_path(args.get("path"), desktop, access="read")
        checked(target.exists(), f"找不到本机文件：{target}")
        with _readonly_symlink_scope():
            st = safe_node(target)
        checked(stat.S_ISREG(st.st_mode), f"目标不是普通文件：{target}")
        offset = args.get("offset", 0)
        limit = args.get("limit", args.get("length", 65536))
        checked(type(offset) is int and offset >= 0, "offset 需为非负整数")
        checked(type(limit) is int and 1 <= limit <= MAX_READ_BYTES_CHUNK,
                f"limit 需在 1–{MAX_READ_BYTES_CHUNK} 之间")
        with target.open("rb") as stream:
            total_bytes = os.fstat(stream.fileno()).st_size
            if offset < total_bytes:
                stream.seek(offset)
                chunk = stream.read(limit)
            else:
                chunk = b""
        next_offset = offset + len(chunk) if len(chunk) > 0 and (offset + len(chunk)) < total_bytes else None
        chunk_sha = hashlib.sha256(chunk).hexdigest()
        result = {
            "ok": True,
            "path": str(target),
            "filename": target.name,
            "name": target.name,
            "bytes": total_bytes,
            "total_bytes": total_bytes,
            "size": total_bytes,
            "chunk_bytes": len(chunk),
            "offset": offset,
            "next_offset": next_offset,
            "eof": next_offset is None,
            "has_more": next_offset is not None,
            "base64": base64.b64encode(chunk).decode("ascii"),
            "chunk_sha256": chunk_sha,
        }
        if offset == 0 and next_offset is None:
            result["sha256"] = chunk_sha
        return result


def write_bytes(args, desktop):
    with path_access_scope("write"):
        check_write()
        target = _file_path(args.get("path"), desktop, access="write")
        raw_b64 = None
        for key in ("content_base64", "base64", "data_b64", "content"):
            if args.get(key) is not None:
                raw_b64 = args.get(key)
                break
        checked(isinstance(raw_b64, str), "write_bytes 需要 Base64 字符串（content_base64 或 base64）")
        cleaned = re.sub(r"\s+", "", raw_b64)
        try:
            data = base64.b64decode(cleaned.encode("ascii"), validate=True) if cleaned else b""
        except (binascii.Error, ValueError, UnicodeEncodeError):
            raise ValueError("write_bytes 的 Base64 数据格式无效") from None
        checked(len(data) <= MAX_WRITE_BYTES_CHUNK, f"write_bytes 单次写入超过 {MAX_WRITE_BYTES_CHUNK // (1024 * 1024)} MiB 上限")
        overwrite = args.get("overwrite", False)
        append = args.get("append", False)
        expected_offset = args.get("expected_offset")
        checked(type(overwrite) is bool, "overwrite 需要布尔值")
        checked(type(append) is bool, "append 需要布尔值")
        if expected_offset is not None:
            checked(type(expected_offset) is int and expected_offset >= 0, "expected_offset 需为非负整数")
        if append:
            revision = access_revision()
            check_write(revision)
            target = ordinary_write_path(target)
            target.parent.mkdir(parents=True, exist_ok=True)
            ckpt_id, ckpt_bak = None, None
            with canonical_path_locks([target], lock_fn=locked, wait_seconds=12.0, busy_message="目标文件正在写入，请稍后重试"):
                if target.exists():
                    safe_node(target)
                    checked(target.is_file(), f"目标不是普通文件：{target}")
                    cur_size = target.stat().st_size
                    if expected_offset is not None:
                        checked(cur_size == expected_offset, f"目标文件当前大小 {cur_size} 与 expected_offset {expected_offset} 不一致")
                    ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="write_bytes_append", record_create=True)
                else:
                    if expected_offset is not None:
                        checked(expected_offset == 0, "新文件追加时 expected_offset 必须为 0")
                    ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="write_bytes_append", record_create=True)
                check_write(revision)
                with target.open("ab") as stream:
                    stream.write(data)
                    stream.flush()
                    os.fsync(stream.fileno())
                    new_size = os.fstat(stream.fileno()).st_size
                invalidate_read_windows(target)
            out = {
                "ok": True,
                "path": str(target),
                "appended_bytes": len(data),
                "bytes": new_size,
                "total_bytes": new_size,
                "chunk_sha256": hashlib.sha256(data).hexdigest(),
                "append": True,
            }
            if ckpt_id:
                out["checkpoint_id"] = ckpt_id
                out["backup"] = ckpt_bak
            return out
        if expected_offset is not None:
            checked(expected_offset == 0, "非追加写入时 expected_offset 仅支持 0")
        ckpt_id, ckpt_bak = None, None
        with canonical_path_locks([target], lock_fn=locked, wait_seconds=12.0, busy_message="目标文件正在写入，请稍后重试"):
            if target.exists():
                safe_node(target)
                checked(target.is_file(), f"目标不是普通文件：{target}")
                checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
                ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="write_bytes", record_create=True)
            else:
                ckpt_id, ckpt_bak = _save_prewrite_bak_checkpoint(target, args, reason="write_bytes", record_create=True)
            receipt = publish(target, lambda staged: staged.write_bytes(data), overwrite=overwrite)
            if ckpt_id:
                _attach_prewrite_after_snapshot(ckpt_id, target, data, receipt.get("sha256"))
            invalidate_read_windows(target)
        out = {"ok": True, **receipt, "total_bytes": receipt.get("bytes", len(data)), "append": False}
        if ckpt_id:
            out["checkpoint_id"] = ckpt_id
            out.setdefault("backup", ckpt_bak)
        return out


def make_directory(args, desktop):
    check_write()
    target = _file_path(args.get("path") or args.get("directory"), desktop)
    if target.exists():
        safe_node(target)
        checked(target.is_dir(), f"同名文件已存在，无法创建目录：{target}")
        return {"ok": True, "path": str(target), "created": False, "already_exists": True}
    target.mkdir(parents=True, exist_ok=True)
    checked(target.is_dir(), f"目录创建未确认：{target}")
    return {"ok": True, "path": str(target), "created": True}


_PLAIN_GREP_CURSOR_PREFIX = "grep1."
_MAX_GREP_OFFSET = 50000


def _encode_grep_cursor(offset, scope_hash):
    payload = json.dumps({"o": int(offset), "s": scope_hash}, separators=(",", ":")).encode("utf-8")
    return _PLAIN_GREP_CURSOR_PREFIX + base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_grep_cursor(cursor, expected_scope):
    raw = cursor[len(_PLAIN_GREP_CURSOR_PREFIX):]
    pad = "=" * (-len(raw) % 4)
    try:
        data = json.loads(base64.urlsafe_b64decode(raw + pad).decode("utf-8"))
    except (ValueError, binascii.Error, UnicodeDecodeError):
        raise ValueError("grep 续查游标 cursor 格式无效") from None
    checked(isinstance(data, dict) and data.get("s") == expected_scope, "续查的 grep 搜索范围已变化，请从头搜索")
    off = data.get("o")
    checked(type(off) is int and 0 <= off <= _MAX_GREP_OFFSET, "grep 续查游标偏移量无效")
    return off


def _format_grouped_grep(directory, payload, *, radius=0):
    """Aggregate grep hits by relative file path for high-density file-level summaries."""
    root_resolved = directory.resolve()
    root_posix = root_resolved.as_posix()
    matches = payload.get("matches") or []
    by_file = {}
    order = []
    for m in matches:
        rel = str(m.get("relative_path") or _compact_rel_path(m.get("path", ""), root_resolved))
        if rel not in by_file:
            by_file[rel] = []
            order.append(rel)
        entry = {"line": m.get("line"), "text": m.get("text", "")}
        if radius and "context" in m:
            entry["context"] = m["context"]
        by_file[rel].append(entry)
    groups = [{"file": rel, "count": len(by_file[rel]), "matches": by_file[rel]} for rel in order]
    out = {k: v for k, v in payload.items() if k != "matches"}
    out["root"] = root_posix
    out["group_by_file"] = True
    out["files_matched"] = len(groups)
    out["groups"] = groups
    return out


def grep_files(args, desktop):
    with path_access_scope("read"):
        return _grep_files_impl(args, desktop)


def _grep_files_impl(args, desktop):
    from project_search import (SearchTimeout, _rg_multiline_pattern, decode_text, find_rg,
                                ordered_rg_hits, project_glob, rg_base_with_glob, rg_output)

    raw_dir = args.get("directory") or args.get("path")
    checked(isinstance(raw_dir, str) and raw_dir.strip(), "grep 需要 directory（或 path）目录路径")
    target = _file_path(raw_dir, desktop, recursive=False, access="read")
    single = target.is_file()
    if single:
        if _is_staged_user_input_file(target):
            supplied = Path(raw_dir.strip())
            checked(supplied == target and supplied.parent == state_directory() / ".inputs",
                    "暂存输入须直接指定 .inputs 中的普通文件")
            st = supplied.lstat()
            checked(not is_blocked_reparse(st), "请指定普通文件或文件夹")
        else:
            with _readonly_symlink_scope():
                st = safe_node(target, access="read")
        checked(stat.S_ISREG(st.st_mode) and st.st_size <= MAX_READ_TEXT_BYTES, "单文件 grep 需为 16 MiB 以内的普通文件")
        directory = target.parent
    else:
        directory = _file_path(raw_dir, desktop, recursive=True, access="read")
        checked(directory.is_dir(), f"找不到要搜索的目录：{directory}")
        with _readonly_symlink_scope(directory):
            safe_node(directory)

    used_keyword_alias = args.get("pattern") is None and (args.get("keyword") is not None or args.get("query") is not None)
    pattern_text = args.get("pattern") if args.get("pattern") is not None else (args.get("keyword") if args.get("keyword") is not None else args.get("query"))
    checked(isinstance(pattern_text, str) and 1 <= len(pattern_text) <= 256, "pattern（或 keyword）需要 1–256 个字符")
    if used_keyword_alias:
        args = {**args, "pattern": pattern_text}
    use_regex = args.get("regex", True)
    checked(type(use_regex) is bool, "regex 需要布尔值")
    max_matches = args.get("max_matches", args.get("limit", 50))
    checked(type(max_matches) is int and 1 <= max_matches <= 200, "max_matches 需在 1–200 之间")
    matches_glob = project_glob(args.get("glob"))

    from document_grep import AUTO_CURSOR, FORMATS, document_types, grep_documents, grep_mixed, small_document_folder
    if single:
        checked(not document_types(args) and args.get("content_scope") != "text_and_documents", "单文件 grep 仅支持文本范围")
    if args.get("content_scope") == "text_and_documents":
        return grep_mixed(args, directory, matches_glob, max_matches)
    checked(not str(args.get("cursor", "")).startswith("mix1."), "混合正文续查需沿用原有范围")
    formats = document_types(args)
    cursor = args.get("cursor")
    plain_cursor = isinstance(cursor, str) and cursor.startswith(_PLAIN_GREP_CURSOR_PREFIX)
    auto_cursor = isinstance(cursor, str) and cursor.startswith(AUTO_CURSOR)
    scope_filters = {"content_scope", "glob", "extensions", "depth", "sort_by", "scan_mode",
                     "offset", "modified_after", "group_by_file"}
    if not used_keyword_alias:
        scope_filters.add("keyword")
    infer_scope = not single and not scope_filters.intersection(args) and bool(pattern_text.strip())
    if auto_cursor:
        checked(infer_scope, "续查的搜索范围已变化，请从头搜索")
        snapshot = small_document_folder(directory)
        checked(snapshot, "续查的目录已变化，请从头搜索")
        return grep_documents({**args, "cursor": cursor[len(AUTO_CURSOR):]}, directory, FORMATS,
                              None, max_matches, folder_snapshot=snapshot)
    if formats:
        return grep_documents(args, directory, formats, matches_glob, max_matches)

    radius = args.get("context", args.get("context_lines", 0))
    checked(type(radius) is int and 0 <= radius <= 8, "context / context_lines 需在 0–8 之间")
    multiline = args.get("multiline", False)
    hidden = args.get("hidden", False)
    case_sensitive = args.get("case_sensitive", False)
    files_with_matches = args.get("files_with_matches", False)
    group_by_file = args.get("group_by_file", False)
    checked(
        type(multiline) is bool and type(hidden) is bool
        and type(case_sensitive) is bool and type(files_with_matches) is bool
        and type(group_by_file) is bool,
        "multiline、hidden、case_sensitive、files_with_matches 和 group_by_file 需要布尔值",
    )
    grep_scope_hash = hashlib.sha256(json.dumps([
        str(target.resolve()), pattern_text, use_regex, args.get("glob"),
        multiline, hidden, case_sensitive, files_with_matches,
    ], ensure_ascii=True).encode("ascii")).hexdigest()[:24]
    raw_offset = args.get("offset")
    if plain_cursor:
        checked(raw_offset is None, "cursor 与 offset 二选一")
        offset = _decode_grep_cursor(cursor, grep_scope_hash)
    else:
        offset = 0 if raw_offset is None else raw_offset
        checked(type(offset) is int and 0 <= offset <= _MAX_GREP_OFFSET, f"offset 需在 0–{_MAX_GREP_OFFSET} 之间")

    def plain_result(engine, hits, truncated, *, readable=True):
        if infer_scope and "cursor" not in args and offset == 0 and not hits and not truncated and readable:
            snapshot = small_document_folder(directory)
            if snapshot:
                return grep_documents(args, directory, FORMATS, None, max_matches, folder_snapshot=snapshot)
        next_off = (offset + len(hits)) if truncated else None
        out = {
            "ok": True,
            "engine": engine,
            "directory": str(directory),
            "pattern": pattern_text,
            "matches": hits,
            "total": len(hits),
            "offset": offset,
            "limit": max_matches,
            "next_offset": next_off,
            "has_more": bool(truncated),
            "truncated": truncated,
        }
        if next_off is not None:
            out["next_cursor"] = _encode_grep_cursor(next_off, grep_scope_hash)
        return out

    re_flags = 0 if case_sensitive else re.IGNORECASE
    if multiline:
        re_flags |= re.MULTILINE | re.DOTALL
    try:
        compiled = re.compile(pattern_text if use_regex else re.escape(pattern_text), re_flags)
    except re.error as exc:
        raise ValueError(f"正则表达式无效：{exc}") from exc

    target_in_git = any(p.casefold() == ".git" for p in directory.parts)
    exe = None if target_in_git else find_rg()
    if exe:
        try:
            base_cmd, _, is_positive_glob = rg_base_with_glob(exe, args.get("glob"), hidden=hidden)
            gitignore_matcher = GitIgnoreMatcher(directory) if is_positive_glob and not single else None
            # No single file can supply more than the requested prefix and its lookahead.
            per_file = 1 if files_with_matches else offset + max_matches + 1
            command = base_cmd + ["--json", "--max-count", str(per_file),
                                  "--max-filesize", "16M" if single else "8M", "--crlf"]
            command.append("--case-sensitive" if case_sensitive else "-i")
            rg_pattern = pattern_text
            rg_use_regex = use_regex
            if multiline:
                command.append("--multiline")
                rg_pattern, rg_use_regex = _rg_multiline_pattern(pattern_text, use_regex)
            if not rg_use_regex:
                command.append("--fixed-strings")
            if radius and not files_with_matches:
                command.extend(["--context", str(radius)])
            command.extend(["-e", rg_pattern, "--", target.name if single else "."])
            def authorize(rel):
                if single:
                    return target.name if rel == target.name and (not matches_glob or matches_glob(Path(rel))) else None
                if gitignore_matcher and gitignore_matcher.is_ignored(rel, is_dir=False):
                    return None
                absolute = (directory / rel).resolve()
                if absolute.is_relative_to(directory) and not is_read_blocked_path(absolute):
                    return rel
                return None
            with rg_output(command, directory) as stream:
                rows = ordered_rg_hits(stream, authorize, offset + max_matches + 1,
                                       radius=radius, files_only=files_with_matches)
            hits = rows[offset:offset + max_matches]
            truncated = len(rows) > offset + max_matches
        except SearchTimeout:
            raise
        except (OSError, ValueError):
            # Fallback to pure Python search if rg fails to spawn or rejects syntax.
            pass
        else:
            res = plain_result("rg", hits, truncated)
            if files_with_matches:
                res["files"] = [h["relative_path"] for h in hits]
            if group_by_file and not files_with_matches:
                return _format_grouped_grep(directory, res, radius=radius)
            return _format_compact_grep(directory, res, radius=radius, files_with_matches=files_with_matches)

    omit = set(DEFAULT_OMIT_DIRS)
    if target_in_git:
        omit.discard(".git")
    hits = []
    seen_count = 0
    truncated = False
    deadline = time.monotonic() + 6.0
    visited = 0
    readable = True
    root_rules = () if single else load_gitignore_rules(directory, base_rel="")
    queue = deque([(directory, "", root_rules)])
    visited_dirs = set()
    try:
        visited_dirs.add(os.path.normcase(os.path.realpath(str(directory))))
    except OSError:
        pass
    with _readonly_symlink_scope(directory) as ro_scope:
        while queue and not truncated:
            if time.monotonic() > deadline or visited >= 8000:
                truncated = True
                break
            folder, rel_prefix, folder_rules = queue.popleft()
            try:
                entries = [target] if single else sorted(os.scandir(folder), key=lambda e: e.name.casefold())
            except OSError:
                readable = False
                continue
            for entry in entries:
                if time.monotonic() > deadline or visited >= 8000:
                    truncated = True
                    break
                visited += 1
                try:
                    meta = entry.stat(follow_symlinks=False)
                    reparse_strict = is_blocked_reparse(meta, allow_autonomous=False)
                    entry_path = target if single else Path(entry.path)
                    if not single and is_read_blocked_path(entry_path):
                        continue
                    if reparse_strict:
                        if ro_scope is not None and _is_benign_reparse_link(meta):
                            real_target = Path(os.path.realpath(str(entry_path))).resolve(strict=True)
                            ordinary_read_path(real_target)
                            if not real_target.is_relative_to(ro_scope):
                                continue
                            meta = entry.stat(follow_symlinks=True)
                        elif not is_blocked_reparse(meta, allow_autonomous=True):
                            ordinary_read_path(entry_path)
                            meta = entry.stat(follow_symlinks=True)
                        else:
                            continue
                    rel = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                    is_dir = stat.S_ISDIR(meta.st_mode)
                    if is_dir and is_default_omit_dir(entry.name, omit_dirs=omit):
                        continue
                    if not single and not hidden and entry.name.startswith(".") and not target_in_git:
                        continue
                    if folder_rules and is_ignored(rel, entry.name, is_dir, folder_rules):
                        continue
                    if is_dir:
                        try:
                            real_dir = os.path.normcase(os.path.realpath(str(entry_path)))
                        except OSError:
                            real_dir = None
                        if real_dir is None or real_dir not in visited_dirs:
                            if real_dir is not None:
                                visited_dirs.add(real_dir)
                            child_rules = extend_rules(folder_rules, entry_path, rel)
                            queue.append((entry_path, rel, child_rules))
                        continue
                    if not stat.S_ISREG(meta.st_mode) or meta.st_size > (MAX_READ_TEXT_BYTES if single else 8 * 1024 * 1024):
                        continue
                    if matches_glob and not matches_glob(Path(rel)):
                        continue
                    text = decode_text(entry_path.read_bytes()).replace("\r\n", "\n").replace("\r", "\n")
                    if multiline:
                        lines = text.splitlines()
                        for m in compiled.finditer(text):
                            if files_with_matches:
                                if seen_count < offset:
                                    seen_count += 1
                                elif len(hits) >= max_matches:
                                    truncated = True
                                else:
                                    seen_count += 1
                                    hits.append({"relative_path": rel})
                                break
                            if seen_count < offset:
                                seen_count += 1
                                continue
                            if len(hits) >= max_matches:
                                truncated = True
                                break
                            seen_count += 1
                            line_no = text.count("\n", 0, m.start()) + 1
                            hit = {
                                "relative_path": rel,
                                "line": line_no,
                                "text": m.group(0).strip()[:600],
                            }
                            if radius and lines:
                                lo = max(1, line_no - radius)
                                hi = min(len(lines), line_no + radius)
                                hit["context"] = [{"line": n, "text": lines[n - 1][:600]} for n in range(lo, hi + 1)]
                            hits.append(hit)
                        if truncated:
                            break
                        continue
                    lines = text.splitlines()
                    for line_no, line in enumerate(lines, 1):
                        if compiled.search(line):
                            if files_with_matches:
                                if seen_count < offset:
                                    seen_count += 1
                                elif len(hits) >= max_matches:
                                    truncated = True
                                else:
                                    seen_count += 1
                                    hits.append({"relative_path": rel})
                                break
                            if seen_count < offset:
                                seen_count += 1
                                continue
                            if len(hits) >= max_matches:
                                truncated = True
                                break
                            seen_count += 1
                            hit = {
                                "relative_path": rel,
                                "line": line_no,
                                "text": line.strip()[:600],
                            }
                            if radius:
                                lo = max(1, line_no - radius)
                                hi = min(len(lines), line_no + radius)
                                hit["context"] = [{"line": n, "text": lines[n - 1][:600]} for n in range(lo, hi + 1)]
                            hits.append(hit)
                    if truncated:
                        break
                except OSError:
                    readable = False
                    continue
                except (ValueError, UnicodeDecodeError):
                    continue

    res = plain_result("python", hits, truncated, readable=readable)
    if files_with_matches:
        res["files"] = [h["relative_path"] for h in hits]
    if group_by_file and not files_with_matches:
        return _format_grouped_grep(directory, res, radius=radius)
    return _format_compact_grep(directory, res, radius=radius, files_with_matches=files_with_matches)


def symbols_outline(args, desktop):
    from code_project import extract_symbols, extract_symbols_many
    with path_access_scope("read"):
        if "paths" in args and args.get("paths") is not None:
            checked("path" not in args or args.get("path") is None, "paths 与 path 二选一")
            def _resolve_one(raw):
                p = _file_path(raw, desktop, recursive=False, access="read")
                with _readonly_symlink_scope():
                    safe_node(p)
                return p
            return extract_symbols_many(
                args["paths"],
                root=current_root.get(),
                query=args.get("query"),
                limit=args.get("limit", 400),
                resolve_fn=_resolve_one,
            )
        raw_target = args.get("path") or args.get("directory")
        checked(isinstance(raw_target, str) and raw_target.strip(), "symbols 需要文件或目录路径 path（或 paths 列表）")
        target = _file_path(raw_target, desktop, recursive=False, access="read")
        checked(target.exists(), f"找不到本机文件或目录：{target}")
        with _readonly_symlink_scope():
            safe_node(target)
        return extract_symbols(
            target,
            root=current_root.get(),
            query=args.get("query"),
            limit=args.get("limit", 200),
            max_files=args.get("max_files", 50),
        )


_BULK_TEXT_DOC_EXTS = frozenset({
    ".md", ".markdown", ".txt", ".rst", ".adoc", ".org",
    ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".xml", ".html", ".htm", ".css", ".scss", ".less",
    ".csv", ".tsv", ".log", ".sh", ".ps1", ".bat", ".cmd",
})
_BULK_MD_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")
_BULK_INI_SECTION_RE = re.compile(r"^\[([^\[\]]{1,80})\]$")
_BULK_YAML_KEY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_.-]{0,60})\s*:")


def _extract_doc_headings(ext, text, *, max_headings=6):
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
            m = _BULK_MD_HEADING_RE.match(st)
            if m:
                _add(m.group(2))
        elif ext in (".toml", ".ini", ".cfg", ".conf"):
            m = _BULK_INI_SECTION_RE.match(st)
            if m:
                _add(m.group(1))
        elif ext in (".yaml", ".yml"):
            if not line.startswith((" ", "\t", "#", "-")):
                m = _BULK_YAML_KEY_RE.match(line)
                if m:
                    _add(m.group(1))
        else:
            m = _BULK_MD_HEADING_RE.match(st)
            if m:
                _add(m.group(2))
        if len(headings) >= max_headings:
            break
    return headings


def bulk_summary(args, desktop):
    """High-density directory map: summarize 100-500 files in 1 call (rel path, size, lines, top headings/symbols/exports)."""
    with path_access_scope("read"):
        return _bulk_summary_impl(args, desktop)


def _bulk_summary_impl(args, desktop):
    from code_project import SymbolIndex, _SYMBOL_EXT_LANG, _resolve_symidx_root
    from project_search import project_glob

    raw_target = args.get("path") or args.get("directory") or args.get("cwd")
    if raw_target is None and current_root.get() is not None:
        raw_target = "."
    checked(isinstance(raw_target, str) and raw_target.strip(), "bulk_summary 需要目录，例如 {\"action\":\"bulk_summary\",\"cwd\":\".\"}")
    directory = _file_path(raw_target, desktop, recursive=True, access="read")
    checked(directory.exists(), f"找不到本机目录：{directory}")
    with _readonly_symlink_scope(directory):
        st_root = safe_node(directory)
    checked(stat.S_ISDIR(st_root.st_mode), f"bulk_summary 目标不是目录：{directory}")

    max_files = args.get("max_files", 200)
    checked(type(max_files) is int and 1 <= max_files <= 500, "max_files 需在 1–500 之间")
    depth = args.get("depth", 8)
    checked(type(depth) is int and 1 <= depth <= 32, "depth 需在 1–32 之间")
    offset = args.get("offset", 0)
    checked(type(offset) is int and 0 <= offset < 2**31, "offset 需为非负整数")
    raw_limit = args.get("limit")
    if raw_limit is None:
        byte_budget = 24000
    else:
        checked(type(raw_limit) is int and 1 <= raw_limit <= MAX_READ_BYTES_CHUNK, f"limit 需在 1–{MAX_READ_BYTES_CHUNK} 之间")
        byte_budget = max(1024, raw_limit)
    hidden = args.get("hidden", False)
    checked(type(hidden) is bool, "hidden 需要布尔值")
    glob_pat = args.get("glob")
    matches_glob = project_glob(glob_pat) if (isinstance(glob_pat, str) and glob_pat.strip()) else None
    raw_exts = args.get("extensions")
    ext_filter = None
    if raw_exts is not None:
        checked(isinstance(raw_exts, list) and all(isinstance(e, str) and e.strip() for e in raw_exts), "extensions 需要扩展名列表")
        ext_filter = {("." + e.strip().lstrip(".")).lower() for e in raw_exts}

    root_rules = load_gitignore_rules(directory, base_rel="")
    queue = deque([(directory, "", 0, root_rules)])
    visited_dirs = set()
    try:
        visited_dirs.add(os.path.normcase(os.path.realpath(str(directory))))
    except OSError:
        pass

    discovered = []
    scan_policy = effective_runtime_policy()
    scan_truncated = False
    deadline = time.monotonic() + 8.0
    max_discover = max(offset + max_files + 1, 2500)

    with _readonly_symlink_scope(directory) as ro_scope:
        while queue:
            if time.monotonic() > deadline or len(discovered) >= max_discover:
                scan_truncated = True
                break
            folder, rel_prefix, cur_depth, folder_rules = queue.popleft()
            try:
                entries = sorted(os.scandir(folder), key=lambda e: (not e.is_dir(follow_symlinks=False), e.name.casefold()))
            except OSError:
                continue
            for entry in entries:
                if time.monotonic() > deadline or len(discovered) >= max_discover:
                    scan_truncated = True
                    break
                try:
                    meta = entry.stat(follow_symlinks=False)
                    reparse_strict = is_blocked_reparse(meta, allow_autonomous=False)
                    ep = Path(entry.path)
                    if is_read_blocked_path(ep, include_dotenv=True, policy=scan_policy):
                        continue
                    if reparse_strict:
                        if ro_scope is not None and _is_benign_reparse_link(meta):
                            real_target = Path(os.path.realpath(str(ep))).resolve(strict=True)
                            ordinary_read_path(real_target, policy=scan_policy)
                            if not real_target.is_relative_to(ro_scope):
                                continue
                            if is_read_blocked_path(real_target, include_dotenv=True, policy=scan_policy):
                                continue
                            meta = entry.stat(follow_symlinks=True)
                        elif not is_blocked_reparse(meta, allow_autonomous=True):
                            ordinary_read_path(ep, policy=scan_policy)
                            meta = entry.stat(follow_symlinks=True)
                        else:
                            continue
                    rel = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                    is_dir = stat.S_ISDIR(meta.st_mode)
                    if is_dir and is_default_omit_dir(entry.name):
                        continue
                    if not hidden and entry.name.startswith("."):
                        continue
                    if folder_rules and is_ignored(rel, entry.name, is_dir, folder_rules):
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
                                child_rules = extend_rules(folder_rules, ep, rel)
                                queue.append((ep, rel, cur_depth + 1, child_rules))
                        continue
                    if not stat.S_ISREG(meta.st_mode):
                        continue
                    ext = ep.suffix.lower()
                    if ext_filter is not None and ext not in ext_filter:
                        continue
                    if matches_glob is not None and not matches_glob(Path(rel)):
                        continue
                    discovered.append((rel, ep, meta.st_size, meta.st_mtime_ns, ext))
                except (OSError, ValueError):
                    continue

    discovered.sort(key=lambda item: item[0].casefold())
    total_discovered = len(discovered)

    idx = SymbolIndex(_resolve_symidx_root(directory, current_root.get()))
    dir_res = Path(directory).resolve()
    scope_prefix = "" if dir_res == idx.root else dir_res.relative_to(idx.root).as_posix()
    idx.prefetch(f"{scope_prefix}/{rel}" if scope_prefix else rel for rel, *_ in discovered[offset:offset+max_files])

    rows = []
    used_bytes = 280
    budget_hit = False

    for rel, ep, fsize, fmtime_ns, ext in discovered[offset:]:
        if len(rows) >= max_files:
            break
        if time.monotonic() > deadline:
            scan_truncated = True
            break
        row = {"path": rel, "size": fsize}
        is_code = ext in _SYMBOL_EXT_LANG
        is_doc_text = ext in _BULK_TEXT_DOC_EXTS
        try:
            if is_code or is_doc_text:
                rel_idx = f"{scope_prefix}/{rel}" if scope_prefix else rel
                idx_entry, _hit = idx.get_or_parse(
                    ep,
                    rel_path=rel_idx,
                    st_mtime_ns=fmtime_ns,
                    st_size=fsize,
                    include_headings=not is_code or ext in (".md", ".markdown"),
                )
                if not idx_entry.get("binary"):
                    if "truncated_at_bytes" in idx_entry:
                        row["truncated_at_bytes"] = idx_entry["truncated_at_bytes"]
                    if idx_entry.get("line_count") is not None:
                        row["lines"] = idx_entry["line_count"]
                    if is_code:
                        sym_items = idx_entry.get("symbols") or []
                        top_syms = []
                        seen_s = set()
                        for it in sym_items:
                            nm = str(it.get("name") or "").strip()
                            if not nm or nm in seen_s:
                                continue
                            seen_s.add(nm)
                            top_syms.append(nm[:40])
                            if len(top_syms) >= 6:
                                break
                        if top_syms:
                            row["symbols"] = top_syms
                        exports = list(idx_entry.get("exports") or [])[:5]
                        if exports:
                            row["exports"] = exports
                    if ext in (".md", ".markdown") or not is_code:
                        headings = list(idx_entry.get("headings") or [])[:5]
                        if headings:
                            row["headings"] = headings
        except (OSError, ValueError):
            pass
        row_bytes = len(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) + 2
        if rows and used_bytes + row_bytes > byte_budget:
            budget_hit = True
            break
        rows.append(row)
        used_bytes += row_bytes

    if not scan_truncated and matches_glob is None and ext_filter is None:
        all_seen = {(f"{scope_prefix}/{r}" if scope_prefix else r) for r, *_ in discovered}
        idx.prune_missing(all_seen, scope_prefix=scope_prefix)
    idx.commit()

    next_idx = offset + len(rows)
    has_more = budget_hit or scan_truncated or (next_idx < total_discovered)
    return {
        "ok": True,
        "action": "bulk_summary",
        "directory": str(directory),
        "total_discovered": total_discovered,
        "returned": len(rows),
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


def files(args, desktop):
    if args.get("_receipt_only") is True:
        original = {k: v for k, v in args.items() if k != "_receipt_only"}
        receipt = read_action_receipt("files", original)
        if (receipt.get("dispatch_state") == "possibly_dispatched"
                and args.get("action") == "write_text" and not args.get("append") and isinstance(args.get("content"), str)):
            target = _file_path(args.get("path"), desktop)
            expected = args["content"].encode("utf-8")
            if len(expected) <= MAX_WRITE_TEXT_BYTES and target.is_file():
                safe_node(target)
                checksum = hashlib.sha256(expected).hexdigest()
                if target.stat().st_size == len(expected) and digest(target) == checksum:
                    return {"ok": True, "request_id": args["request_id"], "path": str(target), "bytes": len(expected),
                            "sha256": checksum, "verification_state": "effect_verified", "original_receipt_available": False}
        return receipt
    action = args["action"]
    if action == "read_text":
        return read_text(args, desktop)
    if action == "read_ranges":
        return read_ranges(args, desktop)
    if action == "read_bytes":
        return read_bytes(args, desktop)
    if action == "grep":
        return grep_files(args, desktop)
    if action == "symbols":
        return symbols_outline(args, desktop)
    if action == "bulk_summary":
        return bulk_summary(args, desktop)
    if action == "write_text":
        return write_once("files", args, lambda: write_text(args, desktop))
    if action == "write_bytes":
        return write_once("files", args, lambda: write_bytes(args, desktop))
    if action == "mkdir":
        return write_once("files", args, lambda: make_directory(args, desktop))
    if action in ("list","find"):
        path = args.get("path", args.get("directory"))
        checked(isinstance(path, str) and path.strip(), f"{action} 需要目录路径 path（也可使用 directory）")
        with path_access_scope("read"):
            return listing(_file_path(path, desktop, access="read"), args)
    if action in ("archive_list","extract"):
        if action == "archive_list":
            with path_access_scope("read"):
                src = _file_path(args.get("path") or args.get("source"), desktop, access="read")
                return unpack(src, args, desktop)
        src = _file_path(args.get("path") or args.get("source"), desktop, access="read")
        return write_once("files", args, lambda: unpack(src, args, desktop))
    if action == "compress":
        return write_once("files",args,lambda:compress(args,desktop))
    checked(action in ("copy","move","rename","trash"), "未知文件操作")
    return write_once("files",args,lambda:organize(args,desktop))
