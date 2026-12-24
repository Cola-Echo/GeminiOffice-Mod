"""Locate finished office documents directly in the user's Windows inbox folders."""
import datetime as dt
import os
import stat
import winreg
from pathlib import Path

from project_space import (binding_file, current_root, folder_key, is_blocked_reparse,
                           is_credential_path, local_path, state_directory)


TEXT_INPUTS = {".txt", ".md", ".log", ".json", ".jsonl", ".xml", ".yaml", ".yml"}
DOCUMENT_TYPES = {".xlsx", ".xlsm", ".xls", ".csv", ".tsv", ".docx", ".doc",
                  ".pdf", ".pptx", ".ppt", ".html", ".htm",".png",".jpg",".jpeg",".webp",".bmp",".tif",".tiff",".parquet"} | TEXT_INPUTS
CODE_AND_MEDIA_TYPES = {
    ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".cc",
    ".cs", ".java", ".kt", ".swift", ".rb", ".php", ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd",
    ".sql", ".graphql", ".proto", ".css", ".scss", ".less", ".vue", ".svelte", ".astro", ".dockerfile",
    ".env", ".gitignore", ".editorconfig", ".lock", ".cfg", ".conf", ".properties", ".rst", ".tex",
    ".mp3", ".mp4", ".wav", ".flac", ".ogg", ".m4a", ".aac", ".mkv", ".mov", ".avi", ".webm", ".wasm",
}
JOB_FILE_TYPES = DOCUMENT_TYPES | CODE_AND_MEDIA_TYPES | {
    ".zip", ".7z", ".tar", ".gz", ".bz2", ".sqlite", ".sqlite3", ".db",
    ".ini", ".toml", ".rtf", ".odt", ".ods", ".odp", ".geojson", ".svg", ".py",
}
SKIP_ATTRIBUTES = stat.FILE_ATTRIBUTE_HIDDEN | stat.FILE_ATTRIBUTE_SYSTEM


def _in_bound_workspace(path, root=None):
    active_root = root if root is not None else current_root.get()
    if active_root is None:
        return False
    try:
        return Path(path).resolve().is_relative_to(Path(active_root).resolve())
    except OSError:
        return False


def is_allowed_workspace_file(path, root=None):
    """Inside a bound workspace, abolish JOB_FILE_TYPES and ordinary dotfile bans while locking credential redlines."""
    candidate = Path(path)
    if ".." in candidate.parts or any(p.startswith("~$") for p in candidate.parts[1:]):
        return False
    if is_credential_path(candidate):
        return False
    return _in_bound_workspace(candidate, root=root)


def _is_skipped(info):
    return bool(getattr(info, "st_file_attributes", 0) & SKIP_ATTRIBUTES) or is_blocked_reparse(info)


def downloads_folder():
    path = os.getenv("GEMINI_OFFICE_DOWNLOADS")
    if not path:
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders") as key:
                path, _ = winreg.QueryValueEx(key, "{374DE290-123F-4565-9164-39C4925E467B}")
            path = os.path.expandvars(path)
        except FileNotFoundError:
            path = Path.home() / "Downloads"
    return Path(path)


def location_root(location, desktop):
    if location not in ("downloads", "desktop"):
        raise ValueError("location 使用 downloads（下载）或 desktop（桌面）")
    folder = downloads_folder() if location == "downloads" else desktop
    # Respect Windows folder redirection and retain the local-drive contract.
    path = local_path(str(folder.resolve(strict=True)))
    if not path.is_dir() or not path.is_absolute():
        raise ValueError("找不到该 Windows 资料目录")
    return path


def is_document(name, extensions=DOCUMENT_TYPES, *, allow_workspace_all=False):
    if allow_workspace_all:
        return bool(name) and not name.startswith("~$") and not is_credential_path(name)
    return not name.startswith((".", "~$")) and Path(name).suffix.lower() in extensions


def regular_document(info):
    return stat.S_ISREG(info.st_mode) and not _is_skipped(info)


