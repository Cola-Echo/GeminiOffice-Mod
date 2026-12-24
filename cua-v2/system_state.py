"""Windows session state, physical monitor geometry and explicitly targeted window layout."""
import ctypes
import hashlib
import os
import time
from ctypes import wintypes
from pathlib import Path

import win32api
import win32con
import win32event
import win32gui

from win_input import (FOREGROUND_MODES, FocusLease, InputWatch, LastInput, SWP_ASYNCWINDOWPOS, access_mode,
                       belongs, ensure_dpi_awareness, foreground_allowed, input_tick, is_hung_window, last_input,
                       mode, revision, set_foreground, show_window_async, ticks_now)
from win_observe import check_surface, identity, list_windows, require


ensure_dpi_awareness()
ROOT=Path(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT",Path(__file__).resolve().parents[1]))

_DESKTOP_READOBJECTS = 0x0001
_UOI_NAME = 2
_WTS_CURRENT_SERVER_HANDLE = wintypes.HANDLE(0)
_WTS_CURRENT_SESSION = wintypes.DWORD(0xFFFFFFFF)
_WTS_CONNECT_STATE = 8
_WTS_SESSION_INFO_EX = 25
_WTS_ACTIVE = 0
_WTS_SESSIONSTATE_LOCK = 0

_user32 = ctypes.WinDLL("user32", use_last_error=True)
_open_input_desktop = _user32.OpenInputDesktop
_open_input_desktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_open_input_desktop.restype = wintypes.HANDLE
_close_desktop = _user32.CloseDesktop
_close_desktop.argtypes = [wintypes.HANDLE]
_close_desktop.restype = wintypes.BOOL
_get_user_object_info = _user32.GetUserObjectInformationW
_get_user_object_info.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
_get_user_object_info.restype = wintypes.BOOL

try:
    _wtsapi32 = ctypes.WinDLL("wtsapi32", use_last_error=True)
    _wts_query_session = _wtsapi32.WTSQuerySessionInformationW
    _wts_query_session.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.DWORD)]
    _wts_query_session.restype = wintypes.BOOL
    _wts_free_memory = _wtsapi32.WTSFreeMemory
    _wts_free_memory.argtypes = [ctypes.c_void_p]
    _wts_free_memory.restype = None
except Exception:
    _wts_query_session = None
    _wts_free_memory = None


class _WTSINFOEX_LEVEL1_W(ctypes.Structure):
    _fields_ = [
        ("SessionId", wintypes.ULONG),
        ("SessionState", ctypes.c_int),
        ("SessionFlags", wintypes.LONG),
        ("WinStationName", wintypes.WCHAR * 33),
        ("UserName", wintypes.WCHAR * 21),
        ("DomainName", wintypes.WCHAR * 18),
        ("LogonTime", ctypes.c_int64),
        ("ConnectTime", ctypes.c_int64),
        ("DisconnectTime", ctypes.c_int64),
        ("LastInputTime", ctypes.c_int64),
        ("CurrentTime", ctypes.c_int64),
        ("IncomingBytes", wintypes.DWORD),
        ("OutgoingBytes", wintypes.DWORD),
        ("IncomingFrames", wintypes.DWORD),
        ("OutgoingFrames", wintypes.DWORD),
        ("IncomingCompressedBytes", wintypes.DWORD),
        ("OutgoingCompressedBytes", wintypes.DWORD),
    ]


class _WTSINFOEXW(ctypes.Structure):
    _fields_ = [
        ("Level", wintypes.DWORD),
        ("Data", _WTSINFOEX_LEVEL1_W),
    ]


