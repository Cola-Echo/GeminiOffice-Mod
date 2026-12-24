"""Find packaged GUI apps in Windows' own catalog and bind activation to a real window."""
import ctypes
from ctypes import wintypes
from contextlib import nullcontext
import threading
import time

import comtypes
from comtypes import COMMETHOD, GUID, HRESULT, IUnknown
import psutil
import win32api
import win32com.client
import win32gui
import win32process

from .app_entries import normalized, recorded, state_file, store

_CATALOG_TTL_SECONDS = 60.0
_CATALOG_LOCK = threading.Lock()
_CATALOG_CACHE = {"ts": 0.0, "entries": None}
_GWL_EXSTYLE = -20
_WS_EX_TOOLWINDOW = 0x00000080
_WS_EX_APPWINDOW = 0x00040000
_GW_OWNER = 4


class ApplicationActivationManager(IUnknown):
    _iid_ = GUID("{2e941141-7f97-4756-ba1d-9decde894a3d}")
    _methods_ = [
        COMMETHOD([], HRESULT, "ActivateApplication",
                  (["in"], wintypes.LPCWSTR, "app_id"), (["in"], wintypes.LPCWSTR, "arguments"),
                  (["in"], wintypes.DWORD, "options"), (["out"], ctypes.POINTER(wintypes.DWORD), "pid"))
    ]


def _scan_apps_folder():
    entries = win32com.client.Dispatch("Shell.Application").NameSpace("shell:AppsFolder").Items()
    rows = []
    for entry in entries:
        ident = str(entry.Path or "")
        if "!" not in ident:
            continue
        title = str(entry.Name or "")
        # AppsFolder also contains classic shortcuts. An AUMID and registered
        # package family together identify an activation target.
        family = entry.ExtendedProperty("System.AppUserModel.PackageFamilyName")
        if not family or ident.partition("!")[0].casefold() != str(family).casefold():
            continue
        rows.append((title, ident, normalized(title), normalized(ident)))
    return rows


def _cached_apps_folder(*, force_refresh=False):
    now = time.monotonic()
    with _CATALOG_LOCK:
        cached = _CATALOG_CACHE["entries"]
        if not force_refresh and cached is not None and (now - _CATALOG_CACHE["ts"]) < _CATALOG_TTL_SECONDS:
            return cached
    rows = _scan_apps_folder()
    with _CATALOG_LOCK:
        _CATALOG_CACHE["entries"] = rows
        _CATALOG_CACHE["ts"] = time.monotonic()
    return rows


def catalog(names=(), app_id=None, *, allow_refresh=True):
    terms = {normalized(s) for s in names if s}
    def _filter(rows):
        matches = {}
        for title, ident, label, key in rows:
            if app_id is not None:
                if ident.casefold() != app_id.casefold():
                    continue
            elif not any(t in label or t in key for t in terms):
                continue
            matches[key] = {"name": title, "app_id": ident, "source": "windows_apps_folder",
                            "exact": label in terms or key in terms}
        return list(matches.values())

    rows = _cached_apps_folder(force_refresh=False)
    found = _filter(rows)
    if not found and app_id is not None and allow_refresh:
        rows = _cached_apps_folder(force_refresh=True)
        found = _filter(rows)
    return found


def activate(app_id):
    manager = comtypes.CoCreateInstance(GUID("{45BA127D-10A8-46EA-8AB7-56EA9078943C}"),
                                        ApplicationActivationManager, comtypes.CLSCTX_LOCAL_SERVER)
    return int(manager.ActivateApplication(app_id, None, 0))


_get_aumid = ctypes.windll.kernel32.GetApplicationUserModelId
_get_aumid.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.UINT), wintypes.LPWSTR]
_get_aumid.restype = wintypes.LONG


def process_app_id(pid):
    try:
        handle = win32api.OpenProcess(0x1000, False, pid)
    except win32api.error:
        return ""
    try:
        size = wintypes.UINT()
        if _get_aumid(int(handle), ctypes.byref(size), None) != 122 or not 0 < size.value <= 512:
            return ""
        buffer = ctypes.create_unicode_buffer(size.value)
        return buffer.value if _get_aumid(int(handle), ctypes.byref(size), buffer) == 0 else ""
    finally:
        handle.Close()


def _is_uwp_tool_window(hwnd):
    """Filter out UWP/Win32 tool windows and owned helper popups."""
    try:
        ex_style = win32gui.GetWindowLong(hwnd, _GWL_EXSTYLE)
    except win32gui.error:
        return True
    if (ex_style & _WS_EX_TOOLWINDOW) and not (ex_style & _WS_EX_APPWINDOW):
        return True
    try:
        owner = win32gui.GetWindow(hwnd, _GW_OWNER)
    except win32gui.error:
        owner = 0
    if owner and not (ex_style & _WS_EX_APPWINDOW):
        return True
    return False


def _hwnd_belongs_to_app(hwnd, app_id):
    """Check whether a single hwnd belongs to app_id without nested EnumWindows scans."""
    if not hwnd:
        return False
    target = app_id.casefold()
    try:
        if not win32gui.IsWindow(hwnd):
            return False
        root_hwnd = win32gui.GetAncestor(hwnd, 2) or hwnd
        pid = win32process.GetWindowThreadProcessId(root_hwnd)[1]
        if process_app_id(pid).casefold() == target:
            return True
        if win32gui.GetClassName(root_hwnd) != "ApplicationFrameWindow":
            return False
        seen = set()
        found = False
        def _visit_child(child_hwnd, _):
            nonlocal found
            if found:
                return False
            child_pid = win32process.GetWindowThreadProcessId(child_hwnd)[1]
            if child_pid not in seen:
                seen.add(child_pid)
                if process_app_id(child_pid).casefold() == target:
                    found = True
                    return False
            return True
        try:
            win32gui.EnumChildWindows(root_hwnd, _visit_child, None)
        except win32gui.error:
            pass
        return found
    except win32gui.error:
        return False


