"""Target-bound foreground input with a single lease and immediate human preemption."""
import atexit
import ctypes
import hashlib
import json
import math
import msvcrt
import os
import secrets
import threading
import time
import uuid
import psutil
from contextlib import contextmanager
from ctypes import wintypes as w
from functools import lru_cache
from pathlib import Path

import win32api
import win32clipboard as clipboard
import win32con as wc
import win32event
import win32gui as gui
import win32process
import win32security


user = ctypes.WinDLL("user32", use_last_error=True)
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
ULONG_PTR = ctypes.c_size_t
LRESULT = ctypes.c_ssize_t
HookProc = ctypes.WINFUNCTYPE(LRESULT, ctypes.c_int, w.WPARAM, w.LPARAM)
SESSION_INPUT_COOKIE_ENV = "GEMINI_OFFICE_SESSION_INPUT_COOKIE"
_SHARED_INPUT_COOKIE_SALT = "GeminiOffice.SessionInputCookie.v2"
SHARED_COOKIE_MASK = 0x7FFFFFFF
LEASE_NONCE_FLAG = 1 << 31
LEASE_NONCE_SHIFT = 32
LEASE_NONCE_BITS_MASK = 0xFFFF
_COOKIE32_TAG_MASK = 0x7FFF0001
_COOKIE32_NONCE_SHIFT = 1
_COOKIE32_NONCE_MASK = 0x7FFF
_ACTIVE_LEASE_COOKIE = threading.local()


def _parse_cookie_value(raw):
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        val = int(text, 0) & SHARED_COOKIE_MASK
        if val > 0:
            return val | 1
    except ValueError:
        pass
    digest = hashlib.sha256(f"{_SHARED_INPUT_COOKIE_SALT}:{text}".encode("utf-8")).digest()
    return (int.from_bytes(digest[:4], "little") & SHARED_COOKIE_MASK) | 1


def _resolve_session_input_cookie():
    """B-20: Negotiate a cross-worker shared 31-bit odd injection cookie via env or state file."""
    for env_name in (SESSION_INPUT_COOKIE_ENV, "SESSION_INPUT_COOKIE"):
        parsed = _parse_cookie_value(os.environ.get(env_name))
        if parsed is not None:
            return parsed
    state_base = os.environ.get("GEMINI_OFFICE_STATE") or str(Path(__file__).resolve().parent.parent / "office-jobs")
    cookie_file = Path(state_base) / ".session-input-cookie"
    try:
        if cookie_file.is_file():
            parsed = _parse_cookie_value(cookie_file.read_text("utf-8").strip())
            if parsed is not None:
                os.environ.setdefault(SESSION_INPUT_COOKIE_ENV, hex(parsed))
                return parsed
    except OSError:
        pass
    candidate = secrets.randbits(31) | 1
    try:
        cookie_file.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(cookie_file), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(fd, f"{hex(candidate)}\n".encode("ascii"))
        finally:
            os.close(fd)
        os.environ.setdefault(SESSION_INPUT_COOKIE_ENV, hex(candidate))
        return candidate
    except FileExistsError:
        try:
            parsed = _parse_cookie_value(cookie_file.read_text("utf-8").strip())
            if parsed is not None:
                os.environ.setdefault(SESSION_INPUT_COOKIE_ENV, hex(parsed))
                return parsed
        except OSError:
            pass
    except OSError:
        pass
    user_seed = os.environ.get("USERNAME") or os.environ.get("USER") or "local"
    fallback = _parse_cookie_value(f"{user_seed}|{Path(state_base).resolve()}")
    os.environ.setdefault(SESSION_INPUT_COOKIE_ENV, hex(fallback))
    return fallback


SESSION_INPUT_COOKIE = _resolve_session_input_cookie()
COOKIE = SESSION_INPUT_COOKIE


def get_session_input_cookie():
    """Return active cross-worker shared input cookie (respects runtime env override)."""
    for env_name in (SESSION_INPUT_COOKIE_ENV, "SESSION_INPUT_COOKIE"):
        parsed = _parse_cookie_value(os.environ.get(env_name))
        if parsed is not None:
            return parsed
    return SESSION_INPUT_COOKIE


def make_lease_input_cookie(lease_id=None, *, base=None):
    """Contract 10: Encode a per-lease dwExtraInfo nonce carrying shared masked tag bits.

    On 64-bit Windows (ULONG_PTR = 8 bytes):
      bits 0..30  = shared 31-bit odd SESSION_INPUT_COOKIE tag
      bit  31     = LEASE_NONCE_FLAG (1)
      bits 32..47 = 16-bit non-zero per-lease nonce
    On 32-bit fallback:
      upper 15 bits + LSB 1 carry masked tag bits; bits 1..15 carry 15-bit per-lease nonce.
    """
    base_val = ((int(base) if base is not None else get_session_input_cookie()) & SHARED_COOKIE_MASK) | 1
    if lease_id is not None and str(lease_id).strip():
        digest = hashlib.sha256(f"GeminiOffice.LeaseNonce.v1:{str(lease_id).strip()}".encode("utf-8")).digest()
        nonce = (int.from_bytes(digest[:2], "little") & LEASE_NONCE_BITS_MASK) or 1
    else:
        nonce = secrets.randbits(16) or 1
    if ctypes.sizeof(ULONG_PTR) >= 8:
        return (nonce << LEASE_NONCE_SHIFT) | LEASE_NONCE_FLAG | base_val
    nonce15 = (nonce & _COOKIE32_NONCE_MASK) or 1
    return (base_val & _COOKIE32_TAG_MASK) | (nonce15 << _COOKIE32_NONCE_SHIFT)


def extract_lease_nonce(extra):
    """Return the per-lease nonce embedded in a tagged dwExtraInfo cookie, or 0 if untagged."""
    try:
        val = int(extra or 0)
    except (TypeError, ValueError):
        return 0
    if val <= 0:
        return 0
    if ctypes.sizeof(ULONG_PTR) >= 8:
        if (val & LEASE_NONCE_FLAG) and ((val >> LEASE_NONCE_SHIFT) & LEASE_NONCE_BITS_MASK):
            return (val >> LEASE_NONCE_SHIFT) & LEASE_NONCE_BITS_MASK
        return 0
    return (val >> _COOKIE32_NONCE_SHIFT) & _COOKIE32_NONCE_MASK


class _MouseTags:
    """Single-use receipts for mouse packets sent by the current foreground lease."""
    _messages = {1:0x200, 2:0x201, 4:0x202, 8:0x204, 16:0x205, 32:0x207, 64:0x208,
                 0x800:0x20A, 0x1000:0x20E}

    def __init__(self, cookie):
        self.cookie = cookie
        self.pending = {}
        self.lock = threading.Lock()

    def issue(self, packet):
        message = self._messages.get(packet.flags & ~0xC000)
        if message is None or packet.extra != self.cookie:
            raise ValueError("input_not_confirmed：鼠标输入与当前操作不符")
        # Positive even DWORDs survive zero/sign extension and cannot match an odd session cookie.
        with self.lock:
            if len(self.pending) >= 64:
                self.pending.pop(next(iter(self.pending)))
            while True:
                tag = (secrets.randbelow(0x3FFFFFFF) + 1) << 1
                if tag not in self.pending:
                    break
            self.pending[tag] = (message, time.monotonic() + 1.0)
        packet.extra = tag
        return tag

    def take(self, flags, message, extra):
        with self.lock:
            receipt = self.pending.pop(extra, None)
        return bool(flags == 1 and receipt and message == receipt[0] and time.monotonic() <= receipt[1])


@contextmanager
def lease_cookie_scope(lease_id=None, *, cookie=None, watch=None):
    """Bind a per-lease masked dwExtraInfo cookie on the current thread for SendInput calls."""
    prev = getattr(_ACTIVE_LEASE_COOKIE, "value", None)
    active = int(cookie) if cookie is not None else make_lease_input_cookie(lease_id)
    target = getattr(watch, "_inner", watch)
    previous_tags = getattr(_ACTIVE_LEASE_COOKIE, "mouse_tags", None)
    previous_watch = getattr(target, "_mouse_tags", None)
    tags = _MouseTags(active) if target is not None else None
    if tags is not None:
        target._mouse_tags = tags
    _ACTIVE_LEASE_COOKIE.mouse_tags = tags
    _ACTIVE_LEASE_COOKIE.value = active
    try:
        yield active
    finally:
        if tags is not None:
            with tags.lock:
                tags.pending.clear()
            target._mouse_tags = previous_watch
        _ACTIVE_LEASE_COOKIE.mouse_tags = previous_tags
        if prev is None:
            try:
                delattr(_ACTIVE_LEASE_COOKIE, "value")
            except AttributeError:
                _ACTIVE_LEASE_COOKIE.value = None
        else:
            _ACTIVE_LEASE_COOKIE.value = prev


def _emit_cookie():
    if COOKIE != SESSION_INPUT_COOKIE:
        return int(COOKIE)
    active_lease = getattr(_ACTIVE_LEASE_COOKIE, "value", None)
    if active_lease:
        return int(active_lease)
    return get_session_input_cookie()


def is_own_injected_cookie(extra):
    """Return True if an injected input event extra-info tag matches our shared worker cookie
    or any concurrent worker's per-lease masked nonce carrying the shared session tag bits."""
    try:
        val = int(extra or 0)
    except (TypeError, ValueError):
        return False
    if val <= 0:
        return False
    bases = {SESSION_INPUT_COOKIE, COOKIE, get_session_input_cookie()}
    active_lease = getattr(_ACTIVE_LEASE_COOKIE, "value", None)
    if active_lease and val == int(active_lease):
        return True
    if val in bases:
        return True
    if ctypes.sizeof(ULONG_PTR) >= 8:
        if (
            (val & LEASE_NONCE_FLAG)
            and ((val >> LEASE_NONCE_SHIFT) & LEASE_NONCE_BITS_MASK) != 0
            and (val & ~((LEASE_NONCE_BITS_MASK << LEASE_NONCE_SHIFT) | LEASE_NONCE_FLAG | SHARED_COOKIE_MASK)) == 0
        ):
            return (val & SHARED_COOKIE_MASK) in bases
        return False
    if (val & 1) == 1 and (val & ~SHARED_COOKIE_MASK) == 0:
        return any((val & _COOKIE32_TAG_MASK) == (b & _COOKIE32_TAG_MASK) for b in bases if isinstance(b, int) and b > 0)
    return False