def input_desktop_state():
    """Query whether the current Windows input desktop and WTS session are interactive & unlocked."""
    desktop_ok = False
    desktop_name = None
    reason = None
    hdesk = None
    try:
        hdesk = _open_input_desktop(0, False, _DESKTOP_READOBJECTS)
        if not hdesk:
            reason = "input_desktop_inaccessible"
        else:
            buf = ctypes.create_unicode_buffer(256)
            needed = wintypes.DWORD(0)
            if _get_user_object_info(hdesk, _UOI_NAME, buf, ctypes.sizeof(buf), ctypes.byref(needed)):
                desktop_name = buf.value
            if desktop_name and desktop_name.casefold() != "default":
                reason = f"non_default_desktop:{desktop_name}"
            else:
                desktop_ok = True
    except Exception:
        reason = "input_desktop_error"
    finally:
        if hdesk:
            try:
                _close_desktop(hdesk)
            except Exception:
                pass

    wts_ok = True
    connect_state = None
    session_flags = None
    if _wts_query_session is not None and _wts_free_memory is not None:
        buf_ptr = ctypes.c_void_p()
        byte_count = wintypes.DWORD(0)
        try:
            if _wts_query_session(_WTS_CURRENT_SERVER_HANDLE, _WTS_CURRENT_SESSION, _WTS_CONNECT_STATE,
                                  ctypes.byref(buf_ptr), ctypes.byref(byte_count)) and buf_ptr.value:
                if byte_count.value >= ctypes.sizeof(wintypes.DWORD):
                    connect_state = int(ctypes.cast(buf_ptr, ctypes.POINTER(wintypes.DWORD)).contents.value)
                    if connect_state != _WTS_ACTIVE:
                        wts_ok = False
                        reason = reason or f"wts_connect_state:{connect_state}"
        except Exception:
            pass
        finally:
            if buf_ptr.value:
                try:
                    _wts_free_memory(buf_ptr)
                except Exception:
                    pass

        buf_ptr2 = ctypes.c_void_p()
        byte_count2 = wintypes.DWORD(0)
        try:
            if _wts_query_session(_WTS_CURRENT_SERVER_HANDLE, _WTS_CURRENT_SESSION, _WTS_SESSION_INFO_EX,
                                  ctypes.byref(buf_ptr2), ctypes.byref(byte_count2)) and buf_ptr2.value:
                if byte_count2.value >= ctypes.sizeof(_WTSINFOEXW):
                    info = ctypes.cast(buf_ptr2, ctypes.POINTER(_WTSINFOEXW)).contents
                    if info.Level == 1:
                        session_flags = int(info.Data.SessionFlags)
                        if int(info.Data.SessionState) != _WTS_ACTIVE:
                            wts_ok = False
                            reason = reason or f"wts_session_state:{int(info.Data.SessionState)}"
                        elif session_flags == _WTS_SESSIONSTATE_LOCK:
                            wts_ok = False
                            reason = reason or "wts_session_locked"
        except Exception:
            pass
        finally:
            if buf_ptr2.value:
                try:
                    _wts_free_memory(buf_ptr2)
                except Exception:
                    pass

    interactive = bool(desktop_ok and wts_ok)
    return {
        "interactive": interactive,
        "locked": not interactive,
        "reason": None if interactive else (reason or "desktop_locked"),
        "desktop_name": desktop_name,
        "wts_connect_state": connect_state,
        "wts_session_flags": session_flags,
    }


def is_input_desktop_interactive():
    """Return True iff the Windows input desktop is unlocked and interactively accessible."""
    return bool(input_desktop_state()["interactive"])


def monitors():
    ensure_dpi_awareness()
    items=[]
    dpi_of=ctypes.windll.shcore.GetDpiForMonitor
    dpi_of.argtypes=[wintypes.HANDLE,ctypes.c_int,ctypes.POINTER(wintypes.UINT),ctypes.POINTER(wintypes.UINT)]
    for monitor,_,_ in win32api.EnumDisplayMonitors(None,None):
        info=win32api.GetMonitorInfo(monitor)
        x,y=wintypes.UINT(),wintypes.UINT()
        dpi=dpi_of(int(monitor),0,ctypes.byref(x),ctypes.byref(y))
        items.append({"device":info["Device"],"primary":bool(info["Flags"] & 1),"bounds":list(info["Monitor"]),
                      "work_area":list(info["Work"]),"dpi":[x.value,y.value] if dpi==0 else None})
    virtual=[win32api.GetSystemMetrics(i) for i in (76,77,78,79)]
    return {"ok":True,"coordinate_space":"screen_pixels","virtual_origin":virtual[:2],"virtual_size":virtual[2:],"monitors":items}


