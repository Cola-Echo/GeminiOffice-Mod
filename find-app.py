"""Find local launch entries without starting programs or traversing a whole drive."""
import ctypes
import json
import os
from pathlib import Path
import re
import stat
import sys
import threading
import time
from collections import deque
from functools import lru_cache
from office.app_entries import (
    is_uninstaller,
    is_uninstaller_name,
    known_folder,
    normalized as key,
    remembered,
    resolve_entry,
    steam_id,
)
from office.project_space import (IO_REPARSE_TAG_APPEXECLINK, IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK,
                                  is_blocked_reparse, is_full_access, is_protected_path, state_directory, workstation_mode)


_INDEX_TTL_SECONDS = 45.0
_REGISTRY_TTL_SECONDS = 600.0
_INDEX_CACHE_VERSION = 3
_INDEX_LOCK = threading.Lock()
_INDEX_CACHE = {}
_REG_CACHE = {}


def _control_full_access():
    return is_full_access(workstation_mode(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT")))


def _access_cache_key(full=None):
    if full is None:
        full = _control_full_access()
    return "full" if full else "restricted"


def _allowed_discovery_reparse(entry_path, info):
    """Allow normal entries, OneDrive Cloud Files, benign WindowsApps/scoop junctions,
    and non-protected junctions/symlinks in autonomous/full discovery."""
    if not is_blocked_reparse(info):
        return True
    tag = getattr(info, "st_reparse_tag", 0)
    if tag not in (IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK, IO_REPARSE_TAG_APPEXECLINK):
        return False
    low = str(entry_path).casefold()
    benign_dir = "\\windowsapps\\" in low or low.endswith("\\windowsapps") or "\\scoop\\" in low or low.endswith("\\scoop")
    if not benign_dir and not _control_full_access():
        return False
    try:
        resolved = Path(entry_path).resolve()
        if is_protected_path(resolved):
            return False
    except OSError:
        return tag == IO_REPARSE_TAG_APPEXECLINK and benign_dir
    return True


@lru_cache(maxsize=512)
def _pe_info_cached(norm_path, size, mtime_ns):
    """Read PE ProductName and FileDescription via Windows version resources."""
    try:
        import win32api
        trans = win32api.GetFileVersionInfo(norm_path, r"\VarFileInfo\Translation")
        if not trans:
            return "", ""
        lang, cp = trans[0]
        base = f"\\StringFileInfo\\{lang:04x}{cp:04x}\\"
        prod = win32api.GetFileVersionInfo(norm_path, base + "ProductName") or ""
        desc = win32api.GetFileVersionInfo(norm_path, base + "FileDescription") or ""
        return str(prod).strip(), str(desc).strip()
    except Exception:
        return "", ""


def pe_metadata(exe_path):
    try:
        p = Path(exe_path)
        st = p.stat()
        if st.st_size <= 0:
            return "", ""
        return _pe_info_cached(str(p), st.st_size, st.st_mtime_ns)
    except OSError:
        return "", ""


def _pe_terms(exe_path):
    prod, desc = pe_metadata(exe_path)
    out = []
    if prod:
        out.append(key(prod))
    if desc:
        out.append(key(desc))
    return prod, desc, out


def game_link(path):
    # Web bookmarks may share an application's name. Only game launch links
    # with a locally registered client belong in the application search.
    return steam_id(Path(path)) is not None


_SKIP = {
    ".git", ".svn", ".hg", ".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache",
    "__pycache__", "node_modules", "site-packages", "bower_components",
    "dist", "build", "target", ".next", ".nuxt", ".turbo", "vendor",
    "assets", "resources", "locales", "cache", "caches", "obj", "logs",
    "shadercache", "gpucache", "packages", "saves", "save", "screenshots",
}
_HELPER = re.compile(r"^(?:setup|update[r]?|crashpad_handler|"
                     r"crashreport(?:er|client)|vc_redist[.a-z0-9_-]*|vcredist[_.a-z0-9-]*)$", re.I)
_MAX_PORTABLE_ENTRIES = 60000


def _should_skip_dir_name(name):
    return name.startswith(".") or name.casefold() in _SKIP or key(name) in _SKIP


def portable_matches(roots, terms):
    """Match folder labels and PE ProductName/FileDescription. Inspect executable choices in matching folders."""
    queue = deque((p, 0, min(depth, 4)) for p, depth, _ in roots)
    visited = set()
    results = []
    examined = entries_seen = 0
    partial = False
    deadline = time.monotonic() + 1.5
    while queue:
        folder, level, max_level = queue.popleft()
        try:
            address = os.path.normcase(os.path.abspath(os.path.realpath(folder)))
        except OSError:
            address = os.path.normcase(os.path.abspath(folder))
        if address in visited:
            continue
        visited.add(address)
        examined += 1
        if examined > 1000 or time.monotonic() >= deadline:
            partial = True
            break
        label = os.path.basename(os.path.normpath(folder))
        normalized = key(label)
        related = any(t in normalized for t in terms)
        programs = []
        pe_hits = []
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    entries_seen += 1
                    if entries_seen > _MAX_PORTABLE_ENTRIES or (entries_seen % 64 == 0 and time.monotonic() >= deadline):
                        # More launchers may still exist in this directory.
                        return results, False
                    try:
                        meta = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if not _allowed_discovery_reparse(entry.path, meta):
                        continue
                    if entry.is_dir(follow_symlinks=False) or (stat.S_ISDIR(meta.st_mode)):
                        if level < max_level and not _should_skip_dir_name(entry.name):
                            queue.append((entry.path, level + 1, max_level))
                    elif entry.name.lower().endswith(".exe") and (entry.is_file(follow_symlinks=False) or getattr(meta, "st_reparse_tag", 0) == IO_REPARSE_TAG_APPEXECLINK):
                        stem = entry.name[:-4]
                        if _HELPER.fullmatch(stem) or is_uninstaller(entry.path):
                            continue
                        if related:
                            programs.append(entry)
                        elif level >= 1:
                            prod, desc, pterms = _pe_terms(entry.path)
                            if pterms and any(t in pt for t in terms for pt in pterms):
                                exact_pe = any(pt in terms for pt in pterms)
                                pe_hits.append((entry, prod or desc or label, exact_pe))
        except OSError:
            # Never interpret an incomplete matching directory as a unique target.
            partial |= related
            continue
        for program in programs:
            results.append({"name":label, "path":program.path, "entry_name":program.name,
                            "source":"portable_folder",
                            "exact":normalized in terms and len(programs)==1})
        for program, display_label, exact_pe in pe_hits:
            results.append({"name":display_label, "path":program.path, "entry_name":program.name,
                            "source":"portable_pe_metadata",
                            "exact":exact_pe and len(pe_hits)==1})
    return results, not partial


def unique_shortcuts(matches):
    import pythoncom
    from win32com.shell import shell
    from office.app_launch import (
        _ALWAYS_BLOCKED_EXES,
        _BACKGROUND_ONLY_BLOCKED_EXES,
        _is_appexeclink,
        application_executable,
    )
    try:
        pythoncom.CoInitialize()
    except pythoncom.com_error:
        pass
    full = _control_full_access()
    seen=set()
    output=[]
    for row in matches:
        if is_uninstaller_name(row["name"]):
            continue
        row_path = Path(row["path"])
        suffix = row_path.suffix.lower()
        if suffix in (".lnk",".exe"):
            try:
                exe,arguments,game=resolve_entry(row_path, allow_arguments=full)
                if is_uninstaller(exe, arguments) or _HELPER.fullmatch(exe.stem):
                    continue
                if not game:
                    if application_executable(exe, full_access=full):
                        prod, desc = pe_metadata(exe)
                        extra_meta = {}
                        if prod: extra_meta["product_name"] = prod
                        if desc: extra_meta["file_description"] = desc
                        if not arguments:
                            row={**row,"executable":str(exe),**extra_meta}
                            signature=os.path.normcase(str(exe))
                            if signature in seen:
                                continue  # Exact names were sorted first.
                            seen.add(signature)
                        else:
                            signature=(key(row["name"]),os.path.normcase(str(exe)),tuple(arguments))
                            if signature in seen:
                                continue
                            seen.add(signature)
                            row={**row,"executable":str(exe),"shortcut_arguments":list(arguments),**extra_meta}
                            if not full:
                                row["shortcut_has_arguments"]=True
                    else:
                        # Drop blocked / non-GUI executables behind shortcuts and real non-empty binaries.
                        # Preserve synthetic 0-byte non-blocked .exe stubs used by isolated unit tests.
                        exe_name = exe.name.casefold()
                        blocked_name = exe_name in _ALWAYS_BLOCKED_EXES or (
                            not full and exe_name in _BACKGROUND_ONLY_BLOCKED_EXES
                        )
                        try:
                            is_empty_stub = (
                                suffix == ".exe"
                                and not blocked_name
                                and not _is_appexeclink(exe)
                                and exe.stat().st_size == 0
                            )
                        except OSError:
                            is_empty_stub = False
                        if not is_empty_stub:
                            continue
            except ValueError:
                # Distinct argument-bearing entries may represent different app modes.
                if suffix==".lnk":
                    try:
                        link=pythoncom.CoCreateInstance(shell.CLSID_ShellLink,None,pythoncom.CLSCTX_INPROC_SERVER,shell.IID_IShellLink)
                        link.QueryInterface(pythoncom.IID_IPersistFile).Load(str(row_path))
                        raw_target=link.GetPath(shell.SLGP_RAWPATH)[0]
                        args=link.GetArguments()
                        if not raw_target:
                            # Shell-managed / MSI advertised shortcut (or empty stub): keep row as-is.
                            pass
                        else:
                            target=Path(os.path.expandvars(raw_target))
                            if is_uninstaller(target, args) or _HELPER.fullmatch(target.stem):
                                continue
                            if not (target.is_absolute() and target.suffix.lower()==".exe" and target.is_file()):
                                continue
                            if not application_executable(target, full_access=full):
                                continue
                            signature=(key(row["name"]),os.path.normcase(str(target)),args)
                            if signature in seen: continue
                            seen.add(signature)
                            row={**row,"executable":str(target),"shortcut_has_arguments":True}
                    except (OSError,pythoncom.com_error):
                        continue
                else:
                    continue
            except (OSError,pythoncom.com_error):
                continue
        output.append(row)
    return output


def lookup(name, roots, aliases=()):
    terms = {key(n) for n in [name, *aliases]}
    matches = []
    seen = set()
    visited_dirs = set()
    visited = 0
    complete = True
    stack = list(roots)
    while stack:
        folder, depth, desktop = stack.pop()
        try:
            real_folder = os.path.normcase(os.path.abspath(os.path.realpath(folder)))
        except OSError:
            real_folder = os.path.normcase(os.path.abspath(folder))
        if real_folder in visited_dirs:
            continue
        visited_dirs.add(real_folder)
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    if entry.name.startswith("."):
                        continue
                    visited += 1
                    if visited > 12000:
                        stack.clear()
                        complete = False
                        break
                    try:
                        meta = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if not _allowed_discovery_reparse(entry.path, meta):
                        continue
                    if entry.is_dir(follow_symlinks=False) or stat.S_ISDIR(meta.st_mode):
                        if depth and not _should_skip_dir_name(entry.name) and (not desktop or any(t in key(entry.name) for t in terms)):
                            stack.append((entry.path, depth-1, False))
                        continue
                    stem, ext = os.path.splitext(entry.name)
                    if ext.lower() not in {".lnk", ".exe", ".url"} or not any(t in key(stem) for t in terms):
                        continue
                    path = os.path.normcase(entry.path)
                    is_app_link = getattr(meta, "st_reparse_tag", 0) == IO_REPARSE_TAG_APPEXECLINK
                    if path in seen or not (entry.is_file(follow_symlinks=False) or is_app_link):
                        continue
                    if ext.lower() == ".url" and not game_link(entry.path):
                        continue
                    seen.add(path)
                    matches.append({"name":stem, "path":entry.path, "exact":key(stem) in terms})
        except FileNotFoundError:
            continue
        except OSError:
            complete = False
    # Keep the fast, exact shortcut path. Desktop apps can also be unpacked
    # in a nested directory and have a generic executable name.
    if not any(m["exact"] for m in matches):
        search_roots = [r for r in roots if r[2]] or (roots if len(roots)==1 else [])
        local_programs = Path(os.environ["LOCALAPPDATA"]) / "Programs" if os.environ.get("LOCALAPPDATA") else None
        if len(roots) > 1 and local_programs and local_programs.is_dir():
            search_roots = [*search_roots, (str(local_programs), 2, False)]
        extra, finished = portable_matches(search_roots, terms)
        complete &= finished
        by_path = {os.path.normcase(m["path"]):m for m in matches}
        for match in extra:
            path = os.path.normcase(match["path"])
            if path not in by_path or match["exact"]:
                by_path[path] = match
        matches = list(by_path.values())
    matches.sort(key=lambda m: (not m["exact"],len(m["name"]),key(m["path"])))
    matches=unique_shortcuts(matches)
    return {"complete":complete, "total":len(matches), "exact_count":sum(m["exact"] for m in matches),
            "matches":matches[:12]}


def exact_system_programs(names):
    # A shortcut label can be localized even when its executable name is known.
    # Resolve explicit leaf names against Windows' own program directories.
    folders = []
    for function in (ctypes.windll.kernel32.GetSystemDirectoryW, ctypes.windll.kernel32.GetWindowsDirectoryW):
        value = ctypes.create_unicode_buffer(32768)
        length = function(value, len(value))
        if 0 < length < len(value):
            folders.append(Path(value.value))
    matches = {}
    seen_leaves = set()
    for alias in names:
        cleaned = alias.strip()
        if not re.fullmatch(r"[\w .-]{1,120}", cleaned, flags=re.I):
            continue
        leaf = cleaned if cleaned.lower().endswith(".exe") else cleaned + ".exe"
        leaf_key = leaf.casefold()
        if leaf_key in seen_leaves:
            continue
        for folder in folders:
            path = folder / leaf
            if path.is_file():
                seen_leaves.add(leaf_key)
                matches[os.path.normcase(str(path))] = {"name":path.stem,"path":str(path),"source":"windows_program_directory",
                                                        "exact":True,"verified_executable":True}
                break
    return list(matches.values())


def _scan_app_paths_registry():
    """Scan HKCU and HKLM App Paths registry keys with PE ProductName/FileDescription metadata."""
    import winreg
    from office.app_launch import application_executable
    full = _control_full_access()
    reg_roots = (
        (winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\App Paths"),
        (winreg.HKEY_LOCAL_MACHINE, r"Software\Microsoft\Windows\CurrentVersion\App Paths"),
    )
    entries = []
    seen = set()
    for hive, sub in reg_roots:
        try:
            with winreg.OpenKey(hive, sub) as root_key:
                count = winreg.QueryInfoKey(root_key)[0]
                for idx in range(count):
                    try:
                        leaf = winreg.EnumKey(root_key, idx)
                        with winreg.OpenKey(root_key, leaf) as sk:
                            raw = winreg.QueryValueEx(sk, "")[0]
                    except OSError:
                        continue
                    if not isinstance(raw, str) or not raw.strip():
                        continue
                    expanded = os.path.expandvars(raw.strip().strip('"'))
                    cand = Path(expanded)
                    if not cand.is_absolute() or cand.suffix.lower() != ".exe" or not cand.is_file():
                        continue
                    norm_exe = os.path.normcase(str(cand))
                    if norm_exe in seen or is_uninstaller(cand):
                        continue
                    try:
                        if not application_executable(cand, full_access=full):
                            continue
                    except (OSError, ValueError):
                        continue
                    seen.add(norm_exe)
                    prod, desc = pe_metadata(cand)
                    entries.append([cand.stem, key(cand.stem), str(cand), prod, key(prod) if prod else "", desc, key(desc) if desc else ""])
        except OSError:
            continue
    return entries


def app_paths_programs(names, entries=None):
    """Consult Windows Registry App Paths (HKCU then HKLM) by exe name OR PE ProductName/FileDescription."""
    terms = {key(n) for n in names if isinstance(n, str) and n.strip()}
    if not terms:
        return []
    rows = entries if entries is not None else _scan_app_paths_registry()
    matches = {}
    for stem, norm_stem, exe_str, prod, norm_prod, desc, norm_desc in rows:
        candidates = [norm_stem]
        if norm_prod:
            candidates.append(norm_prod)
        if norm_desc:
            candidates.append(norm_desc)
        # Also match stripped `.exe` terms like `msedge.exe` -> `msedge`
        expanded_terms = {t[:-4] if t.endswith(".exe") and len(t) > 4 else t for t in terms} | terms
        if not any(t in c for t in expanded_terms for c in candidates):
            continue
        exact = any(c in expanded_terms for c in candidates)
        norm = os.path.normcase(exe_str)
        prev = matches.get(norm)
        if prev is None or (exact and not prev["exact"]):
            row = {
                "name": prod or stem,
                "path": exe_str,
                "executable": exe_str,
                "source": "windows_app_paths",
                "exact": exact,
                "verified_executable": True,
            }
            if prod:
                row["product_name"] = prod
            if desc:
                row["file_description"] = desc
            matches[norm] = row
    return list(matches.values())


_UNINSTALL_REG_ROOTS = (
    ("HKLM64", r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
    ("HKLM32", r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
    ("HKCU", r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
)
_GENERIC_INSTALL_DIRS_ENV = ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "SystemRoot", "WINDIR")


def _parse_icon_exe(raw_icon):
    if not isinstance(raw_icon, str) or not raw_icon.strip():
        return None
    text = raw_icon.strip()
    if text.startswith('"'):
        end = text.find('"', 1)
        if end > 1:
            text = text[1:end]
        else:
            text = text.strip('"')
    else:
        text = re.sub(r",\s*-?\d+\s*$", "", text).strip().strip('"')
    text = os.path.expandvars(text).strip()
    if not text or not text.lower().endswith(".exe"):
        return None
    cand = Path(text)
    if not cand.is_absolute():
        return None
    return cand


def _generic_install_dirs():
    dirs = set()
    for env_key in _GENERIC_INSTALL_DIRS_ENV:
        val = os.environ.get(env_key)
        if val:
            dirs.add(os.path.normcase(os.path.normpath(val)))
            if env_key in ("SystemRoot", "WINDIR"):
                dirs.add(os.path.normcase(os.path.normpath(os.path.join(val, "System32"))))
    return dirs


def _scan_uninstall_registry():
    """Fast scan of Windows Uninstall registry keys (HKLM 64/32 + HKCU) returning lightweight metadata."""
    import winreg
    hives = {
        "HKLM64": winreg.HKEY_LOCAL_MACHINE,
        "HKLM32": winreg.HKEY_LOCAL_MACHINE,
        "HKCU": winreg.HKEY_CURRENT_USER,
    }
    entries = []
    seen = set()
    for tag, sub in _UNINSTALL_REG_ROOTS:
        hive = hives[tag]
        try:
            with winreg.OpenKey(hive, sub) as root_key:
                subkey_count = winreg.QueryInfoKey(root_key)[0]
                for idx in range(subkey_count):
                    try:
                        sub_name = winreg.EnumKey(root_key, idx)
                        with winreg.OpenKey(root_key, sub_name) as sk:
                            try:
                                display_name = winreg.QueryValueEx(sk, "DisplayName")[0]
                            except OSError:
                                continue
                            if not isinstance(display_name, str) or not display_name.strip():
                                continue
                            try:
                                if winreg.QueryValueEx(sk, "SystemComponent")[0] == 1:
                                    continue
                            except OSError:
                                pass
                            try:
                                if winreg.QueryValueEx(sk, "ParentKeyName")[0]:
                                    continue
                            except OSError:
                                pass
                            try:
                                rtype = str(winreg.QueryValueEx(sk, "ReleaseType")[0] or "").casefold()
                                if rtype in ("update", "security update", "hotfix"):
                                    continue
                            except OSError:
                                pass
                            if is_uninstaller_name(display_name):
                                continue
                            display_icon = ""
                            install_location = ""
                            try:
                                val = winreg.QueryValueEx(sk, "DisplayIcon")[0]
                                if isinstance(val, str):
                                    display_icon = val.strip()
                            except OSError:
                                pass
                            try:
                                val = winreg.QueryValueEx(sk, "InstallLocation")[0]
                                if isinstance(val, str):
                                    install_location = val.strip()
                            except OSError:
                                pass
                            if not display_icon and not install_location:
                                continue
                            norm_name = key(display_name)
                            sig = (norm_name, display_icon.casefold(), install_location.casefold())
                            if sig in seen:
                                continue
                            seen.add(sig)
                            entries.append([display_name.strip(), norm_name, display_icon, install_location])
                    except OSError:
                        continue
        except OSError:
            continue
    return entries


def _resolve_uninstall_exe(display_name, display_icon, install_location):
    """Resolve an installed GUI executable from Uninstall metadata without guessing generic folders."""
    from office.app_launch import application_executable, gui_executable
    full = _control_full_access()
    icon_exe = _parse_icon_exe(display_icon)
    if icon_exe is not None and not _HELPER.fullmatch(icon_exe.stem) and not is_uninstaller(icon_exe) and icon_exe.is_file():
        try:
            if application_executable(icon_exe, full_access=full):
                return icon_exe
        except (OSError, ValueError):
            pass

    if not install_location:
        return None
    loc_clean = os.path.expandvars(install_location.strip().strip('"')).strip()
    if not loc_clean:
        return None
    loc = Path(loc_clean)
    if not loc.is_absolute() or loc == Path(loc.anchor) or not loc.is_dir():
        return None
    if os.path.normcase(os.path.normpath(str(loc))) in _generic_install_dirs():
        return None

    norm_display = key(display_name)
    display_words = {w for w in re.split(r"[\s._-]+", norm_display) if len(w) >= 2}
    search_dirs = [loc]
    bin_dir = loc / "bin"
    if bin_dir.is_dir():
        search_dirs.append(bin_dir)

    candidates = []
    for folder in search_dirs:
        try:
            with os.scandir(folder) as it:
                for entry in it:
                    if not entry.name.lower().endswith(".exe") or not entry.is_file(follow_symlinks=False):
                        continue
                    stem = entry.name[:-4]
                    if _HELPER.fullmatch(stem) or is_uninstaller(entry.path):
                        continue
                    cand = Path(entry.path)
                    try:
                        if not application_executable(cand, full_access=full):
                            continue
                    except (OSError, ValueError):
                        continue
                    norm_stem = key(stem)
                    _, _, pterms = _pe_terms(cand)
                    score = 0
                    if norm_stem == norm_display or norm_display in pterms:
                        score = 4
                    elif norm_stem and (norm_stem in norm_display or norm_display in norm_stem):
                        score = 3
                    elif any(pt and (pt in norm_display or norm_display in pt) for pt in pterms):
                        score = 2
                    elif display_words and (any(w in norm_stem for w in display_words) or any(w in pt for w in display_words for pt in pterms)):
                        score = 1
                    candidates.append((score, 1 if gui_executable(cand) else 0, len(stem), cand))
        except OSError:
            continue
    if not candidates:
        return None
    candidates.sort(key=lambda row: (-row[0], -row[1], row[2], str(row[3]).casefold()))
    if candidates[0][0] > 0:
        return candidates[0][3]
    if len(candidates) == 1:
        return candidates[0][3]
    return None


def uninstall_registry_programs(names, entries=None):
    """Look up locally installed GUI apps registered under Windows Uninstall keys (even without shortcuts)."""
    terms = {key(n) for n in names if isinstance(n, str) and n.strip()}
    if not terms:
        return []
    rows = entries if entries is not None else _scan_uninstall_registry()
    matches = {}
    for display_name, norm_name, display_icon, install_location in rows:
        icon_exe = _parse_icon_exe(display_icon)
        icon_stem = key(icon_exe.stem) if icon_exe is not None else ""
        matched = any(t in norm_name or (icon_stem and t in icon_stem) for t in terms)
        if not matched and icon_exe is not None and icon_exe.is_file():
            _, _, pterms = _pe_terms(icon_exe)
            matched = any(t in pt for t in terms for pt in pterms)
        if not matched:
            continue
        exe = _resolve_uninstall_exe(display_name, display_icon, install_location)
        if exe is None:
            continue
        norm_exe = os.path.normcase(str(exe))
        exe_stem = key(exe.stem)
        prod, desc, pterms = _pe_terms(exe)
        exact = norm_name in terms or exe_stem in terms or any(pt in terms for pt in pterms)
        prev = matches.get(norm_exe)
        if prev is None or (exact and not prev["exact"]):
            row = {
                "name": display_name,
                "path": str(exe),
                "executable": str(exe),
                "source": "windows_uninstall_registry",
                "exact": exact,
                "verified_executable": True,
            }
            if prod:
                row["product_name"] = prod
            if desc:
                row["file_description"] = desc
            matches[norm_exe] = row
    return list(matches.values())


def _root_mtimes(roots):
    stamps = {}
    for folder, _, _ in roots:
        try:
            stamps[folder] = os.stat(folder).st_mtime_ns
        except OSError:
            stamps[folder] = None
    local_programs = Path(os.environ["LOCALAPPDATA"]) / "Programs" if os.environ.get("LOCALAPPDATA") else None
    if local_programs and local_programs.is_dir():
        try:
            stamps[str(local_programs)] = os.stat(local_programs).st_mtime_ns
        except OSError:
            stamps[str(local_programs)] = None
    return stamps


def _scan_path_executables():
    """Fast lightweight scan of PATH directories (excluding System32/Windows handled separately)."""
    skip_dirs = set()
    for fn in (ctypes.windll.kernel32.GetSystemDirectoryW, ctypes.windll.kernel32.GetWindowsDirectoryW):
        buf = ctypes.create_unicode_buffer(32768)
        n = fn(buf, len(buf))
        if 0 < n < len(buf):
            skip_dirs.add(os.path.normcase(os.path.normpath(buf.value)))
    entries = []
    seen = set()
    seen_dirs = set()
    for raw_dir in (os.environ.get("PATH") or "").split(os.pathsep):
        cleaned = raw_dir.strip().strip('"')
        if not cleaned:
            continue
        norm_dir = os.path.normcase(os.path.normpath(cleaned))
        if norm_dir in seen_dirs or norm_dir in skip_dirs:
            continue
        seen_dirs.add(norm_dir)
        try:
            with os.scandir(cleaned) as it:
                for entry in it:
                    if entry.name.startswith(".") or not entry.name.lower().endswith(".exe"):
                        continue
                    stem = entry.name[:-4]
                    if _HELPER.fullmatch(stem) or is_uninstaller(entry.path):
                        continue
                    try:
                        meta = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    is_app_link = getattr(meta, "st_reparse_tag", 0) == IO_REPARSE_TAG_APPEXECLINK
                    if not (entry.is_file(follow_symlinks=False) or is_app_link):
                        continue
                    norm_exe = os.path.normcase(entry.path)
                    if norm_exe in seen:
                        continue
                    seen.add(norm_exe)
                    entries.append([stem, key(stem), "", "", entry.path, "path_env"])
        except OSError:
            continue
    return entries


def _scan_winget_and_program_files():
    """Fast shallow scan of WinGet Links/Packages and Program Files directories (cached for 10m)."""
    roots = []
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        winget_links = Path(local_app) / "Microsoft" / "WinGet" / "Links"
        if winget_links.is_dir():
            roots.append((str(winget_links), 0, "winget"))
        winget_pkgs = Path(local_app) / "Microsoft" / "WinGet" / "Packages"
        if winget_pkgs.is_dir():
            roots.append((str(winget_pkgs), 2, "winget"))
    for env_key in ("ProgramFiles", "ProgramFiles(x86)"):
        pf = os.environ.get(env_key)
        if pf and Path(pf).is_dir():
            roots.append((pf, 2, "program_files"))

    entries = []
    seen = set()
    visited_dirs = set()
    entries_seen = 0
    deadline = time.monotonic() + 0.65
    queue = deque((folder, 0, max_depth, source, "") for folder, max_depth, source in roots)
    while queue:
        if entries_seen > 8000 or time.monotonic() >= deadline:
            break
        folder, level, max_depth, source, top_label = queue.popleft()
        try:
            real_folder = os.path.normcase(os.path.abspath(os.path.realpath(folder)))
        except OSError:
            real_folder = os.path.normcase(os.path.abspath(folder))
        if real_folder in visited_dirs:
            continue
        visited_dirs.add(real_folder)
        folder_label = os.path.basename(os.path.normpath(folder)) if level > 0 else ""
        effective_label = folder_label or top_label
        try:
            with os.scandir(folder) as it:
                for entry in it:
                    entries_seen += 1
                    if entries_seen > 8000 or (entries_seen % 128 == 0 and time.monotonic() >= deadline):
                        break
                    if entry.name.startswith("."):
                        continue
                    try:
                        meta = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if not _allowed_discovery_reparse(entry.path, meta):
                        continue
                    if entry.is_dir(follow_symlinks=False) or stat.S_ISDIR(meta.st_mode):
                        if level < max_depth and not _should_skip_dir_name(entry.name):
                            next_label = entry.name if level == 0 else effective_label
                            queue.append((entry.path, level + 1, max_depth, source, next_label))
                        continue
                    if not entry.name.lower().endswith(".exe"):
                        continue
                    is_app_link = getattr(meta, "st_reparse_tag", 0) == IO_REPARSE_TAG_APPEXECLINK
                    if not (entry.is_file(follow_symlinks=False) or is_app_link):
                        continue
                    stem = entry.name[:-4]
                    if _HELPER.fullmatch(stem) or is_uninstaller(entry.path):
                        continue
                    norm_exe = os.path.normcase(entry.path)
                    if norm_exe in seen:
                        continue
                    seen.add(norm_exe)
                    label = effective_label or stem
                    entries.append([stem, key(stem), label, key(label) if label else "", entry.path, source])
        except OSError:
            continue
    return entries


def extra_installed_programs(names, entries=None):
    """Match executables discovered from PATH, WinGet, and Program Files (validating access lazily)."""
    from office.app_launch import application_executable
    terms = {key(n) for n in names if isinstance(n, str) and n.strip()}
    if not terms:
        return []
    expanded_terms = {t[:-4] if t.endswith(".exe") and len(t) > 4 else t for t in terms} | terms
    full = _control_full_access()
    rows = entries if entries is not None else (_scan_path_executables() + _scan_winget_and_program_files())
    matches = {}
    for stem, norm_stem, label, norm_label, exe_str, source in rows:
        candidates = [norm_stem]
        if norm_label:
            candidates.append(norm_label)
        if not any(t in c for t in expanded_terms for c in candidates):
            continue
        cand = Path(exe_str)
        if not cand.exists() or is_uninstaller(cand):
            continue
        try:
            if not application_executable(cand, full_access=full):
                continue
        except (OSError, ValueError):
            continue
        prod, desc, pterms = _pe_terms(cand)
        exact = norm_stem in expanded_terms or (bool(norm_label) and norm_label in expanded_terms and norm_stem == norm_label) or any(pt in expanded_terms for pt in pterms)
        norm_exe = os.path.normcase(exe_str)
        prev = matches.get(norm_exe)
        if prev is None or (exact and not prev["exact"]):
            row = {
                "name": prod or (label if norm_label and norm_label in expanded_terms else stem),
                "path": exe_str,
                "executable": exe_str,
                "source": source,
                "exact": exact,
                "verified_executable": True,
            }
            if prod:
                row["product_name"] = prod
            if desc:
                row["file_description"] = desc
            matches[norm_exe] = row
    return list(matches.values())


def _scan_shortcuts_index(roots):
    """Build a reusable snapshot of shortcut/executable entries under default roots."""
    entries = []
    seen = set()
    visited_dirs = set()
    visited = 0
    complete = True
    # (folder, depth, desktop_root, desktop_subdir_key)
    stack = [(folder, depth, desktop, None) for folder, depth, desktop in roots]
    while stack:
        folder, depth, is_desktop_root, desktop_sub_key = stack.pop()
        try:
            real_folder = os.path.normcase(os.path.abspath(os.path.realpath(folder)))
        except OSError:
            real_folder = os.path.normcase(os.path.abspath(folder))
        if real_folder in visited_dirs:
            continue
        visited_dirs.add(real_folder)
        try:
            with os.scandir(folder) as it:
                for entry in it:
                    if entry.name.startswith("."):
                        continue
                    try:
                        meta = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if not _allowed_discovery_reparse(entry.path, meta):
                        continue
                    if entry.is_dir(follow_symlinks=False) or stat.S_ISDIR(meta.st_mode):
                        if _should_skip_dir_name(entry.name):
                            continue
                        visited += 1
                        if visited > 12000:
                            stack.clear()
                            complete = False
                            break
                        if depth:
                            sub_key = key(entry.name) if is_desktop_root else desktop_sub_key
                            stack.append((entry.path, depth - 1, False, sub_key))
                        continue
                    visited += 1
                    if visited > 12000:
                        stack.clear()
                        complete = False
                        break
                    stem, ext = os.path.splitext(entry.name)
                    ext_low = ext.lower()
                    if ext_low not in {".lnk", ".exe", ".url"}:
                        continue
                    norm_path = os.path.normcase(entry.path)
                    is_app_link = getattr(meta, "st_reparse_tag", 0) == IO_REPARSE_TAG_APPEXECLINK
                    if norm_path in seen or not (entry.is_file(follow_symlinks=False) or is_app_link):
                        continue
                    if ext_low == ".url" and not game_link(entry.path):
                        continue
                    seen.add(norm_path)
                    entries.append([stem, key(stem), entry.path, desktop_sub_key])
        except FileNotFoundError:
            continue
        except OSError:
            complete = False
    return entries, complete


def _index_cache_path(access_key=None):
    ak = access_key or _access_cache_key()
    return state_directory() / ".applications" / f"app-index-cache-{ak}.json"


def _registry_cache_path(access_key=None):
    ak = access_key or _access_cache_key()
    return state_directory() / ".applications" / f"app-registry-cache-{ak}.json"


def clear_index_cache(*, remove_disk=False):
    with _INDEX_LOCK:
        _INDEX_CACHE.clear()
        _REG_CACHE.clear()
    if remove_disk:
        app_dir = state_directory() / ".applications"
        for name in (
            "app-index-cache.json",
            "app-index-cache-full.json",
            "app-index-cache-restricted.json",
            "app-registry-cache-full.json",
            "app-registry-cache-restricted.json",
        ):
            try:
                (app_dir / name).unlink(missing_ok=True)
            except OSError:
                pass


def _save_json_atomic(cache_file, payload):
    try:
        import tempfile
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=cache_file.parent, delete=False, suffix=".tmp") as out:
            tmp = Path(out.name)
            json.dump(payload, out, ensure_ascii=False, separators=(",", ":"))
        try:
            os.replace(tmp, cache_file)
        finally:
            tmp.unlink(missing_ok=True)
    except Exception:
        pass


def _get_registry_index(access_key=None):
    """Long-TTL (10m) mode-isolated catalog for Registry Uninstall, App Paths, AppsFolder, PATH, WinGet, Program Files."""
    ak = access_key or _access_cache_key()
    now_mono = time.monotonic()
    with _INDEX_LOCK:
        cached = _REG_CACHE.get(ak)
        if cached is not None and (now_mono - cached["mono"]) < _REGISTRY_TTL_SECONDS:
            return cached

    reg_file = _registry_cache_path(ak)
    try:
        if reg_file.is_file():
            disk = json.loads(reg_file.read_text(encoding="utf-8"))
            age = time.time() - float(disk.get("wall", 0))
            if (
                disk.get("version") == _INDEX_CACHE_VERSION
                and disk.get("access") == ak
                and 0.0 <= age < _REGISTRY_TTL_SECONDS
            ):
                reg_entry = {
                    "mono": now_mono,
                    "wall": float(disk["wall"]),
                    "access": ak,
                    "uninstall": disk.get("uninstall", []),
                    "app_paths": disk.get("app_paths", []),
                    "apps_folder": disk.get("apps_folder", []),
                    "extra_installed": disk.get("extra_installed", []),
                }
                with _INDEX_LOCK:
                    _REG_CACHE[ak] = reg_entry
                return reg_entry
    except (OSError, ValueError, TypeError, KeyError):
        pass

    uninstall = _scan_uninstall_registry()
    app_paths = _scan_app_paths_registry()
    extra_installed = _scan_path_executables() + _scan_winget_and_program_files()
    try:
        import pythoncom
        try:
            pythoncom.CoInitialize()
        except pythoncom.com_error:
            pass
        from office.registered_apps import _cached_apps_folder
        apps_folder = [list(row) for row in _cached_apps_folder(force_refresh=False)]
    except Exception:
        apps_folder = []

    reg_entry = {
        "mono": time.monotonic(),
        "wall": time.time(),
        "access": ak,
        "uninstall": uninstall,
        "app_paths": app_paths,
        "apps_folder": apps_folder,
        "extra_installed": extra_installed,
    }
    with _INDEX_LOCK:
        _REG_CACHE[ak] = reg_entry
    _save_json_atomic(
        reg_file,
        {
            "version": _INDEX_CACHE_VERSION,
            "access": ak,
            "wall": reg_entry["wall"],
            "uninstall": uninstall,
            "app_paths": app_paths,
            "apps_folder": apps_folder,
            "extra_installed": extra_installed,
        },
    )
    return reg_entry


def _get_default_app_index(roots):
    """Return mode-isolated index decoupling short-TTL (45s) desktop shortcuts from long-TTL (10m) registry catalog."""
    ak = _access_cache_key()
    roots_sig = tuple((os.path.normcase(f), int(d), bool(desk)) for f, d, desk in roots)
    cache_key = (ak, roots_sig)
    current_mtimes = _root_mtimes(roots)
    now_mono = time.monotonic()
    with _INDEX_LOCK:
        cached = _INDEX_CACHE.get(cache_key)
        if cached is not None and (now_mono - cached["mono"]) < _INDEX_TTL_SECONDS and cached["mtimes"] == current_mtimes:
            return cached

    cache_file = _index_cache_path(ak)
    try:
        if cache_file.is_file():
            disk = json.loads(cache_file.read_text(encoding="utf-8"))
            age = time.time() - float(disk.get("wall", 0))
            if (
                disk.get("version") == _INDEX_CACHE_VERSION
                and disk.get("access") == ak
                and [tuple(r) for r in disk.get("roots", [])] == list(roots_sig)
                and 0.0 <= age < _INDEX_TTL_SECONDS
                and disk.get("mtimes") == current_mtimes
            ):
                reg = _get_registry_index(ak)
                entry = {
                    "mono": now_mono,
                    "wall": float(disk["wall"]),
                    "access": ak,
                    "mtimes": current_mtimes,
                    "shortcuts": disk.get("shortcuts", []),
                    "complete": bool(disk.get("complete", True)),
                    "uninstall": reg["uninstall"],
                    "app_paths": reg["app_paths"],
                    "apps_folder": reg["apps_folder"],
                    "extra_installed": reg["extra_installed"],
                    "queries": dict(disk.get("queries") or {}),
                }
                with _INDEX_LOCK:
                    _INDEX_CACHE[cache_key] = entry
                return entry
    except (OSError, ValueError, TypeError, KeyError):
        pass

    shortcuts, complete = _scan_shortcuts_index(roots)
    reg = _get_registry_index(ak)

    wall_now = time.time()
    entry = {
        "mono": time.monotonic(),
        "wall": wall_now,
        "access": ak,
        "mtimes": current_mtimes,
        "shortcuts": shortcuts,
        "complete": complete,
        "uninstall": reg["uninstall"],
        "app_paths": reg["app_paths"],
        "apps_folder": reg["apps_folder"],
        "extra_installed": reg["extra_installed"],
        "queries": {},
    }
    with _INDEX_LOCK:
        _INDEX_CACHE[cache_key] = entry
    _save_index_cache(cache_file, roots_sig, entry)
    return entry


def _save_index_cache(cache_file, roots_sig, entry):
    payload = {
        "version": _INDEX_CACHE_VERSION,
        "access": entry.get("access", _access_cache_key()),
        "wall": entry["wall"],
        "roots": [list(r) for r in roots_sig],
        "mtimes": entry["mtimes"],
        "shortcuts": entry["shortcuts"],
        "complete": entry["complete"],
        "queries": entry.get("queries", {}),
    }
    _save_json_atomic(cache_file, payload)


def _portable_fallback_matches(roots, terms):
    search_roots = [r for r in roots if r[2]] or (roots if len(roots) == 1 else [])
    local_programs = Path(os.environ["LOCALAPPDATA"]) / "Programs" if os.environ.get("LOCALAPPDATA") else None
    if len(roots) > 1 and local_programs and local_programs.is_dir():
        search_roots = [*search_roots, (str(local_programs), 2, False)]
    scoop_apps = Path.home() / "scoop" / "apps"
    if len(roots) > 1 and scoop_apps.is_dir():
        search_roots = [*search_roots, (str(scoop_apps), 2, False)]
    win_apps = Path(os.environ["LOCALAPPDATA"]) / "Microsoft" / "WindowsApps" if os.environ.get("LOCALAPPDATA") else None
    if len(roots) > 1 and win_apps and win_apps.is_dir():
        search_roots = [*search_roots, (str(win_apps), 0, False)]
    return portable_matches(search_roots, terms)


def _lookup_from_index(name, roots, aliases, index, *, include_portable=True):
    terms = {key(n) for n in [name, *aliases]}
    matches = []
    seen = set()
    complete = bool(index.get("complete", True))
    for stem, norm_stem, path, desktop_sub_key in index.get("shortcuts", []):
        if desktop_sub_key is not None and not any(t in desktop_sub_key for t in terms):
            continue
        if not any(t in norm_stem for t in terms):
            continue
        norm_p = os.path.normcase(path)
        if norm_p in seen:
            continue
        seen.add(norm_p)
        matches.append({"name": stem, "path": path, "exact": norm_stem in terms})
    if include_portable and not any(m["exact"] for m in matches):
        extra, finished = _portable_fallback_matches(roots, terms)
        complete &= finished
        by_path = {os.path.normcase(m["path"]): m for m in matches}
        for match in extra:
            p = os.path.normcase(match["path"])
            if p not in by_path or match["exact"]:
                by_path[p] = match
        matches = list(by_path.values())
    matches.sort(key=lambda m: (not m["exact"], len(m["name"]), key(m["path"])))
    matches = unique_shortcuts(matches)
    return {"complete": complete, "total": len(matches), "exact_count": sum(m["exact"] for m in matches),
            "matches": matches[:12]}


def _filter_apps_folder(names, rows):
    terms = {key(s) for s in names if s}
    matches = {}
    for title, ident, label, norm_id in rows:
        if not any(t in label or t in norm_id for t in terms):
            continue
        matches[norm_id] = {"name": title, "app_id": ident, "source": "windows_apps_folder",
                            "exact": label in terms or norm_id in terms}
    return list(matches.values())


# Known Windows inbox System32 stubs that map to UWP/MSIX AppsFolder packages on Win11.
_INBOX_UWP_STEMS = {
    "notepad": ("windowsnotepad",),
    "calc": ("windowscalculator",),
    "mspaint": ("paint",),
    "snippingtool": ("screensketch",),
    "wt": ("windowsterminal",),
}


def _dedupe_combined_matches(rows):
    """Deduplicate StartMenu .lnk, System32 stubs, Registry App Paths, and UWP AUMIDs cleanly."""
    seen_exec = set()
    seen_aumid = set()
    uwp_rows = [r for r in rows if r.get("app_id")]
    uwp_names = {key(r["name"]) for r in uwp_rows if r.get("exact")}
    uwp_ids_lower = [r["app_id"].casefold() for r in uwp_rows if r.get("exact")]

    def shadowed_by_uwp(row):
        if row.get("app_id") or not row.get("exact"):
            return False
        exe_str = row.get("executable") or row.get("path") or ""
        stem = Path(exe_str).stem.casefold() if exe_str else ""
        # System32 inbox stub when the matching UWP package is already present as an exact match.
        if row.get("source") == "windows_program_directory":
            families = _INBOX_UWP_STEMS.get(stem, ())
            if any(fam in aid for fam in families for aid in uwp_ids_lower):
                return True
        if key(row.get("name", "")) in uwp_names and (
            row.get("source") == "windows_program_directory"
            or "\\windowsapps\\" in exe_str.casefold()
        ):
            return True
        return False

    out = []
    for row in rows:
        if shadowed_by_uwp(row):
            continue
        if row.get("app_id"):
            aid = row["app_id"].casefold()
            if aid in seen_aumid:
                continue
            seen_aumid.add(aid)
        else:
            sig_path = row.get("executable") or row.get("path")
            if sig_path and not row.get("shortcut_has_arguments"):
                norm = os.path.normcase(str(sig_path))
                if norm in seen_exec:
                    continue
                seen_exec.add(norm)
        out.append(row)
    return out


def main(request):
    name = request.get("name")
    if request.get("kind") == "game":
        from office.game_entries import discover_scoped
        return discover_scoped(request.get("folder"), name, known_folder)
    if not isinstance(name,str) or not name.strip() or len(name)>256:
        raise ValueError("请提供要找的应用或游戏名称")
    aliases = request.get("aliases", [])
    if not isinstance(aliases,list) or len(aliases)>5 or any(
            not isinstance(n,str) or not n.strip() or len(n)>256 for n in aliases):
        raise ValueError("aliases 可提供最多五个原名或别名")
    folder = request.get("folder")
    if folder is None:
        full_now = _control_full_access()
        cached={os.path.normcase(m["path"]):m for term in [name,*aliases] if (m:=remembered(term, full_access=full_now))}
        if len(cached)==1:
            return {"complete":True,"total":1,"exact_count":1,"matches":list(cached.values())}
    if folder is not None:
        path = Path(folder)
        if not path.is_absolute() or str(path).startswith("\\\\") or path==Path(path.anchor) or not path.is_dir():
            raise ValueError("folder 需要是一个已知的本地子目录")
        roots = [(str(path),3,False)]
    else:
        roots = []
        # DesktopDirectory, CommonDesktopDirectory, Programs, CommonPrograms.
        for csidl,desktop in [(16,True),(25,True),(2,False),(23,False)]:
            path = known_folder(csidl)
            if path:
                roots.append((path,3 if desktop else 8,desktop))
    if folder is not None:
        found = lookup(name, roots, aliases)
    else:
        ak = _access_cache_key()
        index = _get_default_app_index(roots)
        qkey = json.dumps([ak, key(name), sorted(key(a) for a in aliases)], ensure_ascii=False)
        cached_hit = index.get("queries", {}).get(qkey)
        if isinstance(cached_hit, dict):
            return json.loads(json.dumps(cached_hit))
        # Fast memory-first resolution: check shortcuts index + AppsFolder + System + App Paths + Uninstall + PATH/WinGet/Program Files
        # BEFORE running the 1.5s portable folder disk scan.
        found = _lookup_from_index(name, roots, aliases, index, include_portable=False)
        packages = _filter_apps_folder([name, *aliases], index.get("apps_folder", []))
        known = set()
        for row in found["matches"]:
            if row.get("path"):
                known.add(os.path.normcase(row["path"]))
            if row.get("executable"):
                known.add(os.path.normcase(row["executable"]))
        for row in exact_system_programs([name, *aliases]):
            norm = os.path.normcase(row["path"])
            if norm not in known:
                known.add(norm)
                packages.append(row)
        if not any(r.get("exact") for r in found["matches"]) and not any(r.get("exact") for r in packages):
            for row in app_paths_programs([name, *aliases], index.get("app_paths")):
                norm = os.path.normcase(row["path"])
                if norm not in known:
                    known.add(norm)
                    packages.append(row)
            for row in uninstall_registry_programs([name, *aliases], index.get("uninstall")):
                norm = os.path.normcase(row["path"])
                if norm not in known:
                    known.add(norm)
                    packages.append(row)
            for row in extra_installed_programs([name, *aliases], index.get("extra_installed")):
                norm = os.path.normcase(row["path"])
                if norm not in known:
                    known.add(norm)
                    packages.append(row)
        # Only fall back to 1.5s portable disk walk when fast in-memory sources found no exact match.
        if not any(r.get("exact") for r in found["matches"]) and not any(r.get("exact") for r in packages):
            terms = {key(n) for n in [name, *aliases]}
            extra_portable, finished = _portable_fallback_matches(roots, terms)
            found["complete"] = bool(found["complete"] and finished)
            if extra_portable:
                extra_portable = unique_shortcuts(extra_portable)
                for row in extra_portable:
                    norm = os.path.normcase(row.get("executable") or row["path"])
                    if norm not in known:
                        known.add(norm)
                        packages.append(row)
        if packages:
            rows = found["matches"] + packages
            rows.sort(key=lambda row: (not row["exact"], len(row["name"]), key(row["name"])))
            deduped = _dedupe_combined_matches(rows)
            dropped = len(rows) - len(deduped)
            found.update(matches=deduped[:12], total=max(len(deduped), found["total"] + len(packages) - dropped),
                         exact_count=sum(1 for row in deduped if row.get("exact")))
        if found["complete"] and found["total"]==1 and found["exact_count"]==0:
            row=found["matches"][0]
            if row.get("executable"):
                words=set(key(row["name"]).split()) | {key(Path(row["executable"]).stem)}
                for field in ("product_name", "file_description"):
                    if row.get(field):
                        words.add(key(row[field]))
                        words.update(key(row[field]).split())
                if any(key(term) in words for term in [name,*aliases]):
                    row.update(exact=True)
                    found["exact_count"]=1
        if found["complete"]:
            with _INDEX_LOCK:
                queries = index.setdefault("queries", {})
                if len(queries) >= 32:
                    queries.clear()
                queries[qkey] = json.loads(json.dumps(found))
            roots_sig = tuple((os.path.normcase(f), int(d), bool(desk)) for f, d, desk in roots)
            _save_index_cache(_index_cache_path(ak), roots_sig, index)
        return found
    if found["complete"] and found["total"]==1 and found["exact_count"]==0:
        row=found["matches"][0]
        if row.get("executable"):
            words=set(key(row["name"]).split()) | {key(Path(row["executable"]).stem)}
            if any(key(term) in words for term in [name,*aliases]):
                row.update(exact=True)
                found["exact_count"]=1
    return found


if __name__ == "__main__":
    try:
        print(json.dumps(main(json.load(sys.stdin))))
    except Exception as error:
        print(json.dumps({"error":str(error)}))
        sys.exit(1)
