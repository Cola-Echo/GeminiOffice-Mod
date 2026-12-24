"""Discover local game launch entries from installed files. Discovery never runs a launcher."""
import configparser
import json
import os
import re
import stat
from collections import deque
from pathlib import Path
from time import monotonic

from .app_entries import is_uninstaller, normalized, resolve_entry


def discover_scoped(folder, name, known_folder):
    if folder in (None, "desktop"):
        roots = [p for n in (16, 25) if (p := known_folder(n))]
        if folder is None:
            roots.extend(Path(p) / "Steam" for n in (2, 23) if (p := known_folder(n)))
    else:
        from .project_space import local_path, ordinary_path
        path = local_path(folder)
        if not path.is_absolute() or path == Path(path.anchor) or not path.is_dir():
            raise ValueError("请选择已有的本机游戏文件夹")
        roots = [ordinary_path(path)]
    if name is not None and (not isinstance(name, str) or len(name) > 256):
        raise ValueError("name 使用可选的游戏名称片段")
    return discover(roots, name or "")


HELPER = re.compile(r"^(?:setup|update[r]?|unitycrashhandler.*|notification_helper|"
                    r"crash(?:pad_handler|reportclient.*)|nwjs?|vc_redist.*)$", re.I)
SKIP = {".git", ".venv", "__pycache__", "node_modules", "site-packages", "assets",
        "cache", "caches", "locales", "redist", "saves", "screenshots", "shadercache"}


def game_title(folder):
    for rel in ("www/data/System.json", "data/System.json", "package.json"):
        file = folder / rel
        try:
            if file.stat().st_size <= 2_000_000:
                obj = json.loads(file.read_text(encoding="utf-8-sig"))
                title = (obj.get("gameTitle") if rel != "package.json" else
                         (obj.get("window") or {}).get("title") or obj.get("productName"))
                if isinstance(title, str) and title.strip():
                    return title.strip()[:160]
        except (OSError, ValueError, AttributeError):
            continue
    ini = folder / "Game.ini"
    if ini.is_file():
        try:
            with ini.open("rb") as stream:
                raw = stream.read(32_768)
            for encoding in ("utf-8-sig", "utf-16", "cp932", "gbk"):
                try:
                    config = configparser.ConfigParser(interpolation=None, strict=False)
                    config.read_string(raw.decode(encoding))
                    title = config.get("Game", "Title", fallback="").strip()
                    if title:
                        return title[:160]
                except (UnicodeError, configparser.Error):
                    continue
        except OSError:
            pass
    return folder.name


def identify(folder, launchers):
    if not launchers:
        return None
    choices = sorted(
        (p for p in launchers if not HELPER.fullmatch(p.stem) and not is_uninstaller(p)),
        key=lambda p: p.name.casefold(),
    )
    if not choices:
        return None
    for exe in choices:
        if (folder / (exe.stem + "_Data")).is_dir() and (folder / "UnityPlayer.dll").is_file():
            return "Unity", [exe]
        if exe.with_suffix(".pck").is_file():
            return "Godot", [exe]
    if (folder / "tyrano").is_dir() and (folder / "data").is_dir():
        engine = "TyranoScript"
    elif (folder / "www/data/System.json").is_file() or (folder / "data/System.json").is_file():
        engine = "RPG Maker"
    elif (folder / "Game.ini").is_file() and any((folder / n).is_file() for n in
             ("Game.rgssad", "Game.rgss2a", "Game.rgss3a", "Data/System.rxdata", "Data/System.rvdata", "Data/System.rvdata2")):
        engine = "RPG Maker"
    elif (folder / "renpy").is_dir() and (folder / "game").is_dir():
        engine = "Ren'Py"
    elif (folder / "live.dll").is_file() and (folder / "LiveMaker.ttf").is_file():
        engine = "LiveMaker"
    elif any((folder / f).is_file() for f in ("RPG_RT.ldb", "RPG_RT.lmt")):
        engine = "RPG Maker 2000/2003"
    else:
        return None
    primary = [p for p in choices if p.stem.casefold() in {folder.name.casefold(), "game", "rpg_rt"}]
    return engine, primary or choices


def _allowed_game_dir(entry_path, info):
    from .project_space import (
        IO_REPARSE_TAG_MOUNT_POINT,
        IO_REPARSE_TAG_SYMLINK,
        is_blocked_reparse,
        is_protected_path,
    )
    if not is_blocked_reparse(info):
        return True
    tag = getattr(info, "st_reparse_tag", 0)
    if tag not in (IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK):
        return False
    try:
        resolved = Path(entry_path).resolve()
        if not resolved.is_dir() or resolved == Path(resolved.anchor) or is_protected_path(resolved):
            return False
        return True
    except OSError:
        return False