def status():
    lock=win32event.CreateMutex(None,False,r"Local\GeminiOffice.CuaForeground")
    try:
        result=win32event.WaitForSingleObject(lock,0)
        if result in (0,128):
            win32event.ReleaseMutex(lock)
        elif result==258:
            # Brief re-check to avoid transient collision with another ControlStatus probe.
            time.sleep(0.002)
            result=win32event.WaitForSingleObject(lock,0)
            if result in (0,128):
                win32event.ReleaseMutex(lock)
        held=result==258
    finally:
        lock.Close()
    info=LastInput(ctypes.sizeof(LastInput),0)
    idle=((ticks_now()-info.tick) & 0xffffffff) if last_input(ctypes.byref(info)) else None
    stopped=(ROOT/"desktop-stop.txt").exists()
    access=access_mode(ROOT)
    min_idle = 0 if access in FOREGROUND_MODES else 600
    desktop_mode = access if access in FOREGROUND_MODES else "handoff" if foreground_allowed(ROOT) else "parallel"
    desktop_interactive = is_input_desktop_interactive()
    desktop_locked = not desktop_interactive
    state = "stopped" if stopped else "desktop_locked" if desktop_locked else "ai" if held else "ready"
    out = {"ok":True,"state":state,
            "mouse_takeover":True,"physical_input_preempts":True,"foreground_lease_active":held,
            "desktop_interactive":desktop_interactive,"desktop_locked":desktop_locked,
            "idle_ms":idle,"minimum_idle_ms":min_idle,
            "foreground_input":"automation" if held else "idle" if idle is not None and idle>=min_idle else "user",
            "access_mode":access,"desktop_mode":desktop_mode,
            "desktop_stopped":stopped,"stop_shortcut":"Ctrl+Alt+Shift+Backspace",
            "generation":hashlib.sha256(str(revision(ROOT)).encode()).hexdigest()[:16]}
    if desktop_locked:
        out.update(intervention="desktop_locked", needs_intervention=True)
    return out


