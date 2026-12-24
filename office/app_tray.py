"""Wake a running application through its actual Windows notification icon."""
import ctypes
from ctypes import wintypes as wt
from pathlib import Path
import os
import re
import time
import winreg

import psutil
import pythoncom
import pywintypes
import uiautomation as ui
import win32api
import win32con as wc
import win32event
import win32gui as gui
import win32process
from comtypes import COMError, GUID
from win32com.shell import shell

from .app_entries import normalized, recorded, store
from win_input import (InputWatch, absolute, active_input_held, check_integrity, emit, foreground_allowed,
                       idle_ms, idle_threshold, input_tick, keys_down, mode, mouse_event, revision, set_foreground)

MICRO_PAUSE_MAX_S = 0.40


def _is_foreground_mode(root):
    return mode(root) in ("autonomous", "full")


def _wait_micro_pause(check, max_wait=MICRO_PAUSE_MAX_S):
    """In autonomous/full mode, pause briefly (<=400ms) only while a mouse button or key is physically held."""
    if not active_input_held():
        return True
    deadline = time.monotonic() + max_wait
    while active_input_held():
        check()
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)
    return True

OVERFLOW = ("TopLevelWindowForOverflowXamlIsland", "NotifyIconOverflowWindow")
MORE = {"显示隐藏的图标", "顯示隱藏的圖示", "show hidden icons", "show hidden icons menu",
        "隐藏的图标", "hidden icons", "ausgeblendete symbole einblenden", "隠れているインジケーターを表示します"}
FRAMELESS_CLASSES = {"Chrome_WidgetWin_1", "WeChatMainWndForPC", "Qt5152QWindowIcon", "Qt6QWindowIcon", "MozillaWindowClass"}
_QT_WINDOW_CLASS_RE = re.compile(r"^Qt[56]\d*QWindowIcon$")


def _is_frameless_class(cls):
    return cls in FRAMELESS_CLASSES or bool(_QT_WINDOW_CLASS_RE.match(cls or ""))
TRAY_RETRY_EXPIRY_S = 15.0
REACTIVATION_FALLBACK_REASONS = {
    "tray_not_found", "tray_icon_not_exposed", "tray_overflow_unavailable",
    "tray_unavailable", "tray_icon_obscured", "tray_icon_changed", "tray_inventory_incomplete",
}


class IconId(ctypes.Structure):
    _fields_ = [("size", wt.DWORD), ("owner", wt.HWND), ("uid", wt.UINT), ("guid", GUID)]


def _norm_exe_key(path):
    try:
        return os.path.normcase(os.path.normpath(str(path)))
    except Exception:
        return str(path).casefold()


def notify_icon_tooltips(images):
    """Harvest non-empty InitialTooltip strings from NotifyIconSettings entries matching images."""
    image_keys = {_norm_exe_key(p) for p in images}
    if not image_keys:
        return set()
    labels = set()
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Control Panel\NotifyIconSettings") as settings:
            for i in range(winreg.QueryInfoKey(settings)[0]):
                try:
                    with winreg.OpenKey(settings, winreg.EnumKey(settings, i)) as item:
                        path = Path(os.path.expandvars(winreg.QueryValueEx(item, "ExecutablePath")[0]))
                        if path.parts and path.parts[0].startswith("{"):
                            path = Path(shell.SHGetKnownFolderPath(pywintypes.IID(path.parts[0])), *path.parts[1:])
                        if _norm_exe_key(path) not in image_keys:
                            continue
                        tip = winreg.QueryValueEx(item, "InitialTooltip")[0]
                        if isinstance(tip, str) and tip.strip():
                            first_line = normalized(tip.split("\n", 1)[0])
                            if first_line:
                                labels.add(first_line)
                except (OSError, ValueError, TypeError, pythoncom.com_error):
                    continue
    except OSError:
        pass
    return labels