def _regular_workspace_file(info):
    return stat.S_ISREG(info.st_mode) and not is_blocked_reparse(info)


def explicit_office_file(value, extensions=None, *, root=None):
    from project_space import ordinary_path
    path = local_path(value)
    ordinary_path(path)
    if is_credential_path(path):
        raise ValueError("禁止访问受保护的高敏凭据目录或文件")
    in_workspace = _in_bound_workspace(path, root=root)
    if in_workspace:
        if not path.is_absolute() or any(p == ".." or p.startswith("~$") for p in path.parts[1:]):
            raise ValueError("请给出工作区内的普通本机文件完整路径")
        if not _regular_workspace_file(path.lstat()) or any(is_blocked_reparse(p.lstat()) for p in path.parents):
            raise ValueError("工作区文件需要是普通本机文件")
        return path.resolve(strict=True)
    extensions = extensions or {".xls", ".xlsx", ".xlsm", ".csv", ".tsv", ".doc", ".docx", ".pdf", ".pptx",
                  ".png",".jpg",".jpeg",".webp",".bmp",".tif",".tiff",".parquet"} | TEXT_INPUTS
    if not path.is_absolute() or path.suffix.lower() not in extensions or any(
            p == ".." or p.startswith((".", "~$")) for p in path.parts[1:]):
        raise ValueError("请在消息中给出一个普通办公文件的完整本机路径")
    if not regular_document(path.lstat()) or any(is_blocked_reparse(p.lstat()) for p in path.parents):
        raise ValueError("外部资料需要是普通本机文件")
    return path.resolve(strict=True)


def input_grant(root, path):
    return state_directory() / ".project-inputs" / folder_key(root) / folder_key(path)


def output_grant(root, path):
    return state_directory() / ".project-publications" / folder_key(root) / folder_key(path)


def explicit_output(value, *, root=None):
    from project_space import ordinary_path
    path = local_path(value)
    ordinary_path(path)
    if is_credential_path(path):
        raise ValueError("禁止写入受保护的高敏凭据目录或文件")
    in_workspace = _in_bound_workspace(path, root=root)
    if in_workspace:
        if (not path.is_absolute() or ".." in path.parts or any(p.startswith("~$") for p in path.parts[1:])
                or not path.parent.is_dir() or path.resolve() != path
                or (path.exists() and not _regular_workspace_file(path.lstat()))):
            raise ValueError("请指定已有工作区文件夹中的有效输出文件路径")
        return path
    if (not path.is_absolute() or path.suffix.lower() not in JOB_FILE_TYPES
            or ".." in path.parts or not path.parent.is_dir() or path.resolve() != path
            or path.exists() and not regular_document(path.lstat())):
        raise ValueError("请指定已有本机文件夹中的成品路径")
    return path


def allowed_named_output(root, value):
    path = explicit_output(value, root=root)
    if not output_grant(root, path).is_file():
        raise ValueError("请在项目消息中写“另存为”及完整文件路径，或在项目面板添加协作文件夹")
    return path


def remember_named_inputs(root, paths, outputs=None):
    import json
    key = folder_key(root)
    binding = json.loads(binding_file(key[:20]).read_text(encoding="utf-8"))
    if binding.get("key") != key or binding.get("root") != str(root) or not isinstance(paths, list) or not 1 <= len(paths) <= 12:
        raise ValueError("外部资料需要绑定到当前项目")
    if outputs is None:
        outputs = []
    if not isinstance(outputs, list) or any(value not in paths for value in outputs):
        raise ValueError("成品路径必须来自本条消息")
    for value in outputs:
        try:
            path = explicit_output(value, root=root)
        except (OSError, ValueError):
            continue
        grant = output_grant(root, path)
        grant.parent.mkdir(parents=True, exist_ok=True)
        grant.touch(exist_ok=True)
    accepted = 0
    for value in paths:
        try:
            path = explicit_office_file(value, root=root)
        except (OSError, ValueError):
            continue
        if not path.is_relative_to(root):
            grant = input_grant(root, path)
            grant.parent.mkdir(parents=True, exist_ok=True)
            grant.touch(exist_ok=True)
            accepted += 1
    return {"ok": True, "accepted": accepted}


