"""One window, one physical client rectangle and one immutable set of targets per view."""
import ctypes
from ctypes import wintypes
import difflib
import hashlib
import math
import os
import re
import time
import unicodedata
import uuid
from collections import OrderedDict, deque
from dataclasses import dataclass
from functools import lru_cache
from itertools import chain
from pathlib import Path

import psutil
import uiautomation as ui
import win32api
import win32gui as gui
import win32process
from comtypes import COMError
from PIL import ImageDraw
from uiautomation.uiautomation import _AutomationClient

from win_capture import capture_client, client_bounds, close_wgc_session, set_prefer_wgc_hint
from win_grounding import (center, clipped, detect_spatial_hole, encoded_frame, fingerprint, grid_diff_ratio,
                           normalized, overlap, pixel_region, target_map)
from win_input import FOREGROUND_MODES, access_mode, belongs, effective_window_pid, ensure_dpi_awareness, input_tick


ensure_dpi_awareness()

_dwm_get_attr = ctypes.windll.dwmapi.DwmGetWindowAttribute
_dwm_get_attr.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
_dwm_get_attr.restype = wintypes.LONG
_uia_timeouts_configured = False


def configure_uia_timeouts(timeout_ms=2000):
    """Bound UIA COM connection/transaction waits so one wedged app cannot stall workers."""
    global _uia_timeouts_configured
    if _uia_timeouts_configured:
        return
    _uia_timeouts_configured = True
    try:
        client = _AutomationClient.instance().IUIAutomation
        uia2 = None
        try:
            from comtypes.gen.UIAutomationClient import IUIAutomation2
            uia2 = client.QueryInterface(IUIAutomation2)
        except Exception:
            uia2 = client
        if uia2 is not None:
            if hasattr(uia2, "ConnectionTimeout"):
                uia2.ConnectionTimeout = timeout_ms
            if hasattr(uia2, "TransactionTimeout"):
                uia2.TransactionTimeout = timeout_ms
    except Exception:
        pass


def is_cloaked(hwnd):
    """Return True if DWM reports the window is cloaked (e.g. other Virtual Desktop or suspended UWP)."""
    cloaked = wintypes.DWORD(0)
    try:
        if _dwm_get_attr(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked)) == 0:
            return bool(cloaked.value)
    except Exception:
        pass
    return False


ROOT = Path(__file__).resolve().parent.parent
INTERACTIVE = {"EditControl", "ButtonControl", "CheckBoxControl", "ComboBoxControl", "ListItemControl",
               "MenuItemControl", "HyperlinkControl", "TabItemControl", "TreeItemControl",
               "DataItemControl", "RadioButtonControl", "SpinnerControl", "SplitButtonControl", "SliderControl"}
EDITABLE = {"EditControl", "ComboBoxControl", "SpinnerControl"}
ACTION_PROPERTIES = {
    name: getattr(ui.PropertyId, "Is" + name + "PatternAvailableProperty")
    for name in ("Invoke", "Toggle", "SelectionItem", "ExpandCollapse", "Value", "Scroll")
}
BROWSERS = {"msedge.exe", "chrome.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe"}
_DEVTOOLS_HOSTS = BROWSERS | {"electron.exe", "msedgewebview2.exe", "cefclient.exe"}
# Keep truly sensitive OS privilege/credential/vault binaries protected while allowing
# trusted AI desktop apps (codex.exe, antigravity.exe, claude.exe, chatgpt.exe, cursor.exe).
PROTECTED = {"consent.exe", "credentialuibroker.exe", "logonui.exe", "keepass.exe", "keepassxc.exe",
             "1password.exe", "bitwarden.exe", "projectfolderhost.exe"}
PROTECTED_PREFIXES = ("projectfolderhost",)
TERMINALS = {"windowsterminal.exe", "cmd.exe", "powershell.exe", "pwsh.exe", "conhost.exe", "openconsole.exe"}
VIEWS = OrderedDict()
_SECRET_CACHE = {}
_WATCH_SIGS = OrderedDict()
_WATCH_HWNDS = {}
_SYSTEM_BG_SKIP = {"svchost.exe", "explorer.exe", "dwm.exe", "csrss.exe", "winlogon.exe", "lsass.exe", "services.exe",
                   "smss.exe", "spoolsv.exe", "searchhost.exe", "startmenuexperiencehost.exe", "runtimebroker.exe",
                   "taskhostw.exe", "sihost.exe", "ctfmon.exe", "conhost.exe", "fontdrvhost.exe", "dllhost.exe",
                   "audiodg.exe", "msmpeng.exe", "system", "registry", "idle"}


def is_protected_process(name):
    low = (name or "").casefold()
    return low in PROTECTED or any(low.startswith(prefix) for prefix in PROTECTED_PREFIXES)