def discover(roots, query="", limit=48):
    from .project_space import IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK
    roots = list(dict.fromkeys(Path(root) for root in roots if Path(root).is_dir()))
    pending = deque((p, 0) for p in roots)
    # Desktop folders are explored breadth first, so a large library cannot hide top-level games.
    visited, games, links = set(), {}, []
    finished, end = True, monotonic() + 5
    while pending:
        folder, depth = pending.popleft()
        try:
            real_folder = os.path.normcase(os.path.abspath(os.path.realpath(folder)))
        except OSError:
            real_folder = os.path.normcase(os.path.abspath(folder))
        if real_folder in visited:
            continue
        if len(visited) >= 2000 or monotonic() >= end:
            finished = False
            break
        visited.add(real_folder)
        exes, children = [], []
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    if entry.name.startswith(".") or entry.name.casefold() in SKIP:
                        continue
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    tag = getattr(info, "st_reparse_tag", 0)
                    is_reparse_dir = (
                        tag in (IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK)
                        and entry.is_dir(follow_symlinks=True)
                    )
                    if entry.is_dir(follow_symlinks=False) or is_reparse_dir:
                        if _allowed_game_dir(entry.path, info):
                            children.append(Path(entry.path))
                    elif entry.is_file(follow_symlinks=False):
                        suffix = os.path.splitext(entry.name)[1].casefold()
                        if suffix == ".exe":
                            exes.append(Path(entry.path))
                        elif suffix in (".lnk", ".url") and depth <= 1:
                            links.append(Path(entry.path))
        except OSError:
            finished = False
            continue
        game = identify(folder, exes)
        if game:
            engine, choices = game
            row = {"name": game_title(folder), "folder": str(folder), "evidence": engine,
                   "path": str(choices[0]) if len(choices) == 1 else None}
            if len(choices) > 1:
                row["launch_choices"] = [str(p) for p in choices]
            games[folder] = row
        elif depth < 4:
            pending.extend((p, depth + 1) for p in sorted(children))
        elif children:
            finished = False
    for shortcut in sorted(links):
        try:
            exe, _, steam_folder = resolve_entry(shortcut)
            folder = steam_folder or exe.parent
            if folder in games:
                games[folder].setdefault("shortcut", str(shortcut))
                continue
            game = None if steam_folder else identify(folder, [exe])
            if steam_folder or game:
                games[folder] = {"name": shortcut.stem, "path": str(shortcut), "folder": str(folder),
                                 "evidence": "Steam 安装清单" if steam_folder else game[0]}
        except (OSError, ValueError, RuntimeError):
            continue
        except Exception as exc:
            # IShellLink reports a broken link with a COM error on some Windows versions.
            import pywintypes
            if not isinstance(exc, pywintypes.com_error):
                raise
    term = normalized(query)
    matches = [g for g in games.values() if not term or term in normalized(
        " ".join((g["name"], g["folder"], Path(g.get("shortcut", "")).stem)))]
    if term:
        listed = {g.get("shortcut") or g["path"] for g in matches}
        for link in links:
            if link.suffix.casefold() == ".lnk" and term in normalized(link.stem) and str(link) not in listed:
                matches.append({"name": link.stem, "path": str(link), "folder": str(link.parent),
                                "entry_type": "shortcut", "evidence": "名称匹配的 Windows 快捷方式"})
    matches.sort(key=lambda g: (g["path"] is None, normalized(g["name"]), g["folder"]))
    if not finished or len(matches)>limit:
        next_step = "搜索尚不完整。请说明已查到的候选和范围；需要唯一结果时可缩小目录。"
    elif not matches:
        next_step = "指定范围内没有匹配入口。请报告查找范围和结果。"
    elif len(matches)>1 or not matches[0].get("path") or matches[0].get("entry_type")=="shortcut":
        next_step = "查找已完成。请列出可区分的候选；用户选定具体可执行路径后可用 launch_executable 并核实窗口。"
    else:
        next_step = ("已找到一个入口。若用户明确要求打开且名称吻合，用 windows.App 的 mode=launch、kind=game、"
                     "原 name 和 folder、include_snapshot=true 核实窗口。已明确选择具体路径时也可用 launch_executable。")
    return {"ok": True, "kind": "game", "matches": matches[:limit], "total": len(matches),
            "complete": finished, "result_truncated": len(matches) > limit, "searched": list(map(str, roots)),
            "launched": False, "next": next_step}