def window_for(app_id):
    windows, process_ids = [], {}
    def matches(pid):
        if pid not in process_ids:
            process_ids[pid] = process_app_id(pid).casefold()
        return process_ids[pid] == app_id.casefold()

    def visit(hwnd, _):
        try:
            if (not win32gui.IsWindowVisible(hwnd) or win32gui.GetAncestor(hwnd, 2) != hwnd
                    or not win32gui.GetWindowText(hwnd) or _is_uwp_tool_window(hwnd)):
                return True
            cloaked = wintypes.DWORD()
            ctypes.windll.dwmapi.DwmGetWindowAttribute(wintypes.HWND(hwnd), 14, ctypes.byref(cloaked),
                                                      ctypes.sizeof(cloaked))
            if cloaked.value:
                return True
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            frame = win32gui.GetClassName(hwnd) == "ApplicationFrameWindow"
            if not matches(pid):
                if not frame:
                    return True
                child_pids = set()
                def child(window, _):
                    child_pids.add(win32process.GetWindowThreadProcessId(window)[1])
                    return True
                win32gui.EnumChildWindows(hwnd, child, None)
                if not any(matches(child_pid) for child_pid in child_pids):
                    return True
            minimized = bool(win32gui.IsIconic(hwnd))
            left, top, right, bottom = win32gui.GetWindowRect(hwnd)
            area = max(0, right-left) * max(0, bottom-top)
            if not minimized and area == 0:
                return True
            window = {"hwnd": hwnd, "pid": pid, "title": win32gui.GetWindowText(hwnd)[:240],
                      "minimized": minimized,
                      "responding": not ctypes.windll.user32.IsHungAppWindow(wintypes.HWND(hwnd))}
            windows.append(((window["responding"], not window["minimized"], frame, area), window))
        except win32gui.error:
            pass  # A window can disappear during enumeration.
        return True
    win32gui.EnumWindows(visit, None)
    return max(windows, key=lambda item: item[0])[1] if windows else None


def open_registered(app_id, status, lock,root,check,watch_launch_focus):
    if not isinstance(app_id, str) or not 0 < len(app_id) <= 512:
        raise ValueError("需要 find 返回的 app_id")
    slot = state_file("packages", app_id)
    previous = recorded(slot)
    if status and previous.get("name") and previous.get("app_id", "").casefold() == app_id.casefold():
        row = {"name": previous["name"], "app_id": previous["app_id"]}
    else:
        matches = catalog(app_id=app_id, allow_refresh=not status)
        if not matches:
            if status:
                matches = catalog(app_id=app_id, allow_refresh=True)
            if not matches:
                raise ValueError("所选应用已不在 Windows 应用目录中")
        row = matches[0]
    app_id = row["app_id"]
    before = win32gui.GetForegroundWindow()
    with (nullcontext() if status else lock(app_id.casefold())):
        window = window_for(app_id)
        slot = state_file("packages", app_id)
        previous = recorded(slot)
        pid = previous.get("pid")
        pending = False
        if isinstance(pid, int) and time.time() - previous.get("sent", 0) < 20:
            try:
                pending = psutil.Process(pid).create_time() == previous.get("born")
            except psutil.Error:
                pass
        requested = not status and window is None and not pending
        if requested:
            def owns_window(hwnd):
                return _hwnd_belongs_to_app(hwnd, app_id)
            check = watch_launch_focus(check, root, owns_window)
            check()
            pid = activate(app_id)
            try:
                born = psutil.Process(pid).create_time()
            except psutil.Error:
                born = None
            store(slot, {**previous, "name": row["name"], "app_id": app_id, "pid": pid, "born": born, "sent": time.time()})
        if not status and window is None:
            until = time.monotonic() + 7
            previous_hwnd, since = None, 0
            while time.monotonic() < until:
                check()
                window = window_for(app_id)
                hwnd = window["hwnd"] if window else None
                if hwnd != previous_hwnd:
                    previous_hwnd, since = hwnd, time.monotonic()
                if window and window["responding"] and time.monotonic() - since >= .6:
                    break
                time.sleep(.18)
        wake=None
        pids=set()
        if not window:
            pids={p.pid for p in psutil.process_iter() if process_app_id(p.pid).casefold()==app_id.casefold()}
            if pids and not status:
                from .app_tray import wake_once
                wake=wake_once(slot,pids,[row["name"]],lambda: window_for(app_id),root,check)
                window=window_for(app_id)
        if not status:
            check()
        verified = bool(window and window["responding"])
        if verified and not status and (state:=recorded(slot)).get("tray_owners"):
            state.pop("tray_owners")
            store(slot,state)
        phase=("opened" if verified else "waiting_for_idle" if wake and wake["reason"]=="tray_input_busy"
               else "needs_observation" if wake else "starting" if pending or requested else "background_only" if pids else "not_running")
        return {"name": row["name"], "app_id": app_id, "requested": requested, "verified": verified,
                "phase":phase, "foreground_unchanged":before==win32gui.GetForegroundWindow(), **({"wake":wake} if wake else {}),
                "window": window, "next": "用 windows.Window 的 snapshot 观察此 hwnd。" if verified
                else "键鼠空闲后可用原 app_id 继续唤起。" if phase=="waiting_for_idle" else "用原 app_id 查询 launch_status。"}