def icon_ids(images, pids):
    """Settings supply hints only. The shell must still recognize a live icon identifier."""
    handles = []
    def add(h, _):
        try:
            if win32process.GetWindowThreadProcessId(h)[1] in pids:
                handles.append(h)
        except gui.error:
            pass
        return True
    gui.EnumWindows(add, None)
    h = 0
    while (h := gui.FindWindowEx(-3, h, None, None)):
        add(h, None)
    image_keys = {_norm_exe_key(p) for p in images}
    ids = []
    seen_uids = set()
    has_guid = False
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Control Panel\NotifyIconSettings") as settings:
            for i in range(winreg.QueryInfoKey(settings)[0]):
                try:
                    with winreg.OpenKey(settings, winreg.EnumKey(settings, i)) as item:
                        path = Path(os.path.expandvars(winreg.QueryValueEx(item, "ExecutablePath")[0]))
                        if path.parts and path.parts[0].startswith("{"):
                            path = Path(shell.SHGetKnownFolderPath(pywintypes.IID(path.parts[0])), *path.parts[1:])
                        if _norm_exe_key(path) not in image_keys:
                            continue
                        try:
                            value = winreg.QueryValueEx(item, "IconGuid")[0]
                            guid = GUID.from_buffer_copy(value) if isinstance(value, bytes) else GUID(value)
                            ids.append(IconId(ctypes.sizeof(IconId), None, 0, guid))
                            has_guid = True
                        except FileNotFoundError:
                            uid = winreg.QueryValueEx(item, "UID")[0]
                            for hwnd in handles:
                                pair = (hwnd, int(uid))
                                if pair not in seen_uids:
                                    seen_uids.add(pair)
                                    ids.append(IconId(ctypes.sizeof(IconId), hwnd, int(uid)))
                except (OSError, ValueError, TypeError, pythoncom.com_error):
                    continue
    except OSError:
        pass  # Older shells may expose only accessible labels.
    # Electron / Qt apps (e.g. QQNT) often register dynamic small uIDs without IconGuid in NotifyIconSettings.
    # Shell_NotifyIconGetRect validates live (hwnd, uID) pairs in microseconds and rejects unregistered ones.
    if handles and not has_guid:
        for uid in (1, 2, 3, 4, 0):
            for hwnd in handles:
                pair = (hwnd, uid)
                if pair not in seen_uids:
                    seen_uids.add(pair)
                    ids.append(IconId(ctypes.sizeof(IconId), hwnd, uid))
    return ids


def icon_rects(identifiers):
    rects = set()
    for value in identifiers:
        rect = wt.RECT()
        if ctypes.windll.shell32.Shell_NotifyIconGetRect(ctypes.byref(value), ctypes.byref(rect)) == 0:
            if rect.left < rect.right and rect.top < rect.bottom:
                rects.add((rect.left, rect.top, rect.right, rect.bottom))
    return rects


def shell_controls(hwnd):
    """Exclude pinned taskbar applications, system toggles and other toolbars."""
    icons, chevron = [], None
    try:
        root_cls = gui.GetClassName(hwnd) or ""
    except Exception:
        root_cls = ""
    in_overflow = root_cls in OVERFLOW
    queue = [(ui.ControlFromHandle(hwnd), in_overflow)]
    count = 0
    while queue:
        control, legacy = queue.pop()
        count += 1
        if count > 420:
            raise ValueError("tray_inventory_incomplete")
        cls, aid = control.ClassName, control.AutomationId
        if "TaskList" in cls or aid == "TaskbarFrameRepeater":
            continue
        if control.ControlTypeName == "ButtonControl":
            if control.IsOffscreen or not control.IsEnabled:
                continue
            if aid!="NotifyItemIcon" and ("chevron" in (aid + cls).casefold() or legacy and aid=="1502" or normalized(control.Name) in MORE):
                chevron = control
            elif aid == "NotifyItemIcon" or in_overflow or (legacy and cls != "Button"):
                icons.append(control)
            continue
        legacy = legacy or cls in ("TrayNotifyWnd", "NotifyIconOverflowWindow", "TopLevelWindowForOverflowXamlIsland")
        queue.extend((child, legacy) for child in control.GetChildren())
    return icons, chevron


def rect_of(control):
    r = control.BoundingRectangle
    return r.left, r.top, r.right, r.bottom


def _label_matches_name(raw_name, targets):
    if not raw_name or not targets:
        return False
    lines = [normalized(part) for part in str(raw_name).splitlines() if part and part.strip()]
    if not lines:
        return False
    for line in lines:
        for name in targets:
            if not name:
                continue
            if line == name or line.startswith((
                name + " - ", name + "-", name + "：", name + ": ", name + ":",
                name + " (", name + "(", name + "（", name + " ",
            )):
                return True
    return False