def allowed_named_input(root, value):
    path = explicit_office_file(value, root=root)
    if not input_grant(root, path).is_file() and not output_grant(root, path).is_file():
        raise ValueError("路径超出当前项目文件夹，请在消息中点名这份办公文件的完整路径")
    return path


def inbox_item(root, name, directory=False, extensions=DOCUMENT_TYPES):
    relative = local_path(name)
    if relative.anchor or ".." in relative.parts or any(part.startswith((".", "~$")) for part in relative.parts):
        raise ValueError("请选择资料目录内的相对路径")
    current = root
    for part in relative.parts:
        current = current / part
        info = current.lstat()
        if _is_skipped(info):
            raise ValueError("资料路径包含链接、隐藏或系统项目")
    if not current.resolve(strict=True).is_relative_to(root) or (not current.is_dir() if directory else
            not is_document(current.name, extensions) or not regular_document(current.lstat())):
        raise ValueError("请选择资料目录内的普通办公文件或文件夹")
    return current


def _read_wechat_config_dir(ini_path):
    """Read WeChat's custom storage root from 3ebffe94.ini (returns Path or None)."""
    try:
        raw = ini_path.read_bytes()
    except OSError:
        return None
    if not raw or len(raw) > 65536:
        return None
    text = None
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        try:
            text = raw.decode("utf-16")
        except UnicodeDecodeError:
            text = None
    if text is None:
        for enc in ("utf-8-sig", "gb18030"):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
    if not text:
        return None
    cleaned = text.replace("\x00", "").strip().strip('"').strip()
    if not cleaned or cleaned.casefold() in ("mydocument:", "mydocuments:"):
        return None
    try:
        candidate = local_path(cleaned)
        if candidate.is_absolute() and candidate.is_dir():
            return candidate
    except (OSError, ValueError):
        return None
    return None


def _custom_wechat_bases():
    bases = []
    appdata = os.environ.get("APPDATA")
    if appdata:
        ini = Path(appdata) / "Tencent" / "WeChat" / "All Users" / "config" / "3ebffe94.ini"
        custom = _read_wechat_config_dir(ini)
        if custom is not None:
            bases.append(custom)
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Tencent\WeChat") as reg_key:
            reg_val, _ = winreg.QueryValueEx(reg_key, "FileSavePath")
        if isinstance(reg_val, str):
            cleaned = reg_val.strip().strip('"').strip()
            if cleaned and cleaned.casefold() not in ("mydocument:", "mydocuments:"):
                cand = local_path(cleaned)
                if cand.is_absolute() and cand.is_dir():
                    bases.append(cand)
    except (OSError, ValueError):
        pass
    return bases