def _control_root(root=None):
    return Path(root) if root is not None else Path(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT", ROOT))


def require(condition, message):
    if not condition:
        raise ValueError(message)


_IDENTITY_MEMO = {}
_IDENTITY_MEMO_TTL = 0.25


def identity(hwnd):
    require(type(hwnd) is int and hwnd > 0 and gui.IsWindow(hwnd) and gui.IsWindowVisible(hwnd)
            and gui.GetAncestor(hwnd, 2) == hwnd and not is_cloaked(hwnd), "window_closed：目标窗口已关闭或不可见")
    tid, _ = win32process.GetWindowThreadProcessId(hwnd)
    pid = effective_window_pid(hwnd)
    # Wave 1: memoize only the expensive OpenProcess/create_time lookup for one observation pass
    # (snapshot -> check_surface -> window_anchor). Keyed by the live (hwnd, tid, pid) so any
    # thread/process change misses; window liveness/visibility above is still checked every call.
    key = (hwnd, tid, pid)
    now = time.monotonic()
    memo = _IDENTITY_MEMO.get(key)
    if memo is not None and now - memo[0] <= _IDENTITY_MEMO_TTL:
        return tid, pid, memo[1]
    try:
        born = psutil.Process(pid).create_time()
    except psutil.AccessDenied:
        raise ValueError("elevated_target_requires_admin：无法访问目标高权限进程") from None
    except psutil.NoSuchProcess:
        raise ValueError("window_closed：目标窗口进程已退出") from None
    if len(_IDENTITY_MEMO) > 64:
        _IDENTITY_MEMO.clear()
    _IDENTITY_MEMO[key] = (now, born)
    return tid, pid, born


def check_surface(hwnd, pid, *, write=False, root=None):
    try:
        proc = psutil.Process(pid)
        name = proc.name().casefold()
    except psutil.AccessDenied:
        raise ValueError("elevated_target_requires_admin：目标进程拒绝访问") from None
    except psutil.NoSuchProcess:
        raise ValueError("window_closed：目标窗口进程已退出") from None
    require(not is_protected_process(name), "protected_window：此窗口不属于可操作的办公窗口")
    cls = gui.GetClassName(hwnd) or ""
    require(cls not in {"Credential Dialog Xaml Host", "CredentialUIBroker"},
            "protected_window：此窗口属于受保护界面")
    cur_mode = access_mode(_control_root(root))
    universal = cur_mode in FOREGROUND_MODES
    if universal:
        if name in BROWSERS:
            return {"is_browser": True, "tip": "office.browser also available for structured DOM"}
        return {}
    require(not write or name not in TERMINALS, "terminal_read_only：终端窗口支持只读观察，办公命令使用作业工具")
    if name in BROWSERS:
        # Only a browser app showing a local file in its own profile is a desktop surface.
        # Web tabs must pass the browser's tab/origin permission checks on every action.
        try:
            args = proc.cmdline()[1:]
        except psutil.AccessDenied:
            raise ValueError("protected_window：无法核实浏览器进程启动参数") from None
        require(any(a.lower().startswith("--app=file:") for a in args)
                and any(a.lower().startswith("--user-data-dir=") for a in args),
                'browser_tab_required：这是浏览器窗口。请用 office.browser 的 tabs，传 surface="daily"、include_open=true，可按 title 查找已打开的页，再用返回的 url 和 tab_id 执行 attach。此回执没有检查网站权限。')
    title = gui.GetWindowText(hwnd) or ""
    tlow = title.casefold().strip()
    is_devtools = (
        tlow.startswith("devtools - ")
        or tlow == "devtools"
        or (name in _DEVTOOLS_HOSTS and ("devtools" in tlow or "developer tools" in tlow))
        or (cls.startswith("Chrome_WidgetWin") and ("devtools" in tlow or "developer tools" in tlow))
    )
    require(not is_devtools, "protected_window：此窗口属于受保护界面")
    return {}


def ocr_allowed():
    """Return False in non-vision workers (--window-worker/--probe-worker/--no-ocr) so RapidOCR/ONNX never loads there."""
    if os.environ.get("GEMINI_WINDOW_OCR_ALLOWED") == "0":
        return False
    return os.environ.get("GEMINI_WINDOW_WORKER_ROLE", "").lower() not in {"no-ocr", "probe", "window"}


def _is_desktop_interactive():
    try:
        import system_state
        return bool(system_state.is_input_desktop_interactive())
    except Exception:
        return True


def _desktop_locked_receipt(hwnd=None, error=None):
    out = {
        "ok": False,
        "phase": "needs_intervention",
        "reason": "desktop_locked",
        "intervention": "desktop_locked",
        "needs_intervention": True,
        "error": error or "desktop_locked：当前桌面已锁屏或处于非交互桌面，请解锁后再继续",
    }
    if hwnd is not None:
        out["hwnd"] = hwnd
    return out


def view_diff_dict(hwnd, *, expected_bounds=None, expected_title=None, expected_popup=None):
    """Build a lightweight structured diff summary (title / popup / size) for view_changed errors."""
    diff = {}
    try:
        if not gui.IsWindow(hwnd) or not gui.IsWindowVisible(hwnd):
            diff["closed_or_hidden"] = True
            return diff
        cur_title = (gui.GetWindowText(hwnd) or "")[:120]
        if expected_title is not None and cur_title != (expected_title or "")[:120]:
            diff["previous_title"] = (expected_title or "")[:80]
            diff["title"] = cur_title[:80]
        try:
            cur_bounds = client_bounds(hwnd)
            if expected_bounds is not None and tuple(cur_bounds) != tuple(expected_bounds):
                old_sz = [expected_bounds[2] - expected_bounds[0], expected_bounds[3] - expected_bounds[1]]
                new_sz = [cur_bounds[2] - cur_bounds[0], cur_bounds[3] - cur_bounds[1]]
                diff["previous_size"] = old_sz
                diff["size"] = new_sz
                if old_sz == new_sz:
                    diff["moved"] = True
        except Exception:
            if gui.IsIconic(hwnd):
                diff["minimized"] = True
        try:
            pop = owned_popup(hwnd)
            if pop and pop != expected_popup:
                diff["popup"] = {"hwnd": pop, "title": (gui.GetWindowText(pop) or "")[:80]}
        except Exception:
            pass
    except Exception:
        pass
    return diff


def view_diff_summary(hwnd, *, expected_bounds=None, expected_title=None, expected_popup=None):
    """Format a compact inline suffix describing title/popup/size changes for view_changed messages."""
    diff = view_diff_dict(
        hwnd,
        expected_bounds=expected_bounds,
        expected_title=expected_title,
        expected_popup=expected_popup,
    )
    parts = []
    if diff.get("closed_or_hidden"):
        parts.append("窗口已关闭或隐藏")
    if diff.get("minimized"):
        parts.append("窗口已最小化")
    if "title" in diff:
        parts.append(f"标题变化({diff['previous_title']!r}->{diff['title']!r})")
    if "popup" in diff:
        p = diff["popup"]
        parts.append(f"出现弹窗({p['title']!r},hwnd={p['hwnd']})")
    if "size" in diff:
        o, n = diff["previous_size"], diff["size"]
        if diff.get("moved"):
            parts.append(f"位置移动({n[0]}x{n[1]})")
        else:
            parts.append(f"尺寸变化({o[0]}x{o[1]}->{n[0]}x{n[1]})")
    return (" [" + "；".join(parts) + "]") if parts else ""


@lru_cache(maxsize=256)
def application_names(executable):
    names = []
    try:
        translations = win32api.GetFileVersionInfo(executable, r"\VarFileInfo\Translation")
    except (OSError, win32api.error):
        return ()
    for language, codepage in translations or ():
        for field in ("ProductName", "FileDescription"):
            try:
                value = win32api.GetFileVersionInfo(executable, f"\\StringFileInfo\\{language:04x}{codepage:04x}\\{field}")
            except (OSError, win32api.error):
                continue
            if value and value not in names:
                names.append(value)
    return tuple(names)


def list_windows(match):
    require(isinstance(match, str) and len(match) <= 240, "窗口搜索词无效")
    executable = os.path.normcase(match) if os.path.isabs(match) and match.casefold().endswith(".exe") else None
    found = []
    def add(hwnd, _):
        if len(found) >= 64 or not gui.IsWindowVisible(hwnd) or is_cloaked(hwnd):
            return True
        try:
            title = gui.GetWindowText(hwnd)
            if title:
                _, pid, _ = identity(hwnd)
                proc = psutil.Process(pid)
                process = proc.name()
                row = {"hwnd": hwnd, "pid": pid, "process": process,
                       "title": title[:240], "minimized": bool(gui.IsIconic(hwnd))}
                if executable:
                    if os.path.normcase(proc.exe()) != executable:
                        return True
                elif match.casefold() not in (title + " " + process).casefold():
                    names = application_names(proc.exe())
                    if not any(match.casefold() in name.casefold() for name in names):
                        return True
                    row["application"] = " / ".join(names)
                found.append(row)
        except (OSError, psutil.Error, ValueError, gui.error):
            pass
        return True
    gui.EnumWindows(add, None)
    if not found and match.strip() and not executable:
        needle = match.strip().casefold()
        universal = access_mode(_control_root()) in FOREGROUND_MODES
        grouped = {}
        pe_candidates = {}
        # Fast pure-memory process-name scan first; defer PE ProductName/FileDescription lookup
        # only to deduplicated non-system user executables (cached by application_names()).
        for proc in psutil.process_iter(["pid", "name"]):
            try:
                pname = proc.info.get("name") or ""
                low = pname.casefold()
                if not low or low in _SYSTEM_BG_SKIP or is_protected_process(low):
                    continue
                if not universal and low in TERMINALS:
                    continue
                stem = low[:-4] if low.endswith(".exe") else low
                if needle in low or needle in stem:
                    bucket = grouped.get(low)
                    if bucket is None:
                        exe = ""
                        try:
                            exe = proc.exe() or ""
                        except (OSError, psutil.Error):
                            pass
                        bucket = {"process": pname, "pids": [], **({"exe": exe} if exe else {})}
                        grouped[low] = bucket
                    if len(bucket["pids"]) < 16:
                        bucket["pids"].append(proc.info["pid"])
                    if len(grouped) >= 8:
                        break
                elif len(pe_candidates) < 64:
                    entry = pe_candidates.get(low)
                    if entry is None:
                        pe_candidates[low] = [pname, proc, [proc.info["pid"]]]
                    elif len(entry[2]) < 16:
                        entry[2].append(proc.info["pid"])
            except (OSError, psutil.Error):
                continue
        if not grouped and pe_candidates:
            for low, (pname, sample_proc, pids) in pe_candidates.items():
                try:
                    exe = sample_proc.exe() or ""
                except (OSError, psutil.Error):
                    continue
                if not exe:
                    continue
                names = application_names(exe)
                folder_hint = Path(exe).parent.name.casefold()
                if any(needle in n.casefold() for n in names) or needle in folder_hint:
                    bucket = {"process": pname, "pids": pids, "exe": exe}
                    if names:
                        bucket["application"] = " / ".join(names)
                    grouped[low] = bucket
                    if len(grouped) >= 8:
                        break
        if grouped:
            bg = list(grouped.values())
            return {
                "ok": True,
                "windows": [],
                "background_processes": bg,
                "next": (f"检测到 {bg[0]['process']} 正在后台/托盘运行但无可见窗口。"
                         f"请直接调用 windows.App(mode='launch', name={match.strip()!r}, include_snapshot=True) 一次唤起并观察，无需用 code_exec 查找或结束进程。"),
            }
    return {"ok": True, "windows": found}


def window_anchor(hwnd, instance=None):
    """Capture a semantic anchor for multi-hour rebinding if HWND/PID drifts."""
    tid, pid, born = instance if (isinstance(instance, (tuple, list)) and len(instance) == 3) else identity(hwnd)
    proc = psutil.Process(pid)
    exe = ""
    try:
        exe = proc.exe() or ""
    except (OSError, psutil.Error):
        pass
    return {
        "hwnd": hwnd,
        "instance": [tid, pid, born],
        "process": proc.name(),
        "exe": exe,
        "window_class": gui.GetClassName(hwnd) or "",
        "title": gui.GetWindowText(hwnd)[:240],
    }


def rebind_window(anchor):
    """Re-discover a unique visible window matching a saved semantic anchor."""
    require(isinstance(anchor, dict), "rebind 需要先前的窗口锚点信息")
    old_hwnd = anchor.get("hwnd")
    old_instance = anchor.get("instance")
    if isinstance(old_hwnd, int) and old_hwnd > 0 and isinstance(old_instance, list) and len(old_instance) == 3:
        try:
            if list(identity(old_hwnd)) == old_instance:
                check_surface(old_hwnd, old_instance[1])
                return {"ok": True, "rebound": False, "hwnd": old_hwnd, "anchor": window_anchor(old_hwnd)}
        except (ValueError, OSError, psutil.Error, gui.error):
            pass
    wanted_exe = os.path.normcase(anchor.get("exe") or "")
    wanted_proc = (anchor.get("process") or "").casefold()
    wanted_cls = (anchor.get("window_class") or "").casefold()
    wanted_title = (anchor.get("title_contains") or anchor.get("title") or "").strip().casefold()
    require(bool(wanted_exe or wanted_proc or wanted_title), "rebind 至少需要 exe、process 或 title")
    candidates = []

    def visit(hwnd, _):
        if len(candidates) >= 32 or not gui.IsWindowVisible(hwnd) or gui.GetAncestor(hwnd, 2) != hwnd or is_cloaked(hwnd):
            return True
        try:
            title = gui.GetWindowText(hwnd) or ""
            if not title.strip():
                return True
            _, pid, _ = identity(hwnd)
            check_surface(hwnd, pid)
            proc = psutil.Process(pid)
            proc_name = proc.name().casefold()
            proc_exe = ""
            try:
                proc_exe = os.path.normcase(proc.exe() or "")
            except (OSError, psutil.Error):
                pass
            cls = (gui.GetClassName(hwnd) or "").casefold()
            if wanted_exe and proc_exe != wanted_exe:
                return True
            if not wanted_exe and wanted_proc and proc_name != wanted_proc:
                return True
            if wanted_cls and cls != wanted_cls:
                return True
            score = 0
            if wanted_title:
                tlow = title.casefold()
                if tlow == wanted_title:
                    score = 3
                elif wanted_title in tlow or tlow in wanted_title:
                    score = 2
                else:
                    return True
            candidates.append((score, hwnd, title[:240], pid, proc.name()))
        except (OSError, psutil.Error, ValueError, gui.error):
            pass
        return True

    gui.EnumWindows(visit, None)
    if not candidates and wanted_cls:
        # Relax window_class if framework upgraded its class name (e.g. Qt versioned class).
        relaxed = {k: v for k, v in anchor.items() if k != "window_class"}
        return rebind_window(relaxed)
    if not candidates:
        return {"ok": False, "phase": "not_found", "rebound": False, "old_hwnd": old_hwnd, "candidates": []}
    best_score = max(c[0] for c in candidates)
    top = [c for c in candidates if c[0] == best_score]
    if len(top) != 1:
        return {
            "ok": False, "phase": "ambiguous", "rebound": False, "old_hwnd": old_hwnd,
            "candidates": [{"hwnd": h, "pid": p, "process": pn, "title": t} for _, h, t, p, pn in top[:8]],
        }
    new_hwnd = top[0][1]
    return {
        "ok": True, "rebound": True, "old_hwnd": old_hwnd, "hwnd": new_hwnd,
        "anchor": window_anchor(new_hwnd), "requires_fresh_snapshot": True,
    }


def locate_control(match, control_name):
    """Return a single observed UIA control after checking its bounded application scope."""
    require(isinstance(match, str) and 0 < len(match.strip()) <= 240, "按控件查找需要应用名或窗口标题 match")
    require(isinstance(control_name, str) and 0 < len(control_name.strip()) <= 240, "需要完整控件名称 control_name")

    def normalized(value):
        return unicodedata.normalize("NFKC", value.strip()).casefold()

    def unresolved(phase, rows):
        return {"ok": True, "phase": phase, "windows": rows, "control_name": control_name,
                "next": "按已核实的窗口身份继续 snapshot。找到唯一控件后再执行操作。"}

    def image_for(row):
        _, pid, _ = identity(row["hwnd"])
        require(pid == row["pid"], "窗口身份已变化")
        return os.path.normcase(psutil.Process(pid).exe())

    scope = match.strip()
    windows = list_windows(scope)["windows"]
    application_scope = False
    if not windows:
        short = re.sub(r"(?:应用程序|程序|应用|客户端|\s+(?:application|app|client|program))$", "", scope, flags=re.I).strip()
        if len(short) >= 2 and short != scope:
            windows = list_windows(short)["windows"]
            application_scope = True
    if not windows:
        return unresolved("not_found", [])
    try:
        exact_title = [row for row in windows if normalized(row["title"]) == normalized(scope)]
        candidates = exact_title or windows
        images = {image_for(row) for row in candidates}
        if len(windows) >= 64 or len(images) != 1 or not all(images):
            return unresolved("ambiguous_application", candidates)
        windows = candidates
        image = images.pop()
        app_names = (os.path.basename(image), Path(image).stem, *application_names(image))
        application_scope = application_scope or any(normalized(scope) == normalized(name) for name in app_names)
        if application_scope and not exact_title:
            family = list_windows(os.path.basename(image))["windows"]
            if len(family) >= 64:
                return unresolved("incomplete", windows)
            candidates = [row for row in family if row["process"].casefold() == os.path.basename(image).casefold() and image_for(row) == image]
        if not candidates or len(candidates) > 8:
            return unresolved("incomplete", windows)
        matches = []
        wanted = control_name.strip()
        automation = _AutomationClient.instance().IUIAutomation
        condition = automation.CreatePropertyCondition(ui.PropertyId.NameProperty, wanted)
        cutoff = time.monotonic() + 8.0
        for row in candidates:
            if time.monotonic() >= cutoff or row["minimized"] or image_for(row) != image:
                return unresolved("incomplete", windows)
            check_surface(row["hwnd"], row["pid"])
            root = ui.ControlFromHandle(row["hwnd"])
            if root is None or root.IsPassword:
                return unresolved("incomplete", windows)
            elements = root.Element.FindAll(4, condition)
            if elements.Length > 96:
                return unresolved("incomplete", windows)
            bounds = client_bounds(row["hwnd"])
            for index in range(elements.Length):
                control = ui.Control.CreateControlFromElement(elements.GetElement(index))
                if within_root(control, root) and not control.IsOffscreen and local_rect(control, bounds) and control.Name == wanted:
                    matches.append((row, tuple(control.GetRuntimeId() or ()), control))
        if len(matches) != 1:
            observed = {row["hwnd"]: row for row, _, _ in matches}
            return unresolved("ambiguous_control" if matches else "not_found", list(observed.values()) if matches else windows)
        row, matched_id, _ = matches[0]
        if image_for(row) != image:
            return unresolved("incomplete", windows)
        snap = snapshot(row["hwnd"], {"use_vision": False, "use_ocr": False})
        view = VIEWS.get(snap.get("view"))
        if not view or not matched_id:
            return unresolved("incomplete", windows)
        refs = [ref for ref, node in view.nodes.items() if node.runtime_id == matched_id and node.control.Name == wanted]
        if len(refs) != 1:
            return unresolved("incomplete", windows)
        return {**snap, "phase": "control_found", "control_name": control_name, "matched_ref": refs[0], "application_path": image,
                "next": "可用此 hwnd、view 及控件 ref 执行用户指定的操作，完成后回读目标。"}
    except (OSError, ValueError, RuntimeError, psutil.Error, gui.error, COMError):
        return unresolved("incomplete", windows)


class GuiThreadInfo(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("flags", wintypes.DWORD),
                *((name, wintypes.HWND) for name in ("active", "focus", "capture", "menu_owner", "move_size", "caret")),
                ("caret_rect", wintypes.RECT)]


def owned_popups(hwnd):
    """Visible owned top-level windows in front-to-back z order."""
    tid, pid, _ = identity(hwnd)
    info = GuiThreadInfo()
    info.size = ctypes.sizeof(info)
    menu_owner = info.menu_owner if ctypes.windll.user32.GetGUIThreadInfo(tid, ctypes.byref(info)) else None
    ctypes.windll.kernel32.SetLastError(0)
    candidates = []
    def find(other, unused):
        if other != hwnd and gui.IsWindowVisible(other) and win32process.GetWindowThreadProcessId(other)[1] == pid and not gui.IsIconic(other) and not is_cloaked(other):
            kind = gui.GetClassName(other)
            if kind.lower() in {"tooltips_class32", "sysshadow", "ime", "msctfime ui"}:
                return True
            if (belongs(hwnd, other) or (kind == "#32768" and menu_owner and belongs(hwnd, menu_owner)
                                         and win32process.GetWindowThreadProcessId(other)[0] == tid)):
                candidates.append(other)
        return True
    try:
        gui.EnumWindows(find, None)
    except gui.error:
        pass
    return candidates


def owned_popup(hwnd):
    return next(iter(owned_popups(hwnd)), None)


def local_rect(control, bounds):
    box = control.BoundingRectangle
    l, t, r, b = bounds
    return clipped((box.left-l, box.top-t, box.right-l, box.bottom-t), (r-l, b-t))


def clear_secret_cache(hwnd=None):
    if hwnd is None:
        _SECRET_CACHE.clear()
    else:
        for key in [k for k in _SECRET_CACHE if k[0] == hwnd]:
            _SECRET_CACHE.pop(key, None)


SECRET_RECTS_TTL = 0.5  # Wave 1 short TTL for repeated snapshot/drag/find_text password scans
_SNAPSHOT_SECRET_REUSE_TTL = 0.25  # Single-snapshot reuse window (cuts 3x FindAll(IsPassword) to 1x)


def _secret_cache_context(hwnd):
    """Cheap Win32 invalidation context: title + focused window (any focus/title change misses the cache)."""
    try:
        title = gui.GetWindowText(hwnd)[:240]
    except Exception:
        title = None
    try:
        info = win32gui_thread_focus(hwnd)
    except Exception:
        info = None
    return title, info


def win32gui_thread_focus(hwnd):
    tid, _ = win32process.GetWindowThreadProcessId(hwnd)

    class _GUITHREADINFO(ctypes.Structure):
        _fields_ = [("cbSize", ctypes.c_uint32), ("flags", ctypes.c_uint32), ("hwndActive", ctypes.c_void_p),
                    ("hwndFocus", ctypes.c_void_p), ("hwndCapture", ctypes.c_void_p), ("hwndMenuOwner", ctypes.c_void_p),
                    ("hwndMoveSize", ctypes.c_void_p), ("hwndCaret", ctypes.c_void_p), ("rcCaret", ctypes.c_long * 4)]
    info = _GUITHREADINFO()
    info.cbSize = ctypes.sizeof(_GUITHREADINFO)
    if not ctypes.windll.user32.GetGUIThreadInfo(ctypes.c_uint32(tid), ctypes.byref(info)):
        return None
    return int(info.hwndFocus or 0), int(info.hwndActive or 0)


def secret_rects(root, bounds, *, ttl=0.0, hwnd=None, instance=None):
    # Query the entire target for password fields even when the public tree is truncated.
    # Optional short TTL avoids redundant full-subtree COM walks inside rapid non-export polls.
    # Cache key = (hwnd, instance, bounds, title, focus); clear_secret_cache(hwnd) runs after every input step.
    configure_uia_timeouts()
    if hwnd is not None and instance is None:
        try:
            instance = identity(hwnd)
        except Exception:
            instance = None
    cache_key = ((hwnd, tuple(instance), tuple(bounds)) + _secret_cache_context(hwnd)
                 if (hwnd is not None and instance is not None) else None)
    now = time.monotonic()
    if ttl > 0.0 and cache_key is not None:
        cached = _SECRET_CACHE.get(cache_key)
        if cached is not None and (now - cached[0]) <= ttl:
            return list(cached[1])
    automation = _AutomationClient.instance().IUIAutomation
    condition = automation.CreatePropertyCondition(ui.PropertyId.IsPasswordProperty, True)
    array = root.Element.FindAll(7, condition)
    require(array.Length <= 64, "protected_window：窗口内的受保护区域过多")
    boxes = []
    l, t, r, b = bounds
    for i in range(array.Length):
        element = ui.Control.CreateControlFromElement(array.GetElement(i))
        require(element is not None, "protected_window：无法核实受保护控件")
        if not element.IsOffscreen:
            box = element.BoundingRectangle
            # Skip strictly empty (0x0) or completely out-of-bounds password elements
            # instead of raising protected_window and bricking the entire app.
            if box.right <= box.left or box.bottom <= box.top:
                continue
            if box.right <= l or box.left >= r or box.bottom <= t or box.top >= b:
                continue
            rect = local_rect(element, bounds)
            if rect is not None:
                boxes.append(rect)
    if cache_key is not None:
        if len(_SECRET_CACHE) > 64:
            _SECRET_CACHE.clear()
        _SECRET_CACHE[cache_key] = (now, tuple(boxes))
    return boxes


def contains(rect, point):
    return rect[0] <= point[0] < rect[2] and rect[1] <= point[1] < rect[3]


def checked_frame(hwnd, bounds, root, before=None, *, mask_ttl=0.0, instance=None, for_export=True, reuse_before=False,
                  min_seq=None, fresh_timeout=0.16, before_fresh_at=None, before_context=None):
    # A field can move or appear while Windows copies the pixels.
    # Only reuse a fresh pre-capture scan. Password rectangles can move without a
    # title or focus change, so exports need another provider scan after capture.
    def _fresh_before_valid():
        if before_fresh_at is None or before is None:
            return False
        if (time.monotonic() - before_fresh_at) > _SNAPSHOT_SECRET_REUSE_TTL:
            return False
        if before_context is not None and _secret_cache_context(hwnd) != before_context:
            return False
        return True

    if for_export:
        if instance is None:
            instance = identity(hwnd)
        if not _fresh_before_valid():
            fresh_before = secret_rects(root, bounds, ttl=0.0, hwnd=hwnd, instance=instance)
            before = list(set(before or ()).union(fresh_before))
    elif before is None:
        before = secret_rects(root, bounds, ttl=mask_ttl, hwnd=hwnd, instance=instance)
    if min_seq is not None:
        frame, backend, captured = capture_client(hwnd, min_seq=min_seq, fresh_timeout=fresh_timeout)
    else:
        frame, backend, captured = capture_client(hwnd)
    try:
        if captured != bounds or client_bounds(hwnd) != bounds:
            raise ValueError("view_changed：窗口位置发生改变，请重新观察")
        if for_export:
            after = secret_rects(root, bounds, ttl=0.0, hwnd=hwnd, instance=instance)
            if identity(hwnd) != instance:
                raise ValueError("view_changed：原窗口已经更换，请重新观察")
            require(client_bounds(hwnd) == bounds, "view_changed：窗口位置发生改变，请重新观察")
        else:
            after = before if (reuse_before or mask_ttl > 0.0) else secret_rects(root, bounds, ttl=0.0, hwnd=hwnd, instance=instance)
        mask = list(set(before).union(after))
        paint = ImageDraw.Draw(frame)
        for l, t, r, b in mask:
            paint.rectangle((l, t, r-1, b-1), fill="#31343b")
        return frame, backend, mask
    except Exception:
        frame.close()
        raise


def pattern(control, name):
    prop = getattr(ui.PropertyId, "Is" + name + "PatternAvailableProperty")
    if not control.GetPropertyValue(prop):
        return None
    item = control.GetPattern(getattr(ui.PatternId, name + "Pattern"))
    require(item is not None, "uia_unavailable：控件的当前模式无法读取")
    return item


@dataclass
class Node:
    control: object
    runtime_id: tuple
    row: dict
    value_digest: str = ""


@lru_cache(maxsize=1)
def action_cache():
    request = _AutomationClient.instance().IUIAutomation.CreateCacheRequest()
    for prop in ACTION_PROPERTIES.values():
        request.AddProperty(prop)
    return request


@lru_cache(maxsize=1)
def observation_cache():
    request = _AutomationClient.instance().IUIAutomation.CreateCacheRequest()
    for name in ("IsPassword", "IsOffscreen", "BoundingRectangle", "ControlType", "Name", "AutomationId",
                 "IsEnabled", "IsKeyboardFocusable", "HasKeyboardFocus", "RuntimeId"):
        request.AddProperty(getattr(ui.PropertyId, name + "Property"))
    for prop in ACTION_PROPERTIES.values():
        request.AddProperty(prop)
    value_prop = getattr(ui.PropertyId, "ValueValueProperty", None)
    if value_prop is not None:
        request.AddProperty(value_prop)
    return request


def node_for(control, bounds, ref, cached=None):
    hidden = (cached.CachedIsPassword or cached.CachedIsOffscreen) if cached else (control.IsPassword or control.IsOffscreen)
    if hidden:
        return None
    if cached:
        box = cached.CachedBoundingRectangle
        l, t, r, b = bounds
        rect = clipped((box.left-l, box.top-t, box.right-l, box.bottom-t), (r-l, b-t))
    else:
        rect = local_rect(control, bounds)
    if rect is None:
        return None
    role = ui.ControlTypeNames[cached.CachedControlType] if cached else control.ControlTypeName
    name = cached.CachedName if cached else control.Name
    automation_id = cached.CachedAutomationId if cached else control.AutomationId
    row = {"ref": ref, "name": (name or "")[:240], "role": role, "rect": list(rect),
           "automation_id": (automation_id or "")[:180],
           "enabled": bool(cached.CachedIsEnabled if cached else control.IsEnabled), "interactive": role in INTERACTIVE}
    patterns_known = False
    try:
        element = cached or control.Element.BuildUpdatedCache(action_cache())
        patterns = [name for name, prop in ACTION_PROPERTIES.items() if element.GetCachedPropertyValue(prop) is True]
        patterns_known = True
        if patterns:
            row.update(patterns=patterns, interactive=True)
    except COMError:
        # Some providers expose a role and bounds without implementing pattern caching.
        pass
    value_digest = ""
    has_value_pattern = "Value" in row.get("patterns", ())
    if has_value_pattern or (role in EDITABLE and not patterns_known):
        original = None
        if cached is not None and has_value_pattern:
            value_prop = getattr(ui.PropertyId, "ValueValueProperty", None)
            if value_prop is not None:
                try:
                    cached_val = cached.GetCachedPropertyValue(value_prop)
                    if isinstance(cached_val, str):
                        original = cached_val
                except (COMError, AttributeError, RuntimeError):
                    pass
        if original is None and (role in EDITABLE or (cached is None and has_value_pattern)):
            # Password was already ruled out by `hidden` above; avoid a second COM call when cached.
            is_pwd = False if cached is not None else control.IsPassword
            if not is_pwd:
                value = pattern(control, "Value")
                if value:
                    original = str(value.Value or "")
        if original is not None:
            row["value"] = original[:1000]
            value_digest = hashlib.sha256(original.encode()).hexdigest()
    elif role == "DocumentControl":
        # P1-30: Compute value_digest for DocumentControl via TextPattern so non-empty
        # editors (Notepad/Word/VS Code) carry an observed baseline digest instead of "".
        try:
            is_pwd = False if cached is not None else control.IsPassword
            if not is_pwd:
                text_pat = pattern(control, "Text")
                if text_pat is not None:
                    doc_text = text_pat.DocumentRange.GetText(8193)
                    if isinstance(doc_text, str):
                        value_digest = hashlib.sha256(doc_text.encode()).hexdigest()
        except (COMError, AttributeError, RuntimeError, ValueError):
            pass
    runtime_id = cached.GetCachedPropertyValue(ui.PropertyId.RuntimeIdProperty) if cached else control.GetRuntimeId()
    return Node(control, tuple(runtime_id or ()), row, value_digest)


def within_root(control, root):
    root_id = tuple(root.GetRuntimeId() or ())
    if not root_id:
        return False
    for _ in range(64):
        if not control or control.IsPassword:
            return False
        if root_id == tuple(control.GetRuntimeId() or ()):
            return True
        control = control.GetParentControl()
    return False


def observed_children(parent, walker=None):
    raw=walker is not None
    walker = walker if walker is not None else _AutomationClient.instance().ViewWalker
    request = observation_cache()
    previous = None
    while True:
        try:
            if previous is None:
                element = walker.GetFirstChildElementBuildCache(parent.Element, request)
            else:
                element = walker.GetNextSiblingElementBuildCache(previous.Element, request)
            if not element:
                return
            constructor = ui.ControlConstructors.get(element.CachedControlType, ui.Control)
            control = constructor(element=element)
        except (COMError, AttributeError, NotImplementedError):
            if raw:
                raise
            control = parent.GetFirstChildControl() if previous is None else previous.GetNextSiblingControl()
            if not control:
                return
            element = None
        yield control, element
        previous = control


_DEFERRED_CHROME_ROLES = frozenset({
    "ToolBarControl", "MenuBarControl", "MenuControl",
    "StatusBarControl", "TitleBarControl", "ScrollBarControl",
})
_CONTENT_PRIORITY_ROLES = frozenset({
    "EditControl", "DocumentControl", "DataGridControl",
    "TableControl", "ListControl", "TreeControl",
})
_RIBBON_NAME_HINTS = ("ribbon", "功能区", "工具栏", "菜单栏", "toolbar", "menubar")


def _normalize_role_filter(role):
    if role is None:
        return None
    raw = [role] if isinstance(role, str) else list(role) if isinstance(role, (list, tuple, set)) else []
    out = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        for part in item.split(","):
            s = part.strip()
            if not s:
                continue
            low = s.casefold()
            out.add(low)
            if not low.endswith("control"):
                out.add(low + "control")
            else:
                out.add(low[:-7])
    return out or None


def _matches_collect_filter(row, query_norm, role_set):
    if role_set is not None:
        rlow = (row.get("role") or "").casefold()
        if rlow not in role_set and rlow.removesuffix("control") not in role_set:
            return False
    if query_norm:
        hay = unicodedata.normalize(
            "NFKC",
            " ".join(
                str(row.get(k) or "")
                for k in ("name", "value", "automation_id", "role")
            ),
        ).casefold()
        if query_norm not in hay:
            return False
    return True


def _focused_ancestor_rids(focused_control, root, max_depth=16):
    rids = set()
    if focused_control is None:
        return rids
    try:
        root_rid = tuple(root.GetRuntimeId() or ())
    except Exception:
        root_rid = ()
    cur = focused_control
    for _ in range(max_depth):
        if cur is None:
            break
        try:
            if cur.IsPassword:
                return set()
            rid = tuple(cur.GetRuntimeId() or ())
            if rid:
                rids.add(rid)
                if root_rid and rid == root_rid:
                    break
            cur = cur.GetParentControl()
        except Exception:
            break
    return rids


def _classify_priority_tier(control, cached, bounds, raw_depth, focus_rids):
    """Assign 0 (focus/modal/main viewport), 1 (normal), or 2 (deferred ribbon/toolbar/chrome)."""
    if raw_depth == 0:
        return 0
    try:
        role = ui.ControlTypeNames[cached.CachedControlType] if cached else (control.ControlTypeName or "")
    except Exception:
        role = ""
    try:
        has_focus = bool(cached.CachedHasKeyboardFocus if cached else control.HasKeyboardFocus)
    except Exception:
        has_focus = False
    if has_focus:
        return 0
    if focus_rids:
        try:
            rid = tuple((cached.GetCachedPropertyValue(ui.PropertyId.RuntimeIdProperty) if cached else control.GetRuntimeId()) or ())
            if rid and rid in focus_rids:
                return 0
        except Exception:
            pass
    if role == "WindowControl":
        return 0
    if role in _DEFERRED_CHROME_ROLES:
        return 2
    try:
        name_low = ((cached.CachedName if cached else control.Name) or "").casefold()
    except Exception:
        name_low = ""
    if name_low and any(h in name_low for h in _RIBBON_NAME_HINTS) and role in {
        "PaneControl", "GroupControl", "TabControl", "ToolBarControl", "CustomControl"
    }:
        return 2
    if role in _CONTENT_PRIORITY_ROLES:
        return 0
    try:
        box = cached.CachedBoundingRectangle if cached else control.BoundingRectangle
        w = max(1, bounds[2] - bounds[0])
        h = max(1, bounds[3] - bounds[1])
        if box.right > box.left and box.bottom > box.top:
            rl, rt, rr, rb = box.left - bounds[0], box.top - bounds[1], box.right - bounds[0], box.bottom - bounds[1]
            # Defer thin top chrome/ribbon strips (entirely within top 14% of client height).
            if rb <= h * 0.14 and (rb - rt) <= h * 0.14:
                return 2
            # Prioritize controls overlapping the central viewport content area.
            vp = (w * 0.12, h * 0.15, w * 0.96, h * 0.96)
            if overlap((rl, rt, rr, rb), vp) > 0:
                return 0
    except Exception:
        pass
    return 1


def collect(root, bounds, limit=240, protection=None, region=None, budget_s=1.0, *,
            query=None, role=None, prioritize_viewport=True, focused_control=None):
    configure_uia_timeouts()
    nodes = {}
    query_norm = unicodedata.normalize("NFKC", query.strip()).casefold() if isinstance(query, str) and query.strip() else ""
    role_set = _normalize_role_filter(role)
    has_filter = bool(query_norm or role_set)
    focus_rids = _focused_ancestor_rids(focused_control, root) if (prioritize_viewport and focused_control is not None) else set()
    # Queue tuples: (siblings_iter, semantic_depth, raw_depth, parent_ref)
    # 3-tier priority buckets ensure focused control subtree + active modal dialogs + central
    # viewport content region are expanded BEFORE top ribbons/toolbars can starve the 240-node cap!
    max_semantic_depth = 28
    max_raw_depth = 48
    queues = [deque([(iter([(root, None)]), 0, 0, None)]), deque(), deque()]
    end = time.monotonic() + float(budget_s)
    partial = False
    visited_total = 0
    max_visited = max(limit * 8, 1200) if has_filter else max(limit * 4, 960)
    # ControlViewWalker skips decorative/raw wrappers so large Electron/Office apps fit in the node budget.
    # Password fields are always masked authoritatively via targeted secret_rects() FindAll(IsPassword).
    walker = _AutomationClient.instance().ViewWalker

    def _queue_len():
        return len(queues[0]) + len(queues[1]) + len(queues[2])

    def _pop_next():
        for prio in (0, 1, 2):
            if queues[prio]:
                return prio, queues[prio].popleft()
        return None, None

    while _queue_len() > 0 and len(nodes) < limit and visited_total < max_visited and time.monotonic() < end:
        cur_prio, entry = _pop_next()
        if entry is None:
            break
        siblings, sem_depth, raw_depth, parent_ref = entry
        try:
            found = next(siblings, None)
            if found is None:
                continue
            queues[cur_prio].append((siblings, sem_depth, raw_depth, parent_ref))
            visited_total += 1
            control, cached = found
            password = cached.CachedIsPassword if cached else control.IsPassword
            if password:
                partial = True
                offscreen = cached.CachedIsOffscreen if cached else control.IsOffscreen
                if protection is not None and not offscreen:
                    box = local_rect(control, bounds)
                    if box is not None:
                        protection.append(box)
                continue
            if region and raw_depth:
                box = cached.CachedBoundingRectangle if cached else control.BoundingRectangle
                if box.right > box.left and box.bottom > box.top:
                    rect = (box.left-bounds[0], box.top-bounds[1], box.right-bounds[0], box.bottom-bounds[1])
                    if not overlap(rect, region):
                        partial = True
                        continue
            ref = len(nodes) + 1
            node = node_for(control, bounds, ref, cached)
            can_descend = sem_depth < max_semantic_depth and raw_depth < max_raw_depth
            children = observed_children(control, walker) if can_descend else None
            if not can_descend:
                partial = True
            collapsed = False
            if node and children is not None and raw_depth and node.row["role"] in {"GroupControl", "PaneControl"}:
                row = node.row
                focusable = ((cached.CachedIsKeyboardFocusable or cached.CachedHasKeyboardFocus) if cached else
                             (control.IsKeyboardFocusable or control.HasKeyboardFocus))
                if not (row["interactive"] or row["name"] or row["automation_id"] or row.get("value") or focusable):
                    if row["role"] == "GroupControl":
                        node = None
                        collapsed = True
                    else:
                        first = next(children, None)
                        if first is not None:
                            node = None
                            collapsed = True
                            children = chain((first,), children)
            emitted_ref = None
            if node:
                if not has_filter or _matches_collect_filter(node.row, query_norm, role_set):
                    if parent_ref and parent_ref in nodes:
                        node.row["parent_ref"] = parent_ref
                    nodes[ref] = node
                    emitted_ref = ref
            if children is not None:
                if _queue_len() < 640:
                    next_sem = sem_depth if collapsed else sem_depth + 1
                    next_parent = emitted_ref if emitted_ref is not None else parent_ref
                    if prioritize_viewport and region is None and raw_depth <= 2:
                        # Partition shallow structural children by priority so main viewport/modals/focus
                        # expand before top ribbons/toolbars.
                        batch = []
                        for _ in range(24):
                            ch = next(children, None)
                            if ch is None:
                                break
                            batch.append(ch)
                        if batch:
                            buckets = ([], [], [])
                            for ch_ctrl, ch_cached in batch:
                                tier = _classify_priority_tier(ch_ctrl, ch_cached, bounds, raw_depth + 1, focus_rids)
                                buckets[tier].append((ch_ctrl, ch_cached))
                            for tier in (0, 1, 2):
                                if buckets[tier]:
                                    queues[tier].append((iter(buckets[tier]), next_sem, raw_depth + 1, next_parent))
                        # If more than 24 direct children exist, keep the lazy remainder in normal bucket.
                        if len(batch) == 24:
                            queues[1].append((children, next_sem, raw_depth + 1, next_parent))
                    else:
                        target_prio = cur_prio if (prioritize_viewport and region is None and raw_depth >= 1) else 0
                        queues[target_prio].append((children, next_sem, raw_depth + 1, next_parent))
                else:
                    partial = True
        except (OSError, COMError, LookupError, RuntimeError, AttributeError, NotImplementedError):
            partial = True
    return nodes, (_queue_len() > 0) or partial


@dataclass
class View:
    at: float
    hwnd: int
    instance: tuple
    bounds: tuple
    root: object
    nodes: dict
    marks: dict
    signature: object
    foreground_sample: tuple = ()
    masks: tuple | None = None
    title: str = ""
    popup_hwnd: int | None = None
    saved_nodes: dict | None = None
    session: str | None = None
    image_uploaded: bool = False
    is_diff_only: bool = False
    image_key: str | None = None

    @property
    def size(self):
        l, t, r, b = self.bounds
        return r-l, b-t

    def check(self):
        require(identity(self.hwnd) == self.instance, "view_changed：原窗口已经更换，请重新观察")
        check_surface(self.hwnd, self.instance[1])
        if client_bounds(self.hwnd) != self.bounds:
            suffix = view_diff_summary(
                self.hwnd,
                expected_bounds=self.bounds,
                expected_title=self.title or None,
                expected_popup=self.popup_hwnd,
            )
            raise ValueError("view_changed：窗口位置或尺寸已经变化，请重新观察" + suffix)


def store_view(token, view, *, max_views=24, max_age=600):
    """Store view in VIEWS and evict expired/overflow entries without closing still-referenced signatures (P1-29)."""
    now_mono = time.monotonic()
    for old_token in [k for k, v in list(VIEWS.items()) if now_mono - v.at >= max_age]:
        VIEWS.pop(old_token, None)
    VIEWS[token] = view
    VIEWS.move_to_end(token)
    while len(VIEWS) > max_views:
        VIEWS.popitem(last=False)


def view_for(hwnd, token):
    item = VIEWS.get(token) if isinstance(token, str) else None
    require(item and item.hwnd == hwnd and time.monotonic()-item.at < 600,
            "view_expired：观察已过期，请先取该窗口的新快照")
    item.check()
    return item


def rendered_frame_key(frame, marks, region=None, high_res=False, resolution=None, *, sig=None):
    """Identify the masked source pixels (via lightweight 320x200 thumbnail hash) and every overlay input."""
    if sig is not None and getattr(sig, "size", None) == (320, 200):
        thumb_bytes = sig.tobytes()
    elif frame.size == (320, 200):
        thumb_bytes = frame.tobytes()
    else:
        with fingerprint(frame) as thumb:
            thumb_bytes = thumb.tobytes()
    digest = hashlib.sha256(thumb_bytes)
    overlay = [(m["mark"], m["source"], tuple(m["rect"])) for m in marks]
    digest.update(repr((frame.mode, frame.size, region, high_res, resolution, overlay)).encode("utf8"))
    return digest.hexdigest()


def add_contour_marks(frame, marks, masks, region, budget):
    """Add visual candidates to this view in full-client coordinates; no text recognition."""
    from icon_model import detect_icons_local

    if region:
        left, top = region[:2]
        with frame.crop(region) as crop:
            boxes, elapsed = detect_icons_local(crop)
        boxes = [(l + left, t + top, r + left, b + top) for l, t, r, b in boxes]
    else:
        boxes, elapsed = detect_icons_local(frame)
    added = 0
    for box in boxes:
        if added >= budget or len(marks) >= 180:
            break
        if any(overlap(box, mask) > 0 for mask in masks):
            continue
        if any(overlap(box, mark["rect"]) > 0.5 for mark in marks):
            continue
        marks.append({"mark": len(marks) + 1, "source": "icon", "rect": list(box),
                      "role": "Icon", "text": "", "point_1000": normalized(center(box), frame.size)})
        added += 1
    return added, elapsed


UIA_OCR_COVERAGE_THRESHOLD = 0.40
_THIN_UIA_OCR_PROCS = frozenset({
    "wechat", "weixin", "qq", "qqnt", "dingtalk", "feishu", "lark",
    "wps", "et", "wpp", "excel", "winword", "powerpnt",
})
_THIN_UIA_OCR_CLASSES = (
    "qt5qwindowicon", "qt6", "wechatmainwindow", "weixin",
    "txguifoundation", "dingtalk", "feishu",
    "xlmain", "opusapp", "pptframeclass",
    "kwpsmainframe", "ketmainframe", "kwppmainframe",
)


def _is_thin_uia_surface(hwnd, instance, *, surface_info=None, informative=0, mixed=False, uia_coverage=None):
    """Return True for custom-drawn / thin-UIA surfaces (WeChat/WPS/Office/Electron) when UIA spatial coverage <40%."""
    if isinstance(surface_info, dict) and surface_info.get("is_browser"):
        return False
    cls = ""
    try:
        cls = (gui.GetClassName(hwnd) or "").casefold()
    except Exception:
        cls = ""
    proc_name = ""
    proc_stem = ""
    try:
        pid = instance[1] if isinstance(instance, (tuple, list)) and len(instance) >= 2 else None
        if pid:
            proc_name = (psutil.Process(pid).name() or "").casefold()
            proc_stem = proc_name[:-4] if proc_name.endswith(".exe") else proc_name
    except Exception:
        proc_name = ""
        proc_stem = ""
    if proc_name in BROWSERS:
        return False
    if proc_stem in _THIN_UIA_OCR_PROCS or any(proc_stem.startswith(p) for p in ("wechat", "weixin", "dingtalk", "feishu")):
        return True
    if cls and any(tok in cls for tok in _THIN_UIA_OCR_CLASSES):
        return True
    if cls == "chrome_widgetwin_1":
        # Covers Electron apps (VS Code, Notion, Figma, Slack, Feishu, Bilibili, etc.) whose outer chrome
        # exposes 15-50 UIA buttons while the main canvas has <40% UIA spatial coverage.
        if informative < 5 or mixed or (uia_coverage is not None and uia_coverage < UIA_OCR_COVERAGE_THRESHOLD):
            return True
    if uia_coverage is not None and uia_coverage < UIA_OCR_COVERAGE_THRESHOLD and proc_stem and not mixed and informative < 5:
        return True
    return False


_A11Y_WARMUP_WAIT_S = 0.25
_A11Y_WARMUP_TRIED = OrderedDict()
_WM_GETOBJECT = 0x003D
_OBJID_CLIENT = -4
_UIA_ROOT_OBJECT_ID = -25
_SMTO_ABORTIFHUNG = 0x0002


def _nudge_chromium_a11y(hwnd):
    """Send non-blocking WM_GETOBJECT to hydrate lazy Chromium/Electron UIA trees."""
    user32 = ctypes.windll.user32
    result = ctypes.c_size_t(0)
    targets = [hwnd]
    try:
        child = gui.FindWindowEx(hwnd, 0, "Chrome_RenderWidgetHostHWND", None)
        if child:
            targets.append(child)
    except Exception:
        pass
    for target in targets:
        for obj_id in (_UIA_ROOT_OBJECT_ID, _OBJID_CLIENT):
            try:
                user32.SendMessageTimeoutW(
                    wintypes.HWND(target), _WM_GETOBJECT, 0, wintypes.LPARAM(obj_id),
                    _SMTO_ABORTIFHUNG, 100, ctypes.byref(result),
                )
            except Exception:
                pass


def _should_retry_chromium_a11y(hwnd, instance, informative):
    """Allow one bounded 250ms lazy-a11y warmup retry per fresh Chrome_WidgetWin_1 window instance."""
    if informative >= 3:
        return False
    try:
        cls = (gui.GetClassName(hwnd) or "").casefold()
    except Exception:
        return False
    if cls != "chrome_widgetwin_1":
        return False
    key = (hwnd, instance)
    if key in _A11Y_WARMUP_TRIED:
        return False
    _A11Y_WARMUP_TRIED[key] = time.monotonic()
    while len(_A11Y_WARMUP_TRIED) > 64:
        _A11Y_WARMUP_TRIED.popitem(last=False)
    return True


def _merge_uia_and_hole_marks(uia_marks, hole_marks, sizes, *, limit=180):
    """Combine full-window UIA marks with spatial-hole OCR/icon marks without starving the hole."""
    extra = []
    for m in hole_marks:
        if m.get("source") == "UIA":
            continue
        rect = m.get("rect")
        label = m.get("text") or ""
        if rect and label and any(
            u.get("text") == label and overlap(rect, u["rect"]) >= 0.35 for u in uia_marks
        ):
            continue
        extra.append(dict(m))
    if limit is not None and (len(uia_marks) + len(extra)) > limit:
        if extra:
            vis_cap = min(len(extra), max(48, limit // 2))
            uia_cap = max(0, limit - vis_cap)
            merged = [dict(m) for m in uia_marks[:uia_cap]] + extra[:vis_cap]
        else:
            merged = [dict(m) for m in uia_marks[:limit]]
    else:
        merged = [dict(m) for m in uia_marks] + extra
    for i, mark in enumerate(merged, 1):
        mark.update(mark=i, point_1000=normalized(center(mark["rect"]), sizes))
    return merged


def snapshot(hwnd, args):
    foreground_sample = (gui.GetForegroundWindow(), input_tick())
    instance = identity(hwnd)
    surface_info = check_surface(hwnd, instance[1]) or {}
    if args.get("_prefer_wgc") is True:
        set_prefer_wgc_hint(hwnd)
    if gui.IsIconic(hwnd):
        return {"ok": False, "state": "window_minimized", "hwnd": hwnd, "error": "窗口已最小化，显式恢复后重新观察"}
    if not _is_desktop_interactive():
        return _desktop_locked_receipt(hwnd)
    bounds = client_bounds(hwnd)
    size=(bounds[2]-bounds[0],bounds[3]-bounds[1])
    region=pixel_region(args["region_1000"],size) if "region_1000" in args else None
    query_filter = args.get("query") if isinstance(args.get("query"), str) and args["query"].strip() else None
    role_filter = args.get("role") if isinstance(args.get("role"), (str, list, tuple)) else None
    root = ui.ControlFromHandle(hwnd)
    require(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
    collect_root = root
    root_ref = args.get("root_ref")
    if root_ref is not None:
        require(type(root_ref) is int and root_ref > 0, "root_ref 需要有效的正整数控件编号")
        prev_token = args.get("view")
        require(isinstance(prev_token, str) and bool(prev_token), "使用 root_ref 聚焦子树时需要传入原快照的 view")
        if prev_token in VIEWS:
            prev_view = view_for(hwnd, prev_token)
            if root_ref not in prev_view.nodes and getattr(prev_view, "saved_nodes", None):
                from window_engine import ensure_view_node
                ensure_view_node(prev_view, root_ref)
        else:
            from window_engine import resolve_view
            prev_view = resolve_view(hwnd, prev_token, [{"ref": root_ref}])
        sub_node = prev_view.nodes.get(root_ref)
        require(sub_node is not None, "view_changed：root_ref 控件不在当前视图内")
        sub_ctrl = validate_node(prev_view, sub_node)
        require(within_root(sub_ctrl, root) and not sub_ctrl.IsPassword, "protected_window：无法核实子树根控件")
        collect_root = sub_ctrl
    pixels = args.get("pixels_only") is True
    vision = args.get("use_vision") is True
    prefetched_rows = args.get("_prefetched_rows") if isinstance(args.get("_prefetched_rows"), list) else None
    prefetched_nodes = args.get("_prefetched_nodes") if isinstance(args.get("_prefetched_nodes"), dict) else None
    saved_nodes_map = None
    collected_secret = []
    a11y_warmup_retried = False
    if prefetched_rows is not None and not pixels and root_ref is None:
        nodes = {}
        rows = prefetched_rows
        partial = bool(args.get("_prefetched_partial", False))
        if prefetched_nodes is not None:
            saved_nodes_map = {
                str(k): {
                    "id": list(v.get("id") or ()),
                    "row": dict(v["row"]),
                    "value_digest": v.get("value_digest") or "",
                }
                for k, v in prefetched_nodes.items()
                if isinstance(v, dict) and isinstance(v.get("row"), dict)
            }
        else:
            saved_nodes_map = {
                str(r["ref"]): {"id": [], "row": dict(r), "value_digest": ""}
                for r in rows if isinstance(r, dict) and isinstance(r.get("ref"), int)
            }
    else:
        focus_ctrl = None
        if not pixels and belongs(hwnd, gui.GetForegroundWindow()):
            try:
                cand_focus = ui.GetFocusedControl()
                if within_root(cand_focus, root):
                    focus_ctrl = cand_focus
            except (OSError, COMError, RuntimeError):
                focus_ctrl = None
        collect_kwargs = {"region": region, "protection": collected_secret}
        if query_filter is not None:
            collect_kwargs["query"] = query_filter
        if role_filter is not None:
            collect_kwargs["role"] = role_filter
        if focus_ctrl is not None:
            collect_kwargs["focused_control"] = focus_ctrl
        nodes, partial = ({}, True) if pixels else collect(collect_root, bounds, **collect_kwargs)
        if not pixels and focus_ctrl is not None:
            try:
                item = node_for(focus_ctrl, bounds, len(nodes)+1)
                if item and (not region or overlap(item.row["rect"],region)>0):
                    existing = next((n for n in nodes.values() if n.runtime_id == item.runtime_id), None)
                    if existing is None:
                        nodes[item.row["ref"]] = item
                    (existing or item).row["focused"] = True
            except (OSError, COMError, RuntimeError):
                pass
        rows = [n.row for n in nodes.values()]
        # 1-shot 250ms Electron/Chromium lazy-a11y warmup retry when a fresh Chrome_WidgetWin_1 yields <3 informative controls.
        if not pixels and root_ref is None and query_filter is None and role_filter is None:
            init_inf = sum(bool(r["interactive"] and (r["name"] or r.get("value"))) for r in rows)
            if _should_retry_chromium_a11y(hwnd, instance, init_inf):
                a11y_warmup_retried = True
                _nudge_chromium_a11y(hwnd)
                time.sleep(_A11Y_WARMUP_WAIT_S)
                retry_root = ui.ControlFromHandle(hwnd)
                if retry_root is not None and not retry_root.IsPassword:
                    retry_secret = []
                    retry_kwargs = {**collect_kwargs, "protection": retry_secret}
                    retry_nodes, retry_partial = collect(retry_root, bounds, **retry_kwargs)
                    if focus_ctrl is not None:
                        try:
                            item = node_for(focus_ctrl, bounds, len(retry_nodes)+1)
                            if item and (not region or overlap(item.row["rect"], region) > 0):
                                existing = next((n for n in retry_nodes.values() if n.runtime_id == item.runtime_id), None)
                                if existing is None:
                                    retry_nodes[item.row["ref"]] = item
                                (existing or item).row["focused"] = True
                        except (OSError, COMError, RuntimeError):
                            pass
                    retry_rows = [n.row for n in retry_nodes.values()]
                    retry_inf = sum(bool(r["interactive"] and (r["name"] or r.get("value"))) for r in retry_rows)
                    if retry_inf > init_inf or len(retry_rows) > len(rows):
                        root = retry_root
                        nodes, partial, rows = retry_nodes, retry_partial, retry_rows
                        collected_secret = retry_secret
    from window_review import detect_login, detect_login_from_ocr
    prefetched_masks = args.get("_prefetched_masks") if isinstance(args.get("_prefetched_masks"), list) else None
    secret_fetched_at = None
    secret_ctx = None
    if prefetched_masks is not None:
        pre_masks = [tuple(m) for m in prefetched_masks if isinstance(m, (list, tuple)) and len(m) == 4]
    else:
        secret_ctx = _secret_cache_context(hwnd)
        pre_masks = list(secret_rects(root, bounds, ttl=0.0, hwnd=hwnd, instance=instance))
        secret_fetched_at = time.monotonic()
        for box in collected_secret:
            if tuple(box) not in {tuple(m) for m in pre_masks}:
                pre_masks.append(tuple(box))
    advisory_login = detect_login(hwnd, root, bounds, rows, pre_masks)
    cur_title = gui.GetWindowText(hwnd)[:240]
    cur_popup = owned_popup(hwnd)
    chat_sess = args.get("_chat_session_id")
    sess_key = chat_sess.strip() if isinstance(chat_sess, str) and chat_sess.strip() else "default"
    view = View(
        time.monotonic(), hwnd, instance, bounds, root, nodes, {}, None,
        foreground_sample, tuple(pre_masks), cur_title, cur_popup,
        saved_nodes=saved_nodes_map, session=sess_key,
    )
    if prefetched_rows is not None:
        view.saved_rows = list(rows)
    token = uuid.uuid4().hex
    out = {"ok": True, "hwnd": hwnd, "view": token, "protocol": 2, "title": cur_title,
           "anchor": window_anchor(hwnd, instance),
           "size": list(view.size), "coordinate_space": "client_pixels", "point_1000_space": "client_normalized",
           "dpi": ctypes.windll.user32.GetDpiForWindow(ctypes.c_void_p(hwnd)), "controls": rows, "partial": partial}
    if query_filter is not None:
        out["query"] = query_filter
    if role_filter is not None:
        out["role"] = role_filter
    if surface_info.get("tip"):
        out["tip"] = surface_info["tip"]
    if cur_popup:
        out["popup_hwnd"] = cur_popup
        out["popup_hint"] = "菜单或对话框有独立 hwnd。操作它时用此 hwnd 取控件；交付整窗截图用 windows.Screen(scope=window, hwnd=主窗)。"
    if advisory_login:
        out["advisory_login"] = True
    if root_ref is not None:
        out["root_ref"] = root_ref
    if a11y_warmup_retried:
        out["a11y_warmup_retried"] = True
    for row in rows:
        row["point_1000"] = normalized(center(row["rect"]), view.size)
    informative = sum(bool(row["interactive"] and (row["name"] or row.get("value"))) for row in rows)
    # A blank editable field and its disabled save button are a complete native form.
    # Its first ordinary snapshot can already supply action refs without loading OCR.
    native_form = (not partial and any(row["role"] in EDITABLE for row in rows)
                   and any(row["role"] == "ButtonControl" and row["name"] for row in rows))
    # Sample occupied client cells. A large unsigned drawing pane, an empty virtualized/painted
    # DataGrid/Table/List/Tree, or a toolbar-only shell with an uncovered body all need vision.
    area = max(1, view.size[0] * view.size[1])
    container_roles = {"WindowControl", "PaneControl", "DocumentControl", "GroupControl", "ToolBarControl",
                       "DataGridControl", "TableControl", "ListControl", "TreeControl"}
    grid_roles = {"DataGridControl", "TableControl", "ListControl", "TreeControl"}
    item_roles = {"DataItemControl", "ListItemControl", "TreeItemControl"}
    drawing = any(row["role"] in {"PaneControl", "CustomControl", "DocumentControl"} and row.get("parent_ref")
                  and (row["rect"][2]-row["rect"][0])*(row["rect"][3]-row["rect"][1]) >= .33*area
                  and not row.get("value") for row in rows)
    empty_data_grid = any(
        row["role"] in grid_roles
        and (row["rect"][2]-row["rect"][0])*(row["rect"][3]-row["rect"][1]) >= .25*area
        and not any(r["role"] in item_roles and (r.get("name") or r.get("value")) and overlap(r["rect"], row["rect"]) > 0 for r in rows)
        for row in rows
    )
    has_content_controls = any(
        r["role"] in EDITABLE | item_roles
        or (r["role"] == "TextControl" and len((r.get("name") or "").strip()) >= 16)
        for r in rows
    )
    meaningful = [r["rect"] for r in rows if r["interactive"] and r["role"] not in container_roles]
    leaf_boxes = [r["rect"] for r in rows if (r["interactive"] or r["role"] in {"TextControl"} | item_roles) and r["role"] not in container_roles]
    need_coverage = drawing or (not has_content_controls and area >= 120_000 and informative >= 5 and not native_form)
    if need_coverage:
        coverage = sum(any(contains(box, ((x+.5)*view.size[0]/12, (y+.5)*view.size[1]/10)) for box in meaningful)
                       for y in range(10) for x in range(12))/120
        leaf_coverage = sum(any(contains(box, ((x+.5)*view.size[0]/12, (y+.5)*view.size[1]/10)) for box in leaf_boxes)
                            for y in range(10) for x in range(12))/120
    else:
        coverage = 1.0
        leaf_coverage = 1.0
    toolbar_only_sparse = (not has_content_controls and area >= 120_000 and leaf_coverage < .22)
    mixed = (drawing and coverage < .38) or empty_data_grid or toolbar_only_sparse
    auto_vision = args.get("use_vision") is not False and (bool(region) or mixed or informative < 5 and not native_form)
    # Spatial-coverage-driven OCR (Contract 11): skip full-frame CPU RapidOCR whenever interactive/
    # informative UIA controls already cover >=40% of the window; when <40%, run OCR only on the
    # uncovered detect_spatial_hole ROI instead of hardcoding app process names.
    large_editable = any(
        r.get("role") in EDITABLE and r.get("rect")
        and (r["rect"][2] - r["rect"][0]) * (r["rect"][3] - r["rect"][1]) >= UIA_OCR_COVERAGE_THRESHOLD * area
        for r in rows
    )
    if large_editable:
        uia_coverage, spatial_hole_roi = 1.0, None
    else:
        uia_cov_rects = [
            r["rect"] for r in rows
            if r.get("rect")
            and r.get("role") not in container_roles
            and (
                r.get("interactive")
                or (r.get("role") in {"TextControl"} | item_roles and (r.get("name") or r.get("value")))
            )
        ]
        uia_coverage, spatial_hole_roi = detect_spatial_hole(
            view.size, uia_cov_rects, coverage_threshold=UIA_OCR_COVERAGE_THRESHOLD
        )
    out["uia_coverage"] = round(uia_coverage, 3)
    coverage_ocr = (
        not pixels
        and (vision or auto_vision)
        and args.get("use_ocr") is not False
        and uia_coverage < UIA_OCR_COVERAGE_THRESHOLD
        and _is_thin_uia_surface(
            hwnd, instance, surface_info=surface_info, informative=informative, mixed=mixed,
            uia_coverage=uia_coverage,
        )
    )
    escalate = args.get("_auto_escalate_ocr") is True
    need_ocr = not pixels and args.get("use_ocr", escalate or coverage_ocr) is True
    need_icons = not pixels and args.get("use_icons", escalate) is True
    wants_image = (
        vision or pixels or args.get("high_res") is True or args.get("resolution") is not None
        or (args.get("use_vision") is not False and (not rows or auto_vision))
    )
    if region:
        out["region_1000"] = args["region_1000"]
    if (need_ocr or need_icons) and not ocr_allowed():
        delegated_nodes = {}
        view.check()
        if saved_nodes_map:
            delegated_nodes.update(saved_nodes_map)
        for ref, n in nodes.items():
            delegated_nodes[str(ref)] = {
                "id": list(n.runtime_id),
                "row": dict(n.row),
                "value_digest": n.value_digest,
            }
        return {
            "ok": False,
            "_delegate_vision": True,
            "delegate_action": "snapshot",
            "hwnd": hwnd,
            "need_ocr": need_ocr,
            "use_vision": vision,
            "use_icons": need_icons,
            "auto_vision": auto_vision,
            "_prefetched_rows": rows,
            "_prefetched_nodes": delegated_nodes,
            "_prefetched_partial": partial,
            "_prefetched_masks": [list(m) for m in pre_masks],
        }
    if wants_image or need_ocr or need_icons:
        try:
            cf_kwargs = {"instance": instance, "for_export": True, "reuse_before": False}
            if secret_fetched_at is not None:
                cf_kwargs["before_fresh_at"] = secret_fetched_at
                cf_kwargs["before_context"] = secret_ctx
            if args.get("_wgc_min_seq") is not None:
                cf_kwargs["min_seq"] = int(args["_wgc_min_seq"])
            frame, backend, masked = checked_frame(hwnd, bounds, root, pre_masks, **cf_kwargs)
            view.masks = tuple(masked)
            with frame:
                tm_kwargs = {
                    "ocr": need_ocr, "vision": need_icons,
                    "model_dir": os.environ.get("GEMINI_OFFICE_MODEL_DIR", ROOT / "models"),
                    "protected": masked, "region": region,
                }
                if args.get("high_res") is True:
                    tm_kwargs["high_res"] = True
                use_hole_ocr = (
                    need_ocr
                    and region is None
                    and args.get("use_ocr") is not True
                    and spatial_hole_roi is not None
                )
                if use_hole_ocr and rows:
                    uia_only_marks, _ = target_map(
                        frame, rows, ocr=False, vision=False,
                        model_dir=tm_kwargs["model_dir"], protected=masked, region=None,
                    )
                    hole_marks, timings = target_map(frame, rows, **{**tm_kwargs, "region": spatial_hole_roi})
                    marks = _merge_uia_and_hole_marks(uia_only_marks, hole_marks, frame.size)
                    timings.setdefault("uia_coverage", round(uia_coverage, 3))
                    timings.setdefault("spatial_hole_roi", list(spatial_hole_roi))
                elif use_hole_ocr:
                    marks, timings = target_map(frame, rows, **{**tm_kwargs, "region": spatial_hole_roi})
                    timings.setdefault("uia_coverage", round(uia_coverage, 3))
                    timings.setdefault("spatial_hole_roi", list(spatial_hole_roi))
                else:
                    marks, timings = target_map(frame, rows, **tm_kwargs)
                    timings.setdefault("uia_coverage", round(uia_coverage, 3))
                    if not need_ocr and uia_coverage >= UIA_OCR_COVERAGE_THRESHOLD:
                        timings.setdefault("ocr_skipped", "uia_coverage_sufficient")
                model_failed = need_icons and bool(timings.get("icons_status"))
                ground_sparse = (wants_image and args.get("use_vision") is not False
                                 and args.get("use_icons") is not False and not need_icons
                                 and (not pixels or args.get("_ground_pixels") is True)
                                 and (len(marks) < 5 or mixed))
                if model_failed or ground_sparse:
                    try:
                        count, elapsed = add_contour_marks(frame, marks, masked, region, 180 if model_failed else 32)
                        timings.update(icons_backend="local_contour", icons_ms=elapsed, icons_local_count=count)
                        timings.pop("icons_status", None)
                    except Exception as exc:
                        # Candidate detection is optional. Keep UIA marks and the captured frame.
                        timings["icons_status"] = str(exc)[:160]
                if need_ocr and informative < 5 and detect_login_from_ocr(hwnd, marks):
                    out["advisory_login"] = True
                view.signature = fingerprint(frame)
                view.marks = {m["mark"]: m for m in marks}
                out.update(marks=marks, capture_backend=backend, timings_ms=timings)
                draw_marks = marks if args.get("use_vision") is not False else []
                if wants_image:
                    view.image_key = rendered_frame_key(
                        frame, draw_marks, region, args.get("high_res") is True, args.get("resolution"),
                        sig=view.signature,
                    )
                unchanged_probe = args.get("_unchanged_probe")
                skip_ratio = None
                if wants_image and callable(unchanged_probe):
                    try:
                        skip_ratio = unchanged_probe(view.image_key, rows, cur_title)
                    except Exception:
                        skip_ratio = None
                if wants_image and skip_ratio is not None:
                    out["marks_drawn"] = False
                    out["image_unchanged"] = True
                    out["pixel_diff_ratio"] = round(float(skip_ratio), 5)
                    out["encode_skipped"] = True
                elif wants_image:
                    out["image_size"], out["_image"] = encoded_frame(
                        frame, draw_marks,
                        region=region, high_res=args.get("high_res") is True,
                        resolution=args.get("resolution"),
                    )
                    out["marks_drawn"] = bool(draw_marks)
                    out["preview_width"], out["preview_height"] = out["image_size"]
                    if region:
                        out["image_bounds"] = list(region)
        except (OSError, COMError, RuntimeError, ValueError) as exc:
            if str(exc).startswith("desktop_locked"):
                return _desktop_locked_receipt(hwnd, str(exc)[:240])
            if not rows or str(exc).startswith(("view_changed", "window_closed", "protected_window")):
                raise
            out["image_error"] = str(exc)[:240]
    view.image_uploaded = ("_image" in out) or (out.get("image_unchanged") is True)
    view.check()
    store_view(token, view)
    return out


_UNREAD_BADGE_RE = re.compile(
    r"(?:\s*[\(\[（【]\s*\d+\+?\s*[\)\]）】]|\s*·\s*\d+\+?|\s+\d+\+?)$"
)
_ELASTIC_MAX_SHIFT_PX = 48.0
_ELASTIC_MIN_FUZZY = 0.85


def strip_unread_badge(text):
    """Strip trailing unread-count / badge decorations like '张三 (2)' or '群聊 99+'."""
    norm = unicodedata.normalize("NFKC", str(text or "")).strip()
    if not norm:
        return ""
    stripped = _UNREAD_BADGE_RE.sub("", norm).strip()
    return stripped or norm


def fuzzy_name_score(old_name, new_name):
    """Score accessible name similarity, tolerating trailing unread-count badges and minor whitespace."""
    a_raw = unicodedata.normalize("NFKC", str(old_name or "")).strip().casefold()
    b_raw = unicodedata.normalize("NFKC", str(new_name or "")).strip().casefold()
    if a_raw == b_raw:
        return 1.0
    if not a_raw or not b_raw:
        return 0.0
    a_base = strip_unread_badge(a_raw).casefold()
    b_base = strip_unread_badge(b_raw).casefold()
    if a_base == b_base and a_base:
        return 1.0
    # Collapse whitespace before computing SequenceMatcher ratio.
    a_cmp = re.sub(r"\s+", "", a_base)
    b_cmp = re.sub(r"\s+", "", b_base)
    if a_cmp == b_cmp and a_cmp:
        return 1.0
    return difflib.SequenceMatcher(None, a_cmp, b_cmp).ratio()


def _center_shift(rect_a, rect_b):
    if not rect_a or not rect_b or len(rect_a) != 4 or len(rect_b) != 4:
        return float("inf")
    ax, ay = center(rect_a)
    bx, by = center(rect_b)
    return math.hypot(ax - bx, ay - by)


def _reground_node_in_view(view, node, *, max_shift=_ELASTIC_MAX_SHIFT_PX, min_fuzzy=_ELASTIC_MIN_FUZZY, after_input=False):
    """Elastic node re-grounding waterfall: AutomationId -> (role, fuzzy_name >= 0.85, center_shift <= 48px)."""
    if getattr(view, "root", None) is None or getattr(view, "bounds", None) is None:
        return None
    row = node.row
    role = row.get("role") or ""
    old_name = row.get("name") or ""
    auto_id = row.get("automation_id") or ""
    original = tuple(row["rect"]) if row.get("rect") else None
    # Tier 2: AutomationId lookup inside view.root
    if auto_id:
        try:
            sel = {"automation_id": auto_id}
            if role:
                sel["role"] = role
            cand = select(view, sel)
            if cand is not None and cand.control is not None and not cand.control.IsPassword and not cand.control.IsOffscreen:
                cand_rect = cand.row.get("rect")
                if original is None or _center_shift(cand_rect, original) <= max_shift or after_input:
                    if not old_name or after_input or fuzzy_name_score(old_name, cand.row.get("name") or "") >= min_fuzzy:
                        return cand
        except (ValueError, OSError, COMError, RuntimeError, AttributeError):
            pass
    # Tier 3: (role, fuzzy_name >= 0.85, center_shift <= 48px) within bounded collect()
    if not role or not old_name or original is None:
        return None
    try:
        live, _ = collect(view.root, view.bounds, limit=240, budget_s=0.35, role=role)
    except (ValueError, OSError, COMError, RuntimeError, AttributeError):
        return None
    candidates = []
    for cand in live.values():
        crow = cand.row
        if crow.get("role") != role:
            continue
        cand_auto = crow.get("automation_id") or ""
        if auto_id and cand_auto and cand_auto != auto_id:
            continue
        shift = _center_shift(crow.get("rect"), original)
        if shift > max_shift:
            continue
        score = fuzzy_name_score(old_name, crow.get("name") or "")
        if score < min_fuzzy:
            continue
        candidates.append((score, -shift, cand))
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    if len(candidates) > 1:
        best_score, best_neg_shift, _ = candidates[0]
        sec_score, sec_neg_shift, _ = candidates[1]
        # Reject genuinely ambiguous twin controls with nearly identical score and shift.
        if abs(best_score - sec_score) < 0.02 and abs(best_neg_shift - sec_neg_shift) <= 4.0:
            return None
    return candidates[0][2]


def validate_node(view, node, after_input=False):
    c, row = node.control, node.row
    original = tuple(row["rect"])
    live_ok = False
    com_exc = None
    rect = None
    try:
        rect = local_rect(c, view.bounds)
        same_place = rect == original
        if not same_place and rect is not None:
            shift = _center_shift(rect, original)
            if shift <= _ELASTIC_MAX_SHIFT_PX:
                same_place = True
            elif after_input:
                width, height = original[2]-original[0], original[3]-original[1]
                same_place = all(abs(a-b) <= max(8,min(32,span//3)) for a,b,span in
                                 zip(rect,original,(width,height,width,height)))
        cur_name = (c.Name or "")[:240]
        name_ok = (
            cur_name == row["name"]
            or (after_input and bool(row["automation_id"]))
            or (bool(row["name"]) and fuzzy_name_score(row["name"], cur_name) >= _ELASTIC_MIN_FUZZY)
        )
        live_ok = bool(
            node.runtime_id
            and tuple(c.GetRuntimeId() or ()) == node.runtime_id
            and not c.IsOffscreen
            and not c.IsPassword
            and c.ControlTypeName == row["role"]
            and name_ok
            and (c.AutomationId or "")[:180] == row["automation_id"]
            and same_place
        )
    except COMError as exc:
        com_exc = exc
        live_ok = False
    if live_ok:
        if rect is not None and list(rect) != row["rect"]:
            row["rect"] = list(rect)
            if "point_1000" in row and getattr(view, "size", None):
                row["point_1000"] = normalized(center(rect), view.size)
    else:
        # Elastic fallback waterfall: AutomationId -> (role, fuzzy_name >= 0.85, center_shift <= 48px)
        regrounded = _reground_node_in_view(view, node, after_input=after_input)
        if regrounded is not None:
            c = regrounded.control
            node.control = c
            node.runtime_id = regrounded.runtime_id
            if regrounded.row.get("rect"):
                row["rect"] = list(regrounded.row["rect"])
                if "point_1000" in row and getattr(view, "size", None):
                    row["point_1000"] = normalized(center(row["rect"]), view.size)
            if regrounded.row.get("name"):
                row["name"] = regrounded.row["name"]
        else:
            if com_exc is not None:
                raise com_exc
            suffix = view_diff_summary(
                view.hwnd,
                expected_bounds=view.bounds,
                expected_title=view.title or None,
                expected_popup=view.popup_hwnd,
            )
            raise ValueError("view_changed：控件已改变，请重新观察" + suffix)
    native = c.NativeWindowHandle
    if native and not belongs(view.hwnd, native):
        suffix = view_diff_summary(
            view.hwnd,
            expected_bounds=view.bounds,
            expected_title=view.title or None,
            expected_popup=view.popup_hwnd,
        )
        raise ValueError("view_changed：控件已离开目标窗口" + suffix)
    require(c.IsEnabled, "target_disabled：目标控件当前禁用。请核对应用里的值和按钮状态，保留已成功的输入。")
    return c


def validate_selector(selector):
    allowed = {"role", "name", "name_contains", "automation_id", "nth"}
    require(isinstance(selector, dict) and selector and selector.keys() <= allowed, "需要明确的控件选择条件")
    nth = selector.get("nth")
    if "nth" in selector:
        require(type(nth) is int and 0 <= nth <= 96, "selector.nth 需要 0 至 96 的整数")
    str_criteria = {k: v for k, v in selector.items() if k != "nth"}
    require(bool(str_criteria) and all(isinstance(v, str) and 0 < len(v) <= 240 for v in str_criteria.values()),
            "需要明确的控件选择条件")
    return str_criteria, nth


def select(view, selector):
    configure_uia_timeouts()
    str_criteria, nth = validate_selector(selector)
    name_contains = str_criteria.pop("name_contains", None)
    if "role" in str_criteria and not str_criteria["role"].endswith("Control"):
        # Public snapshots omit UI Automation's "Control" suffix.
        str_criteria = {**str_criteria, "role": str_criteria["role"] + "Control"}
    needle = name_contains.casefold() if name_contains is not None else None
    found = []
    if not str_criteria:
        # Pure name_contains search: walk bounded visible tree (with collapsed wrappers) instead of FindAll(TrueCondition).
        live, _ = collect(view.root, view.bounds, limit=240)
        for node in live.values():
            if needle in (node.row.get("name") or "").casefold():
                found.append(node)
    else:
        automation = _AutomationClient.instance().IUIAutomation
        props = {"name": ui.PropertyId.NameProperty, "role": ui.PropertyId.ControlTypeProperty,
                 "automation_id": ui.PropertyId.AutomationIdProperty}
        condition = None
        for key, value in str_criteria.items():
            if key == "role":
                value = getattr(ui.ControlType, value, None)
                require(type(value) is int, "目标控件类型无效")
            part = automation.CreatePropertyCondition(props[key], value)
            condition = part if condition is None else automation.CreateAndCondition(condition, part)
        matches = view.root.Element.FindAll(7, condition)
        cap = 256 if (needle is not None or nth is not None) else 96
        require(matches.Length <= cap, "selector_ambiguous：符合条件的控件过多")
        for i in range(matches.Length):
            c = ui.Control.CreateControlFromElement(matches.GetElement(i))
            if within_root(c, view.root):
                node = node_for(c, view.bounds, 0)
                if not node:
                    continue
                if not all(node.row[k] == v for k, v in str_criteria.items()):
                    continue
                if needle is not None and needle not in (node.row.get("name") or "").casefold():
                    continue
                found.append(node)
    if not found:
        return None
    if nth is not None:
        found.sort(key=lambda n: (n.row["rect"][1], n.row["rect"][0]))
        return found[nth] if nth < len(found) else None
    if "name" in str_criteria and len(found) > 1:
        # A selectable list item and its own text label often have the identical accessible name.
        items = [n for n in found if n.row.get("interactive") and n.row["role"] != "TextControl"]
        if len(items) == 1 and all(n is items[0] or n.row["role"] == "TextControl" and
                                   within_root(n.control, items[0].control) for n in found):
            return items[0]
    if needle is not None and len(found) > 1:
        # Prefer interactive controls when a substring matches both a static label and an interactive button/item.
        interactive_hits = [n for n in found if n.row.get("interactive")]
        if len(interactive_hits) == 1:
            return interactive_hits[0]
    require(len(found) == 1, "selector_ambiguous：无法唯一确定控件，请重新观察")
    return found[0]


_STOP_BUTTON_RE = re.compile(
    r"^(?:stop(?:\s+generating|\s+responding|\s+streaming)?|cancel\s+generation|abort|停止(?:生成|响应|输出)?|中断(?:生成)?)$",
    re.I,
)
_GENERATING_LABEL_RE = re.compile(
    r"^(?:thinking|generating|searching|working|streaming)(?:\s*(?:\.\.\.|…))?$"
    r"|(?:^|\b)(?:thinking|generating|streaming)(?:\.\.\.|…)"
    r"|\b(?:generating\s+(?:response|answer|reply)|thinking\s+(?:about|through)|searching\s+(?:the\s+web|online|sources))\b"
    r"|正在思考|思考中|正在生成|生成中|正在回答|检索中|推理中",
    re.I,
)
_CONTINUE_BUTTON_RE = re.compile(
    r"^(?:continue\s+generating|continue\s+response|继续生成|继续输出)$",
    re.I,
)
_RATE_LIMIT_RE = re.compile(
    r"rate\s*limit|too\s+many\s+requests|usage\s+limit|quota\s+exceeded|reached\s+(?:your|the)\s+limit"
    r"|请求过于频繁|达到(?:使用)?上限|次数已达上限|额度已用完|触发限流|请稍后再试",
    re.I,
)
_CAPTCHA_RE = re.compile(
    r"captcha|verify\s+you\s+are\s+human|are\s+you\s+(?:a\s+)?robot|cloudflare|turnstile|recaptcha|hcaptcha"
    r"|人机验证|滑动验证|安全验证|点选验证",
    re.I,
)
_LOGIN_BANNER_RE = re.compile(
    r"session\s+expired|please\s+(?:log|sign)\s+in|sign\s+in\s+to\s+continue|登录已过期|请重新登录|扫码登录",
    re.I,
)
_ERROR_BANNER_RE = re.compile(
    r"something\s+went\s+wrong|network\s+error|an\s+error\s+occurred|failed\s+to\s+generate|connection\s+(?:lost|reset|error)"
    r"|生成失败|请求失败|网络错误|连接中断|服务暂时不可用",
    re.I,
)


def clear_watch_sig(watch_id=None):
    """Release cached background thumbnails and pooled WGC sessions for one watch or all watches."""
    if watch_id is None:
        while _WATCH_SIGS:
            _, img = _WATCH_SIGS.popitem(last=False)
            try:
                img.close()
            except Exception:
                pass
        for h in list(_WATCH_HWNDS.values()):
            try:
                close_wgc_session(h)
            except Exception:
                pass
        _WATCH_HWNDS.clear()
        return
    key = str(watch_id)
    old = _WATCH_SIGS.pop(key, None)
    if old is not None:
        try:
            old.close()
        except Exception:
            pass
    hwnd = _WATCH_HWNDS.pop(key, None)
    if hwnd is not None and hwnd not in _WATCH_HWNDS.values():
        try:
            close_wgc_session(hwnd)
        except Exception:
            pass


def _resolve_target_hwnd(hwnd, anchor=None):
    """Return (resolved_hwnd, rebound) using anchor rebinding when the original HWND closed."""
    if type(hwnd) is int and hwnd > 0 and gui.IsWindow(hwnd) and gui.IsWindowVisible(hwnd) and not is_cloaked(hwnd):
        return hwnd, False
    if isinstance(anchor, dict) and anchor:
        rebound = rebind_window(anchor)
        if isinstance(rebound, dict) and rebound.get("ok") and type(rebound.get("hwnd")) is int:
            return rebound["hwnd"], True
    require(type(hwnd) is int and hwnd > 0 and gui.IsWindow(hwnd) and gui.IsWindowVisible(hwnd) and not is_cloaked(hwnd),
            "window_closed：目标窗口已关闭或不可见")
    return hwnd, False


def _control_full_text(control, *, max_chars=262144):
    if control is None or getattr(control, "IsPassword", False):
        return "", None
    tp = pattern(control, "Text")
    if tp is not None:
        try:
            raw = tp.DocumentRange.GetText(max_chars)
            if isinstance(raw, str) and raw.strip():
                return raw, "uia_text_pattern"
        except (OSError, COMError, RuntimeError):
            pass
    vp = pattern(control, "Value")
    if vp is not None:
        try:
            raw = str(vp.Value or "")
            if raw.strip():
                return raw, "uia_value_pattern"
        except (OSError, COMError, RuntimeError):
            pass
    return "", None


def _collect_text_and_signals(root, bounds, *, region=None, limit_nodes=800, max_depth=28, max_raw_depth=48, budget_s=1.8, collect_signals=False):
    """Zero-focus deep UIA text harvest (unclipped) with wrapper collapsing, region_1000 filtering and multi-DocumentControl aggregation."""
    configure_uia_timeouts()
    # Queue tuples: (control, cached_element, semantic_depth, raw_depth)
    # Collapse anonymous GroupControl/PaneControl wrappers so deep Electron/WebView2/React trees (raw depth up to 48) are reachable.
    queue = deque([(root, None, 0, 0)])
    chunks = []
    seen_texts = set()
    doc_chunks = []
    seen_docs = set()
    doc_overflows_region = False
    visited = 0
    raw_visited = 0
    max_raw_nodes = max(limit_nodes * 3, 2400)
    deadline = time.monotonic() + budget_s
    partial = False
    generating_signals = []
    interventions = []
    while queue:
        if visited >= limit_nodes or raw_visited >= max_raw_nodes or time.monotonic() > deadline:
            partial = True
            break
        c, cached, sem_depth, raw_depth = queue.popleft()
        raw_visited += 1
        try:
            if cached is not None:
                if cached.CachedIsPassword:
                    continue
                role = ui.ControlTypeNames.get(cached.CachedControlType, "") or ""
                name = (cached.CachedName or "").strip()
                enabled = bool(cached.CachedIsEnabled)
                offscreen = bool(cached.CachedIsOffscreen)
            else:
                if c.IsPassword:
                    continue
                role = c.ControlTypeName or ""
                name = (c.Name or "").strip()
                enabled = bool(c.IsEnabled)
                offscreen = bool(c.IsOffscreen)
        except (OSError, COMError, RuntimeError, AttributeError):
            continue
        collapsed = bool(raw_depth and role in {"GroupControl", "PaneControl"} and not name)
        if not collapsed:
            visited += 1
        in_region = True
        doc_mostly_in_region = True
        if region is not None:
            try:
                box = cached.CachedBoundingRectangle if cached is not None else c.BoundingRectangle
                l, t, r, b = bounds
                if box.right > box.left and box.bottom > box.top:
                    raw_rect = (box.left - l, box.top - t, box.right - l, box.bottom - t)
                    if overlap(raw_rect, region) == 0:
                        in_region = False
                        if sem_depth > 2:
                            continue
                    elif role == "DocumentControl":
                        ix = max(0, min(raw_rect[2], region[2]) - max(raw_rect[0], region[0]))
                        iy = max(0, min(raw_rect[3], region[3]) - max(raw_rect[1], region[1]))
                        doc_area = max(1, (raw_rect[2] - raw_rect[0]) * (raw_rect[3] - raw_rect[1]))
                        doc_mostly_in_region = (ix * iy) / doc_area >= 0.70
            except (OSError, COMError, RuntimeError, AttributeError):
                pass
        if collect_signals and not offscreen and in_region and not collapsed:
            if role == "ButtonControl" and name:
                short_name = name[:80]
                if enabled and _STOP_BUTTON_RE.search(short_name):
                    generating_signals.append(f"stop_button:{short_name}")
                elif enabled and _CONTINUE_BUTTON_RE.search(short_name):
                    interventions.append("continue_button_visible")
            elif role in {"TextControl", "StatusBarControl", "GroupControl", "PaneControl"} and name and len(name) <= 120:
                if _GENERATING_LABEL_RE.search(name):
                    generating_signals.append(f"status:{name[:60]}")
                if _CAPTCHA_RE.search(name):
                    interventions.append("captcha_blocked")
                elif _RATE_LIMIT_RE.search(name):
                    interventions.append("rate_limited")
                elif _LOGIN_BANNER_RE.search(name):
                    interventions.append("needs_user_login")
                elif _ERROR_BANNER_RE.search(name):
                    interventions.append("generation_error")
        if role == "DocumentControl" and in_region:
            txt, _ = _control_full_text(c)
            stripped = txt.strip()
            if stripped:
                norm_doc = " ".join(stripped.split())
                if norm_doc not in seen_docs:
                    seen_docs.add(norm_doc)
                    doc_chunks.append(txt)
                if region is not None and not doc_mostly_in_region:
                    doc_overflows_region = True
                elif not collect_signals:
                    # Already extracted this DocumentControl's full text; skip descending into its own
                    # child TextControls while continuing the BFS queue to aggregate sibling DocumentControls.
                    continue
        if not collapsed and in_region and (not offscreen or role in {"TextControl", "DocumentControl", "ListItemControl"}):
            piece = ""
            if role == "TextControl" and name:
                piece = name
            elif role in EDITABLE:
                val, _ = _control_full_text(c, max_chars=65536)
                piece = val.strip()
            elif role == "ListItemControl" and name and len(name) > 2:
                piece = name
            if piece:
                norm = " ".join(piece.split())
                if norm and norm not in seen_texts:
                    # Skip exact prefix/child duplicates already contained in the previous bubble.
                    if not (chunks and norm in chunks[-1]):
                        seen_texts.add(norm)
                        chunks.append(piece)
        if sem_depth >= max_depth or raw_depth >= max_raw_depth:
            continue
        next_sem = sem_depth if collapsed else sem_depth + 1
        try:
            for child, child_cached in observed_children(c):
                queue.append((child, child_cached, next_sem, raw_depth + 1))
        except (OSError, COMError, RuntimeError, AttributeError):
            pass
    joined = "\n".join(chunks)
    doc_joined = "\n".join(doc_chunks)
    if doc_joined and (not doc_overflows_region or not joined.strip()) and len(doc_joined.strip()) >= len(joined.strip()):
        return doc_joined, "uia_document_text", partial, generating_signals, interventions
    return joined, "uia_text_tree", partial, generating_signals, interventions


def read_text(hwnd, args):
    """Read full unclipped text from a desktop window or control without stealing focus or triggering review holds."""
    configure_uia_timeouts()
    anchor_in = args.get("anchor")
    hwnd, rebound = _resolve_target_hwnd(hwnd, anchor_in)
    instance = identity(hwnd)
    check_surface(hwnd, instance[1], write=False)
    if args.get("_prefer_wgc") is True:
        set_prefer_wgc_hint(hwnd)
    if gui.IsIconic(hwnd):
        return {"ok": False, "state": "window_minimized", "hwnd": hwnd, "anchor": window_anchor(hwnd, instance),
                "error": "窗口已最小化，请先恢复窗口后读取文本"}
    bounds = client_bounds(hwnd)
    size = (bounds[2] - bounds[0], bounds[3] - bounds[1])
    region = pixel_region(args["region_1000"], size) if "region_1000" in args else None
    root = ui.ControlFromHandle(hwnd)
    require(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
    target = root
    field_baseline = None
    if "ref" in args and args.get("view"):
        ref = args["ref"]
        require(type(ref) is int and ref > 0, "ref 需要有效的正整数控件编号")
        token = args["view"]
        if token in VIEWS:
            view = view_for(hwnd, token)
            if ref not in view.nodes and getattr(view, "saved_nodes", None):
                from window_engine import ensure_view_node
                ensure_view_node(view, ref)
        else:
            from window_engine import resolve_view
            view = resolve_view(hwnd, token, [{"ref": ref}])
        node = view.nodes.get(ref)
        require(node is not None, "view_changed：目标控件不在当前视图内")
        require(within_root(node.control, root) and not node.control.IsPassword, "protected_window：无法核实目标控件")
        target = node.control
        if view.session and view.session == args.get("_chat_session_id") and node.runtime_id:
            saved = (view.saved_nodes or {}).get(str(ref), {})
            field_baseline = (saved.get("value_digest") or node.value_digest, node.runtime_id)
    elif isinstance(args.get("selector"), dict):
        temp_view = View(time.monotonic(), hwnd, instance, bounds, root, {}, {}, None, (0, None))
        found = select(temp_view, args["selector"])
        require(found is not None, "target_not_found：未找到匹配的控件")
        target = found.control
    offset = max(0, int(args.get("offset", 0) or 0))
    limit = max(256, min(131072, int(args.get("limit", 32000) or 32000)))
    use_ocr = args.get("use_ocr") is True
    if use_ocr and not ocr_allowed():
        return {
            "ok": False,
            "_delegate_vision": True,
            "delegate_action": "read_text",
            "hwnd": hwnd,
            "rebound": rebound,
            "anchor": window_anchor(hwnd, instance),
            "use_ocr": True,
        }
    full_text = ""
    source = "empty"
    partial = False
    if not use_ocr:
        if target is not root:
            full_text, direct_src = _control_full_text(target)
            if direct_src:
                source = direct_src
        if not full_text:
            full_text, source, partial, _, _ = _collect_text_and_signals(
                target, bounds, region=region, limit_nodes=800, max_depth=28, budget_s=1.8, collect_signals=False
            )
    if use_ocr or (args.get("use_ocr") is not False and not full_text.strip()):
        if not ocr_allowed():
            return {
                "ok": False,
                "_delegate_vision": True,
                "delegate_action": "read_text",
                "hwnd": hwnd,
                "rebound": rebound,
                "anchor": window_anchor(hwnd, instance),
                "use_ocr": True,
            }
        try:
            frame, backend, masked = checked_frame(hwnd, bounds, root, instance=instance, for_export=True)
            with frame:
                marks, _ = target_map(
                    frame, [], ocr=True, vision=False,
                    model_dir=os.environ.get("GEMINI_OFFICE_MODEL_DIR", ROOT / "models"),
                    protected=masked, region=region, limit=None,
                    high_res=args.get("high_res") is True,
                )
            raw_lines = [
                (m["rect"][0], m["rect"][1], m["rect"][2], m["rect"][3], m["text"])
                for m in marks if m.get("text") and m.get("rect")
            ]
            if raw_lines:
                from document_ocr import reading_order
                full_text = reading_order(raw_lines)
                source = f"ocr:{backend}"
        except (OSError, COMError, RuntimeError, ValueError) as exc:
            if str(exc).startswith("desktop_locked"):
                return _desktop_locked_receipt(hwnd, str(exc)[:240])
            pass
    total_chars = len(full_text)
    slice_text = full_text[offset:offset + limit]
    next_offset = offset + len(slice_text) if offset + len(slice_text) < total_chars else None
    digest = hashlib.sha256(full_text.encode("utf8")).hexdigest()
    result = {
        "ok": True,
        "hwnd": hwnd,
        "rebound": rebound,
        "anchor": window_anchor(hwnd, instance),
        "title": gui.GetWindowText(hwnd)[:240],
        "source": source,
        "partial": partial,
        "total_chars": total_chars,
        "offset": offset,
        "limit": limit,
        "next_offset": next_offset,
        "truncated": next_offset is not None,
        "text_sha256": digest,
        "text": slice_text,
    }
    if field_baseline and field_baseline[0] and not offset and not next_offset and not partial and source.startswith("uia_"):
        try:
            value = pattern(target, "Value")
            if (value is not None and value.Value == full_text and tuple(target.GetRuntimeId() or ()) == field_baseline[1]
                    and identity(hwnd) == instance and within_root(target, root) and not target.IsPassword):
                result["field_change"] = {"view": token, "ref": ref, "changed": digest != field_baseline[0]}
        except (OSError, COMError, RuntimeError):
            pass
    return result


def window_watch_probe(hwnd, args):
    """Lightweight, zero-focus background probe for watch-engine's window_settle orchestrator."""
    configure_uia_timeouts()
    anchor_in = args.get("anchor")
    if hwnd is None and not anchor_in:
        match_q = str(args.get("match") or args.get("window_title") or "").strip()
        if match_q:
            requested = match_q.casefold()
            matches = list_windows(requested)["windows"]
            exact = [w for w in matches if w["title"].casefold() == requested or w["process"].casefold() == requested]
            candidates = exact or matches
            if len(candidates) == 1:
                hwnd = candidates[0]["hwnd"]
            else:
                return {
                    "ok": False, "closed": len(candidates) == 0,
                    "phase": "ambiguous" if candidates else "not_found",
                    "error": "窗口标题匹配不唯一，请指定 hwnd" if candidates else "window_closed：未找到匹配窗口",
                    "ts": int(time.time() * 1000),
                }
    try:
        hwnd, rebound = _resolve_target_hwnd(hwnd, anchor_in)
    except ValueError as exc:
        return {"ok": False, "closed": True, "error": str(exc)[:240], "ts": int(time.time() * 1000)}
    instance = identity(hwnd)
    check_surface(hwnd, instance[1], write=False)
    if args.get("_prefer_wgc") is True:
        set_prefer_wgc_hint(hwnd)
    anchor_now = window_anchor(hwnd, instance)
    title = gui.GetWindowText(hwnd)[:240]
    popup_hwnd = owned_popup(hwnd)
    popup_info = {"hwnd": popup_hwnd, "title": gui.GetWindowText(popup_hwnd)[:180]} if popup_hwnd else None
    if not _is_desktop_interactive():
        return {
            "ok": True, "hwnd": hwnd, "rebound": rebound, "anchor": anchor_now, "title": title,
            "minimized": False, "owned_popup": popup_info, "generating": False,
            "generating_signals": [], "intervention": "desktop_locked",
            "needs_intervention": True, "desktop_locked": True,
            "pixel_diff_ratio": 0.0, "changed_vs_prev": False, "ts": int(time.time() * 1000),
        }
    if gui.IsIconic(hwnd):
        return {
            "ok": True, "hwnd": hwnd, "rebound": rebound, "anchor": anchor_now, "title": title,
            "minimized": True, "owned_popup": popup_info, "generating": False,
            "generating_signals": [], "intervention": None, "pixel_diff_ratio": 0.0,
            "changed_vs_prev": False, "ts": int(time.time() * 1000),
        }
    bounds = client_bounds(hwnd)
    size = (bounds[2] - bounds[0], bounds[3] - bounds[1])
    region = pixel_region(args["region_1000"], size) if "region_1000" in args else None
    root = ui.ControlFromHandle(hwnd)
    require(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
    text, source, partial, gen_signals, interventions = _collect_text_and_signals(
        root, bounds, region=region, limit_nodes=600, max_depth=28, max_raw_depth=48, budget_s=0.9, collect_signals=True
    )
    until_regex_raw = args.get("until_regex")
    until_regex_matched = None
    matched_text = None
    if isinstance(until_regex_raw, str) and until_regex_raw.strip():
        flags_raw = args.get("regex_flags")
        re_flags = 0
        if isinstance(flags_raw, str):
            low_flags = flags_raw.lower()
            if "i" in low_flags:
                re_flags |= re.I
            if "m" in low_flags:
                re_flags |= re.M
            if "s" in low_flags:
                re_flags |= re.S
        else:
            re_flags = re.I
        try:
            pat = re.compile(until_regex_raw, re_flags)
        except re.error as exc:
            return {"ok": False, "error": f"invalid_regex：until_regex 格式无效({exc})", "ts": int(time.time() * 1000)}
        m = pat.search(text) or pat.search(title)
        until_regex_matched = bool(m)
        if m:
            matched_text = m.group(0)[:200]
    text_sha = hashlib.sha256(text.encode("utf8")).hexdigest()
    pixel_diff = 0.0
    pixel_error = None
    if args.get("check_pixels", True):
        watch_id = str(args.get("watch_id") or f"hwnd:{hwnd}")
        _WATCH_HWNDS[watch_id] = hwnd
        try:
            frame, _, _ = checked_frame(hwnd, bounds, root, mask_ttl=2.0, instance=instance, for_export=False)
            with frame:
                gray = frame.convert("L")
                if gray.width > 640:
                    ratio = 640 / float(gray.width)
                    thumb = gray.resize((640, max(1, int(gray.height * ratio))))
                    gray.close()
                else:
                    thumb = gray
                prev = _WATCH_SIGS.get(watch_id)
                if prev is not None:
                    scaled_region = None
                    if region and frame.width > 0 and frame.height > 0:
                        sx = thumb.width / float(frame.width)
                        sy = thumb.height / float(frame.height)
                        scaled_region = (int(region[0] * sx), int(region[1] * sy), int(region[2] * sx), int(region[3] * sy))
                    pixel_diff = grid_diff_ratio(prev, thumb, scaled_region)
                    try:
                        prev.close()
                    except Exception:
                        pass
                _WATCH_SIGS[watch_id] = thumb
                _WATCH_SIGS.move_to_end(watch_id)
                while len(_WATCH_SIGS) > 32:
                    old_key, old = _WATCH_SIGS.popitem(last=False)
                    _WATCH_HWNDS.pop(old_key, None)
                    try:
                        old.close()
                    except Exception:
                        pass
        except (OSError, COMError, RuntimeError, ValueError) as exc:
            if str(exc).startswith("desktop_locked"):
                return {
                    "ok": True, "hwnd": hwnd, "rebound": rebound, "anchor": anchor_now, "title": title,
                    "minimized": False, "owned_popup": popup_info, "generating": False,
                    "generating_signals": [], "intervention": "desktop_locked",
                    "needs_intervention": True, "desktop_locked": True,
                    "pixel_diff_ratio": 0.0, "changed_vs_prev": False, "ts": int(time.time() * 1000),
                }
            # P1-35: Never fabricate pixel_diff=0.0 on capture exceptions (would falsely trigger window_settle!).
            pixel_diff = None
            pixel_error = str(exc)[:240]
    # Priority order for interventions (never bypass human gates).
    intervention = None
    for candidate in ("captcha_blocked", "needs_user_login", "rate_limited", "continue_button_visible", "generation_error"):
        if candidate in interventions:
            intervention = candidate
            break
    prev_sha = args.get("prev_text_sha256")
    pixel_changed = (pixel_diff is not None and pixel_diff >= float(args.get("pixel_diff_threshold", 0.005)))
    changed = (bool(prev_sha) and prev_sha != text_sha) or pixel_changed
    if pixel_error is not None and not text.strip() and until_regex_matched is not True:
        return {
            "ok": False,
            "hwnd": hwnd,
            "rebound": rebound,
            "anchor": anchor_now,
            "title": title,
            "minimized": False,
            "owned_popup": popup_info,
            "source": source,
            "partial": partial,
            "text_len": len(text),
            "text_sha256": text_sha,
            "text_tail": "",
            "generating": bool(gen_signals),
            "generating_signals": gen_signals[:8],
            "intervention": intervention,
            "pixel_diff_ratio": None,
            "pixel_error": pixel_error,
            "error": pixel_error,
            "changed_vs_prev": None,
            "ts": int(time.time() * 1000),
        }
    return {
        "ok": True,
        "hwnd": hwnd,
        "rebound": rebound,
        "anchor": anchor_now,
        "title": title,
        "minimized": False,
        "owned_popup": popup_info,
        "source": source,
        "partial": partial,
        "text_len": len(text),
        "text_sha256": text_sha,
        "text_tail": text[-240:] if text else "",
        "generating": bool(gen_signals),
        "generating_signals": gen_signals[:8],
        "intervention": intervention,
        "pixel_diff_ratio": round(pixel_diff, 4) if pixel_diff is not None else None,
        **({"pixel_error": pixel_error} if pixel_error is not None else {}),
        "changed_vs_prev": changed,
        **({"until_regex_matched": until_regex_matched} if until_regex_matched is not None else {}),
        **({"matched_text": matched_text} if matched_text is not None else {}),
        "ts": int(time.time() * 1000),
    }


def find_text(hwnd, args):
    """Lightweight UIA + OCR text finder returning clickable refs/point_1000 without uploading full screenshots."""
    configure_uia_timeouts()
    query = args.get("text")
    require(isinstance(query, str) and 0 < len(query.strip()) <= 240, "find_text 需要非空的 text 查找内容")
    needle = unicodedata.normalize("NFKC", query.strip()).casefold()
    anchor_in = args.get("anchor")
    hwnd, rebound = _resolve_target_hwnd(hwnd, anchor_in)
    instance = identity(hwnd)
    check_surface(hwnd, instance[1], write=False)
    if args.get("_prefer_wgc") is True:
        set_prefer_wgc_hint(hwnd)
    if gui.IsIconic(hwnd):
        return {"ok": False, "state": "window_minimized", "hwnd": hwnd, "anchor": window_anchor(hwnd, instance),
                "error": "窗口已最小化，请先恢复窗口后再查找文字"}
    if not _is_desktop_interactive():
        return _desktop_locked_receipt(hwnd)
    bounds = client_bounds(hwnd)
    size = (bounds[2] - bounds[0], bounds[3] - bounds[1])
    region = pixel_region(args["region_1000"], size) if "region_1000" in args else None
    root = ui.ControlFromHandle(hwnd)
    require(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
    limit = max(1, min(50, int(args.get("limit", 20) or 20)))
    use_ocr = args.get("use_ocr")
    prefetched_rows = args.get("_prefetched_rows") if isinstance(args.get("_prefetched_rows"), list) else None
    prefetched_nodes = args.get("_prefetched_nodes") if isinstance(args.get("_prefetched_nodes"), dict) else None
    saved_nodes_map = None
    if prefetched_rows is not None:
        nodes = {}
        rows = prefetched_rows
        if prefetched_nodes is not None:
            saved_nodes_map = {
                str(k): {"id": list(v.get("id") or ()), "row": dict(v["row"]), "value_digest": v.get("value_digest") or ""}
                for k, v in prefetched_nodes.items() if isinstance(v, dict) and isinstance(v.get("row"), dict)
            }
        else:
            saved_nodes_map = {
                str(r["ref"]): {"id": [], "row": dict(r), "value_digest": ""}
                for r in rows if isinstance(r, dict) and isinstance(r.get("ref"), int)
            }
    else:
        nodes, _ = collect(root, bounds, limit=240, region=region)
        rows = [n.row for n in nodes.values()]

    matches = []
    sources_used = ["UIA"]
    for row in rows:
        name_txt = row.get("name") or ""
        val_txt = row.get("value") or ""
        norm_name = unicodedata.normalize("NFKC", name_txt).casefold()
        norm_val = unicodedata.normalize("NFKC", val_txt).casefold()
        matched_str = None
        score = 0
        if needle in norm_name:
            matched_str = name_txt
            score = 3 if norm_name == needle else (2 if norm_name.startswith(needle) else 1)
        elif needle in norm_val:
            matched_str = val_txt
            score = 2 if norm_val == needle else 1
        if matched_str is not None and row.get("rect"):
            pt_1000 = normalized(center(row["rect"]), size)
            row["point_1000"] = pt_1000
            matches.append((
                score + (1 if row.get("interactive") else 0),
                row["rect"][1],
                row["rect"][0],
                {
                    "source": "UIA",
                    "ref": row["ref"],
                    "role": (row.get("role") or "").removesuffix("Control"),
                    "text": matched_str[:160],
                    "rect": list(row["rect"]),
                    "point_1000": pt_1000,
                    "enabled": bool(row.get("enabled", True)),
                    "interactive": bool(row.get("interactive", False)),
                },
            ))

    need_ocr = (use_ocr is True) or (use_ocr is not False and not matches)
    view_sig = None
    view_marks = {}
    prefetched_masks = args.get("_prefetched_masks") if isinstance(args.get("_prefetched_masks"), list) else None
    if prefetched_masks is not None:
        pre_masks = [tuple(m) for m in prefetched_masks if isinstance(m, (list, tuple)) and len(m) == 4]
    else:
        pre_masks = secret_rects(root, bounds, ttl=SECRET_RECTS_TTL, hwnd=hwnd, instance=instance)
    if need_ocr:
        if not ocr_allowed():
            delegated_nodes = dict(saved_nodes_map or {})
            for ref, n in nodes.items():
                delegated_nodes[str(ref)] = {"id": list(n.runtime_id), "row": dict(n.row), "value_digest": n.value_digest}
            return {
                "ok": False,
                "_delegate_vision": True,
                "delegate_action": "find_text",
                "hwnd": hwnd,
                "use_ocr": True,
                "_prefetched_rows": rows,
                "_prefetched_nodes": delegated_nodes,
                "_prefetched_masks": [list(m) for m in pre_masks],
            }
        try:
            frame, backend, masked = checked_frame(hwnd, bounds, root, pre_masks, instance=instance, for_export=False, reuse_before=True)
            with frame:
                ocr_marks, _ = target_map(
                    frame, [], ocr=True, vision=False,
                    model_dir=os.environ.get("GEMINI_OFFICE_MODEL_DIR", ROOT / "models"),
                    protected=masked, region=region, limit=None, high_res=args.get("high_res") is True,
                )
                view_sig = fingerprint(frame)
            sources_used.append(f"OCR:{backend}")
            existing_rects = [m[3]["rect"] for m in matches]
            mark_idx = 0
            for m in ocr_marks:
                label = m.get("text") or ""
                norm_label = unicodedata.normalize("NFKC", label).casefold()
                if needle not in norm_label:
                    continue
                rect = list(m["rect"])
                if any(overlap(rect, er) >= 0.4 for er in existing_rects):
                    continue
                mark_idx += 1
                m_copy = {**m, "mark": mark_idx}
                view_marks[mark_idx] = m_copy
                score = 3 if norm_label == needle else (2 if norm_label.startswith(needle) else 1)
                matches.append((
                    score,
                    rect[1],
                    rect[0],
                    {
                        "source": "OCR",
                        "mark": mark_idx,
                        "text": label[:160],
                        "rect": rect,
                        "point_1000": m["point_1000"],
                    },
                ))
        except (OSError, COMError, RuntimeError, ValueError) as exc:
            if str(exc).startswith("desktop_locked"):
                return _desktop_locked_receipt(hwnd, str(exc)[:240])
            pass

    matches.sort(key=lambda item: (-item[0], item[1], item[2]))
    final_matches = [item[3] for item in matches[:limit]]
    cur_title = gui.GetWindowText(hwnd)[:240]
    cur_popup = owned_popup(hwnd)
    chat_sess = args.get("_chat_session_id")
    sess_key = chat_sess.strip() if isinstance(chat_sess, str) and chat_sess.strip() else "default"
    view = View(
        time.monotonic(), hwnd, instance, bounds, root, nodes, view_marks, view_sig,
        (gui.GetForegroundWindow(), input_tick()), tuple(pre_masks), cur_title, cur_popup,
        saved_nodes=saved_nodes_map, session=sess_key,
    )
    if prefetched_rows is not None:
        view.saved_rows = list(rows)
    token = uuid.uuid4().hex
    store_view(token, view)
    return {
        "ok": True,
        "hwnd": hwnd,
        "rebound": rebound,
        "view": token,
        "title": cur_title,
        "query": query.strip(),
        "sources": sources_used,
        "match_count": len(matches),
        "matches": final_matches,
        "next": "可用返回的 ref、mark 或 point_1000 配合此 hwnd 与 view 执行 act。" if final_matches else "未找到匹配文字，可调整关键词、扩大区域或使用 snapshot(use_ocr=true)。",
    }