def choose_icon(icons, rects, names, *, allow_label_fallback=False, exe_stems=None):
    # A collapsed icon's rect may point at the chevron. Only an application
    # button in the actual notification area is eligible.
    match_names = {normalized(n) for n in (names or ()) if n}
    if exe_stems:
        match_names |= {normalized(s) for s in exe_stems if s}
    physical, labelled = [], []
    for icon in icons:
        l, t, r, b = rect_of(icon)
        if r <= l or b <= t:
            continue
        if any(l <= (x+z)//2 < r and t <= (y+w)//2 < b for x,y,z,w in rects):
            physical.append(icon)
        if _label_matches_name(icon.Name or "", match_names):
            labelled.append(icon)
    if rects and not physical:
        if allow_label_fallback and len(labelled) == 1:
            return labelled[0], "accessible_name"
        return None, "tray_icon_not_exposed"
    candidates = physical or labelled
    if len(candidates) != 1:
        return None, "tray_ambiguous" if candidates else "tray_not_found"
    return candidates[0], "owner_rect" if physical else "accessible_name"


def overflow_window(shell_pid):
    for cls in OVERFLOW:
        hwnd = gui.FindWindow(cls, None)
        if hwnd and gui.IsWindowVisible(hwnd) and win32process.GetWindowThreadProcessId(hwnd)[1] == shell_pid:
            return hwnd


def _scan_hidden_mains(pids, names, *, require_name_match=True):
    """Collect candidate unowned hidden main windows for pids."""
    from win_observe import check_surface
    labels = {normalized(n) for n in (names or ()) if n}
    standard, frameless = [], []
    def visit(hwnd, _):
        try:
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            if pid not in pids or gui.IsWindowVisible(hwnd) or gui.GetWindow(hwnd, wc.GW_OWNER) or gui.GetAncestor(hwnd, 2) != hwnd:
                return True
            raw_title = gui.GetWindowText(hwnd) or ""
            title = normalized(raw_title)
            if not title:
                return True
            style, extended = gui.GetWindowLong(hwnd, wc.GWL_STYLE), gui.GetWindowLong(hwnd, wc.GWL_EXSTYLE)
            if style & wc.WS_CHILD or extended & wc.WS_EX_TOOLWINDOW:
                return True
            l, t, r, b = gui.GetWindowRect(hwnd)
            width, height = r - l, b - t
            if width < 200 or height < 150:
                try:
                    if gui.IsIconic(hwnd):
                        nl, nt, nr, nb = gui.GetWindowPlacement(hwnd)[4]
                        if (nr - nl) >= 200 and (nb - nt) >= 150:
                            l, t, r, b = nl, nt, nr, nb
                            width, height = nr - nl, nb - nt
                except Exception:
                    pass
            cloak = wt.DWORD()
            if ctypes.windll.dwmapi.DwmGetWindowAttribute(wt.HWND(hwnd), 14, ctypes.byref(cloak), ctypes.sizeof(cloak)) or cloak.value:
                return True
            exact_title = title in labels
            name_matched = exact_title or any(
                lbl and (title == lbl or title.startswith(lbl + " ") or lbl in title)
                for lbl in labels
            )
            is_standard = (
                (exact_title or not require_name_match)
                and (style & wc.WS_CAPTION) == wc.WS_CAPTION
                and bool(style & wc.WS_SYSMENU)
                and bool(extended & wc.WS_EX_APPWINDOW)
                and width >= 100 and height >= 60
            )
            cls = gui.GetClassName(hwnd) or ""
            frameless_cls = _is_frameless_class(cls)
            is_frameless = (
                not is_standard
                and width >= 200 and height >= 150
                and (
                    exact_title
                    or (frameless_cls and (name_matched or not require_name_match))
                )
            )
            if not (is_standard or is_frameless):
                return True
            check_integrity(hwnd)
            check_surface(hwnd, pid, write=True)
            info = {"hwnd": hwnd, "pid": pid, "title": raw_title[:240], "class": cls, "rect": [l, t, r, b]}
            if is_standard:
                standard.append((exact_title, info))
            else:
                frameless.append((exact_title, frameless_cls, width * height, info))
        except (OSError, ValueError, gui.error, psutil.Error):
            pass
        return True
    gui.EnumWindows(visit, None)
    return standard, frameless


def hidden_main(pids, names):
    """Find a unique unowned hidden main window (classic taskbar window or frameless Electron/modern app window)."""
    standard, frameless = _scan_hidden_mains(pids, names, require_name_match=True)
    if len(standard) == 1:
        return standard[0][1]["hwnd"]
    if len(standard) > 1:
        return None
    if len(frameless) == 1:
        return frameless[0][3]["hwnd"]
    if len(frameless) > 1:
        exact = [item for item in frameless if item[0]]
        if len(exact) == 1:
            return exact[0][3]["hwnd"]
    return None


def hidden_main_details(pids, names=()):
    """Return metadata for hidden main windows owned by pids (used for duplicate-instance diagnostics)."""
    if not pids:
        return []
    standard, frameless = _scan_hidden_mains(pids, names, require_name_match=bool(names))
    if not standard and not frameless and names:
        standard, frameless = _scan_hidden_mains(pids, names, require_name_match=False)
    out = [info for _, info in standard]
    out.extend(item[3] for item in sorted(frameless, key=lambda x: (x[0], x[1], x[2]), reverse=True))
    return out


def wake_once(slot, pids, names, find_window, root, check, reactivate=None):
    """The caller holds its application lock. Share the write-ahead receipt across both launch APIs."""
    state = recorded(slot)
    try:
        owners = [[pid, psutil.Process(pid).create_time()] for pid in sorted(pids)]
    except psutil.Error:
        return {"reason": "process_changed"}
    if not owners:
        return {"reason": "process_changed"}
    dispatched_at = state.get("tray_dispatched_at")
    if dispatched_at is None and state.get("tray_owners") and slot.is_file():
        try:
            dispatched_at = slot.stat().st_mtime
        except OSError:
            dispatched_at = 0.0
    dispatched_age = (time.time() - float(dispatched_at)) if dispatched_at is not None else None
    recent_dispatch = dispatched_age is not None and 0 <= dispatched_age < TRAY_RETRY_EXPIRY_S
    dispatched = recent_dispatch and any(owner in state.get("tray_owners", []) for owner in owners)
    prior_method = state.get("tray_method") if dispatched else None
    fg_mode = _is_foreground_mode(root)
    def commit(method=None):
        check()
        store(slot, {**state, "tray_owners": owners, "tray_dispatched_at": time.time(), "tray_method": method, "revealed": None})
    def reveal(guard):
        hwnd = hidden_main(pids, names)
        if not hwnd:
            return None
        current = recorded(slot)
        if current.get("revealed") == hwnd:
            return None
        guard()
        if hidden_main(pids, names) != hwnd:
            return None
        store(slot, {**current, "revealed": hwnd})
        guard()
        show_cmd = wc.SW_SHOWNORMAL if fg_mode else wc.SW_SHOWNOACTIVATE
        ctypes.windll.user32.ShowWindowAsync(wt.HWND(hwnd), show_cmd)
        if fg_mode:
            try:
                set_foreground(hwnd)
            except Exception:
                pass
        return hwnd
    return wake(pids, names, find_window, commit, root, check, reactivate, reveal, dispatched,
                prior_method=prior_method, dispatched_age=dispatched_age or 0.0)


def wake(pids, names, find_window, commit, root, check, reactivate, reveal, dispatched, *, prior_method=None, dispatched_age=0.0):
    grant = revision(root)
    fg_mode = _is_foreground_mode(root)
    def settle_only(watch=None):
        end = time.monotonic() + 2.0
        seen = None
        while time.monotonic() < end and (fg_mode or not (watch and watch.physical_events)):
            check()
            if grant != revision(root):
                break
            if find_window():
                if seen is None:
                    seen = time.monotonic()
                if time.monotonic() - seen >= .18:
                    break
            time.sleep(.035)

    def try_reactivate(fallback_reason, watch, reveal_guard=None):
        if find_window():
            return {"reason": "window_appeared"}
        if not reactivate:
            return {"reason": fallback_reason}
        check()
        if grant != revision(root) or (root / "desktop-stop.txt").exists() or not foreground_allowed(root):
            return {"reason": "tray_foreground_unavailable"}
        if fg_mode:
            if not _wait_micro_pause(check):
                return {"reason": "tray_input_busy", "retry_after_ms": 250}
        else:
            tick = input_tick()
            threshold = idle_threshold(original, (original, tick), taskbar)
            if watch.physical_events or keys_down() or threshold is None or idle_ms(tick) < threshold:
                return {"reason": "tray_input_busy", "retry_after_ms": max(100, (threshold or 16000) - idle_ms(tick))}
            if gui.GetForegroundWindow() not in (original, taskbar, overflow_window(shell_pid) if shell_ready else None):
                return {"reason": "tray_focus_changed"}
        commit("entry_dispatched")
        reactivate()
        result = {"reason": "entry_dispatched", "fallback_from": fallback_reason}
        settle_only(watch)
        if not find_window() and (fg_mode or not (watch and watch.physical_events)) and reveal_guard:
            try:
                hwnd = reveal(reveal_guard)
                if hwnd:
                    result["restored_hwnd"] = hwnd
                    settle_only(watch)
            except (ValueError, OSError, gui.error):
                pass
        return result

    taskbar = gui.FindWindow("Shell_TrayWnd", None)
    shell_pid = win32process.GetWindowThreadProcessId(taskbar)[1] if taskbar else None
    shell_exe = Path(os.environ["WINDIR"]) / "explorer.exe"
    try:
        shell_ready = bool(shell_pid and Path(psutil.Process(shell_pid).exe()) == shell_exe)
    except psutil.Error:
        shell_ready = False
    images = set()
    for pid in pids:
        try:
            images.add(Path(psutil.Process(pid).exe()))
        except psutil.Error:
            pass
    identifiers = () if dispatched or not shell_ready else icon_ids(images, pids)
    # Names are usable only when no other live installation shares the image name.
    image_names = {p.name.casefold() for p in images}
    unique_install = True
    for proc in psutil.process_iter(["name"]):
        if (proc.info["name"] or "").casefold() in image_names and proc.pid not in pids:
            names = ()
            unique_install = False
            break
    names = {normalized(n) for n in names if n}
    exe_stems = {normalized(p.stem) for p in images if p.stem} if unique_install else set()
    tray_names = (names | exe_stems | notify_icon_tooltips(images)) if unique_install else set()
    original = gui.GetForegroundWindow()
    lock = win32event.CreateMutex(None, False, r"Local\GeminiOffice.CuaForeground")
    acquired = win32event.WaitForSingleObject(lock, 0) in (0, 128)
    try:
        if not acquired:
            return {"reason": "tray_input_busy", "retry_after_ms": 500}
        with InputWatch(root) as watch:
            opened = moved = False
            point = None
            cursor = gui.GetCursorPos()
            def guard():
                check()
                if grant != revision(root) or (root / "desktop-stop.txt").exists() or not foreground_allowed(root):
                    raise ValueError("tray_foreground_unavailable")
                if fg_mode:
                    if active_input_held():
                        raise ValueError("tray_input_busy")
                    return
                if watch.physical_events or keys_down():
                    raise ValueError("tray_input_busy")
                current = gui.GetForegroundWindow()
                allowed_fg = (original, taskbar, overflow_window(shell_pid) if shell_ready else None)
                if current not in allowed_fg:
                    raise ValueError("tray_focus_changed")
            def reveal_guard():
                check()
                if grant != revision(root) or (root / "desktop-stop.txt").exists() or not foreground_allowed(root):
                    raise ValueError("tray_foreground_unavailable")
            def try_hidden_main():
                if find_window():
                    return {"reason": "window_appeared"}
                hwnd = reveal(guard)
                if not hwnd:
                    return None
                # Wait briefly (<20ms typical for Electron/Qt ShowWindowAsync) for hidden main window to present.
                end = time.monotonic() + 0.45
                while time.monotonic() < end and (fg_mode or not watch.physical_events):
                    check()
                    if grant != revision(root):
                        break
                    if find_window():
                        return {"reason": "hidden_window_restored", "matched_by": "hidden_main", "restored_hwnd": hwnd}
                    time.sleep(0.015)
                if find_window():
                    return {"reason": "hidden_window_restored", "matched_by": "hidden_main", "restored_hwnd": hwnd}
                return None
            def observed(reason, method=None):
                result = {"reason": reason, **({"matched_by": method} if method else {})}
                if not dispatched:
                    settle_only(watch)
                if not find_window() and (fg_mode or not watch.physical_events):
                    hwnd = reveal(guard)
                    if hwnd:
                        result["restored_hwnd"] = hwnd
                        settle_only(watch)
                return result
            try:
                if fg_mode:
                    if not _wait_micro_pause(check):
                        return {"reason": "tray_input_busy", "retry_after_ms": 250}
                else:
                    tick = input_tick()
                    threshold = idle_threshold(original, (original, tick), taskbar)
                    if watch.physical_events or keys_down() or threshold is None or idle_ms(tick) < threshold:
                        return {"reason": "tray_input_busy", "retry_after_ms": max(100, (threshold or 16000) - idle_ms(tick))}
                guard()
                if dispatched:
                    if not find_window() and prior_method != "hidden_main":
                        restored = try_hidden_main()
                        if restored is not None:
                            return restored
                    if not find_window() and reactivate and prior_method != "entry_dispatched" and dispatched_age >= 2.0:
                        return try_reactivate("tray_already_dispatched", watch, reveal_guard)
                    return observed("tray_already_dispatched")
                # 1st priority: directly reveal existing PID's hidden main window (0 duplicate spawn, <20ms).
                restored = try_hidden_main()
                if restored is not None:
                    return restored
                # 2nd priority: enhanced notification-area (tray) icon wake with exe/overflow fallback.
                if not shell_ready:
                    return try_reactivate("tray_unavailable", watch, reveal_guard)
                icons, chevron = shell_controls(taskbar)
                overflow = overflow_window(shell_pid)
                icon, method = choose_icon(icons, icon_rects(identifiers), tray_names)
                # With label-only matches inspect both panels before selecting.
                if chevron and not overflow and method != "owner_rect":
                    pattern = chevron.GetInvokePattern()
                    if not pattern:
                        return try_reactivate("tray_overflow_unavailable", watch, reveal_guard)
                    guard()
                    opened = True
                    pattern.Invoke(waitTime=0)
                    until = time.monotonic() + 1.2
                    while not (overflow := overflow_window(shell_pid)) and time.monotonic() < until:
                        guard()
                        time.sleep(.04)
                    if not overflow:
                        return try_reactivate("tray_overflow_unavailable", watch, reveal_guard)
                if overflow:
                    # XAML exposes the HWND before it finishes arranging its buttons.
                    until = time.monotonic() + .8
                    while True:
                        extra, _ = shell_controls(overflow)
                        if extra or time.monotonic() >= until:
                            break
                        guard()
                        time.sleep(.04)
                    icon, method = choose_icon(icons + extra, icon_rects(identifiers), tray_names, allow_label_fallback=True)
                # 3rd priority (last resort): reactivate() via Popen only when hidden_main & tray wake fail.
                if not icon:
                    if method in REACTIVATION_FALLBACK_REASONS:
                        return try_reactivate(method, watch, reveal_guard)
                    return {"reason": method}
                if find_window():
                    return {"reason": "window_appeared"}
                l, t, r, b = rect_of(icon)
                owner = gui.GetAncestor(gui.WindowFromPoint(((l + r) // 2, (t + b) // 2)), 2)
                if owner not in (taskbar, overflow) or not owner:
                    return try_reactivate("tray_icon_obscured", watch, reveal_guard)
                check_integrity(owner)
                rid = tuple(icon.GetRuntimeId())
                def hit(settle=False):
                    end = time.monotonic() + (.75 if settle else 0)
                    while True:
                        guard()
                        l, t, r, b = rect_of(icon)
                        p = ((l + r) // 2, (t + b) // 2)
                        if gui.GetAncestor(gui.WindowFromPoint(p), 2) == owner:
                            c = ui.ControlFromPoint(*p)
                            foreign_button = False
                            for _ in range(6):
                                if c is None:
                                    break
                                if tuple(c.GetRuntimeId()) == rid:
                                    return p
                                if c.ControlTypeName == "ButtonControl":
                                    foreign_button = True
                                    break
                                c = c.GetParentControl()
                            # A XAML island can expose only its hosting pane to hit testing.
                            # Require the live owner HWND/uID rectangle around this point as well.
                            if not foreign_button and method == "owner_rect" and any(
                                    x <= p[0] < z and y <= p[1] < w for x, y, z, w in icon_rects(identifiers)):
                                return p
                        if time.monotonic() >= end:
                            break
                        time.sleep(.04)
                    raise ValueError("tray_icon_changed")
                guard()
                virtual = tuple(win32api.GetSystemMetrics(i) for i in (76, 77, 78, 79))
                end = time.monotonic() + 1.4
                stable = None
                while time.monotonic() < end:
                    candidate = hit(settle=True)
                    if candidate != stable:
                        stable, since = candidate, time.monotonic()
                    elif time.monotonic() - since >= .14:
                        point = candidate
                        if fg_mode:
                            try:
                                cursor = gui.GetCursorPos()
                            except Exception:
                                pass
                        emit(mouse_event(0xC001, *absolute(point, virtual)))
                        moved = True
                        guard()
                        if hit() == point and gui.GetCursorPos() == point:
                            break
                        stable = None
                    time.sleep(.03)
                else:
                    return try_reactivate("tray_icon_changed", watch, reveal_guard)
                # Journal before the first button-down. A shell error or crash
                # after this point must never cause a second tray gesture.
                commit("tray_dispatched")
                for i in range(2):
                    if i and (find_window() or gui.GetForegroundWindow() not in (original, owner, taskbar, overflow)):
                        break
                    guard()
                    if gui.GetCursorPos() != point or hit() != point:
                        break
                    guard()
                    try:
                        emit(mouse_event(2))
                    finally:
                        emit(mouse_event(4))
                    if i == 0:
                        # Give single-click tray apps (Electron/WeChat/modern Qt) a brief beat to present their window
                        # before sending the second click so we don't accidentally toggle them back to hidden.
                        end_wait = time.monotonic() + .14
                        while time.monotonic() < end_wait:
                            if find_window() or gui.GetForegroundWindow() not in (original, owner, taskbar, overflow):
                                break
                            watch.activity.wait(.025)
                # The app processes shell mouse notifications asynchronously. Keep
                # monitoring through its first visible window and delayed activation.
                result = observed("tray_dispatched", method)
                if not find_window() and reactivate and (fg_mode or not watch.physical_events):
                    fallback = try_reactivate("tray_dispatched", watch, reveal_guard)
                    return fallback if fallback["reason"] == "entry_dispatched" else {**result, "fallback_deferred": fallback["reason"]}
                return result
            finally:
                if revision(root) == grant and not (root / "desktop-stop.txt").exists():
                    if fg_mode:
                        if not active_input_held():
                            popup = overflow_window(shell_pid) if shell_ready else None
                            if opened and popup and gui.GetForegroundWindow() in (original, taskbar, popup):
                                try:
                                    chevron.GetInvokePattern().Invoke(waitTime=0)
                                except (COMError, OSError, ValueError):
                                    pass
                                end = time.monotonic() + .4
                                while overflow_window(shell_pid) and time.monotonic() < end and not active_input_held():
                                    time.sleep(.02)
                            if moved:
                                try:
                                    win32api.SetCursorPos((int(cursor[0]), int(cursor[1])))
                                except Exception:
                                    pass
                        # In autonomous/full modes, never push the woken app behind original via set_foreground(original).
                    elif not watch.physical_events and not keys_down():
                        popup = overflow_window(shell_pid) if shell_ready else None
                        if opened and popup and gui.GetForegroundWindow() in (original, taskbar, popup):
                            try:
                                chevron.GetInvokePattern().Invoke(waitTime=0)
                            except (COMError, OSError, ValueError):
                                pass
                            end = time.monotonic() + .4
                            while overflow_window(shell_pid) and time.monotonic() < end and not watch.physical_events:
                                time.sleep(.02)
                        if not watch.physical_events and moved and point == gui.GetCursorPos():
                            virtual = tuple(win32api.GetSystemMetrics(i) for i in (76, 77, 78, 79))
                            emit(mouse_event(0xC001, *absolute(cursor, virtual)))
                        current = gui.GetForegroundWindow()
                        if not watch.physical_events and current and current != original and original and gui.IsWindow(original) and (
                                current in (taskbar, popup) or win32process.GetWindowThreadProcessId(current)[1] in pids):
                            set_foreground(original)
    except (ValueError, OSError, COMError, gui.error) as error:
        reason = str(error) if str(error).startswith("tray_") else "tray_unavailable"
        return {"reason": reason, **({"retry_after_ms": 250 if fg_mode else 500} if reason == "tray_input_busy" else {})}
    finally:
        if acquired:
            win32event.ReleaseMutex(lock)
        lock.Close()