def wechat_roots():
    explicit = os.getenv("GEMINI_OFFICE_WECHAT_FILES")
    if explicit:
        return {"": location_path(explicit)}
    search_bases = []
    seen_bases = set()

    def _add_base(path):
        try:
            resolved = path.resolve(strict=True)
            if not resolved.is_dir() or _is_skipped(resolved.lstat()):
                return
            norm = os.path.normcase(str(resolved))
            if norm not in seen_bases:
                seen_bases.add(norm)
                search_bases.append(resolved)
        except OSError:
            return

    import ctypes
    buf = ctypes.create_unicode_buffer(32768)
    if ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, buf) == 0 and buf.value:
        _add_base(Path(buf.value))
    for custom in _custom_wechat_bases():
        _add_base(custom)
    if not search_bases:
        raise ValueError("Windows 未返回文档目录")

    roots = {}
    seen_inboxes = set()
    families = (("WeChat Files", ("FileStorage", "File"), "v3-"), ("xwechat_files", ("msg", "file"), "v4-"))
    for container in search_bases:
        for family, suffix, prefix in families:
            if container.name.casefold() == family.casefold():
                base = container
            else:
                base = container / family
            if not base.is_dir():
                continue
            try:
                if _is_skipped(base.lstat()):
                    continue
                accounts = list(base.iterdir())
            except OSError:
                continue
            for account in accounts:
                try:
                    inbox = account.joinpath(*suffix)
                    if not inbox.is_dir() or _is_skipped(account.lstat()):
                        continue
                    resolved_inbox = inbox_item(base.resolve(), str(inbox.relative_to(base)), directory=True)
                except (OSError, ValueError):
                    continue
                inbox_key = os.path.normcase(str(resolved_inbox))
                if inbox_key in seen_inboxes:
                    continue
                seen_inboxes.add(inbox_key)
                key = prefix + account.name
                if key in roots:
                    idx = 2
                    while f"{key}-{idx}" in roots:
                        idx += 1
                    key = f"{key}-{idx}"
                roots[key] = resolved_inbox
    if not roots:
        raise ValueError("未找到微信接收文件夹，可用点名的本机路径或配置 GEMINI_OFFICE_WECHAT_FILES 指向接收目录")
    return roots


def location_path(value):
    root = local_path(value)
    if not root.is_absolute() or not root.is_dir():
        raise ValueError("需要存在的本机资料目录")
    return local_path(str(root.resolve(strict=True)))


def named_file(location, name, desktop, extensions=DOCUMENT_TYPES):
    if location == "wechat":
        roots = wechat_roots()
        account, sep, relative = name.partition("/")
        if sep and account in roots:
            return inbox_item(roots[account], relative, extensions=extensions)
        if len(roots) != 1:
            raise ValueError("有多个微信接收目录，请用 recent_files 返回的完整资料路径")
        return inbox_item(next(iter(roots.values())), name, extensions=extensions)
    return inbox_item(location_root(location, desktop), name, extensions=extensions)


def recent_files(args, desktop):
    location = args.get("location", "downloads")
    roots = wechat_roots() if location == "wechat" else {"": location_root(location, desktop)}
    sub = args.get("directory", ".")
    hint = args.get("name_contains", "")
    offset, limit = args.get("offset", 0), args.get("limit", 8)
    if not isinstance(hint, str) or len(hint) > 256:
        raise ValueError("name_contains 使用不超过 256 个字符的文件名片段")
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 30:
        raise ValueError("offset 从 0 起，每页可列 1–30 份文件")
    hint = hint.casefold()
    matches = []
    for account, root in roots.items():
        folder = inbox_item(root, sub, directory=True)
        folders = [folder]
        if location == "wechat" and sub == ".":
            # WeChat stores received documents in YYYY-MM folders.
            import re
            folders.extend(sorted((p for p in root.iterdir() if re.fullmatch(r"\d{4}-\d{2}", p.name) and
                                  p.is_dir() and not _is_skipped(p.lstat())),reverse=True)[:3])
        for entry in (p for base in folders for p in base.iterdir()):
            if not is_document(entry.name) or hint not in entry.name.casefold():
                continue
            try:
                info = entry.lstat()
            except FileNotFoundError:
                continue  # The download was renamed during enumeration.
            if regular_document(info):
                relative = entry.relative_to(root).as_posix()
                matches.append((info.st_mtime_ns, entry.name, info.st_size, (account+"/" if account else "")+relative))
    matches.sort(key=lambda row: (-row[0], row[3].casefold(), row[3]))
    files = [{"name": name, "path": location + ":" + reference, "bytes": size,
              "modified": dt.datetime.fromtimestamp(stamp / 1e9).astimezone().isoformat(timespec="seconds")}
             for stamp, name, size, reference in matches[offset:offset + limit]]
    return {"location": location, "order": "最近修改优先", "files": files, "matched_count": len(matches),
            "next_offset": offset + limit if offset + limit < len(matches) else None}