def window_layout(args):
    ensure_dpi_awareness()
    mode_name=args["mode"]
    name=args.get("name")
    hwnd=args.get("hwnd")
    if hwnd is None:
        require(isinstance(name,str) and name.strip(),"请指定窗口名称或 hwnd")
        found=list_windows(name)["windows"]
        exact=[w for w in found if w["title"].casefold()==name.casefold()]
        matches=exact or found
        require(len(matches)==1,"窗口须唯一匹配，可用 windows.Window 的 list 查 hwnd")
        hwnd=matches[0]["hwnd"]
    original=identity(hwnd)
    check_surface(hwnd,original[1])
    user_initiated = args.get("user_initiated") is True
    granted=revision(ROOT)
    def check():
        require(identity(hwnd)==original and (user_initiated or (revision(ROOT)==granted and foreground_allowed(ROOT)))
                and not (ROOT/"desktop-stop.txt").exists(),"窗口或本机权限已经变化")
    check()
    if mode_name=="resize":
        require(foreground_allowed(ROOT), "窗口或本机权限已经变化")
        require(not is_hung_window(hwnd), "window_hung：目标窗口当前无响应，已跳过调整大小")
        # P2-22: Auto SW_RESTORE when the window is minimized or maximized before resizing.
        try:
            is_iconic = bool(win32gui.IsIconic(hwnd))
        except Exception:
            is_iconic = False
        try:
            placement = win32gui.GetWindowPlacement(hwnd)
            is_maximized = isinstance(placement, tuple) and len(placement) > 1 and placement[1] == win32con.SW_SHOWMAXIMIZED
        except Exception:
            is_maximized = False
        # B-17 / P2-22: Restore minimized/maximized window without activating or stealing foreground focus.
        if is_iconic or is_maximized:
            show_window_async(hwnd, win32con.SW_SHOWNOACTIVATE)
            restore_deadline = time.monotonic() + 0.25
            while time.monotonic() < restore_deadline:
                time.sleep(0.02)
                try:
                    still_iconic = bool(win32gui.IsIconic(hwnd))
                except Exception:
                    still_iconic = False
                try:
                    pl = win32gui.GetWindowPlacement(hwnd)
                    still_max = isinstance(pl, tuple) and len(pl) > 1 and pl[1] == win32con.SW_SHOWMAXIMIZED
                except Exception:
                    still_max = False
                if not still_iconic and not still_max:
                    break
        before=win32gui.GetWindowRect(hwnd)
        pos=args.get("window_loc") or list(before[:2])
        size=args.get("window_size") or [before[2]-before[0],before[3]-before[1]]
        require(all(isinstance(a,list) and len(a)==2 and all(type(i) is int for i in a) for a in (pos,size))
                and all(1<=v<=32767 for v in size),"window_loc 和 window_size 使用两个像素整数")
        require(any(max(pos[0],m["bounds"][0])<min(pos[0]+size[0],m["bounds"][2]) and
                    max(pos[1],m["bounds"][1])<min(pos[1]+size[1],m["bounds"][3]) for m in monitors()["monitors"]),
                "目标位置须与已连接显示器相交")
        win32gui.SetWindowPos(hwnd,0,*pos,*size,win32con.SWP_NOACTIVATE|win32con.SWP_NOZORDER|SWP_ASYNCWINDOWPOS)
        wanted=[*pos,pos[0]+size[0],pos[1]+size[1]]
        after=list(win32gui.GetWindowRect(hwnd))
        deadline=time.monotonic()+0.16
        while after!=wanted and time.monotonic()<deadline:
            time.sleep(0.02)
            after=list(win32gui.GetWindowRect(hwnd))
        return {"hwnd":hwnd,"rect":after,"verified":after==wanted}
    require(mode_name=="switch","未知窗口操作")
    if user_initiated:
        # User explicitly clicked "打开原窗口" in the review dialog: activate directly even in background/readonly mode.
        if win32gui.IsIconic(hwnd):
            show_window_async(hwnd, win32con.SW_RESTORE)
            time.sleep(0.05)
        set_foreground(hwnd)
        if not belongs(hwnd, win32gui.GetForegroundWindow()) and not is_hung_window(hwnd):
            try:
                win32gui.BringWindowToTop(hwnd)
                set_foreground(hwnd)
            except win32gui.error:
                pass
        return {"ok": True, "hwnd": hwnd, "phase": "opened", "verified": belongs(hwnd, win32gui.GetForegroundWindow())}
    with InputWatch(ROOT) as watch:
        lease=FocusLease(hwnd,ROOT,watch,check,observed=(win32gui.GetForegroundWindow(),input_tick()))
        try:
            lease.acquire()
            verified=belongs(hwnd, win32gui.GetForegroundWindow())
            if verified and not watch.activity.is_set():
                from window_engine import focus_lease_file, receipt_file, save_focus
                lease_id = args.get("_lease_id") if isinstance(args.get("_lease_id"), str) else None
                chat_session_id = args.get("_chat_session_id") if isinstance(args.get("_chat_session_id"), str) else None
                target_file = focus_lease_file(
                    receipt_file(hwnd, "switch").parent,
                    lease_id=lease_id,
                    chat_session_id=chat_session_id,
                )
                save_focus(
                    target_file, lease, hwnd, granted, time.time() + 90,
                    lease_id=lease_id, chat_session_id=chat_session_id,
                )
            return {"hwnd":hwnd,"verified":verified}
        finally:
            lease.close(False)


def run(args):
    if args["operation"]=="displays": return monitors()
    if args["operation"]=="status": return status()
    if args["operation"]=="layout": return window_layout(args)
    raise ValueError("未知电脑状态请求")