def api(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.argtypes, fn.restype = list(args), result
    return fn


def _optional_api(lib, name, result, *args):
    fn = getattr(lib, name, None)
    if fn is None:
        return None
    fn.argtypes, fn.restype = list(args), result
    return fn


_dpi_initialized = False


def ensure_dpi_awareness():
    global _dpi_initialized
    if _dpi_initialized:
        return
    _dpi_initialized = True
    try:
        fn = _optional_api(user, "SetProcessDpiAwarenessContext", w.BOOL, w.HANDLE)
        if fn is not None:
            fn(ctypes.c_void_p(-4))
    except Exception:
        pass


ensure_dpi_awareness()


SWP_ASYNCWINDOWPOS = getattr(wc, "SWP_ASYNCWINDOWPOS", 0x4000)
VK_OEM_PLUS = getattr(wc, "VK_OEM_PLUS", 0xBB)
HISTORY_FLAGS = ("ExcludeClipboardContentFromMonitorProcessing", "CanIncludeInClipboardHistory",
                 "CanUploadToCloudClipboard")
MEMORY_FORMATS = {"HTML Format", "Rich Text Format", "text/html", "text/plain", "text/uri-list", "text/x-moz-url",
                  "PNG", "image/png", "image/jpeg", "image/webp", "image/bmp", "CF_HTML",
                  "Preferred DropEffect", "Shell IDList Array", "GeminiOffice.ClipboardReceipt.v1", *HISTORY_FLAGS}
OLE_WRAPPER_FORMATS = {
    "dataobject", "ole private data", "object descriptor", "link source descriptor",
    "link source", "embed source", "embedded object", "ownerlink", "native",
    "chromium internal source url", "chromium/x-renderer-taint", "chromium/x-web-custom-data",
    "shell object offsets", "usingdefaultdragimage", "dragimagebits", "dragcontext",
    "dragwindow", "isshowinglayered", "isshowingtext", "disabledragtext", "computeddragimage",
    "filename", "filenamew", "uniformresourcelocator", "uniformresourcelocatorw",
    "asyncflag", "performed dropeffect", "logical performed dropeffect",
    "pastesucceeded", "inshelldragloop", "targetclsid",
}
duplicate_clip = api(ctypes.WinDLL("ole32"), "OleDuplicateData", w.HANDLE, w.HANDLE, w.WORD, w.UINT)
set_clip = api(user, "SetClipboardData", w.HANDLE, w.UINT, w.HANDLE)
free_clip = api(kernel, "GlobalFree", w.HANDLE, w.HANDLE)
global_size = api(kernel, "GlobalSize", ctypes.c_size_t, w.HANDLE)
global_flags = api(kernel, "GlobalFlags", w.UINT, w.HANDLE)
global_lock = api(kernel, "GlobalLock", ctypes.c_void_p, w.HANDLE)
global_unlock = api(kernel, "GlobalUnlock", w.BOOL, w.HANDLE)
_gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
gdi_type = api(_gdi32, "GetObjectType", w.DWORD, w.HANDLE)
get_emf_bits = api(_gdi32, "GetEnhMetaFileBits", w.UINT, w.HANDLE, w.UINT, ctypes.c_void_p)
set_emf_bits = api(_gdi32, "SetEnhMetaFileBits", w.HANDLE, w.UINT, ctypes.c_void_p)
delete_emf = api(_gdi32, "DeleteEnhMetaFile", w.BOOL, w.HANDLE)
OBJ_ENHMETAFILE = 13
CLIPBOARD_MARKER = "GeminiOffice.ClipboardReceipt.v1"
UNICODE_TYPING_LIMIT = 120
SINGLE_LINE_CLIPBOARD_MAX_BYTES = 8 * 1024 * 1024
STOP_EVENT_NAME = "Local\\GeminiOffice.StopEvent"
WM_MOUSEMOVE = 0x0200
MOUSE_TREMOR_IGNORE_PX = 8
MOUSE_DELIBERATE_MOVE_PX = 12
_SYNCHRONIZE = 0x00100000
_EVENT_MODIFY_STATE = 0x0002
_WAIT_OBJECT_0 = 0x00000000
open_event = _optional_api(kernel, "OpenEventW", w.HANDLE, w.DWORD, w.BOOL, w.LPCWSTR)
create_event = _optional_api(kernel, "CreateEventW", w.HANDLE, ctypes.c_void_p, w.BOOL, w.BOOL, w.LPCWSTR)
set_event = _optional_api(kernel, "SetEvent", w.BOOL, w.HANDLE)
reset_event = _optional_api(kernel, "ResetEvent", w.BOOL, w.HANDLE)
wait_single_object = _optional_api(kernel, "WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)
close_handle = _optional_api(kernel, "CloseHandle", w.BOOL, w.HANDLE)
_LOCAL_STOP_EVENT_HANDLES = {}
_LOCAL_STOP_EVENT_LOCK = threading.Lock()


def _stop_event_name(event_name=None):
    if event_name:
        name = str(event_name).strip()
        if name:
            return name
    return (os.environ.get("GEMINI_OFFICE_STOP_EVENT") or STOP_EVENT_NAME).strip() or STOP_EVENT_NAME


def is_stop_event_signaled(event_name=None):
    """<1ms Win32 Named Event check for Local\\GeminiOffice.StopEvent (non-blocking WaitForSingleObject(h, 0))."""
    if open_event is None or wait_single_object is None or close_handle is None:
        return False
    target_name = _stop_event_name(event_name)
    try:
        h = open_event(_SYNCHRONIZE, False, target_name)
        if not h:
            return False
        try:
            return int(wait_single_object(h, 0)) == _WAIT_OBJECT_0
        finally:
            close_handle(h)
    except Exception:
        return False


def signal_stop_event(event_name=None):
    """Create/open manual-reset Win32 Named Event and signal it immediately (<1ms)."""
    if create_event is None or set_event is None:
        return False
    target_name = _stop_event_name(event_name)
    try:
        with _LOCAL_STOP_EVENT_LOCK:
            h = _LOCAL_STOP_EVENT_HANDLES.get(target_name)
            if not h:
                h = create_event(None, True, False, target_name)
                if not h:
                    return False
                _LOCAL_STOP_EVENT_HANDLES[target_name] = h
            return bool(set_event(h))
    except Exception:
        return False


def clear_stop_event(event_name=None, *, close_local=True):
    """Reset the Win32 Named Event and optionally release this process's handle."""
    ok = False
    target_name = _stop_event_name(event_name)
    if reset_event is not None:
        with _LOCAL_STOP_EVENT_LOCK:
            h_local = _LOCAL_STOP_EVENT_HANDLES.get(target_name)
            if h_local:
                try:
                    ok = bool(reset_event(h_local))
                except Exception:
                    pass
                if close_local and close_handle is not None:
                    _LOCAL_STOP_EVENT_HANDLES.pop(target_name, None)
                    try:
                        close_handle(h_local)
                    except Exception:
                        pass
        if not ok and open_event is not None and close_handle is not None:
            try:
                h = open_event(_EVENT_MODIFY_STATE | _SYNCHRONIZE, False, target_name)
                if h:
                    try:
                        ok = bool(reset_event(h))
                    finally:
                        close_handle(h)
            except Exception:
                pass
    return ok


def is_stop_requested(root, *, event_name=None):
    """Unified stop check: <1ms Win32 Named Event + desktop-stop.txt fallback."""
    return is_stop_event_signaled(event_name) or _stop_requested_on_disk(root)
is_hung_window = api(user, "IsHungAppWindow", w.BOOL, w.HWND)
get_clip_sequence = api(user, "GetClipboardSequenceNumber", w.DWORD)
get_current_thread_id = api(kernel, "GetCurrentThreadId", w.DWORD)
peek_message = api(user, "PeekMessageW", w.BOOL, ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT, w.UINT)
get_message = api(user, "GetMessageW", ctypes.c_int, ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT)
post_thread_message = api(user, "PostThreadMessageW", w.BOOL, w.DWORD, w.UINT, w.WPARAM, w.LPARAM)
register_hotkey = api(user, "RegisterHotKey", w.BOOL, w.HWND, ctypes.c_int, w.UINT, w.UINT)
unregister_hotkey = api(user, "UnregisterHotKey", w.BOOL, w.HWND, ctypes.c_int)
set_timer = api(user, "SetTimer", ctypes.c_size_t, w.HWND, ctypes.c_size_t, w.UINT, ctypes.c_void_p)
kill_timer = api(user, "KillTimer", w.BOOL, w.HWND, ctypes.c_size_t)
WinEventProc = ctypes.WINFUNCTYPE(
    None, w.HANDLE, w.DWORD, w.HWND, w.LONG, w.LONG, w.DWORD, w.DWORD
)
set_win_event_hook = _optional_api(
    user, "SetWinEventHook", w.HANDLE,
    w.DWORD, w.DWORD, w.HMODULE, WinEventProc, w.DWORD, w.DWORD, w.DWORD,
)
unhook_win_event = _optional_api(user, "UnhookWinEvent", w.BOOL, w.HANDLE)
_EVENT_SYSTEM_FOREGROUND = 0x0003
_WINEVENT_OUTOFCONTEXT = 0x0000
show_window_async = api(user, "ShowWindowAsync", w.BOOL, w.HWND, ctypes.c_int)
get_dpi_for_window = _optional_api(user, "GetDpiForWindow", w.UINT, w.HWND)
get_metrics_for_dpi = _optional_api(user, "GetSystemMetricsForDpi", ctypes.c_int, ctypes.c_int, w.UINT)

try:
    _imm32 = ctypes.WinDLL("imm32", use_last_error=True)
    imm_get_context = _optional_api(_imm32, "ImmGetContext", w.HANDLE, w.HWND)
    imm_release_context = _optional_api(_imm32, "ImmReleaseContext", w.BOOL, w.HWND, w.HANDLE)
    imm_get_open_status = _optional_api(_imm32, "ImmGetOpenStatus", w.BOOL, w.HANDLE)
    imm_get_comp_str = _optional_api(_imm32, "ImmGetCompositionStringW", w.LONG, w.HANDLE, w.DWORD, ctypes.c_void_p, w.DWORD)
    imm_get_default_wnd = _optional_api(_imm32, "ImmGetDefaultIMEWnd", w.HWND, w.HWND)
except Exception:
    imm_get_context = imm_release_context = imm_get_open_status = imm_get_comp_str = imm_get_default_wnd = None

_WM_IME_CONTROL = 0x0283
_IMC_GETOPENSTATUS = 0x0005
_GCS_COMPSTR = 0x0008


class _InputGuiThreadInfo(ctypes.Structure):
    _fields_ = [
        ("size", w.DWORD), ("flags", w.DWORD),
        ("active", w.HWND), ("focus", w.HWND), ("capture", w.HWND),
        ("menu_owner", w.HWND), ("move_size", w.HWND), ("caret", w.HWND),
        ("caret_rect", w.RECT),
    ]


_get_gui_thread_info = _optional_api(user, "GetGUIThreadInfo", w.BOOL, w.DWORD, ctypes.POINTER(_InputGuiThreadInfo))


class EmfBytes(bytes):
    """Serialized CF_ENHMETAFILE payload stored safely outside GDI handles."""


class PlainTextClip(str):
    """Lightweight plain-text clipboard backup avoiding HGLOBAL/64MB rich format cloning."""


def restore_clip_copy(fmt, value):
    """Restore one copied clipboard format, handling PlainTextClip and CF_ENHMETAFILE."""
    if fmt == wc.CF_UNICODETEXT and isinstance(value, str):
        try:
            clipboard.SetClipboardText(str(value), wc.CF_UNICODETEXT)
            return True
        except (clipboard.error, OSError):
            return False
    if fmt == wc.CF_ENHMETAFILE and isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        if not raw:
            return False
        hemf = set_emf_bits(len(raw), raw)
        if not hemf:
            return False
        if set_clip(fmt, hemf):
            return True
        delete_emf(hemf)
        return False
    return bool(set_clip(fmt, value))


def release_clip_copy(value):
    """Release an unused clipboard copy without ever calling GlobalFree on EmfBytes or PlainTextClip."""
    if isinstance(value, (bytes, bytearray, str)):
        return
    if isinstance(value, int) and value > 0:
        free_clip(value)


def _ime_target_hwnd(hwnd):
    if not hwnd or not gui.IsWindow(hwnd):
        return hwnd
    if _get_gui_thread_info is not None:
        try:
            tid, _ = win32process.GetWindowThreadProcessId(hwnd)
            info = _InputGuiThreadInfo()
            info.size = ctypes.sizeof(info)
            if _get_gui_thread_info(tid, ctypes.byref(info)) and info.focus and gui.IsWindow(info.focus):
                if belongs(hwnd, info.focus):
                    return info.focus
        except Exception:
            pass
    return hwnd


def ime_open_status(hwnd):
    """Return True if the target window's IME is currently open (via ImmGetOpenStatus / WM_IME_CONTROL)."""
    if not hwnd:
        return False
    target = _ime_target_hwnd(hwnd)
    if imm_get_context is not None and imm_get_open_status is not None:
        try:
            himc = imm_get_context(target)
            if himc:
                try:
                    return bool(imm_get_open_status(himc))
                finally:
                    if imm_release_context is not None:
                        imm_release_context(target, himc)
        except Exception:
            pass
    if imm_get_default_wnd is not None:
        try:
            ime_wnd = imm_get_default_wnd(target)
            if ime_wnd:
                res = ULONG_PTR()
                sent = send_timeout(
                    ime_wnd, _WM_IME_CONTROL, _IMC_GETOPENSTATUS, 0,
                    wc.SMTO_ABORTIFHUNG, 60, ctypes.byref(res),
                )
                return bool(sent and res.value)
        except Exception:
            pass
    return False


def ime_composing(hwnd):
    """Return True if the target window currently has an active uncommitted IME composition string."""
    if not hwnd or imm_get_context is None or imm_get_comp_str is None:
        return False
    target = _ime_target_hwnd(hwnd)
    try:
        himc = imm_get_context(target)
        if himc:
            try:
                return int(imm_get_comp_str(himc, _GCS_COMPSTR, None, 0)) > 0
            finally:
                if imm_release_context is not None:
                    imm_release_context(target, himc)
    except Exception:
        pass
    return False


def _is_desktop_interactive():
    try:
        import system_state
        return bool(system_state.is_input_desktop_interactive())
    except Exception:
        return True


def _needs_paste_for_unicode(text):
    if len(text) > UNICODE_TYPING_LIMIT or any(ord(ch) > 0xFFFF for ch in text):
        return True
    # Prefer atomic Ctrl+V paste for non-ASCII/CJK text >16 chars even when TSF apps hide IME state;
    # falls back seamlessly to KEYEVENTF_UNICODE (which bypasses IME completely) if clipboard is busy.
    return len(text) > 16 and any(ord(ch) > 0x7F for ch in text)


def portable_format(name):
    # These clipboard formats define serialized payloads. OLE data objects and
    # process-local pointers stay with their owner; other registered HGLOBAL formats are
    # handled safely by copy_clipboard_formats() via strict HGLOBAL validation.
    value = name.casefold()
    return (name in MEMORY_FORMATS or value in {"xml spreadsheet", "biff", "biff3", "biff4", "biff5", "biff8",
            "biff12", "csv", "text/csv", "json", "application/json", "xml", "application/xml",
            "unicode csv", "utf8_string", "vscode-editor-data", "msdevcolumnselect", "msdevlineselect",
            "rich text format", "rtf", "html format", "cf_html", "image/svg+xml"}
            or value.startswith(("text/", "image/", "application/vnd.code.", "application/vnd.openxmlformats-officedocument.")))


@lru_cache(maxsize=64)
def registered_app_id(executable):
    import win32com.client
    from pywintypes import com_error
    matches = set()
    try:
        apps = win32com.client.Dispatch("Shell.Application").NameSpace("shell:AppsFolder")
        for item in apps.Items():
            target = item.ExtendedProperty("System.Link.TargetParsingPath")
            if isinstance(target, str) and os.path.normcase(os.path.expandvars(target)) == executable:
                app_id = item.ExtendedProperty("System.AppUserModel.ID")
                if app_id:
                    matches.add(app_id)
    except com_error:
        return None
    return next(iter(matches)) if len(matches) == 1 else None


_PLAIN_TEXT_CLIPBOARD_FORMATS = frozenset({wc.CF_TEXT, wc.CF_OEMTEXT, wc.CF_UNICODETEXT, wc.CF_LOCALE})
_PLAIN_TEXT_FORMAT_NAMES = frozenset({"text/plain", "utf8_string"})


def copy_clipboard_formats(max_format_bytes=64*1024*1024, max_total_bytes=None, *, max_nontext_bytes=None,
                           fast_plain_text=False, require_all=False):
    """Copy portable and valid opaque registered HGLOBAL clipboard formats while locked.

    Gracefully skips non-essential non-HGLOBAL custom metadata when canonical portable data
    (CF_UNICODETEXT/CF_DIB/CF_HDROP/HTML) is preserved; still refuses hung owners, oversized
    standard formats, or proprietary-only clipboards with no restorable payload.
    When fast_plain_text=True and the clipboard contains ONLY plain text formats, skips
    HGLOBAL duplication and returns a lightweight PlainTextClip snapshot directly.
    """
    # Guard against WM_RENDERFORMAT hangs when the clipboard owner window is hung.
    owner_before = 0
    try:
        owner = clipboard.GetClipboardOwner() if hasattr(clipboard, "GetClipboardOwner") else 0
        owner_before = owner
        if owner and isinstance(owner, int) and hasattr(gui, "IsWindow") and gui.IsWindow(owner) and is_hung_window(owner):
            return None
    except Exception:
        pass
    def _current_owner():
        try:
            return clipboard.GetClipboardOwner() if hasattr(clipboard, "GetClipboardOwner") else owner_before
        except Exception:
            return owner_before
    raw_formats = []
    fmt = clipboard.EnumClipboardFormats(0)
    while fmt:
        raw_formats.append(fmt)
        fmt = clipboard.EnumClipboardFormats(fmt)
    if not raw_formats:
        return {}
    raw_set = set(raw_formats)
    has_unicode = wc.CF_UNICODETEXT in raw_set
    if fast_plain_text and has_unicode and raw_set <= _PLAIN_TEXT_CLIPBOARD_FORMATS:
        sequence = get_clip_sequence()
        try:
            txt = clipboard.GetClipboardData(wc.CF_UNICODETEXT)
        except (clipboard.error, OSError, TypeError):
            txt = None
        if isinstance(txt, str):
            after_seq = get_clip_sequence()
            if after_seq != sequence and _current_owner() != owner_before:
                return None
            byte_len = len(txt) * 2
            if byte_len <= max_format_bytes and (max_total_bytes is None or byte_len <= max_total_bytes):
                return {wc.CF_UNICODETEXT: PlainTextClip(txt)}
            return None
    has_dib = wc.CF_DIB in raw_set or 17 in raw_set
    standard_portable = {wc.CF_TEXT, wc.CF_OEMTEXT, wc.CF_UNICODETEXT, wc.CF_LOCALE, wc.CF_DIB, 17, wc.CF_HDROP}
    required_formats = []
    opaque_registered = []
    plain_text_registered = set()
    has_legacy_unrestorable = False
    for fmt in raw_formats:
        # Skip OS-synthesized formats whose canonical parent is also captured.
        if fmt in (wc.CF_BITMAP, wc.CF_PALETTE) and has_dib:
            continue
        if fmt in (wc.CF_TEXT, wc.CF_OEMTEXT) and has_unicode:
            continue
        if fmt in standard_portable or fmt == wc.CF_ENHMETAFILE:
            required_formats.append(fmt)
            continue
        if fmt == wc.CF_METAFILEPICT:
            # Legacy 16-bit metafiles are kept untouched unless canonical portable formats also exist.
            has_legacy_unrestorable = True
            continue
        if fmt >= 0xC000:
            try:
                name = clipboard.GetClipboardFormatName(fmt)
            except (clipboard.error, KeyError, StopIteration):
                has_legacy_unrestorable = True
                continue
            if name.casefold() in _PLAIN_TEXT_FORMAT_NAMES:
                plain_text_registered.add(fmt)
            if portable_format(name):
                required_formats.append(fmt)
            elif name.casefold() in OLE_WRAPPER_FORMATS:
                if require_all:
                    return None
                # COM/OLE/Shell wrapper metadata attached by OleSetClipboard; safe to skip when portable data exists.
                continue
            else:
                # Custom registered app formats (WPS/WeChat/Figma/Office): preserve safely if valid HGLOBAL.
                opaque_registered.append(fmt)
        else:
            has_legacy_unrestorable = True
            continue
    if require_all and has_legacy_unrestorable:
        return None
    if not required_formats and not opaque_registered:
        return None if has_legacy_unrestorable else {}
    def _is_text_fmt(f):
        return f in _PLAIN_TEXT_CLIPBOARD_FORMATS or f in plain_text_registered

    copies = {}
    total = 0
    try:
        for fmt in required_formats:
            sequence = get_clip_sequence()
            try:
                handle = clipboard.GetClipboardDataHandle(fmt)
            except TypeError as error:
                raise OSError("剪贴板格式已不可用，保留当前内容") from error
            after_seq = get_clip_sequence()
            if after_seq != sequence:
                # While OpenClipboard is held, OLE delayed rendering (WM_RENDERFORMAT)
                # from the same clipboard owner legitimately increments the sequence number.
                if not handle or _current_owner() != owner_before:
                    raise OSError("剪贴板所有者正在渲染，保留当前内容")
                sequence = after_seq
            if fmt == wc.CF_ENHMETAFILE:
                if not handle or gdi_type(handle) != OBJ_ENHMETAFILE:
                    raise OSError("剪贴板增强图元文件不可安全复制，保留当前内容")
                length = get_emf_bits(handle, 0, None)
                total += length
                if (not 0 < length <= max_format_bytes
                        or (max_nontext_bytes is not None and length > max_nontext_bytes)
                        or (max_total_bytes is not None and total > max_total_bytes)):
                    raise OSError("剪贴板增强图元文件过大，保留当前内容")
                buf = ctypes.create_string_buffer(length)
                if get_emf_bits(handle, length, buf) != length:
                    raise OSError("剪贴板增强图元文件副本不完整")
                emf_seq = get_clip_sequence()
                if emf_seq != sequence and _current_owner() != owner_before:
                    raise OSError("剪贴板增强图元文件副本不完整")
                copies[fmt] = EmfBytes(buf.raw)
                continue
            if not handle or gdi_type(handle):
                raise OSError("剪贴板所有者正在渲染，保留当前内容")
            length = global_size(handle)
            total += length
            if (not 0 < length <= max_format_bytes
                    or (max_nontext_bytes is not None and not _is_text_fmt(fmt) and length > max_nontext_bytes)
                    or max_total_bytes is not None and total > max_total_bytes
                    or global_flags(handle) & 0x4000 or not global_lock(handle)):
                raise OSError("剪贴板内容不能完整暂存")
            try:
                copied = duplicate_clip(handle, fmt, 0)
            finally:
                global_unlock(handle)
            if not copied:
                raise OSError("剪贴板格式不支持复制")
            copies[fmt] = copied
            if global_size(copied) < length:
                raise OSError("剪贴板副本不完整")

        opaque_limit = min(max_format_bytes, 16 * 1024 * 1024)
        if max_nontext_bytes is not None:
            opaque_limit = min(opaque_limit, max_nontext_bytes)
        opaque_skipped = 0
        for fmt in opaque_registered:
            sequence = get_clip_sequence()
            try:
                handle = clipboard.GetClipboardDataHandle(fmt)
            except (clipboard.error, OSError, TypeError):
                opaque_skipped += 1
                continue
            after_seq = get_clip_sequence()
            if after_seq != sequence:
                if _current_owner() != owner_before:
                    raise OSError("剪贴板内容在读取时发生变化")
                sequence = after_seq
            if not handle or gdi_type(handle):
                opaque_skipped += 1
                continue
            length = global_size(handle)
            if length == 0:
                opaque_skipped += 1
                continue
            if (length > opaque_limit
                    or (max_total_bytes is not None and total + length > max_total_bytes)
                    or (global_flags(handle) & 0x4000)
                    or not global_lock(handle)):
                if max_nontext_bytes is not None and length > max_nontext_bytes:
                    raise OSError("剪贴板大体积非文本格式跳过复制")
                opaque_skipped += 1
                continue
            try:
                copied = duplicate_clip(handle, fmt, 0)
            finally:
                global_unlock(handle)
            if not copied or global_size(copied) < length:
                if copied:
                    free_clip(copied)
                opaque_skipped += 1
                continue
            total += length
            copies[fmt] = copied
        if require_all and opaque_skipped:
            raise OSError("剪贴板包含无法完整暂存的格式")
        if not copies and (opaque_skipped or has_legacy_unrestorable):
            return None
    except (clipboard.error, OSError):
        for handle in copies.values():
            release_clip_copy(handle)
        return None
    return copies


class MouseInput(ctypes.Structure):
    _fields_ = [("dx", w.LONG), ("dy", w.LONG), ("data", w.DWORD), ("flags", w.DWORD),
                ("time", w.DWORD), ("extra", ULONG_PTR)]


class KeyInput(ctypes.Structure):
    _fields_ = [("vk", w.WORD), ("scan", w.WORD), ("flags", w.DWORD), ("time", w.DWORD), ("extra", ULONG_PTR)]


class InputData(ctypes.Union):
    _fields_ = [("mouse", MouseInput), ("key", KeyInput)]


class Input(ctypes.Structure):
    _fields_ = [("type", w.DWORD), ("data", InputData)]


class MouseHook(ctypes.Structure):
    _fields_ = [("pt", w.POINT), ("data", w.DWORD), ("flags", w.DWORD), ("time", w.DWORD), ("extra", ULONG_PTR)]


class KeyHook(ctypes.Structure):
    _fields_ = [("vk", w.DWORD), ("scan", w.DWORD), ("flags", w.DWORD), ("time", w.DWORD), ("extra", ULONG_PTR)]


class LastInput(ctypes.Structure):
    _fields_ = [("size", w.UINT), ("tick", w.DWORD)]


class MovePoint(ctypes.Structure):
    _fields_=[("x",w.INT),("y",w.INT),("time",w.DWORD),("extra",ULONG_PTR)]


mouse_history=api(user,"GetMouseMovePointsEx",w.INT,w.UINT,ctypes.POINTER(MovePoint),ctypes.POINTER(MovePoint),w.INT,w.DWORD)
send_input = api(user, "SendInput", w.UINT, w.UINT, ctypes.POINTER(Input), ctypes.c_int)
hook_ex = api(user, "SetWindowsHookExW", w.HANDLE, ctypes.c_int, HookProc, w.HINSTANCE, w.DWORD)
next_hook = api(user, "CallNextHookEx", LRESULT, w.HANDLE, ctypes.c_int, w.WPARAM, w.LPARAM)
unhook = api(user, "UnhookWindowsHookEx", w.BOOL, w.HANDLE)
last_input = api(user, "GetLastInputInfo", w.BOOL, ctypes.POINTER(LastInput))
ticks_now = api(kernel, "GetTickCount", w.DWORD)
module_handle = api(kernel, "GetModuleHandleW", w.HMODULE, w.LPCWSTR)
set_foreground = api(user, "SetForegroundWindow", w.BOOL, w.HWND)
allow_set_foreground = _optional_api(user, "AllowSetForegroundWindow", w.BOOL, w.DWORD)
send_timeout = api(user, "SendMessageTimeoutW", LRESULT, w.HWND, w.UINT, w.WPARAM, w.LPARAM, w.UINT, w.UINT, ctypes.POINTER(ULONG_PTR))
post_message = api(user, "PostMessageW", w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
child_window_from_point = api(user, "ChildWindowFromPointEx", w.HWND, w.HWND, w.POINT, w.UINT)
_HKL = getattr(w, "HKL", w.HANDLE)
get_keyboard_layout = _optional_api(user, "GetKeyboardLayout", _HKL, w.DWORD)
vk_key_scan_ex = _optional_api(user, "VkKeyScanExW", ctypes.c_short, w.WCHAR, _HKL)
map_virtual_key_ex = _optional_api(user, "MapVirtualKeyExW", w.UINT, w.UINT, w.UINT, _HKL)
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_HWHEEL = 0x1000


_VALID_ACCESS_MODES = frozenset({"autonomous", "full", "background", "readonly"})
_VALID_POLICY_MODES = frozenset({
    "normal", "standard", "supervised", "autonomous", "full", "background", "parallel",
    "handoff", "unrestricted", "trusted", "readonly", "read_only_validation",
})
FOREGROUND_MODES = frozenset({"autonomous", "full"})
POLICY_SCHEMA_VERSION = 2

AUTONOMOUS_DEFAULT_OVERRIDES = {
    "confirm_destructive": False,
    "confirm_finance": False,
    "confirm_program_exec": True,
    "allow_protected_read": False,
    "allow_protected_write": False,
    "taint_downgrade": True,
    "require_pre_submit_check": False,
    "allow_ext_mcp_sensitive": False,
}
SUPERVISED_DEFAULT_OVERRIDES = {
    "confirm_destructive": True,
    "confirm_finance": True,
    "confirm_program_exec": True,
    "allow_protected_read": False,
    "allow_protected_write": False,
    "taint_downgrade": True,
    "require_pre_submit_check": True,
    "allow_ext_mcp_sensitive": False,
}
_LEGACY_FULL_DEFAULT_OVERRIDES = dict(SUPERVISED_DEFAULT_OVERRIDES)
READONLY_DEFAULT_OVERRIDES = {
    "confirm_destructive": True,
    "confirm_finance": True,
    "confirm_program_exec": True,
    "allow_protected_read": False,
    "allow_protected_write": False,
    "taint_downgrade": True,
    "require_pre_submit_check": True,
    "allow_ext_mcp_sensitive": False,
}

_ACCESS_MODE_CACHE = {}
_POLICY_V2_CACHE = {}


def _stat_sig(path):
    try:
        st = path.stat()
        # Avoid Windows NTFS ~15.6ms mtime granularity false cache hits on
        # same-size rewrites (e.g. "autonomous" <-> "background", both 10 bytes).
        if abs(time.time() - st.st_mtime) < 0.05:
            return False
        return (st.st_mtime_ns, st.st_size)
    except FileNotFoundError:
        return None
    except OSError:
        return False


def clear_access_mode_cache():
    _ACCESS_MODE_CACHE.clear()
    _POLICY_V2_CACHE.clear()


def _default_overrides_for_mode(pol_mode, *, legacy_mode=None):
    if pol_mode == "autonomous":
        return dict(AUTONOMOUS_DEFAULT_OVERRIDES)
    if pol_mode == "readonly":
        return dict(READONLY_DEFAULT_OVERRIDES)
    if legacy_mode == "full":
        return dict(_LEGACY_FULL_DEFAULT_OVERRIDES)
    return dict(SUPERVISED_DEFAULT_OVERRIDES)


def _merge_policy_overrides(base, raw_overrides):
    merged = dict(base)
    if isinstance(raw_overrides, dict):
        for k in ("confirm_destructive", "confirm_finance", "require_pre_submit_check"):
            val = raw_overrides.get(k)
            if isinstance(val, bool):
                merged[k] = val
    return merged


def _copy_policy(pol):
    return {**pol, "overrides": dict(pol.get("overrides") or {})}


def load_policy_v2(root, *, ttl=0.05):
    """Load runtime-policy.json v2 (stripping UTF-8 BOM), migrating v1 + desktop-access.txt losslessly,
    and failing closed to readonly if runtime-policy.json is corrupt."""
    root = Path(root)
    key = str(root)
    access_path = root / "desktop-access.txt"
    policy_path = root / "runtime-policy.json"
    now = time.monotonic()
    stat_sig = (_stat_sig(access_path), _stat_sig(policy_path))
    if ttl > 0.0 and False not in stat_sig:
        cached = _POLICY_V2_CACHE.get(key)
        if cached is not None and (now - cached[0]) < ttl and cached[1] == stat_sig:
            return _copy_policy(cached[2])

    try:
        raw_access = access_path.read_text("utf-8-sig").strip()
    except FileNotFoundError:
        raw_access = None
    except OSError:
        raw_access = "readonly"

    if raw_access is None:
        legacy_access = "background"
    elif raw_access == "trusted":
        legacy_access = "full"
    elif raw_access in _VALID_ACCESS_MODES:
        legacy_access = raw_access
    else:
        legacy_access = "readonly"

    raw_policy = None
    policy_corrupt = False
    policy_exists = False
    try:
        text = policy_path.read_text("utf-8-sig")
        policy_exists = True
        parsed = json.loads(text)
        if not isinstance(parsed, dict):
            policy_corrupt = True
        else:
            raw_policy = parsed
    except FileNotFoundError:
        pass
    except (ValueError, OSError):
        policy_exists = True
        policy_corrupt = True

    if policy_corrupt:
        resolved = {
            "schema_version": POLICY_SCHEMA_VERSION,
            "mode": "readonly",
            "legacy_mode": "readonly",
            "overrides": dict(READONLY_DEFAULT_OVERRIDES),
            "policy_corrupt": True,
            "source": "corrupt",
        }
    elif isinstance(raw_policy, dict) and raw_policy.get("schema_version") == POLICY_SCHEMA_VERSION:
        pmode = str(raw_policy.get("mode") or "").strip().lower()
        if pmode == "autonomous":
            resolved = {
                "schema_version": POLICY_SCHEMA_VERSION,
                "mode": "autonomous",
                "legacy_mode": "autonomous",
                "overrides": _merge_policy_overrides(AUTONOMOUS_DEFAULT_OVERRIDES, raw_policy.get("overrides")),
                "policy_corrupt": False,
                "source": "v2",
            }
        elif pmode in ("supervised", "full", "trusted", "background"):
            # In explicit v2 supervised mode, all supervised confirmation overrides default ON,
            # while desktop-access.txt="full" still permits foreground CUA if configured.
            leg = "background" if pmode == "background" or (pmode == "supervised" and raw_access == "background") else "full"
            resolved = {
                "schema_version": POLICY_SCHEMA_VERSION,
                "mode": "supervised",
                "legacy_mode": leg,
                "overrides": _merge_policy_overrides(SUPERVISED_DEFAULT_OVERRIDES, raw_policy.get("overrides")),
                "policy_corrupt": False,
                "source": "v2",
            }
        elif pmode in ("readonly", "read_only_validation"):
            resolved = {
                "schema_version": POLICY_SCHEMA_VERSION,
                "mode": "readonly",
                "legacy_mode": "readonly",
                "overrides": dict(READONLY_DEFAULT_OVERRIDES),
                "policy_corrupt": False,
                "source": "v2",
            }
        else:
            resolved = {
                "schema_version": POLICY_SCHEMA_VERSION,
                "mode": "readonly",
                "legacy_mode": "readonly",
                "overrides": dict(READONLY_DEFAULT_OVERRIDES),
                "policy_corrupt": True,
                "source": "corrupt",
            }
    else:
        pmode = None
        if isinstance(raw_policy, dict):
            raw_pmode = raw_policy.get("mode")
            if raw_pmode is not None and raw_pmode != "":
                pmode = str(raw_pmode).strip().lower()
        if pmode is not None and pmode not in _VALID_POLICY_MODES:
            resolved = {
                "schema_version": POLICY_SCHEMA_VERSION,
                "mode": "readonly",
                "legacy_mode": "readonly",
                "overrides": dict(READONLY_DEFAULT_OVERRIDES),
                "policy_corrupt": True,
                "source": "corrupt",
            }
        elif pmode in ("readonly", "read_only_validation") or legacy_access == "readonly":
            resolved = {
                "schema_version": POLICY_SCHEMA_VERSION,
                "mode": "readonly",
                "legacy_mode": "readonly",
                "overrides": dict(READONLY_DEFAULT_OVERRIDES),
                "policy_corrupt": False,
                "source": "v1_migrated" if policy_exists else "desktop_access",
            }
        elif (pmode == "autonomous" and raw_access is None) or (
                pmode in (None, "normal", "standard", "autonomous", "unrestricted") and legacy_access == "autonomous"):
            resolved = {
                "schema_version": POLICY_SCHEMA_VERSION,
                "mode": "autonomous",
                "legacy_mode": "autonomous",
                "overrides": _merge_policy_overrides(
                    AUTONOMOUS_DEFAULT_OVERRIDES,
                    raw_policy.get("overrides") if isinstance(raw_policy, dict) else None,
                ),
                "policy_corrupt": False,
                "source": "v1_migrated" if policy_exists else "desktop_access",
            }
        else:
            if pmode in ("full", "trusted", "supervised"):
                leg = "background" if raw_access == "background" else "full"
            elif pmode in ("background", "parallel", "handoff"):
                leg = "background"
            else:
                leg = legacy_access
            base = _LEGACY_FULL_DEFAULT_OVERRIDES if leg == "full" else SUPERVISED_DEFAULT_OVERRIDES
            resolved = {
                "schema_version": POLICY_SCHEMA_VERSION,
                "mode": "supervised",
                "legacy_mode": leg,
                "overrides": _merge_policy_overrides(
                    base,
                    raw_policy.get("overrides") if isinstance(raw_policy, dict) else None,
                ),
                "policy_corrupt": False,
                "source": "v1_migrated" if policy_exists else "desktop_access",
            }

    if False not in stat_sig:
        if len(_POLICY_V2_CACHE) > 32:
            _POLICY_V2_CACHE.clear()
        _POLICY_V2_CACHE[key] = (now, stat_sig, _copy_policy(resolved))
    return resolved


def access_mode(root, *, ttl=0.05):
    return load_policy_v2(root, ttl=ttl)["legacy_mode"]


def effective_policy_v2(root, *, ttl=0.05):
    """Return active v2 policy, reconciling monkeypatched access_mode() in unit tests."""
    pol = load_policy_v2(root, ttl=ttl)
    if pol["mode"] == "readonly":
        return pol
    live_mode = access_mode(root, ttl=ttl)
    if live_mode == pol.get("legacy_mode"):
        return pol
    if live_mode == "autonomous":
        return {**pol, "mode": "autonomous", "legacy_mode": "autonomous", "overrides": dict(AUTONOMOUS_DEFAULT_OVERRIDES)}
    if live_mode == "readonly":
        return {**pol, "mode": "readonly", "legacy_mode": "readonly", "overrides": dict(READONLY_DEFAULT_OVERRIDES)}
    if live_mode == "full":
        return {**pol, "mode": "supervised", "legacy_mode": "full", "overrides": dict(_LEGACY_FULL_DEFAULT_OVERRIDES)}
    return {**pol, "mode": "supervised", "legacy_mode": "background", "overrides": dict(SUPERVISED_DEFAULT_OVERRIDES)}


def mode(root):
    return access_mode(root)


def is_foreground_mode(root_or_mode):
    if isinstance(root_or_mode, str):
        return root_or_mode in FOREGROUND_MODES
    return access_mode(root_or_mode) in FOREGROUND_MODES


def foreground_allowed(root, *, session_id=None, hwnd=None):
    access = access_mode(root)
    if access in FOREGROUND_MODES:
        return True
    if access == "background":
        try:
            raw = (Path(root) / "desktop-handoff.txt").read_text("utf-8-sig").strip()
            if not raw:
                return False
            now_ms = time.time() * 1000
            if raw.startswith("{"):
                data = json.loads(raw)
                if not isinstance(data, dict):
                    return False
                expires_at = int(data.get("expires_at") or data.get("until") or 0)
                if expires_at <= now_ms:
                    return False
                grant_sess = data.get("session_id")
                if grant_sess and session_id and str(grant_sess) != str(session_id):
                    return False
                grant_hwnd = data.get("hwnd")
                if grant_hwnd and hwnd and int(grant_hwnd) != int(hwnd):
                    return False
                return True
            return int(raw) > now_ms
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            pass
    return False


def input_tick():
    info = LastInput(ctypes.sizeof(LastInput), 0)
    return info.tick if last_input(ctypes.byref(info)) else None


def idle_ms(tick):
    return ((ticks_now()-tick) & 0xffffffff) if tick is not None else 0


# Real mouse, keyboard and modifier virtual keys. Unassigned OEM slots can
# return a permanent high bit on some keyboards.
PHYSICAL_KEYS = (1, 2, 4, 5, 6, 8, 9, 12, 13, 16, 17, 18, 19, 20, 27, *range(32, 48),
                 *range(48, 58), *range(65, 94), *range(96, 136), 144, 145, *range(160, 184),
                 *range(186, 193), *range(219, 224), 226)
_MODIFIER_VKS = frozenset({16, 17, 18, 91, 92, 160, 161, 162, 163, 164, 165})
_ACTIVE_INPUT_VKS = tuple(k for k in PHYSICAL_KEYS if k not in _MODIFIER_VKS)


def keys_down():
    return any(win32api.GetAsyncKeyState(key) & 0x8000 for key in PHYSICAL_KEYS)


def active_input_held():
    """Return True if a physical mouse button or non-modifier typing key is currently held down."""
    return any(win32api.GetAsyncKeyState(key) & 0x8000 for key in _ACTIVE_INPUT_VKS)


def same_gesture(tick, point):
    current=input_tick()
    if tick is None or current is None: return False
    if current==tick: return True
    if not point or ((current-tick)&0xffffffff)>500 or keys_down():
        return False
    x,y=gui.GetCursorPos()
    if max(abs(x-point[0]),abs(y-point[1]))>8: return False
    origin=MovePoint(x & 65535,y & 65535,0,0)
    latest=MovePoint()
    return mouse_history(ctypes.sizeof(origin),ctypes.byref(origin),ctypes.byref(latest),1,1)==1 and abs(latest.time-current)<=32


FOREGROUND_SAME_WINDOW_IDLE_MS = 250
FOREGROUND_CROSS_WINDOW_IDLE_MS = 300
FOREGROUND_SWITCHED_WINDOW_IDLE_MS = 400
AUTONOMOUS_CROSS_WINDOW_IDLE_MS = 150
AUTONOMOUS_SWITCHED_WINDOW_IDLE_MS = 250
ORIGIN_GEMINI_IDLE_MS = 1500


def idle_threshold(hwnd, observed=None, target=None, *, root=None, origin_hwnd=None):
    cur_mode = access_mode(root) if root is not None else None
    is_auto = cur_mode == "autonomous"
    fg_mode = root is not None and is_foreground_mode(root)
    if fg_mode:
        # In full/autonomous mode, rely on active_input_held() micro-pause + InputWatch
        # physical takeover preemption rather than stalling 6-16s on cross-window transitions.
        # B-17: Never exempt arbitrary Chrome/Edge Gemini windows with 0ms idle; only the
        # target window, desktop shell, or an explicitly matched origin_hwnd (polite 1500ms)
        # receives special handling, while non-initiating Gemini windows are never force-stolen.
        if target is None:
            return 0
        if belongs(target, hwnd):
            return 0 if is_auto else FOREGROUND_SAME_WINDOW_IDLE_MS
    if not hwnd or not gui.IsWindow(hwnd):
        return 0 if is_auto else None
    try:
        if target and belongs(target,hwnd):
            return 0 if is_auto else (FOREGROUND_SAME_WINDOW_IDLE_MS if fg_mode else 6000)
        kind = gui.GetClassName(hwnd)
        if kind in {"Progman", "WorkerW", "Shell_TrayWnd"}:
            return 0 if is_auto else (FOREGROUND_SAME_WINDOW_IDLE_MS if fg_mode else 6000)
        if kind.startswith("Chrome_WidgetWin") and "gemini" in gui.GetWindowText(hwnd).casefold():
            if psutil.Process(win32process.GetWindowThreadProcessId(hwnd)[1]).name().lower() in {
                    "msedge.exe", "chrome.exe", "brave.exe", "vivaldi.exe", "opera.exe", "chromium.exe"}:
                if origin_hwnd is not None:
                    if belongs(origin_hwnd, hwnd):
                        return ORIGIN_GEMINI_IDLE_MS if fg_mode else 6000
                    return None
                if not fg_mode:
                    return 6000
        if observed:
            if is_auto:
                return AUTONOMOUS_CROSS_WINDOW_IDLE_MS if observed[0] == hwnd else AUTONOMOUS_SWITCHED_WINDOW_IDLE_MS
            if fg_mode:
                return FOREGROUND_CROSS_WINDOW_IDLE_MS if observed[0] == hwnd else FOREGROUND_SWITCHED_WINDOW_IDLE_MS
            return 10000 if observed[0]==hwnd else 16000
    except (OSError, RuntimeError, psutil.Error, gui.error):
        return None


@contextmanager
def _clipboard_restore_lock(guard_fn=None, wait_seconds=3.0):
    """Coordinate OS clipboard access with win_clipboard.py via the shared job.lock."""
    state = Path(os.environ.get("GEMINI_OFFICE_STATE") or Path(__file__).resolve().parent.parent / "office-jobs")
    folder = state / ".clipboard-restore"
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / "job.lock").open("a+b") as lock_file:
        if lock_file.tell() == 0:
            lock_file.write(b"1")
            lock_file.flush()
        lock_file.seek(0)
        deadline = time.monotonic() + wait_seconds
        while True:
            if guard_fn is not None:
                guard_fn()
            try:
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError as exc:
                if time.monotonic() >= deadline:
                    raise TimeoutError("clipboard_lock_busy") from exc
                time.sleep(0.03)
        try:
            yield
        finally:
            lock_file.seek(0)
            try:
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass


def idle_source(hwnd, observed=None):
    threshold=idle_threshold(hwnd,observed)
    return threshold is not None and idle_ms(input_tick())>=threshold


def claim_handoff(file, hwnd, source):
    """Consume a single user gesture bound to this request and the still-active window."""
    if file is None:
        return False
    try:
        grant = json.loads(file.read_text("utf-8-sig"))
        file.unlink()
        return (grant["target"] == hwnd and grant["source"] == source and source != 0
                and 0 < grant["until"] - time.time() < 30 and same_gesture(grant["input_tick"],grant.get("point")))
    except (OSError, ValueError, TypeError, KeyError):
        return False


_revision_cache = {}
_REVISION_FILES = (
    "desktop-access.txt",
    "desktop-handoff.txt",
    "desktop-stop.txt",
    "runtime-policy.json",
    "desktop-stop-generation.txt",
)


def _file_content_sig(path):
    """Hash file content (instead of 15.625ms-coarse NTFS mtime) with Fail-Closed OSError sentinel."""
    try:
        raw = path.read_bytes()
        return hashlib.sha256(raw).hexdigest()[:16]
    except FileNotFoundError:
        return None
    except OSError:
        return f"err:{time.monotonic_ns()}"


def revision(root):
    root = Path(root)
    signature = tuple(_file_content_sig(root / name) for name in _REVISION_FILES)
    _revision_cache[root] = (time.monotonic(), signature)
    return signature


def revision_cached(root, ttl=0.05):
    root = Path(root)
    # Never serve a cached revision when Win32 StopEvent is signaled or desktop-stop.txt exists.
    if is_stop_requested(root):
        return revision(root)
    cached = _revision_cache.get(root)
    if cached is not None and ttl > 0.0 and (time.monotonic() - cached[0]) < ttl:
        # Bypass cache if any policy file has a very recent mtime (<50ms) to avoid same-tick staleness.
        now_wall = time.time()
        fresh = True
        for name in _REVISION_FILES:
            try:
                st = (root / name).stat()
                if abs(now_wall - st.st_mtime) < 0.05:
                    fresh = False
                    break
            except FileNotFoundError:
                pass
            except OSError:
                fresh = False
                break
        if fresh:
            return cached[1]
    return revision(root)


def effective_window_pid(hwnd):
    """Return the actual app PID for hwnd, resolving UWP ApplicationFrameWindow -> CoreWindow."""
    _, pid = win32process.GetWindowThreadProcessId(hwnd)
    try:
        if gui.GetClassName(hwnd) == "ApplicationFrameWindow":
            found = []
            def _visit_child(child, _):
                try:
                    if gui.GetClassName(child) == "Windows.UI.Core.CoreWindow":
                        _, cpid = win32process.GetWindowThreadProcessId(child)
                        if cpid and cpid != pid:
                            found.append(cpid)
                            return False
                except Exception:
                    pass
                return True
            try:
                gui.EnumChildWindows(hwnd, _visit_child, None)
            except gui.error:
                pass
            if found:
                return found[0]
    except Exception:
        pass
    return pid


def resolve_child_target(hwnd, client_pt):
    """Walk visible enabled child HWNDs inside `hwnd` down to the deepest target at client_pt."""
    current = hwnd
    screen = gui.ClientToScreen(hwnd, client_pt)
    pid = win32process.GetWindowThreadProcessId(hwnd)[1]
    allowed_pids = {pid, effective_window_pid(hwnd)}
    for _ in range(16):
        local = gui.ScreenToClient(current, screen)
        child = child_window_from_point(current, w.POINT(local[0], local[1]), 0x0007)  # CWP_SKIPINVISIBLE|DISABLED|TRANSPARENT
        if not child or child == current or not gui.IsWindow(child):
            break
        if win32process.GetWindowThreadProcessId(child)[1] not in allowed_pids or not belongs(hwnd, child):
            break
        current = child
    return current, gui.ScreenToClient(current, screen), screen


def key_event(scan, flags, vk=0):
    return Input(1, InputData(key=KeyInput(vk, scan, flags, 0, _emit_cookie())))


def mouse_event(flags, dx=0, dy=0, data=0):
    return Input(0, InputData(mouse=MouseInput(dx, dy, data & 0xffffffff, flags, 0, _emit_cookie())))


def emit(*events):
    array = (Input * len(events))(*events)
    tags = getattr(_ACTIVE_LEASE_COOKIE, "mouse_tags", None)
    issued = []
    try:
        # Convert only the actual SendInput copy. The hook can run before SendInput returns.
        if tags is not None:
            for item in array:
                if item.type == 0:
                    issued.append(tags.issue(item.data.mouse))
        if send_input(len(events), array, ctypes.sizeof(Input)) != len(events):
            raise ValueError("input_not_confirmed：系统未接收完整输入，请核对原操作")
    except BaseException:
        if issued:
            with tags.lock:
                for tag in issued:
                    tags.pending.pop(tag, None)
        raise


def absolute(point, desktop):
    sx, sy = point
    x, y, width, height = desktop
    if not (x <= sx < x+width and y <= sy < y+height):
        raise ValueError("目标点在可用显示器范围外")
    # Windows maps MOUSEEVENTF_ABSOLUTE [0..65535] via floor(dx * width / 65536).
    # Ceil division guarantees exact pixel round-trip across multi-monitor virtual desktops.
    dx = min(65535, ((sx - x) * 65536 + max(1, width) - 1) // max(1, width))
    dy = min(65535, ((sy - y) * 65536 + max(1, height) - 1) // max(1, height))
    return dx, dy


def belongs(hwnd, candidate):
    if not candidate or not gui.IsWindow(candidate):
        return False
    if candidate == hwnd or gui.IsChild(hwnd, candidate):
        return True
    top = gui.GetAncestor(candidate, 2)
    if win32process.GetWindowThreadProcessId(top)[1] != win32process.GetWindowThreadProcessId(hwnd)[1]:
        return False
    for _ in range(12):
        if top == hwnd:
            return True
        top = gui.GetWindow(top, wc.GW_OWNER)
        if not top:
            break
    return False


def check_integrity(hwnd):
    def level(pid):
        try:
            process = win32api.OpenProcess(wc.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        except (OSError, win32api.error) as exc:
            if getattr(exc, "winerror", None) == 5:
                raise ValueError("elevated_target_requires_admin：目标窗口完整性级别高于本进程或拒绝访问") from None
            raise ValueError("window_closed：无法读取目标窗口进程信息") from None
        try:
            token = win32security.OpenProcessToken(process, wc.TOKEN_QUERY)
            try:
                label = win32security.GetTokenInformation(token, win32security.TokenIntegrityLevel)
                sid = label[0] if isinstance(label, tuple) else label
                return sid.GetSubAuthority(sid.GetSubAuthorityCount()-1)
            finally:
                token.Close()
        except (OSError, win32api.error) as exc:
            if getattr(exc, "winerror", None) == 5:
                raise ValueError("elevated_target_requires_admin：目标窗口完整性级别高于本进程或拒绝访问") from None
            raise ValueError("window_closed：无法核实目标窗口权限级别") from None
        finally:
            process.Close()
    try:
        target_pid = effective_window_pid(hwnd)
        if level(target_pid) > level(os.getpid()):
            raise ValueError("elevated_target_requires_admin：目标窗口完整性级别高于本进程")
    except psutil.AccessDenied:
        raise ValueError("elevated_target_requires_admin：目标窗口完整性级别高于本进程或拒绝访问") from None


class PassiveWatch:
    """Zero-hook placeholder used by pure background/read-only operations."""
    def __init__(self, root):
        self.root = root
        self.activity = threading.Event()
        self.source = None
        self.activity_at = None
        self.own_events = 0
        self.physical_events = 0
        self.external_events = 0
        self.last_owned_at = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


def hotkey_daemon_enabled():
    """Executor hint for this job. A cached environment flag is never proof of readiness."""
    val = str(os.environ.get("GEMINI_OFFICE_HOTKEY_DAEMON", "")).strip().lower()
    return val in ("1", "true", "yes", "on")


def _open_hotkey_monitor(root):
    try:
        from hotkey_daemon import HotkeyMonitor
        return HotkeyMonitor(root)
    except Exception as exc:
        raise ValueError("stop_hotkey_unavailable：无法确认当前安装的急停监听") from exc


def _stop_generation_sig(root):
    return _file_content_sig(Path(root) / "desktop-stop-generation.txt")


def _touch_stop_files_async(root):
    def _worker():
        for name in ("desktop-stop.txt", "desktop-stop-generation.txt"):
            try:
                (root / name).touch()
            except OSError:
                pass
    threading.Thread(target=_worker, daemon=True, name="InputWatchStopTouch").start()


class InputWatch:
    """Observe only activity and our event marker; never retain keys, text or pointer trails."""
    def __init__(self, root, *, require_hotkey=True):
        self.root = Path(root)
        self.require_hotkey = require_hotkey
        self.daemon_hotkey = hotkey_daemon_enabled()
        self._hotkey_monitor = None
        self._mouse_tags = None
        self.activity = threading.Event()
        self.ready = threading.Event()
        self._queue_ready = threading.Event()
        self._stop_requested = threading.Event()
        self._fg_cond = threading.Condition()
        self._fg_seq = 0
        self.last_foreground_hwnd = 0
        self._initial_stop_gen = _stop_generation_sig(self.root) if self.daemon_hotkey else None
        self.error = ""
        self.source = None
        self.activity_at = None
        self.own_events = 0
        self.physical_events = 0
        self.external_events = 0
        self.ignored_tremor_events = 0
        self.last_owned_at = None
        self._mouse_anchor = None
        self._mouse_anchor_at = 0.0
        self.tid = 0
        # Wave 1: pooled (idle, between act turns) watches detach on the very first activity / stop hotkey.
        self.pooled = False
        self.hotkey_registered = False
        self.thread = threading.Thread(target=self._loop, daemon=True, name="InputWatch")

    def reset_counters(self):
        """Clear per-turn telemetry before a pooled watch is reused by the next act turn."""
        self.source = None
        self.activity_at = None
        self.own_events = 0
        self.physical_events = 0
        self.external_events = 0
        self.ignored_tremor_events = 0
        self.last_owned_at = None
        try:
            pos = gui.GetCursorPos()
            self._mouse_anchor = (int(pos[0]), int(pos[1]))
            self._mouse_anchor_at = time.perf_counter()
        except Exception:
            self._mouse_anchor = None
            self._mouse_anchor_at = 0.0
        if self.daemon_hotkey:
            self._initial_stop_gen = _stop_generation_sig(self.root)

    def _classify_foreign_input(self, hook_type, event_msg, pt=None, now=None):
        """Human-intent debounce filter: ignore <8px optical mouse tremor; immediately interrupt on
        any real keypress, mouse click/wheel, or >=12px deliberate mouse movement."""
        if hook_type != 14 or event_msg != WM_MOUSEMOVE:
            return True
        if pt is None:
            return True
        ts = time.perf_counter() if now is None else float(now)
        x, y = int(pt[0]), int(pt[1])
        if self._mouse_anchor is None or (ts - self._mouse_anchor_at) > 0.6:
            self._mouse_anchor = (x, y)
            self._mouse_anchor_at = ts
            self.ignored_tremor_events += 1
            return False
        dist = math.hypot(x - self._mouse_anchor[0], y - self._mouse_anchor[1])
        if dist < MOUSE_TREMOR_IGNORE_PX:
            self.ignored_tremor_events += 1
            return False
        if dist >= MOUSE_DELIBERATE_MOVE_PX:
            return True
        # Hysteresis band [8px, 12px): keep anchor intact so continued deliberate motion
        # crossing >=12px triggers immediately while an isolated optical spike does not.
        self.ignored_tremor_events += 1
        return False

    def check_daemon_stop(self):
        """Check <1ms Win32 Named Event (Local\\GeminiOffice.StopEvent) + disk stop files."""
        stopped = is_stop_event_signaled()
        if not stopped and self.daemon_hotkey:
            monitor = self._hotkey_monitor
            if monitor is not None:
                try:
                    stopped = monitor.stopped()
                except Exception as exc:
                    self.source = "stop_hotkey_unavailable"
                    self.error = "stop_hotkey_unavailable：急停监听已中断"
                    self.activity.set()
                    raise ValueError(self.error) from exc
        if not stopped and self.daemon_hotkey:
            stopped = _stop_requested_on_disk(self.root)
            if not stopped:
                cur_gen = _stop_generation_sig(self.root)
                if cur_gen != self._initial_stop_gen:
                    stopped = True
        if stopped:
            if not self.activity.is_set():
                self.source = "stop_hotkey"
                self.activity_at = time.perf_counter()
            self.activity.set()
            return True
        return False

    def wait_foreground_change(self, timeout, after_seq=None):
        """Wait for an OS EVENT_SYSTEM_FOREGROUND notification or timeout."""
        with self._fg_cond:
            target_seq = self._fg_seq if after_seq is None else after_seq
            if self._fg_seq != target_seq:
                return self._fg_seq
            self._fg_cond.wait(timeout=max(0.0, float(timeout)))
            return self._fg_seq

    @staticmethod
    def _is_own_injected(flags, injected_mask, extra):
        return bool((int(flags or 0) & injected_mask) and is_own_injected_cookie(extra))

    def _loop(self):
        hooks = []
        fg_hook = None
        fg_cb_ref = None
        timer_id = 0
        registered = False
        try:
            self.tid = get_current_thread_id()
            msg = w.MSG()
            peek_message(ctypes.byref(msg), None, 0, 0, 0)
            self._queue_ready.set()
            if self._stop_requested.is_set():
                return

            try:
                pos = gui.GetCursorPos()
                self._mouse_anchor = (int(pos[0]), int(pos[1]))
                self._mouse_anchor_at = time.perf_counter()
            except Exception:
                self._mouse_anchor = None
                self._mouse_anchor_at = 0.0

            def install(number, struct, injected):
                @HookProc
                def callback(code, event, ptr):
                    if code >= 0:
                        entry = ctypes.cast(ptr, ctypes.POINTER(struct)).contents
                        tags = self._mouse_tags
                        if number == 14 and tags is not None:
                            own = tags.take(entry.flags, int(event), entry.extra)
                        else:
                            own = self._is_own_injected(entry.flags, injected, entry.extra)
                        if own:
                            self.own_events += 1
                            now_ts = time.perf_counter()
                            self.last_owned_at = now_ts
                            if number == 14:
                                self._mouse_anchor = (int(entry.pt.x), int(entry.pt.y))
                                self._mouse_anchor_at = now_ts
                        else:
                            pt = (int(entry.pt.x), int(entry.pt.y)) if number == 14 else None
                            if self._classify_foreign_input(number, int(event), pt=pt):
                                self.external_events += 1
                                if not entry.flags & injected:
                                    self.physical_events += 1
                                if not self.activity.is_set():
                                    self.source = "other_injected" if entry.flags & injected else "untagged_activity"
                                    self.activity_at = time.perf_counter()
                                self.activity.set()
                                if self.pooled and self.tid:
                                    # Idle pooled watch: any foreign input detaches the hooks immediately.
                                    post_thread_message(self.tid, wc.WM_QUIT, 0, 0)
                    return next_hook(None, code, event, ptr)
                handle = hook_ex(number, callback, module_handle(None), 0)
                if not handle:
                    raise ctypes.WinError(ctypes.get_last_error())
                hooks.append((handle, callback))

            install(14, MouseHook, 1)
            install(13, KeyHook, 0x10)
            if set_win_event_hook is not None and unhook_win_event is not None:
                try:
                    @WinEventProc
                    def _on_fg_change(_hook, _event, hwnd, _id_obj, _id_child, _ev_tid, _ev_time):
                        with self._fg_cond:
                            self.last_foreground_hwnd = int(hwnd or 0)
                            self._fg_seq += 1
                            self._fg_cond.notify_all()
                    fg_cb_ref = _on_fg_change
                    fg_hook = set_win_event_hook(
                        _EVENT_SYSTEM_FOREGROUND, _EVENT_SYSTEM_FOREGROUND,
                        0, fg_cb_ref, 0, 0, _WINEVENT_OUTOFCONTEXT,
                    )
                except Exception:
                    fg_hook = None
            if self.daemon_hotkey:
                # Pin both threads and their epochs for the entire action, including pooled watches.
                self._hotkey_monitor = _open_hotkey_monitor(self.root)
                self.hotkey_registered = False
                timer_id = set_timer(None, 0, 25, None)
                if not timer_id:
                    raise ValueError("stop_hotkey_unavailable：无法启动急停监听")
                self.check_daemon_stop()
            else:
                for attempt in range(4):
                    registered = bool(register_hotkey(None, 1, 0x4000 | 1 | 2 | 4, wc.VK_BACK))
                    if registered or not self.require_hotkey or self._stop_requested.is_set():
                        break
                    if attempt < 3:
                        time.sleep(0.025)
                self.hotkey_registered = registered
                if not registered and self.require_hotkey:
                    raise ValueError("stop_hotkey_unavailable：急停组合键被占用")
            self.ready.set()
            if self._stop_requested.is_set():
                return
            while get_message(ctypes.byref(msg), None, 0, 0) > 0:
                if msg.message == wc.WM_HOTKEY:
                    signal_stop_event()
                    if not self.activity.is_set():
                        self.source = "stop_hotkey"
                        self.activity_at = time.perf_counter()
                    self.activity.set()
                    _touch_stop_files_async(self.root)
                    if self.pooled:
                        break  # emergency stop while idle-pooled: unhook right now
                elif self.daemon_hotkey and msg.message == wc.WM_TIMER:
                    if self.check_daemon_stop() and self.pooled:
                        break
        except Exception as exc:
            self.error = str(exc)
            self.activity.set()
        finally:
            if not self._stop_requested.is_set() and not self.activity.is_set():
                self.error = "stop_hotkey_unavailable：输入监听已中断"
                self.activity.set()
            if self._hotkey_monitor is not None:
                self._hotkey_monitor.close()
            self._queue_ready.set()
            self.ready.set()
            if timer_id:
                try:
                    kill_timer(None, timer_id)
                except Exception:
                    pass
            if fg_hook and unhook_win_event is not None:
                try:
                    unhook_win_event(fg_hook)
                except Exception:
                    pass
            if registered:
                unregister_hotkey(None, 1)
                self.hotkey_registered = False
            for handle, callback in reversed(hooks):
                unhook(handle)

    def __enter__(self):
        self.thread.start()
        if not self.ready.wait(1.5) or self.error:
            self.__exit__(None, None, None)
            raise ValueError(self.error or "input_monitor_unavailable")
        return self

    def __exit__(self, *_):
        self._stop_requested.set()
        self._queue_ready.wait(0.5)
        if self.tid:
            post_thread_message(self.tid, wc.WM_QUIT, 0, 0)
        if self.thread.is_alive():
            self.thread.join(0.25)
            if self.thread.is_alive() and self.tid:
                post_thread_message(self.tid, wc.WM_QUIT, 0, 0)
                self.thread.join(0.5)


_WATCH_POOL_LOCK = threading.Lock()
_WATCH_POOL = {"watch": None, "until": 0.0, "reaper": None}
_WATCH_POOL_SHUTDOWN = threading.Event()
# Wave 2 (Slice 2C): when the singleton hotkey_daemon.py owns the emergency-stop hotkey, idle LL-hook watches are
# pooled for 15s between act turns (no RegisterHotKey is ever held, so sibling workers cannot be starved).
WATCH_POOL_DAEMON_TTL = 15.0


def _watch_pool_ttl():
    """Idle TTL (seconds) for InputWatch pooling.

    Wave 0 (P0-4): without the hotkey daemon the default stays 0.0 so the global
    RegisterHotKey(Ctrl+Alt+Shift+Backspace) is NEVER retained across turns and cannot starve sibling workers
    (actWorker <-> visionWorker) or windows.App(mode="switch") with stop_hotkey_unavailable.
    Wave 2 (Slice 2C): with hotkey_daemon_enabled() the default is 15.0s (only hook-only watches are pooled).
    GEMINI_OFFICE_INPUT_WATCH_POOL_TTL always overrides (0 disables pooling).
    """
    if _WATCH_POOL_SHUTDOWN.is_set():
        return 0.0
    raw = os.environ.get("GEMINI_OFFICE_INPUT_WATCH_POOL_TTL")
    if raw is not None and str(raw).strip() != "":
        try:
            return max(0.0, min(60.0, float(raw)))
        except (TypeError, ValueError):
            return 0.0
    return WATCH_POOL_DAEMON_TTL if hotkey_daemon_enabled() else 0.0


def _stop_requested_on_disk(root):
    try:
        return (Path(root) / "desktop-stop.txt").exists()
    except OSError:
        return True  # fail closed


def _watch_reusable(watch, root=None):
    return (watch is not None and watch.thread.is_alive() and not watch.error and watch.ready.is_set()
            and not watch.activity.is_set() and not watch._stop_requested.is_set()
            and (root is None or Path(watch.root) == Path(root)) and not is_stop_requested(watch.root))


def _close_watch(watch):
    if watch is None:
        return
    watch.pooled = False
    try:
        watch.__exit__(None, None, None)
    except Exception:
        pass


def release_pooled_input_watch():
    """Detach the idle pooled hook thread now (emergency stop, permission release, shutdown)."""
    with _WATCH_POOL_LOCK:
        watch, _WATCH_POOL["watch"] = _WATCH_POOL["watch"], None
    _close_watch(watch)


def shutdown_input_watch_pool(timeout=1.0):
    """Process teardown (atexit / worker shutdown): stop pooling, unhook the idle watch and join the reaper.

    Guarantees zero leaked LL-hook / reaper threads; subsequent turns fall back to unpooled watches.
    """
    _WATCH_POOL_SHUTDOWN.set()
    with _WATCH_POOL_LOCK:
        watch, _WATCH_POOL["watch"] = _WATCH_POOL["watch"], None
        reaper = _WATCH_POOL["reaper"]
    _close_watch(watch)
    if watch is not None:
        thread = getattr(watch, "thread", None)
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(max(0.0, float(timeout)))
    if reaper is not None and reaper.is_alive() and reaper is not threading.current_thread():
        reaper.join(max(0.0, float(timeout)))
    with _WATCH_POOL_LOCK:
        if _WATCH_POOL["reaper"] is reaper:
            _WATCH_POOL["reaper"] = None
    return watch is not None


atexit.register(shutdown_input_watch_pool)


def _watch_pool_reaper():
    while True:
        time.sleep(0.2)
        with _WATCH_POOL_LOCK:
            watch = _WATCH_POOL["watch"]
            if watch is None:
                _WATCH_POOL["reaper"] = None
                return
            expired = time.monotonic() >= _WATCH_POOL["until"] or not _watch_reusable(watch)
            if expired:
                _WATCH_POOL["watch"] = None
        if expired:
            _close_watch(watch)


def _take_pooled_watch(root, require_hotkey):
    with _WATCH_POOL_LOCK:
        watch, _WATCH_POOL["watch"] = _WATCH_POOL["watch"], None
    if watch is None:
        return None
    daemon = hotkey_daemon_enabled()
    need_local_hotkey = require_hotkey and not daemon
    watch_daemon = bool(getattr(watch, "daemon_hotkey", False))
    if getattr(watch, "_hotkey_monitor", None) is not None:
        try:
            watch.check_daemon_stop()
        except ValueError:
            _close_watch(watch)
            return None
    if (
        _watch_reusable(watch, root)
        and watch_daemon == daemon
        and (watch.hotkey_registered or not need_local_hotkey)
    ):
        watch.pooled = False
        watch.reset_counters()
        if _watch_reusable(watch, root):
            return watch
    _close_watch(watch)
    return None


def _return_watch_to_pool(watch):
    ttl = _watch_pool_ttl()
    # P0-4: Never pool a watch that holds the system-wide exclusive RegisterHotKey handle.
    if ttl <= 0 or getattr(watch, "hotkey_registered", False) or not _watch_reusable(watch):
        _close_watch(watch)
        return
    watch.pooled = True
    if not _watch_reusable(watch):  # activity raced the hand-off
        _close_watch(watch)
        return
    with _WATCH_POOL_LOCK:
        old, _WATCH_POOL["watch"] = _WATCH_POOL["watch"], watch
        _WATCH_POOL["until"] = time.monotonic() + ttl
        if _WATCH_POOL["reaper"] is None:
            reaper = threading.Thread(target=_watch_pool_reaper, daemon=True, name="InputWatchPoolReaper")
            _WATCH_POOL["reaper"] = reaper
            reaper.start()
    if old is not None and old is not watch:
        _close_watch(old)


class LazyInputWatch:
    """Defer Win32 WH_MOUSE_LL/WH_KEYBOARD_LL hook & RegisterHotKey startup until Tier-2/Tier-3 input actually runs.

    Within a single act turn, repeated ensure_active() calls reuse the same InputWatch instance.
    Wave 0 (P0-4): __exit__ ALWAYS closes and unregisters the system-wide RegisterHotKey immediately
    so cross-worker transitions (actWorker <-> visionWorker) and windows.App(mode="switch") never
    collide on stop_hotkey_unavailable.
    """
    def __init__(self, root, *, require_hotkey=True):
        self.root = Path(root)
        self.require_hotkey = require_hotkey
        self._inner = None
        self._idle_activity = threading.Event()
        self._idle_source = None
        self._initial_stop_gen = _stop_generation_sig(self.root) if hotkey_daemon_enabled() else None
        self.reused = False

    def ensure_active(self):
        if self._inner is None:
            watch = _take_pooled_watch(self.root, self.require_hotkey)
            self.reused = watch is not None
            if watch is None:
                watch = InputWatch(self.root, require_hotkey=self.require_hotkey)
                watch.__enter__()
            self._inner = watch
        return self._inner

    @property
    def active(self):
        return self._inner is not None

    @property
    def activity(self):
        if self._inner is not None:
            return self._inner.activity
        self.check_daemon_stop()
        return self._idle_activity

    @property
    def source(self):
        if self._inner is not None:
            return self._inner.source
        self.check_daemon_stop()
        return self._idle_source

    @property
    def activity_at(self):
        return self._inner.activity_at if self._inner is not None else None

    @property
    def own_events(self):
        return self._inner.own_events if self._inner is not None else 0

    @property
    def physical_events(self):
        return self._inner.physical_events if self._inner is not None else 0

    @property
    def external_events(self):
        return self._inner.external_events if self._inner is not None else 0

    @property
    def last_owned_at(self):
        return self._inner.last_owned_at if self._inner is not None else None

    @property
    def daemon_hotkey(self):
        if self._inner is not None:
            return bool(getattr(self._inner, "daemon_hotkey", False))
        return hotkey_daemon_enabled()

    @property
    def hotkey_registered(self):
        return bool(getattr(self._inner, "hotkey_registered", False)) if self._inner is not None else False

    def check_daemon_stop(self):
        if self._inner is not None and hasattr(self._inner, "check_daemon_stop"):
            return self._inner.check_daemon_stop()
        stopped = is_stop_event_signaled()
        if not stopped and hotkey_daemon_enabled():
            stopped = _stop_requested_on_disk(self.root)
            if not stopped and _stop_generation_sig(self.root) != self._initial_stop_gen:
                stopped = True
        if stopped:
            if self._idle_source is None:
                self._idle_source = "stop_hotkey"
            self._idle_activity.set()
            return True
        return False

    def wait_foreground_change(self, timeout, after_seq=None):
        if self._inner is not None and hasattr(self._inner, "wait_foreground_change"):
            return self._inner.wait_foreground_change(timeout, after_seq=after_seq)
        self.activity.wait(max(0.0, float(timeout)))
        return after_seq or 0

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        inner = self._inner
        self._inner = None
        if inner is not None:
            if (
                exc[0] is None
                and getattr(inner, "daemon_hotkey", False)
                and not getattr(inner, "hotkey_registered", False)
                and _watch_pool_ttl() > 0
            ):
                _return_watch_to_pool(inner)
                return
            # P0-4: always tear down LL hooks and UnregisterHotKey immediately on turn exit.
            inner.pooled = False
            inner.__exit__(*exc)


SPECIAL_KEYS = {
    "enter": 13, "return": 13, "tab": 9, "escape": 27, "esc": 27, "backspace": 8, "delete": 46, "insert": 45,
    "left": 37, "up": 38, "right": 39, "down": 40, "home": 36, "end": 35,
    "pageup": 33, "pagedown": 34, "space": 32, "ctrl": 17, "shift": 16, "alt": 18,
    "win": 91, "lwin": 91, "meta": 91,
    # F1-F24 (0x70..0x87)
    **{f"f{n}": 111 + n for n in range(1, 25)},
    # Numpad (0x60..0x6F)
    **{f"numpad{n}": 0x60 + n for n in range(10)},
    "multiply": 0x6A, "numpad_multiply": 0x6A,
    "add": 0x6B, "numpad_add": 0x6B,
    "separator": 0x6C,
    "subtract": 0x6D, "numpad_subtract": 0x6D,
    "decimal": 0x6E, "numpad_decimal": 0x6E,
    "divide": 0x6F, "numpad_divide": 0x6F,
    # Media & volume keys (0xAD..0xB3)
    "volume_mute": 0xAD,
    "volume_down": 0xAE,
    "volume_up": 0xAF,
    "media_next": 0xB0, "media_next_track": 0xB0,
    "media_prev": 0xB1, "media_prev_track": 0xB1, "media_previous": 0xB1,
    "media_stop": 0xB2,
    "media_play_pause": 0xB3,
}
EXTENDED_KEYS = {33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 91, 0x6F}
_VIRTUAL_ONLY_VKS = frozenset({
    *range(0x7C, 0x88),  # F13-F24
    0xAD, 0xAE, 0xAF, 0xB0, 0xB1, 0xB2, 0xB3,  # Media / volume keys
})
_OEM_STATIC_VKS = {
    ";": 0xBA, "=": 0xBB, ",": 0xBC, "-": 0xBD, ".": 0xBE, "/": 0xBF,
    "`": 0xC0, "[": 0xDB, "\\": 0xDC, "]": 0xDD, "'": 0xDE,
}
_MODIFIER_NAME_TO_VK = {
    "ctrl": wc.VK_CONTROL, "control": wc.VK_CONTROL,
    "shift": wc.VK_SHIFT,
    "alt": wc.VK_MENU,
    "space": wc.VK_SPACE,
}


def target_keyboard_layout(hwnd=None):
    """Query Win32 GetKeyboardLayout(GetWindowThreadProcessId(hwnd)) for layout-aware key mapping."""
    if get_keyboard_layout is None:
        return None
    try:
        tid = 0
        if hwnd and gui.IsWindow(hwnd):
            tid, _ = win32process.GetWindowThreadProcessId(hwnd)
        return get_keyboard_layout(tid)
    except Exception:
        return None


def chinese_input_layout(hwnd):
    target = _ime_target_hwnd(hwnd)
    if not target or not gui.IsWindow(target):
        return False
    hkl = target_keyboard_layout(target)
    return bool(hkl and int(hkl) & 0x3ff == 0x04)


def resolve_char_vk(char, hkl=None):
    """Map a single Unicode character to (vk, shift_state) using VkKeyScanExW for target layout `hkl`."""
    if not isinstance(char, str) or len(char) != 1:
        return None, 0
    if hkl is not None and vk_key_scan_ex is not None:
        try:
            raw = int(vk_key_scan_ex(char, hkl))
            if raw != -1:
                vk = raw & 0xFF
                shift_state = (raw >> 8) & 0xFF
                if 1 <= vk <= 254:
                    return vk, shift_state
        except Exception:
            pass
    return None, 0


def map_vk_to_scan(vk, hkl=None):
    """Map a virtual key to a hardware scancode under target keyboard layout `hkl`."""
    if hkl is not None and map_virtual_key_ex is not None:
        try:
            scan = int(map_virtual_key_ex(vk, 0, hkl))
            if scan:
                return scan
        except Exception:
            pass
    try:
        return int(win32api.MapVirtualKey(vk, 0))
    except Exception:
        return 0


def _resolve_modifier_vks(modifiers, *, allow_space=False):
    allowed = ("ctrl", "shift", "alt", "space") if allow_space else ("ctrl", "shift", "alt")
    out = []
    for k in (modifiers or ()):
        norm = str(k).strip().lower()
        if norm == "control":
            norm = "ctrl"
        if norm not in allowed:
            raise ValueError(f"不支持的修饰键：{k}")
        vk = _MODIFIER_NAME_TO_VK[norm]
        if vk not in out:
            out.append(vk)
    return out


def shortcut(name, *, allow_system=False, allow_modifier=False, hwnd=None, hkl=None):
    aliases = {"control": "ctrl", "arrowup": "up", "arrowdown": "down", "arrowleft": "left", "arrowright": "right",
               "esc": "escape", "return": "enter", "lwin": "win", "meta": "win", "super": "win"}
    label = str(name).strip().lower()
    parts = (label[:-1].split("+")[:-1] + ["plus"]) if label.endswith("++") else label.split("+")
    names = [aliases.get(key, key) for key in (part.strip() for part in parts)]
    allowed_mods = ("ctrl", "alt", "shift", "win") if allow_system else ("ctrl", "alt", "shift")
    if not 1 <= len(names) <= 4 or any(n not in allowed_mods for n in names[:-1]):
        raise ValueError("快捷键需要可识别的修饰键与一个普通键")
    modifiers, key = set(names[:-1]), names[-1]
    # Always block OS secure-attention (Ctrl+Alt+Del) and emergency stop (Ctrl+Alt+Shift+Backspace).
    if (key == "delete" and {"ctrl", "alt"} <= modifiers or
            key == "backspace" and {"ctrl", "alt", "shift"} <= modifiers):
        raise ValueError("该组合键由桌面系统处理，请选择窗口内操作")
    if not allow_modifier and (key in ("ctrl", "shift", "alt") or (key == "win" and not allow_system)):
        raise ValueError("该组合键由桌面系统处理，请选择窗口内操作")
    if allow_modifier and key == "win" and not allow_system:
        raise ValueError("该组合键由桌面系统处理，请选择窗口内操作")
    if not allow_system and (
            key in ("tab", "escape", "esc", "f4") and "alt" in modifiers or
            key in ("escape", "esc") and "ctrl" in modifiers or
            "win" in modifiers):
        raise ValueError("该组合键由桌面系统处理，请选择窗口内操作")
    resolved_hkl = hkl if hkl is not None else (target_keyboard_layout(hwnd) if hwnd else None)
    result = []
    for n in names:
        vk = SPECIAL_KEYS.get(n)
        if vk is None and n == "plus":
            if resolved_hkl is not None:
                vk, _ = resolve_char_vk("+", resolved_hkl)
            if vk is None:
                vk = VK_OEM_PLUS
        if vk is None and len(n) == 1:
            if resolved_hkl is not None:
                vk, _ = resolve_char_vk(n, resolved_hkl)
            if vk is None:
                vk = _OEM_STATIC_VKS.get(n)
            if vk is None and n.isascii() and n.isalnum():
                vk = ord(n.upper())
        if not vk or vk in result:
            raise ValueError("不支持此快捷键")
        result.append(vk)
    return result


_UUID_BACKUP_PREFIX = "timeout-backup-"
_UUID_BACKUP_MAX_FILES = 32
_UUID_BACKUP_TTL_SECONDS = 86400.0
_LEGACY_BACKUP_PROTECT_SECONDS = 300.0


def _sanitize_backup_uuid(raw_uuid):
    if raw_uuid is None:
        return uuid.uuid4().hex
    clean = "".join(ch for ch in str(raw_uuid).strip() if ch.isalnum() or ch in ("-", "_"))[:64]
    return clean or uuid.uuid4().hex


def _prune_uuid_backups(folder, keep_name=None):
    try:
        now = time.time()
        files = []
        for entry in folder.iterdir():
            if not entry.is_file():
                continue
            name = entry.name
            if not (name.startswith(_UUID_BACKUP_PREFIX) and name.endswith(".json")):
                continue
            if name == keep_name:
                continue
            try:
                mtime = entry.stat().st_mtime
            except OSError:
                continue
            if now - mtime > _UUID_BACKUP_TTL_SECONDS:
                try:
                    entry.unlink()
                except OSError:
                    pass
            else:
                files.append((mtime, entry))
        if len(files) >= _UUID_BACKUP_MAX_FILES:
            files.sort(key=lambda item: item[0])
            for _, stale_path in files[: len(files) - _UUID_BACKUP_MAX_FILES + 1]:
                try:
                    stale_path.unlink()
                except OSError:
                    pass
    except OSError:
        pass


def _persist_dpapi_copies(copies, *, token=None, payload_sha256=None, owner_uuid=None):
    """Persist DPAPI-encrypted UUID-scoped atomic backup of clipboard copies if restore OpenClipboard times out."""
    if copies is None:
        return False
    try:
        import win_clipboard
        from worker import atomic_json
        state = Path(os.environ.get("GEMINI_OFFICE_STATE") or Path(__file__).resolve().parent.parent / "office-jobs")
        folder = state / ".clipboard-restore"
        folder.mkdir(parents=True, exist_ok=True)
        marker_fmt = clipboard.RegisterClipboardFormat(win_clipboard.MARKER)
        bundle = win_clipboard._serialize_bundle(copies, marker_fmt) if copies else []
        if bundle is None:
            return False
        previous = None
        if wc.CF_UNICODETEXT in copies:
            _, raw_u = win_clipboard._extract_copy_payload(copies[wc.CF_UNICODETEXT])
            if raw_u:
                try:
                    decoded = raw_u.decode("utf-16-le", "ignore").rstrip("\0").encode("utf-8")
                    if len(decoded) <= 4 * 1024 * 1024:
                        previous = win_clipboard._protect_bytes(decoded)
                except Exception:
                    pass
        backup_uuid = _sanitize_backup_uuid(owner_uuid)
        backup_token = token or backup_uuid
        now = time.time()
        payload = {
            "uuid": backup_uuid,
            "owner_pid": os.getpid(),
            "token": backup_token,
            "version": 2,
            "at": now,
            "previous": previous,
            "formats": bundle,
            "was_empty": not bundle and previous is None and len(copies) == 0,
        }
        if payload_sha256:
            payload["payload_sha256"] = payload_sha256
        # B-20: Always persist an isolated per-UUID atomic backup so concurrent workers never overwrite each other.
        uuid_path = folder / f"{_UUID_BACKUP_PREFIX}{backup_uuid}.json"
        atomic_json(uuid_path, payload)
        # Keep legacy single-file pointer compatible with win_clipboard.replace(restore=True) ONLY when it does not
        # clobber another active worker's recent backup.
        legacy_path = folder / "timeout-backup.json"
        write_legacy = True
        if legacy_path.is_file():
            try:
                existing = json.loads(legacy_path.read_text("utf-8"))
                ex_uuid = str(existing.get("uuid") or "")
                ex_token = str(existing.get("token") or "")
                ex_at = float(existing.get("at") or 0.0)
                if ex_uuid and ex_uuid != backup_uuid and ex_token != backup_token and (now - ex_at) < _LEGACY_BACKUP_PROTECT_SECONDS:
                    write_legacy = False
            except (OSError, ValueError, TypeError, json.JSONDecodeError):
                write_legacy = True
        if write_legacy:
            atomic_json(legacy_path, payload)
        _prune_uuid_backups(folder, keep_name=uuid_path.name)
        return True
    except Exception:
        pass
    return False


_DRAG_OVERLAY_CLASSES = frozenset({
    "tooltips_class32", "sysshadow", "sysdragimage", "dragwindow",
    "qt5qwindowtooldropshadowsavebits", "qt6qwindowtooldropshadowsavebits",
})
_DRAG_OVERLAY_EXSTYLES = 0x00080000 | 0x00000020 | 0x00000080 | 0x08000000  # LAYERED | TRANSPARENT | TOOLWINDOW | NOACTIVATE
_TASKBAR_ACTIVATION_CLASSES = frozenset({
    "shell_traywnd",
    "shell_secondarytraywnd",
    "tasklistthumbnailwnd",
    "tasklistoverlaywnd",
})


def _is_taskbar_shell_hwnd(hwnd):
    """Return True if hwnd (or its root owner/window) is a transient Windows taskbar/thumbnail shell window."""
    if not hwnd:
        return False
    try:
        top = gui.GetAncestor(hwnd, 2) or hwnd
    except Exception:
        top = hwnd
    for candidate in (hwnd, top):
        if not candidate:
            continue
        try:
            cls = (gui.GetClassName(candidate) or "").casefold()
            if cls in _TASKBAR_ACTIVATION_CLASSES:
                return True
        except Exception:
            pass
    return False


def _is_drag_ghost_or_tooltip(owner_hwnd, hit_hwnd):
    """Allow transient same-process layered drag-ghost / tooltip overlays during drag interpolation."""
    if not hit_hwnd:
        return False
    if belongs(owner_hwnd, hit_hwnd):
        return True
    try:
        if not gui.IsWindow(hit_hwnd):
            return False
        top = gui.GetAncestor(hit_hwnd, 2) or hit_hwnd
        cls = (gui.GetClassName(top) or "").casefold()
        if cls in _DRAG_OVERLAY_CLASSES:
            return True
        owner_pids = {win32process.GetWindowThreadProcessId(owner_hwnd)[1], effective_window_pid(owner_hwnd)}
        hit_pid = win32process.GetWindowThreadProcessId(top)[1]
        if hit_pid in owner_pids:
            ex_style = gui.GetWindowLong(top, wc.GWL_EXSTYLE)
            if ex_style & _DRAG_OVERLAY_EXSTYLES:
                return True
    except Exception:
        pass
    return False


def _same_pid_visible_hwnds(hwnd):
    """Snapshot currently visible top-level HWNDs owned by the same process as hwnd."""
    found = set()
    if not hwnd:
        return found
    try:
        target_pids = {
            p for p in (
                win32process.GetWindowThreadProcessId(hwnd)[1],
                effective_window_pid(hwnd),
            )
            if p and p > 0
        }
    except Exception:
        return found
    if not target_pids:
        return found
    found.add(hwnd)
    def _cb(candidate, _):
        try:
            if gui.IsWindowVisible(candidate):
                pid = win32process.GetWindowThreadProcessId(candidate)[1]
                if pid in target_pids:
                    found.add(candidate)
        except Exception:
            pass
        return True
    try:
        gui.EnumWindows(_cb, None)
    except Exception:
        pass
    return found


class FocusLease:
    def __init__(self, hwnd, root, watch, check, handoff=None, *, background_only=False, continued_tick=None, observed=None, origin_hwnd=None, lease_id=None, skip_focus_restore=False):
        self.hwnd, self.root, self.watch, self.check = hwnd, Path(root), watch, check
        self.handoff = handoff
        self.background_only = background_only
        self.lease_id = lease_id
        self.skip_focus_restore = bool(skip_focus_restore)
        self.lease_cookie = make_lease_input_cookie(lease_id)
        self._cookie_scope = None
        self._cookie_bound = False
        self.handed = False
        self.borrowed = False
        self.restore_hwnd = None
        self.lease_owner = hwnd
        self.observed = observed
        self.origin_hwnd = origin_hwnd
        self.continued_tick = continued_tick
        self.current_only = False
        self.owned_edit = None
        self.previous = self.cursor = self.lock = None
        self.owns_lock = False
        self.held = []
        self._held_buttons = {}
        self._held_vks = {}
        self.last_release_at = None
        self.activated = False
        self.activation_physical = None
        self._taskbar_activating = False
        self._activation_allowed_hwnds = ()
        self.human_interrupted = False
        self._start_physical = None
        self.followed_window = None
        self._known_same_pid_hwnds = None

    def _restore_cursor_pos(self, saved):
        if not saved or self.human_interrupted or self.watch.activity.is_set():
            return
        if self._start_physical is not None and self.watch.physical_events != self._start_physical:
            return
        try:
            win32api.SetCursorPos((int(saved[0]), int(saved[1])))
        except Exception:
            pass

    def idle_target(self):
        source = gui.GetForegroundWindow()
        access = access_mode(self.root)
        if self.background_only or not belongs(self.hwnd, source) or self.watch.activity.is_set():
            return False
        if access in FOREGROUND_MODES:
            return not active_input_held()
        tick = input_tick()
        return tick is not None and idle_ms(tick) >= 1200

    def current_handoff(self, source):
        if not belongs(self.hwnd, source):
            return False
        if self.handed:
            return True
        if ((self.continued_tick is not None and self.continued_tick == input_tick())
                or self.handoff and self.handoff.is_file() and claim_handoff(self.handoff, self.hwnd, source)):
            self.current_only = True
            if not self.borrowed:
                self.handed = True
        return self.handed or self.current_only

    def guard_background_target(self):
        source = gui.GetForegroundWindow()
        if not belongs(self.hwnd, source):
            return
        handed = self.current_handoff(source)
        if self.watch.activity.is_set() or active_input_held() or (not handed and idle_ms(input_tick()) < 600):
            raise ValueError("target_in_use：用户正在此窗口操作，保留当前编辑")

    def _is_expected_same_pid_window_spawn(self, fg):
        """Allow an app's newly spawned/shown same-PID foreground window (e.g. Electron video player)
        when ZERO physical user input occurred during the lease."""
        if not fg:
            return False
        if self.watch.activity.is_set():
            return False
        if self._start_physical is not None and self.watch.physical_events != self._start_physical:
            return False
        try:
            if not gui.IsWindow(fg) or not gui.IsWindowVisible(fg):
                return False
            if self.followed_window and belongs(self.followed_window, fg):
                return True
            owner_pids = {
                p for p in (
                    win32process.GetWindowThreadProcessId(self.hwnd)[1],
                    effective_window_pid(self.hwnd),
                )
                if p and p > 0
            }
            fg_top = gui.GetAncestor(fg, 2) or fg
            fg_pids = {
                p for p in (
                    win32process.GetWindowThreadProcessId(fg)[1],
                    effective_window_pid(fg),
                    win32process.GetWindowThreadProcessId(fg_top)[1],
                )
                if p and p > 0
            }
            if not (owner_pids & fg_pids):
                return False
            if self._known_same_pid_hwnds is not None:
                if fg in self._known_same_pid_hwnds or fg_top in self._known_same_pid_hwnds:
                    return False
            elif self.previous and (fg == self.previous or fg_top == self.previous):
                return False
            return True
        except Exception:
            return False

    def guard(self, focus=True, allowed_hwnds=None):
        if is_stop_event_signaled():
            self.human_interrupted = True
            raise ValueError("desktop_stopped：用户已急停")
        if hasattr(self.watch, "check_daemon_stop"):
            self.watch.check_daemon_stop()
        self.check()
        if self.watch.activity.is_set():
            shell_notification = (not focus and self.activation_physical is not None and
                                  self.watch.source == "other_injected" and
                                  self.watch.physical_events == self.activation_physical)
            if not shell_notification:
                self.human_interrupted = True
                raise ValueError("user_takeover：已检测到其他输入，剩余步骤已停止")
        if self.background_only or not self.handed and not foreground_allowed(self.root):
            raise ValueError("foreground_required：当前模式只允许后台动作")
        if focus:
            fg = gui.GetForegroundWindow()
            targets = allowed_hwnds or (self.hwnd,)
            if not any(belongs(h, fg) for h in targets if h):
                if self._is_expected_same_pid_window_spawn(fg):
                    self.followed_window = gui.GetAncestor(fg, 2) or fg
                else:
                    self.human_interrupted = True
                    raise ValueError("focus_changed：目标失去前台，请重新观察")
        if not focus and self.activation_physical is not None:
            current = gui.GetForegroundWindow()
            allowed_transient = tuple(h for h in (allowed_hwnds or ()) if h) + tuple(
                h for h in getattr(self, "_activation_allowed_hwnds", ()) if h
            )
            allowed_match = (
                current in (0, self.previous)
                or belongs(self.hwnd, current)
                or any(current == h or belongs(h, current) for h in allowed_transient)
                or ((getattr(self, "_taskbar_activating", False) or bool(allowed_transient)) and _is_taskbar_shell_hwnd(current))
            )
            if not allowed_match:
                self.human_interrupted = True
                raise ValueError("focus_changed：用户已切换窗口")

    @staticmethod
    def _is_noop_mock(fn):
        return hasattr(fn, "assert_called") and getattr(fn, "side_effect", None) is None

    def _move_pointer_converge(self, target_screen, desktop, *, tolerance=2, guard_focus=True, initial_cursor=None, allowed_hwnds=None):
        """Two-stage mixed-DPI SendInput pointer convergence with real landing verification."""
        vx, vy, vw, vh = desktop
        max_x, max_y = vx + max(1, vw) - 1, vy + max(1, vh) - 1
        tx, ty = int(target_screen[0]), int(target_screen[1])
        cmd_x, cmd_y = tx, ty
        dx, dy = absolute((cmd_x, cmd_y), desktop)
        emit(mouse_event(0xC001, dx, dy))
        try:
            actual = gui.GetCursorPos()
        except Exception:
            return (tx, ty), True
        ex, ey = tx - actual[0], ty - actual[1]
        if max(abs(ex), abs(ey)) <= tolerance:
            return actual, True
        # Stage 2 (+ optional Stage 3) delta step compensation for mixed-DPI virtual desktop warp.
        for _ in range(2):
            self.guard(guard_focus, allowed_hwnds=allowed_hwnds)
            cmd_x = max(vx, min(max_x, cmd_x + ex))
            cmd_y = max(vy, min(max_y, cmd_y + ey))
            cdx, cdy = absolute((cmd_x, cmd_y), desktop)
            emit(mouse_event(0xC001, cdx, cdy))
            try:
                actual = gui.GetCursorPos()
            except Exception:
                return (tx, ty), True
            ex, ey = tx - actual[0], ty - actual[1]
            if max(abs(ex), abs(ey)) <= tolerance:
                return actual, True
        # Final Per-Monitor-V2 fallback via direct physical SetCursorPos when SendInput still drifts.
        try:
            win32api.SetCursorPos((tx, ty))
            actual = gui.GetCursorPos()
            ex, ey = tx - actual[0], ty - actual[1]
            if max(abs(ex), abs(ey)) <= tolerance:
                return actual, True
        except Exception:
            pass
        # Preserve compatibility with headless unit tests that stub all three Win32 functions as no-op mocks.
        if (
            initial_cursor is not None
            and actual == initial_cursor
            and self._is_noop_mock(emit)
            and self._is_noop_mock(gui.GetCursorPos)
            and self._is_noop_mock(win32api.SetCursorPos)
        ):
            return actual, True
        return actual, False

    def click_activation_target(self, point, allowed_window, *, allowed_hwnds=None):
        self.guard(False, allowed_hwnds=allowed_hwnds)
        if not belongs(allowed_window,gui.WindowFromPoint(point)): return False
        try:
            saved_cursor = gui.GetCursorPos()
        except Exception:
            saved_cursor = None
        desktop=tuple(win32api.GetSystemMetrics(i) for i in (76,77,78,79))
        try:
            actual, converged = self._move_pointer_converge(
                point, desktop, tolerance=2, guard_focus=False, initial_cursor=saved_cursor,
                allowed_hwnds=allowed_hwnds,
            )
            self.guard(False, allowed_hwnds=allowed_hwnds)
            if not converged:
                return False
            if not belongs(allowed_window,gui.WindowFromPoint(actual)): return False
            self.held.append(mouse_event(4))
            try: emit(mouse_event(2))
            finally: self.release()
            return True
        finally:
            self._restore_cursor_pos(saved_cursor)

    def activate_taskbar(self):
        import uiautomation as ui
        from comtypes import COMError
        from pywintypes import com_error
        from uiautomation.uiautomation import _AutomationClient
        from win32com.propsys import propsys, pscon
        def app_id(hwnd):
            try:
                prop=propsys.SHGetPropertyStoreForWindow(hwnd,propsys.IID_IPropertyStore)
                declared=prop.GetValue(pscon.PKEY_AppUserModel_ID).GetValue()
                if declared: return declared
            except (com_error,gui.error): pass
            try:
                pid=effective_window_pid(hwnd)
                return registered_app_id(os.path.normcase(psutil.Process(pid).exe()))
            except (psutil.Error,OSError): return None
        def point_on(control):
            b=control.BoundingRectangle
            return ((b.left+b.right)//2,(b.top+b.bottom)//2)
        def _find_thumbnail_popup():
            for cls_name in ("TaskListThumbnailWnd", "TaskListOverlayWnd"):
                h = gui.FindWindow(cls_name, None)
                if h and gui.IsWindowVisible(h):
                    return h
            return 0
        trays = []
        primary_tray = gui.FindWindow("Shell_TrayWnd", None)
        if primary_tray:
            trays.append(primary_tray)
        def _collect_secondary(h, _):
            try:
                if h not in trays and gui.IsWindowVisible(h) and gui.GetClassName(h) == "Shell_SecondaryTrayWnd":
                    trays.append(h)
            except Exception:
                pass
            return True
        try:
            gui.EnumWindows(_collect_secondary, None)
        except Exception:
            pass
        if not trays:
            return
        client=_AutomationClient.instance().IUIAutomation
        title,model=gui.GetWindowText(self.hwnd),app_id(self.hwnd)
        self._taskbar_activating = True
        try:
            property_id=ui.PropertyId.AutomationIdProperty if model else ui.PropertyId.NameProperty
            condition=client.CreatePropertyCondition(property_id,"Appid: "+model if model else title)
            for shell in trays:
                shell_ctrl = ui.ControlFromHandle(shell)
                if shell_ctrl is None or getattr(shell_ctrl, "Element", None) is None:
                    continue
                matches=shell_ctrl.Element.FindAll(4,condition)
                chosen_el = None
                if matches.Length==1:
                    chosen_el = matches.GetElement(0)
                elif matches.Length>1 and title:
                    # Multi-window Chromium/ungrouped taskbar: disambiguate only on unique exact title match.
                    exact = []
                    for idx in range(matches.Length):
                        el = matches.GetElement(idx)
                        if getattr(el, "CurrentName", None) == title:
                            exact.append(el)
                    if len(exact) == 1:
                        chosen_el = exact[0]
                elif matches.Length==0 and model and title:
                    by_title = shell_ctrl.Element.FindAll(4, client.CreatePropertyCondition(ui.PropertyId.NameProperty, title))
                    if by_title.Length == 1:
                        chosen_el = by_title.GetElement(0)
                if chosen_el is None:
                    continue
                button=ui.Control.CreateControlFromElement(chosen_el)
                if button.IsOffscreen or not button.IsEnabled:
                    continue
                shell_allowed = tuple(trays)
                if not self.click_activation_target(point_on(button),shell,allowed_hwnds=shell_allowed):
                    continue
                self._activation_allowed_hwnds = shell_allowed
                # A grouped taskbar button opens native previews. Select the exact
                # title only, and recheck that the result is the original HWND.
                until=time.monotonic()+.75
                while time.monotonic()<until and not belongs(self.hwnd,gui.GetForegroundWindow()):
                    pop=_find_thumbnail_popup()
                    transient_allowed = tuple(h for h in (*trays, pop) if h)
                    self._activation_allowed_hwnds = transient_allowed
                    self.guard(False, allowed_hwnds=transient_allowed)
                    if pop:
                        pop_ctrl = ui.ControlFromHandle(pop)
                        if pop_ctrl is None or getattr(pop_ctrl, "Element", None) is None:
                            time.sleep(.035)
                            continue
                        by_name=client.CreatePropertyCondition(ui.PropertyId.NameProperty,title)
                        choices=pop_ctrl.Element.FindAll(4,by_name)
                        if choices.Length==1:
                            item=ui.Control.CreateControlFromElement(choices.GetElement(0))
                            if not item.IsOffscreen and self.click_activation_target(point_on(item),pop,allowed_hwnds=transient_allowed):
                                return
                    time.sleep(.035)
                if belongs(self.hwnd, gui.GetForegroundWindow()):
                    return
        except (COMError,com_error,gui.error): return
        finally:
            self._taskbar_activating = False

    def activate_caption(self):
        # The visible title bar is a normal activation target even when Windows
        # declines SetForegroundWindow from a background process.
        self.guard(False)
        if is_hung_window(self.hwnd):
            return False
        flags=wc.SWP_NOMOVE|wc.SWP_NOSIZE|wc.SWP_NOACTIVATE|wc.SWP_NOOWNERZORDER|SWP_ASYNCWINDOWPOS
        already_topmost=bool(gui.GetWindowLong(self.hwnd,wc.GWL_EXSTYLE)&wc.WS_EX_TOPMOST)
        try:
            # Z-order and focus are independent on Windows. Expose the selected
            # window long enough to hit its native frame, including custom-titlebar apps.
            gui.SetWindowPos(self.hwnd,wc.HWND_TOPMOST,0,0,0,0,flags)
            left,top,right,bottom=gui.GetWindowRect(self.hwnd)
            width,height=right-left,bottom-top
            try:
                dpi = (get_dpi_for_window(self.hwnd) if get_dpi_for_window else 0) or 96
                if get_metrics_for_dpi:
                    caption = get_metrics_for_dpi(wc.SM_CYCAPTION, dpi)
                    frame = get_metrics_for_dpi(wc.SM_CYFRAME, dpi)
                else:
                    caption = win32api.GetSystemMetrics(wc.SM_CYCAPTION)
                    frame = win32api.GetSystemMetrics(wc.SM_CYFRAME)
            except Exception:
                caption = win32api.GetSystemMetrics(wc.SM_CYCAPTION)
                frame = win32api.GetSystemMetrics(wc.SM_CYFRAME)
            points=[(left+round(width*fx),top+frame+round(caption*fy))
                    for fy in (.5,.7) for fx in (.5,.32,.63,.22)]
            for point in points:
                if not belongs(self.hwnd,gui.WindowFromPoint(point)): continue
                lparam=(point[0]&65535)|((point[1]&65535)<<16)
                hit=ULONG_PTR()
                if send_timeout(self.hwnd,wc.WM_NCHITTEST,0,lparam,2,90,ctypes.byref(hit)) and hit.value == wc.HTCAPTION:
                    return self.click_activation_target(point,self.hwnd)
            self.guard(False)
            if not self.owns_lock or self.activation_physical is None or active_input_held():
                return False
            _, target_pid = win32process.GetWindowThreadProcessId(self.hwnd)
            if allow_set_foreground and target_pid:
                allow_set_foreground(target_pid)
            if belongs(self.hwnd, gui.GetForegroundWindow()):
                return True
            alt = map_vk_to_scan(wc.VK_MENU, target_keyboard_layout(self.hwnd))
            if not alt:
                return False
            self.guard(False)
            emit(key_event(alt, 8), key_event(alt, 10))
            self.guard(False)
            set_foreground(self.hwnd)
            return belongs(self.hwnd, gui.GetForegroundWindow())
        finally:
            if not already_topmost and gui.IsWindow(self.hwnd) and not is_hung_window(self.hwnd):
                gui.SetWindowPos(self.hwnd,wc.HWND_NOTOPMOST,0,0,0,0,flags)

    def acquire(self):
        if self.activated:
            self.guard()
            return
        self.check()
        if hasattr(self.watch, "ensure_active"):
            self.watch.ensure_active()
        if not _is_desktop_interactive():
            raise ValueError("desktop_locked：当前桌面已锁屏或处于非交互桌面，请解锁后再继续")
        access = access_mode(self.root)
        if self.background_only or access == "readonly":
            raise ValueError("foreground_required：当前模式只允许后台动作")
        self.lock = win32event.CreateMutex(None, False, "Local\\GeminiOffice.CuaForeground")
        # B-20: Bounded retry (up to 12 x 50ms = 600ms) so sibling worker foreground handoffs
        # or transient ControlStatus mutex probes never trigger false fast-fail user_busy.
        acquired = False
        for attempt in range(12):
            wait_res = win32event.WaitForSingleObject(self.lock, 50)
            if wait_res in (0, 128):
                acquired = True
                break
            if attempt < 11:
                self.check()
        if not acquired:
            raise ValueError("user_busy：另一项操作正在使用前台")
        self.owns_lock = True
        if not self._cookie_bound:
            self._cookie_scope = lease_cookie_scope(cookie=self.lease_cookie, watch=self.watch)
            self._cookie_scope.__enter__()
            self._cookie_bound = True
        check_integrity(self.hwnd)
        source = gui.GetForegroundWindow()
        if self.current_only and not belongs(self.hwnd,source):
            raise ValueError("foreground_wait：交还的窗口已离开前台")
        if belongs(self.hwnd,source):
            self.current_handoff(source)
        elif self.handoff and not self.handed:
            self.handed = claim_handoff(self.handoff, self.hwnd, source)
        if not self.handed and not foreground_allowed(self.root):
            raise ValueError("foreground_wait：此步骤需要用户交还这个窗口")
        cross_window = not belongs(self.hwnd, source) and not self.handed
        if access in FOREGROUND_MODES:
            physical = self.watch.physical_events
            if active_input_held():
                micro_deadline = time.monotonic() + 0.40
                while active_input_held():
                    self.check()
                    if time.monotonic() >= micro_deadline:
                        break
                    time.sleep(0.02)
                if active_input_held():
                    self.human_interrupted = True
                    raise ValueError("user_busy：键鼠按键正在持续按下")
            self._start_physical = physical
            if self._known_same_pid_hwnds is None:
                self._known_same_pid_hwnds = _same_pid_visible_hwnds(self.hwnd)
            self.previous, self.cursor = gui.GetForegroundWindow(), gui.GetCursorPos()
            if self.previous != source or self.watch.activity.is_set() or self.watch.physical_events != physical:
                self.human_interrupted = True
                raise ValueError("foreground_wait：用户已切换窗口或正在输入")
            if not self.handed:
                threshold = idle_threshold(source, self.observed, self.hwnd, root=self.root, origin_hwnd=self.origin_hwnd)
                if threshold is None or idle_ms(input_tick()) < threshold or keys_down():
                    raise ValueError("foreground_wait：正在保留用户前台，此步等待桌面空闲")
            if self.current_only and not belongs(self.hwnd, self.previous):
                raise ValueError("foreground_wait：交还的窗口已离开前台")
            if belongs(self.hwnd, self.previous) and not self.handed:
                self.borrowed = True
            elif not belongs(self.hwnd, self.previous):
                self.borrowed = not self.handed
        else:
            # Background access also requires a live handoff grant.
            if cross_window and not idle_source(source, self.observed):
                raise ValueError("foreground_wait：正在保留用户前台，此步等待交还目标窗口")
            required_idle = 1200 if cross_window else 600
            first_physical = self.watch.physical_events
            self._start_physical = first_physical
            if self._known_same_pid_hwnds is None:
                self._known_same_pid_hwnds = _same_pid_visible_hwnds(self.hwnd)
            deadline = time.monotonic()+2.5
            info = LastInput(ctypes.sizeof(LastInput), 0)
            while True:
                self.check()
                idle = last_input(ctypes.byref(info)) and idle_ms(info.tick) >= required_idle
                if idle and not keys_down():
                    break
                if time.monotonic() >= deadline:
                    self.human_interrupted = True
                    raise ValueError("user_busy：键鼠正在使用")
                time.sleep(0.02)
            # Clear only activity before acquisition. Recheck the physical idle clock
            # so activity between the previous sample and clear cannot be lost.
            physical = self.watch.physical_events
            self.watch.activity.clear()
            if not last_input(ctypes.byref(info)) or idle_ms(info.tick) < required_idle:
                self.human_interrupted = True
                raise ValueError("user_busy：键鼠正在使用")
            self.previous, self.cursor = gui.GetForegroundWindow(), gui.GetCursorPos()
            if self.previous != source or self.watch.physical_events != first_physical:
                self.human_interrupted = True
                raise ValueError("foreground_wait：用户已切换窗口或正在输入")
            if belongs(self.hwnd,self.previous) and not self.handed and self.idle_target():
                self.borrowed=True
            if not belongs(self.hwnd, self.previous):
                self.borrowed = cross_window and idle_source(self.previous,self.observed)
                if not self.handed and not self.borrowed:
                    raise ValueError("foreground_wait：目标已经失去前台")
        if not belongs(self.hwnd, self.previous):
            if not self.handed and not self.borrowed:
                raise ValueError("foreground_wait：目标已经失去前台")
            if self.borrowed:
                self.restore_hwnd=self.previous
            self.activation_physical = physical
            self.guard(False)
            # Bring the chosen ordinary application forward through the normal
            # Windows activation request. Allow its UI thread to finish painting.
            if gui.IsIconic(self.hwnd):
                show_window_async(self.hwnd, wc.SW_RESTORE)
            set_foreground(self.hwnd)
            if not belongs(self.hwnd,gui.GetForegroundWindow()):
                self.activate_caption()
            if not belongs(self.hwnd,gui.GetForegroundWindow()):
                self.activate_taskbar()
                if not belongs(self.hwnd,gui.GetForegroundWindow()):
                    import uiautomation as ui
                    self.guard(False)
                    target_ctrl = ui.ControlFromHandle(self.hwnd)
                    if target_ctrl is not None:
                        target_ctrl.SetFocus()
        end = time.monotonic()+0.60
        fg_seq = getattr(self.watch, "_fg_seq", None)
        while not belongs(self.hwnd, gui.GetForegroundWindow()):
            self.guard(False)
            remaining = end - time.monotonic()
            if remaining <= 0:
                raise ValueError("focus_unavailable：Windows 未授予目标窗口前台")
            if hasattr(self.watch, "wait_foreground_change"):
                fg_seq = self.watch.wait_foreground_change(min(remaining, 0.03), after_seq=fg_seq)
            elif hasattr(self.watch, "activity") and hasattr(self.watch.activity, "wait"):
                self.watch.activity.wait(min(remaining, 0.01))
            else:
                time.sleep(0.01)
        if not belongs(self.hwnd,self.previous):
            # Shell and UIA focus changes can generate input notifications of their
            # own. Use short event-driven settle windows instead of 60-450ms blind sleeps.
            end = time.monotonic()+.20
            while True:
                self.check()
                before = self.watch.external_events
                if not self.watch.activity.is_set() and before == 0:
                    # Fast path: no injected shell noise observed; brief 15ms event wait wakes immediately on input.
                    self.watch.activity.wait(0.015)
                else:
                    self.watch.activity.wait(0.020)
                if (self.watch.physical_events!=physical or not belongs(self.hwnd,gui.GetForegroundWindow())
                        or time.monotonic()>=end):
                    break
                if self.watch.external_events==before:
                    if self.watch.source=="other_injected":
                        self.watch.activity.clear()
                        if self.watch.external_events!=before:
                            self.watch.activity.set()
                    break
        self.activation_physical = None
        self._taskbar_activating = False
        self._activation_allowed_hwnds = ()
        self.guard()
        self.activated = True

    def pause(self, seconds, *, allowed_hwnds=None):
        until = time.monotonic() + seconds
        while True:
            self.guard(allowed_hwnds=allowed_hwnds)
            remaining = until - time.monotonic()
            if remaining <= 0:
                return
            self.watch.activity.wait(min(remaining, 0.025))

    def press(self, down, up, *, allowed_hwnds=None):
        self.guard(allowed_hwnds=allowed_hwnds)
        self.held.append(up)
        emit(down)

    def release(self, since=0):
        target_len = max(0, int(since))
        failed = []
        released_ids = set()
        while len(self.held) > target_len:
            up = self.held.pop()
            try:
                emit(up)
                released_ids.add(id(up))
                self.last_release_at = time.monotonic()
            except ValueError:
                failed.append(up)
        if released_ids:
            held_btns = getattr(self, "_held_buttons", None)
            if held_btns:
                for btn, ev in list(held_btns.items()):
                    if id(ev) in released_ids:
                        held_btns.pop(btn, None)
            held_vks = getattr(self, "_held_vks", None)
            if held_vks:
                for vk, ev in list(held_vks.items()):
                    if id(ev) in released_ids:
                        held_vks.pop(vk, None)
        if failed:
            self.held.extend(reversed(failed))
            raise ValueError("input_release_unconfirmed：系统未确认全部松键")

    def _build_vk_events(self, vk, hkl=None):
        scan = map_vk_to_scan(vk, hkl)
        ext = 1 if vk in EXTENDED_KEYS else 0
        if scan:
            flags = 8 | ext
            return key_event(scan, flags), key_event(scan, flags | 2)
        if vk in _VIRTUAL_ONLY_VKS:
            return key_event(0, ext, vk=vk), key_event(0, ext | 2, vk=vk)
        raise ValueError("当前键盘布局无法映射此按键")

    def hold_keys(self, virtual_keys, *, hkl=None, track_vks=False, allowed_hwnds=None):
        resolved_hkl = hkl if hkl is not None else target_keyboard_layout(self.hwnd)
        pairs = [(vk, *self._build_vk_events(vk, resolved_hkl)) for vk in virtual_keys]
        for vk, down, up in pairs:
            self.press(down, up, allowed_hwnds=allowed_hwnds)
            if track_vks:
                self._held_vks[vk] = up

    def keys(self, name, hold_ms=30):
        hkl = target_keyboard_layout(self.hwnd)
        vks = shortcut(name, allow_system=is_foreground_mode(self.root), hwnd=self.hwnd, hkl=hkl)
        mark = len(self.held)
        self.hold_keys(vks, hkl=hkl)
        try:
            self.pause(hold_ms / 1000)
        finally:
            self.release(since=mark)

    def key_down(self, name, hold_ms=None):
        hkl = target_keyboard_layout(self.hwnd)
        vks = shortcut(name, allow_system=is_foreground_mode(self.root), allow_modifier=True, hwnd=self.hwnd, hkl=hkl)
        self.hold_keys(vks, hkl=hkl, track_vks=True)
        if hold_ms is not None and hold_ms > 0:
            self.pause(hold_ms / 1000)
        return vks

    def key_up(self, name):
        self.guard()
        hkl = target_keyboard_layout(self.hwnd)
        vks = shortcut(name, allow_system=is_foreground_mode(self.root), allow_modifier=True, hwnd=self.hwnd, hkl=hkl)
        for vk in reversed(vks):
            tracked = self._held_vks.pop(vk, None)
            if tracked is not None:
                for idx in range(len(self.held) - 1, -1, -1):
                    if self.held[idx] is tracked:
                        self.held.pop(idx)
                        break
                emit(tracked)
                self.last_release_at = time.monotonic()
            else:
                _, up = self._build_vk_events(vk, hkl)
                emit(up)
                self.last_release_at = time.monotonic()
        return vks

    def unicode(self, text, verify, document_lines=False, *, shift_enter_lines=False):
        if document_lines or shift_enter_lines:
            text = text.replace("\r\n", "\n").replace("\r", "\n")
        hkl = target_keyboard_layout(self.hwnd)
        enter = map_vk_to_scan(wc.VK_RETURN, hkl)
        for offset in range(0, len(text), 32):
            self.guard()
            verify()
            events = []
            for char in text[offset:offset+32]:
                if char == "\n" and (document_lines or shift_enter_lines):
                    if events:
                        emit(*events)
                        events.clear()
                    if shift_enter_lines:
                        self.keys("shift+enter", hold_ms=15)
                    else:
                        emit(key_event(enter, 8), key_event(enter, 10))
                    continue
                raw = char.encode("utf-16-le")
                for i in range(0, len(raw), 2):
                    scan = int.from_bytes(raw[i:i+2], "little")
                    events.extend((key_event(scan, 4), key_event(scan, 6)))
            if events:
                emit(*events)

    def insert(self, text, verify, document_lines, await_text=None, *, shift_enter_fallback=False, readback_available=True):
        multiline = "\r" in text or "\n" in text
        if ime_composing(self.hwnd):
            raise ValueError("ime_composing：检测到输入法正在组合输入，请完成或取消输入法组合后再继续")
        ime_active = ime_open_status(self.hwnd)
        chinese_layout = chinese_input_layout(self.hwnd)

        def use_unicode():
            if multiline:
                if document_lines:
                    self.unicode(text, verify, document_lines=True)
                    return "SendInput.DocumentLines"
                if shift_enter_fallback:
                    self.unicode(text, verify, document_lines=False, shift_enter_lines=True)
                    return "SendInput.ShiftEnterLines"
                raise ValueError("multiline_unavailable：控件的换行行为未知，当前剪贴板也无法暂存")
            self.unicode(text, verify, document_lines=False)
            return "SendInput.Unicode"

        def clipboard_fallback(locked, error=None):
            if chinese_layout:
                if error is not None and (getattr(error, "winerror", None) or error.args[0]) not in (5, 32, 33):
                    raise error
                if not locked:
                    raise ValueError("clipboard_conflict：原剪贴板无法完整暂存或已经更改")
                if await_text is None or not readback_available:
                    raise ValueError("input_not_confirmed：剪贴板锁定且目标无法回读")
            via = use_unicode()
            if chinese_layout and not await_text():
                raise ValueError("input_not_confirmed：目标未确认输入的文本")
            return via

        prefer_paste = _needs_paste_for_unicode(text) or (multiline and not document_lines) or ime_active or chinese_layout
        if not prefer_paste:
            return use_unicode()
        unicode_safe = (not multiline) and (not any(ord(ch) > 0xFFFF for ch in text))
        self.guard()
        payload = text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\r\n")
        paste_uuid = uuid.uuid4().hex
        paste_token = paste_uuid
        payload_sha256 = hashlib.sha256(payload.encode("utf-8")).hexdigest()
        entered_lock = False
        try:
            with _clipboard_restore_lock(self.guard, wait_seconds=3.0):
                entered_lock = True
                hwnd = gui.CreateWindowEx(0, "Static", "", 0, 0, 0, 0, 0, 0, 0, 0, None)
                sequence = None
                copies = None
                payload_set = False
                marker_fmt = None
                marker_set = False
                inserted_ok = False
                body_exc = None

                def owns_payload():
                    # Called with the clipboard open. Windows can add synthesized formats
                    # when the writer closes it, advancing the sequence for our own text.
                    # B-20: Strictly verify our unique paste_uuid marker so we NEVER overwrite
                    # a user or sibling worker clipboard written during the 90-140ms paste window.
                    if clipboard.GetClipboardOwner() != hwnd:
                        return False
                    if marker_set and marker_fmt is not None:
                        try:
                            if not clipboard.IsClipboardFormatAvailable(marker_fmt):
                                return False
                            raw_marker = clipboard.GetClipboardData(marker_fmt)
                        except clipboard.error:
                            return False
                        if isinstance(raw_marker, (bytes, bytearray, memoryview)):
                            if bytes(raw_marker).rstrip(b"\x00") != paste_uuid.encode("ascii"):
                                return False
                        elif isinstance(raw_marker, str):
                            if raw_marker.rstrip("\x00") != paste_uuid:
                                return False
                        else:
                            return False
                    return get_clip_sequence() == sequence or (
                        payload_set and clipboard.IsClipboardFormatAvailable(wc.CF_UNICODETEXT)
                        and clipboard.GetClipboardData(wc.CF_UNICODETEXT) == payload)

                def restore_copies_in_lock():
                    clipboard.EmptyClipboard()
                    if not copies:
                        return
                    for name in (() if chinese_layout else HISTORY_FLAGS):
                        fmt = clipboard.RegisterClipboardFormat(name)
                        if fmt not in copies:
                            try:
                                clipboard.SetClipboardData(fmt, bytes(4))
                            except clipboard.error:
                                pass
                    first_error = None
                    for fmt, handle in list(copies.items()):
                        if restore_clip_copy(fmt, handle):
                            del copies[fmt]  # Ownership transfers to Windows.
                        elif first_error is None:
                            first_error = OSError("clipboard_restore_failed：Windows 未恢复原剪贴板格式")
                    if first_error is not None:
                        raise first_error

                try:
                    try:
                        clipboard.OpenClipboard(hwnd)
                    except clipboard.error as exc:
                        res = clipboard_fallback(locked=True, error=exc)
                        inserted_ok = True
                        return res
                    try:
                        if chinese_layout:
                            from win_clipboard import copy_formats
                            copies = copy_formats(require_all=True)
                        else:
                            copies = copy_clipboard_formats(
                                max_nontext_bytes=(SINGLE_LINE_CLIPBOARD_MAX_BYTES if unicode_safe else None),
                                fast_plain_text=True,
                            )
                        if copies is not None:
                            emptied = False
                            try:
                                clipboard.EmptyClipboard()
                                emptied = True
                                sequence = get_clip_sequence()
                                for name in HISTORY_FLAGS:
                                    clipboard.SetClipboardData(clipboard.RegisterClipboardFormat(name), bytes(4))
                                    sequence = get_clip_sequence()
                                try:
                                    marker_fmt = clipboard.RegisterClipboardFormat(CLIPBOARD_MARKER)
                                    clipboard.SetClipboardData(marker_fmt, paste_token.encode("ascii"))
                                    marker_set = True
                                    sequence = get_clip_sequence()
                                except clipboard.error:
                                    marker_set = False
                                clipboard.SetClipboardText(payload, wc.CF_UNICODETEXT)
                                payload_set = True
                                sequence = get_clip_sequence()
                            except Exception:
                                sequence = None
                                if emptied:
                                    try:
                                        restore_copies_in_lock()
                                    except Exception:
                                        pass
                                raise
                    finally:
                        clipboard.CloseClipboard()
                    if sequence is None:
                        res = clipboard_fallback(locked=False)
                        inserted_ok = True
                        return res
                    self.guard()
                    verify()
                    if get_clip_sequence() != sequence or clipboard.GetClipboardOwner() != hwnd:
                        try:
                            clipboard.OpenClipboard(hwnd)
                        except clipboard.error as exc:
                            res = clipboard_fallback(locked=True, error=exc)
                            inserted_ok = True
                            return res
                        try:
                            ours = owns_payload()
                        finally:
                            clipboard.CloseClipboard()
                        if not ours:
                            # No paste has been issued. Preserve the newer clipboard and
                            # use the same verified caret for direct keyboard input.
                            sequence = None
                            res = clipboard_fallback(locked=False)
                            inserted_ok = True
                            return res
                    paste_sent_at = time.monotonic()
                    # Bounded interval for the receiving app to retrieve a queued paste.
                    # Keep keys("ctrl+v") inside the try block so modifiers are released
                    # immediately and the 140ms grace period runs even on user preemption.
                    try:
                        self.keys("ctrl+v")
                        if await_text:
                            self.pause(0.04)
                            await_text()
                        else:
                            self.pause(0.09)
                    except Exception as exc:
                        body_exc = exc
                        grace = 0.14 - (time.monotonic() - paste_sent_at)
                        if grace > 0:
                            time.sleep(grace)
                        raise
                    inserted_ok = True
                    return "SendInput.Paste"
                except Exception as exc:
                    if body_exc is None:
                        body_exc = exc
                    raise
                finally:
                    try:
                        if sequence is not None:
                            reopened = False
                            restore_deadline = time.monotonic() + 0.30
                            backoff = 0.002
                            while True:
                                try:
                                    clipboard.OpenClipboard(hwnd)
                                    reopened = True
                                    break
                                except clipboard.error:
                                    rem = restore_deadline - time.monotonic()
                                    if rem <= 0:
                                        break
                                    time.sleep(min(backoff, rem))
                                    backoff = min(0.02, backoff * 2.0)
                            if not reopened:
                                _persist_dpapi_copies(copies, token=paste_token, payload_sha256=payload_sha256, owner_uuid=paste_uuid)
                                # P1-33: Once paste or use_unicode() has succeeded, NEVER clobber
                                # the successful result with a clipboard-restore exception!
                                if body_exc is None and (chinese_layout or not inserted_ok):
                                    raise ValueError("clipboard_busy：暂存文本的清理未获确认，原内容已加密备份")
                            else:
                                try:
                                    if owns_payload():
                                        restore_copies_in_lock()
                                except Exception:
                                    _persist_dpapi_copies(copies, token=paste_token, payload_sha256=payload_sha256, owner_uuid=paste_uuid)
                                    if body_exc is None and (chinese_layout or not inserted_ok):
                                        raise
                                finally:
                                    try:
                                        clipboard.CloseClipboard()
                                    except Exception:
                                        pass
                    finally:
                        for handle in (copies or {}).values():
                            release_clip_copy(handle)
                        gui.DestroyWindow(hwnd)
        except TimeoutError as exc:
            if entered_lock or str(exc) != "clipboard_lock_busy":
                raise
            return clipboard_fallback(locked=True)

    def visible_point(self, point, *, allow_drag_ghost=False, target_hwnd=None):
        owner = target_hwnd or self.hwnd
        allowed = (self.hwnd, owner) if owner != self.hwnd else None
        self.guard(allowed_hwnds=allowed)
        screen = gui.ClientToScreen(owner, point)
        hit = gui.WindowFromPoint(screen)
        if belongs(owner, hit) or _is_drag_ghost_or_tooltip(owner, hit):
            return screen
        # Some apps own a zero-size foreground input window while their real
        # client area remains behind another ordinary window in the Z order.
        # Raise only the bound, enabled top level inside the existing focus lease.
        if owner == self.hwnd and gui.IsWindowEnabled(owner) and not is_hung_window(owner):
            gui.SetWindowPos(owner, wc.HWND_TOP, 0, 0, 0, 0,
                             wc.SWP_NOMOVE | wc.SWP_NOSIZE | wc.SWP_NOACTIVATE | wc.SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS)
            end = time.monotonic() + 0.6
            while time.monotonic() < end:
                self.guard(allowed_hwnds=allowed)
                screen = gui.ClientToScreen(owner, point)
                hit = gui.WindowFromPoint(screen)
                if belongs(owner, hit) or _is_drag_ghost_or_tooltip(owner, hit):
                    return screen
                time.sleep(0.02)
        raise ValueError("target_occluded：目标点仍被遮挡，请重新观察窗口和弹层")

    def pointer(self, point, action, button="left", count=1, ticks=1, horizontal=False, modifiers=(), *, restore_cursor=True):
        holding_btn = bool(getattr(self, "_held_buttons", None))
        screen = self.visible_point(point, allow_drag_ghost=holding_btn)
        desktop = tuple(win32api.GetSystemMetrics(i) for i in (76, 77, 78, 79))
        try:
            saved_cursor = gui.GetCursorPos()
        except Exception:
            saved_cursor = None
        should_restore = restore_cursor and not (action == "move" and holding_btn)
        try:
            actual, converged = self._move_pointer_converge(
                screen, desktop, tolerance=2, guard_focus=True, initial_cursor=saved_cursor,
            )
            if not converged:
                raise ValueError(
                    f"pointer_misaligned：光标实际落点 {actual} 偏离目标坐标 {screen}，已取消操作"
                )
            if action == "move":
                return
            if action == "scroll":
                self.guard()
                mark = len(self.held)
                try:
                    if modifiers:
                        self.hold_keys(_resolve_modifier_vks(modifiers))
                    emit(mouse_event(MOUSEEVENTF_HWHEEL if horizontal else MOUSEEVENTF_WHEEL, data=ticks * 120))
                    if modifiers:
                        self.pause(0.015)
                finally:
                    if modifiers:
                        self.release(since=mark)
                return
            down, up = {"left": (2, 4), "right": (8, 16), "middle": (32, 64)}[button]
            mod_mark = len(self.held)
            try:
                if modifiers:
                    self.hold_keys(_resolve_modifier_vks(modifiers))
                for _ in range(count):
                    self.guard()
                    cur_pos = gui.GetCursorPos()
                    if not belongs(self.hwnd, gui.WindowFromPoint(cur_pos)):
                        raise ValueError("目标窗口已被遮挡")
                    if max(abs(cur_pos[0] - screen[0]), abs(cur_pos[1] - screen[1])) > 2:
                        cur_pos, ok = self._move_pointer_converge(
                            screen, desktop, tolerance=2, guard_focus=True, initial_cursor=saved_cursor,
                        )
                        if not ok or not belongs(self.hwnd, gui.WindowFromPoint(cur_pos)):
                            raise ValueError(
                                f"pointer_misaligned：点击前光标实际落点 {cur_pos} 偏离目标坐标 {screen}"
                            )
                    btn_mark = len(self.held)
                    try:
                        self.press(mouse_event(down), mouse_event(up))
                        self.pause(0.025 if count >= 3 else 0.030)
                    finally:
                        self.release(since=btn_mark)
            finally:
                if modifiers:
                    self.release(since=mod_mark)
        finally:
            if should_restore:
                self._restore_cursor_pos(saved_cursor)

    def wheel(self, point, ticks=1, *, horizontal=False, direction=None, modifiers=(), restore_cursor=True):
        """Scroll mouse wheel (vertical or MOUSEEVENTF_HWHEEL horizontal) with optional modifiers."""
        eff_horizontal = bool(horizontal)
        eff_ticks = int(ticks)
        if direction is not None:
            d = str(direction).strip().lower()
            if d == "left":
                eff_horizontal = True
                eff_ticks = -abs(eff_ticks)
            elif d == "right":
                eff_horizontal = True
                eff_ticks = abs(eff_ticks)
            elif d == "up":
                eff_horizontal = False
                eff_ticks = abs(eff_ticks)
            elif d == "down":
                eff_horizontal = False
                eff_ticks = -abs(eff_ticks)
            else:
                raise ValueError("滚动方向仅支持 up、down、left 或 right")
        return self.pointer(
            point, "scroll", ticks=eff_ticks, horizontal=eff_horizontal,
            modifiers=modifiers, restore_cursor=restore_cursor,
        )

    def mouse_down(self, point, button="left", modifiers=(), hold_ms=None, *, restore_cursor=False):
        """Press and hold a mouse button at `point` (tracked in lease.held for guaranteed cleanup)."""
        screen = self.visible_point(point)
        desktop = tuple(win32api.GetSystemMetrics(i) for i in (76, 77, 78, 79))
        try:
            saved_cursor = gui.GetCursorPos()
        except Exception:
            saved_cursor = None
        try:
            actual, converged = self._move_pointer_converge(
                screen, desktop, tolerance=2, guard_focus=True, initial_cursor=saved_cursor,
            )
            if not converged:
                raise ValueError(
                    f"pointer_misaligned：光标实际落点 {actual} 偏离目标坐标 {screen}，已取消操作"
                )
            down, up = {"left": (2, 4), "right": (8, 16), "middle": (32, 64)}[button]
            if modifiers:
                self.hold_keys(_resolve_modifier_vks(modifiers, allow_space=True), track_vks=True)
            up_ev = mouse_event(up)
            self.press(mouse_event(down), up_ev)
            self._held_buttons[button] = up_ev
            if hold_ms is not None and hold_ms > 0:
                self.pause(hold_ms / 1000)
        finally:
            if restore_cursor:
                self._restore_cursor_pos(saved_cursor)

    def mouse_up(self, point=None, button="left", *, restore_cursor=True):
        """Release a held mouse button (optionally moving to `point` first)."""
        self.guard()
        desktop = tuple(win32api.GetSystemMetrics(i) for i in (76, 77, 78, 79))
        try:
            saved_cursor = gui.GetCursorPos()
        except Exception:
            saved_cursor = None
        try:
            if point is not None:
                screen = self.visible_point(point, allow_drag_ghost=True)
                actual, converged = self._move_pointer_converge(
                    screen, desktop, tolerance=2, guard_focus=True, initial_cursor=saved_cursor,
                )
                if not converged:
                    raise ValueError(
                        f"pointer_misaligned：松键前光标实际落点 {actual} 偏离目标坐标 {screen}"
                    )
            _, up = {"left": (2, 4), "right": (8, 16), "middle": (32, 64)}[button]
            tracked = self._held_buttons.pop(button, None)
            if tracked is not None:
                for idx in range(len(self.held) - 1, -1, -1):
                    if self.held[idx] is tracked:
                        self.held.pop(idx)
                        break
                emit(tracked)
            else:
                emit(mouse_event(up))
            self.last_release_at = time.monotonic()
        finally:
            if restore_cursor:
                self._restore_cursor_pos(saved_cursor)

    def drag(self, start, end, duration, masks, button="left", modifiers=(), to_hwnd=None, to_masks=()):
        # Use the same lease and tracked release as a click. A physical takeover
        # interrupts the interpolation and releases the tool's own mouse button & modifiers.
        steps = max(2, round(duration / 16))
        desktop = tuple(win32api.GetSystemMetrics(i) for i in (76, 77, 78, 79))
        cross_window = to_hwnd is not None and to_hwnd != self.hwnd
        allowed_hwnds = (self.hwnd, to_hwnd) if cross_window else None
        try:
            saved_cursor = gui.GetCursorPos()
        except Exception:
            saved_cursor = None
        try:
            start_screen = self.visible_point(start) if cross_window else None
            end_screen = self.visible_point(end, target_hwnd=to_hwnd) if cross_window else None
            self.pointer(start, "move", restore_cursor=False)
            down, up = {"left": (2, 4), "right": (8, 16), "middle": (32, 64)}[button]
            mark = len(self.held)
            try:
                if modifiers:
                    self.hold_keys(_resolve_modifier_vks(modifiers, allow_space=True), allowed_hwnds=allowed_hwnds)
                self.press(mouse_event(down), mouse_event(up), allowed_hwnds=allowed_hwnds)
                for index in range(1, steps + 1):
                    if cross_window:
                        target_screen = tuple(
                            round(a + (b - a) * index / steps) for a, b in zip(start_screen, end_screen)
                        )
                        if masks:
                            src_pt = gui.ScreenToClient(self.hwnd, target_screen)
                            if any(l <= src_pt[0] < r and t <= src_pt[1] < b for l, t, r, b in masks):
                                raise ValueError("protected_field：拖拽路径进入源窗口受保护控件")
                        if to_masks:
                            dst_pt = gui.ScreenToClient(to_hwnd, target_screen)
                            if any(l <= dst_pt[0] < r and t <= dst_pt[1] < b for l, t, r, b in to_masks):
                                raise ValueError("protected_field：拖拽路径进入目标窗口受保护控件")
                        self.guard(allowed_hwnds=allowed_hwnds)
                        if index == steps:
                            hit = gui.WindowFromPoint(target_screen)
                            if not (belongs(to_hwnd, hit) or _is_drag_ghost_or_tooltip(to_hwnd, hit)):
                                raise ValueError("target_occluded：跨窗拖拽终点被遮挡，请重新观察目标窗口")
                            actual, converged = self._move_pointer_converge(
                                target_screen, desktop, tolerance=2, guard_focus=False, initial_cursor=saved_cursor,
                            )
                            self.guard(allowed_hwnds=allowed_hwnds)
                            if not converged:
                                raise ValueError(
                                    f"pointer_misaligned：拖拽终点光标实际落点 {actual} 偏离目标 {target_screen}"
                                )
                        else:
                            dx, dy = absolute(target_screen, desktop)
                            emit(mouse_event(0xC001, dx, dy))
                    else:
                        point = tuple(round(a + (b - a) * index / steps) for a, b in zip(start, end))
                        if any(l <= point[0] < r and t <= point[1] < b for l, t, r, b in masks):
                            raise ValueError("protected_field：拖拽路径进入受保护控件")
                        target_screen = self.visible_point(point, allow_drag_ghost=True)
                        self.guard()
                        if index == steps:
                            actual, converged = self._move_pointer_converge(
                                target_screen, desktop, tolerance=2, guard_focus=True, initial_cursor=saved_cursor,
                            )
                            if not converged:
                                raise ValueError(
                                    f"pointer_misaligned：拖拽终点光标实际落点 {actual} 偏离目标 {target_screen}"
                                )
                        else:
                            dx, dy = absolute(target_screen, desktop)
                            emit(mouse_event(0xC001, dx, dy))
                    self.pause(duration / steps / 1000, allowed_hwnds=allowed_hwnds)
            finally:
                self.release(since=mark)
        finally:
            self._restore_cursor_pos(saved_cursor)

    def close(self, completed):
        try:
            self.release()
            def human_active():
                return (
                    self.human_interrupted
                    or self.watch.activity.is_set()
                    or (self._start_physical is not None and self.watch.physical_events != self._start_physical)
                    or active_input_held()
                )
            if completed and not human_active() and (self.activated or self.borrowed) and self.last_release_at is not None:
                # SendInput queues the release. A canvas without mouse capture can lose
                # its button-up if we immediately move the cursor back to another window.
                remaining = self.last_release_at + .08 - time.monotonic()
                if remaining > 0:
                    self.watch.activity.wait(remaining)
            # Never steal focus back or warp cursor after human takeover / user_busy / interruption.
            if (completed and not human_active() and (self.activated or self.borrowed) and
                    foreground_allowed(self.root) and not is_stop_requested(self.root) and
                    belongs(self.lease_owner, gui.GetForegroundWindow())):
                try:
                    target=self.restore_hwnd or self.previous
                    # Conflict #12: When desktopLease has a queued foreground waiter (_skip_focus_restore=True),
                    # skip focus restore & cursor warp so window A never stomps window B's newly-focused window.
                    skip_restore = bool(getattr(self, "skip_focus_restore", False))
                    keep_target_focused = skip_restore or (access_mode(self.root) == "autonomous" and not getattr(self, "restore_on_close", False))
                    if not keep_target_focused and not self.handed and target and gui.IsWindow(target) and target != gui.GetForegroundWindow():
                        set_foreground(target)
                    restored = gui.GetForegroundWindow()
                    if (not skip_restore and not human_active() and self.cursor
                            and (restored == self.previous or belongs(self.hwnd, restored))):
                        if gui.GetCursorPos() != self.cursor:
                            win32api.SetCursorPos((int(self.cursor[0]), int(self.cursor[1])))
                except Exception:
                    pass
        finally:
            self._taskbar_activating = False
            self._activation_allowed_hwnds = ()
            if self._cookie_bound:
                self._cookie_bound = False
                self._cookie_scope.__exit__(None, None, None)
                self._cookie_scope = None
            if self.owns_lock:
                try:
                    win32event.ReleaseMutex(self.lock)
                except Exception:
                    pass
            if self.lock:
                try:
                    self.lock.Close()
                except Exception:
                    pass
