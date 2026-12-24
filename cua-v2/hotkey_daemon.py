"""Win32 emergency-stop hotkey daemon (Ctrl+Alt+Shift+Backspace).

One daemon per installation. Only the successful RegisterHotKey caller publishes
presses. Siblings in the same logon and desktop observe that counter and latch
their own stop files. Workers verify both live message loops before using input.

Protocol on original stdout (fd 1, isolated from library prints):
  {"event": "ready", "registered": true, "hotkey": "Ctrl+Alt+Shift+Backspace", "pid": ...}
  {"event": "hotkey_triggered", "generation": <int>, "ts": <epoch_ms>, "pid": ...}
  {"event": "failed", "registered": false, "error": "stop_hotkey_unavailable", "winerror": <int>, "pid": ...}
  {"event": "stopped", "pid": ...}
"""
import argparse
from contextlib import ExitStack
import ctypes
from ctypes import wintypes
import hashlib
import json
import mmap
import os
from pathlib import Path
import struct
import sys
import threading
import time
import uuid

HOTKEY_ID = 1
MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_SHIFT = 0x0004
MOD_NOREPEAT = 0x4000
HOTKEY_MODS = MOD_NOREPEAT | MOD_ALT | MOD_CONTROL | MOD_SHIFT
VK_BACK = 0x08
WM_HOTKEY = 0x0312
WM_QUIT = 0x0012
WM_TIMER = 0x0113
WM_QA_TRIGGER = 0x8001
ERROR_HOTKEY_ALREADY_REGISTERED = 1409
CHECK_MS = 25
LIVE_NS = 1_000_000_000
SYNCHRONIZE = 0x00100000
WAIT_OBJECT_0 = 0x00000000
WAIT_TIMEOUT = 0x00000102
STOP_EVENT_NAME = "Local\\GeminiOffice.StopEvent"
SHARED_COOKIE_MASK = 0x7FFFFFFF
LEASE_NONCE_FLAG = 1 << 31
LEASE_NONCE_SHIFT = 32
LEASE_NONCE_BITS_MASK = 0xFFFF


def is_own_injected_extra(extra, session_cookie) -> bool:
    """Contract 10: Recognize both legacy 31-bit shared cookies and per-lease masked dwExtraInfo nonces."""
    try:
        val = int(extra or 0)
        base = int(session_cookie or 0) & SHARED_COOKIE_MASK
    except (TypeError, ValueError):
        return False
    if val <= 0 or base <= 0:
        return False
    if val == base:
        return True
    if (
        (val & LEASE_NONCE_FLAG)
        and ((val >> LEASE_NONCE_SHIFT) & LEASE_NONCE_BITS_MASK) != 0
        and (val & ~((LEASE_NONCE_BITS_MASK << LEASE_NONCE_SHIFT) | LEASE_NONCE_FLAG | SHARED_COOKIE_MASK)) == 0
    ):
        return (val & SHARED_COOKIE_MASK) == base
    return False

_PROTO_OUT = None
_PROTO_LOCK = threading.Lock()
_STOP_EVENT_LOCK = threading.Lock()
_STOP_EVENT_HANDLES = {}


def _stop_event_name(event_name: str = None) -> str:
    if event_name:
        name = str(event_name).strip()
        if name:
            return name
    return (os.environ.get("GEMINI_OFFICE_STOP_EVENT") or STOP_EVENT_NAME).strip() or STOP_EVENT_NAME


def _channel_names(root):
    import win32api
    import win32security
    import win32service
    # Local\ isolates Windows sessions. The logon LUID also isolates RunAs users.
    # Only numerical process statistics are needed. No account names or paths cross IPC.
    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32security.TOKEN_QUERY)
    try:
        logon = win32security.GetTokenInformation(token, win32security.TokenStatistics)["AuthenticationId"]
    finally:
        token.Close()
    station = win32service.GetUserObjectInformation(win32service.GetProcessWindowStation(), win32service.UOI_NAME)
    desktop = win32service.GetUserObjectInformation(win32service.GetThreadDesktop(win32api.GetCurrentThreadId()), win32service.UOI_NAME)
    event = _stop_event_name()
    if not logon or not station or not desktop or not event.startswith("Local\\"):
        raise ValueError("stop_hotkey_unavailable")
    key = json.dumps([int(logon), station, desktop, event, HOTKEY_MODS, VK_BACK]).encode()
    group = "Local\\GeminiOffice.Hotkey.v1." + hashlib.sha256(key).hexdigest()
    directory = os.path.normcase(str(Path(root).resolve())).encode("utf-8")
    return group, group + "." + hashlib.sha256(directory).hexdigest()


# Each mapping has one writer. Windows x64 supports atomic, aligned 64-bit
# stores. Publish the epoch last and invalidate it *before* releasing the key.
_EPOCH, _THREAD, _OWNER, _BEAT, _PRESS = range(5)


def _read(view, field):
    return struct.unpack_from("<Q", view, field * 8)[0]


def _put(view, field, value):
    ctypes.c_uint64.from_buffer(view, field * 8).value = value


def _publish(stack, name, tid, owner=None, press=None):
    if ctypes.sizeof(ctypes.c_void_p) != 8:
        raise ValueError("stop_hotkey_unavailable")
    view = stack.enter_context(mmap.mmap(-1, 40, tagname=name))
    _put(view, _EPOCH, 0)
    stack.callback(_put, view, _EPOCH, 0)
    epoch = uuid.uuid4().int >> 64
    _put(view, _THREAD, tid)
    _put(view, _OWNER, epoch if owner is None else owner)
    if press is not None:
        _put(view, _PRESS, press)
    _put(view, _BEAT, time.monotonic_ns())
    _put(view, _EPOCH, epoch)
    return view


class _LiveLoop:
    """Pin a specific listener thread. A recycled thread id or stale flag is insufficient."""

    def __init__(self, stack, name):
        import win32api
        import win32event
        self.view = stack.enter_context(mmap.mmap(-1, 40, tagname=name, access=mmap.ACCESS_READ))
        self.epoch = _read(self.view, _EPOCH)
        if not self.epoch:
            raise ValueError("stop_hotkey_unavailable")
        self.thread = win32api.OpenThread(SYNCHRONIZE, False, _read(self.view, _THREAD))
        stack.callback(self.thread.Close)
        self.wait = win32event.WaitForSingleObject
        self.check()

    def check(self):
        beat = _read(self.view, _BEAT)
        if (self.wait(self.thread, 0) != WAIT_TIMEOUT or not 0 <= time.monotonic_ns() - beat < LIVE_NS
                or _read(self.view, _EPOCH) != self.epoch):
            raise ValueError("stop_hotkey_unavailable")


class HotkeyMonitor:
    """Read-only, action-scoped proof of a live owner and this installation's relay."""

    def __init__(self, root):
        self._lock = threading.Lock()
        group, local = _channel_names(root)
        with ExitStack() as stack:
            self.owner = _LiveLoop(stack, group)
            self.listener = _LiveLoop(stack, local)
            if (_read(self.owner.view, _OWNER) != self.owner.epoch
                    or _read(self.listener.view, _OWNER) != self.owner.epoch):
                raise ValueError("stop_hotkey_unavailable")
            # A press not yet persisted by this installation also interrupts a new action.
            self.press = _read(self.listener.view, _PRESS)
            self._handles = stack.pop_all()

    def stopped(self):
        with self._lock:
            self.listener.check()
            self.owner.check()
            return _read(self.owner.view, _PRESS) != self.press

    def close(self):
        with self._lock:
            self._handles.close()


def _isolate_protocol_stdout():
    """Reserve original fd 1 exclusively for JSONL daemon events."""
    global _PROTO_OUT
    if _PROTO_OUT is not None:
        return _PROTO_OUT
    try:
        proto_fd = os.dup(1)
        os.dup2(2, 1)
        _PROTO_OUT = os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1)
        sys.stdout = sys.stderr
    except OSError:
        _PROTO_OUT = sys.stdout
    return _PROTO_OUT


def _emit(payload):
    out = _PROTO_OUT or sys.stdout
    line = json.dumps(payload, ensure_ascii=False) + "\n"
    with _PROTO_LOCK:
        try:
            out.write(line)
            out.flush()
        except OSError:
            pass


def _atomic_write_text(target: Path, text: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        last_err = None
        for attempt in range(6):
            try:
                os.replace(tmp, target)
                last_err = None
                break
            except OSError as exc:
                last_err = exc
                time.sleep(0.015 * (attempt + 1))
        if last_err is not None:
            # Final fallback write in place so emergency stop NEVER silently fails.
            with open(target, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(text)
                fh.flush()
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _read_generation(gen_path: Path) -> int:
    try:
        raw = gen_path.read_text(encoding="utf-8").lstrip("\ufeff").strip()
        if raw and raw.isdigit():
            return int(raw)
    except OSError:
        pass
    return 0


def signal_stop_event(event_name: str = None, *, kernel32=None) -> bool:
    """Create/open manual-reset Win32 Named Event Local\\GeminiOffice.StopEvent and signal it (<1ms)."""
    if sys.platform != "win32":
        return False
    target_name = _stop_event_name(event_name)
    try:
        k32 = kernel32 or _setup_win32()[1]
        with _STOP_EVENT_LOCK:
            handle = _STOP_EVENT_HANDLES.get(target_name)
            if not handle:
                handle = k32.CreateEventW(None, True, False, target_name)
                if not handle:
                    return False
                _STOP_EVENT_HANDLES[target_name] = handle
            return bool(k32.SetEvent(handle))
    except Exception:
        return False


def reset_stop_event(event_name: str = None, *, close_handle: bool = False, kernel32=None) -> bool:
    """Reset the Win32 Named Event (and optionally close this daemon's handle on shutdown)."""
    if sys.platform != "win32":
        return False
    target_name = _stop_event_name(event_name)
    try:
        k32 = kernel32 or _setup_win32()[1]
        with _STOP_EVENT_LOCK:
            handle = _STOP_EVENT_HANDLES.get(target_name)
            if not handle:
                return False
            ok = bool(k32.ResetEvent(handle))
            if close_handle:
                _STOP_EVENT_HANDLES.pop(target_name, None)
                try:
                    k32.CloseHandle(handle)
                except Exception:
                    pass
            return ok
    except Exception:
        return False


def write_stop_files(runtime_dir) -> int:
    """Immediately signal Win32 StopEvent (<1ms) then atomically write desktop-stop.txt & generation."""
    signal_stop_event()
    root = Path(runtime_dir)
    now_ms = int(time.time() * 1000)
    stop_path = root / "desktop-stop.txt"
    gen_path = root / "desktop-stop-generation.txt"
    _atomic_write_text(stop_path, f"hotkey_daemon:{os.getpid()}:{now_ms}\n")
    prev = _read_generation(gen_path)
    next_gen = prev + 1 if prev > 0 else 1
    _atomic_write_text(gen_path, f"{next_gen}\n")
    return next_gen


def _setup_win32():
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    user32.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT]
    user32.RegisterHotKey.restype = wintypes.BOOL
    user32.UnregisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.UnregisterHotKey.restype = wintypes.BOOL
    user32.PeekMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT]
    user32.PeekMessageW.restype = wintypes.BOOL
    user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
    user32.GetMessageW.restype = ctypes.c_int
    user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.PostThreadMessageW.restype = wintypes.BOOL
    user32.SetTimer.argtypes = [wintypes.HWND, ctypes.c_size_t, wintypes.UINT, ctypes.c_void_p]
    user32.SetTimer.restype = ctypes.c_size_t
    user32.KillTimer.argtypes = [wintypes.HWND, ctypes.c_size_t]
    user32.KillTimer.restype = wintypes.BOOL

    kernel32.GetCurrentThreadId.argtypes = []
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.CreateEventW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
    kernel32.CreateEventW.restype = wintypes.HANDLE
    kernel32.SetEvent.argtypes = [wintypes.HANDLE]
    kernel32.SetEvent.restype = wintypes.BOOL
    kernel32.ResetEvent.argtypes = [wintypes.HANDLE]
    kernel32.ResetEvent.restype = wintypes.BOOL
    return user32, kernel32


def _start_parent_watchdog(kernel32, user32, parent_pid: int, main_tid: int, stop_event: threading.Event):
    if not parent_pid or parent_pid <= 0:
        return

    def _watch():
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, int(parent_pid))
        if not handle:
            stop_event.set()
            user32.PostThreadMessageW(main_tid, WM_QUIT, 0, 0)
            return
        try:
            while not stop_event.is_set():
                res = kernel32.WaitForSingleObject(handle, 400)
                if res != WAIT_TIMEOUT:
                    stop_event.set()
                    user32.PostThreadMessageW(main_tid, WM_QUIT, 0, 0)
                    return
        finally:
            kernel32.CloseHandle(handle)

    t = threading.Thread(target=_watch, daemon=True, name="HotkeyParentWatchdog")
    t.start()


def _start_stdin_watcher(user32, main_tid: int, stop_event: threading.Event, allow_test_trigger: bool):
    def _watch():
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if not line:
                    continue
                try:
                    cmd = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(cmd, dict):
                    continue
                op = cmd.get("op")
                if op == "shutdown":
                    break
                if op == "ping":
                    _emit({"event": "pong", "pid": os.getpid(), "ts": int(time.time() * 1000)})
                elif op == "reset_stop":
                    reset_stop_event()
                    _emit({"event": "stop_reset", "pid": os.getpid(), "ts": int(time.time() * 1000)})
                elif op == "trigger_test" and allow_test_trigger:
                    user32.PostThreadMessageW(main_tid, WM_QA_TRIGGER, HOTKEY_ID, 0)
        except Exception:
            pass
        finally:
            stop_event.set()
            user32.PostThreadMessageW(main_tid, WM_QUIT, 0, 0)

    t = threading.Thread(target=_watch, daemon=True, name="HotkeyStdinWatcher")
    t.start()


def run_daemon(runtime_dir: Path, *, parent_pid: int = 0, allow_test_trigger: bool = False) -> int:
    if sys.platform != "win32":
        _emit({"event": "failed", "registered": False, "error": "unsupported_platform", "pid": os.getpid()})
        return 2
    user32, kernel32 = _setup_win32()
    main_tid = int(kernel32.GetCurrentThreadId())
    msg = wintypes.MSG()
    # Force message queue creation before watchdog threads can post WM_QUIT.
    user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)

    registered = False
    last_winerr = 0
    for attempt in range(4):
        ctypes.set_last_error(0)
        if user32.RegisterHotKey(None, HOTKEY_ID, HOTKEY_MODS, VK_BACK):
            registered = True
            break
        last_winerr = ctypes.get_last_error()
        if attempt < 3:
            time.sleep(0.025)

    if not registered and last_winerr != ERROR_HOTKEY_ALREADY_REGISTERED:
        _emit({
            "event": "failed",
            "registered": False,
            "error": "stop_hotkey_unavailable",
            "winerror": int(last_winerr),
            "pid": os.getpid(),
        })
        return 2

    stop_event = threading.Event()
    active_stop_event = _stop_event_name()
    allow_test_trigger = allow_test_trigger and active_stop_event.startswith("Local\\GeminiOffice.QA.")
    handles = ExitStack()
    try:
        import win32event
        group, local = _channel_names(runtime_dir)
        mutex = win32event.CreateMutex(None, False, local + ".writer")
        handles.callback(mutex.Close)
        if win32event.WaitForSingleObject(mutex, 0) not in (WAIT_OBJECT_0, win32event.WAIT_ABANDONED):
            raise ValueError("stop_hotkey_unavailable")
        handles.callback(win32event.ReleaseMutex, mutex)
        timer = user32.SetTimer(None, 0, CHECK_MS, None)
        if not timer:
            raise ValueError("stop_hotkey_unavailable")
        handles.callback(user32.KillTimer, None, timer)
        with _STOP_EVENT_LOCK:
            h_evt = kernel32.CreateEventW(None, True, False, active_stop_event)
            if not h_evt:
                raise ValueError("stop_hotkey_unavailable")
            _STOP_EVENT_HANDLES[active_stop_event] = h_evt
        if registered:
            shared = _publish(handles, group, main_tid)
        else:
            # A collision, existing stop event, or stale mapping alone is never
            # proof. Require a live peer making progress on its message thread.
            peer = _LiveLoop(handles, group)
            shared = peer.view
            if _read(shared, _OWNER) != peer.epoch:
                raise ValueError("stop_hotkey_unavailable")
            first = _read(shared, _BEAT)
            while first == _read(shared, _BEAT):
                time.sleep(CHECK_MS / 1000)
                peer.check()
            peer.check()
        seen = _read(shared, _PRESS)
        stop_path = Path(runtime_dir) / "desktop-stop.txt"
        was_stopped = stop_path.exists()
        if seen and not was_stopped and kernel32.WaitForSingleObject(h_evt, 0) == WAIT_OBJECT_0:
            seen -= 1  # Joined during a press. Latch it for this installation too.
        listener = _publish(handles, local, main_tid, _read(shared, _EPOCH), seen)
        _start_parent_watchdog(kernel32, user32, parent_pid, main_tid, stop_event)
        _start_stdin_watcher(user32, main_tid, stop_event, allow_test_trigger and registered)
        _emit({
            "event": "ready",
            "registered": True,
            "coordination": 1,
            "role": "owner" if registered else "relay",
            "hotkey": "Ctrl+Alt+Shift+Backspace",
            "stop_event": active_stop_event,
            "pid": os.getpid(),
            "ts": int(time.time() * 1000),
        })
        last_heartbeat = time.monotonic_ns()
        while not stop_event.is_set():
            ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
            if ret < 0:
                raise ValueError("stop_hotkey_unavailable")
            if ret == 0:
                break
            synthetic = allow_test_trigger and msg.message == WM_QA_TRIGGER
            if registered and (msg.message == WM_HOTKEY or synthetic) and msg.wParam == HOTKEY_ID:
                _put(shared, _PRESS, _read(shared, _PRESS) + 1)
            press = _read(shared, _PRESS)
            if press != seen:
                signaled = signal_stop_event(active_stop_event, kernel32=kernel32)
                gen = None
                try:
                    gen = write_stop_files(runtime_dir)
                finally:
                    _emit({"event":"hotkey_triggered", "generation":gen, "stop_event":active_stop_event,
                           "synthetic":synthetic, "ts":int(time.time()*1000), "pid":os.getpid()})
                if not signaled or press < seen or press-seen > 128:
                    raise ValueError("stop_hotkey_unavailable")
                # Drain consecutive presses one per turn. The shared counter
                # keeps guards stopped until every local receipt is written.
                seen += 1
                was_stopped = True
                _put(listener, _PRESS, seen)
            if not registered:
                peer.check()
            now = time.monotonic_ns()
            if now - _read(listener, _BEAT) >= LIVE_NS:
                raise ValueError("stop_hotkey_unavailable")
            if registered:
                _put(shared, _BEAT, now)
            _put(listener, _BEAT, now)
            if now - last_heartbeat >= LIVE_NS // 4:
                exists = stop_path.exists()
                if was_stopped and not exists:
                    reset_stop_event(active_stop_event, kernel32=kernel32)
                was_stopped = exists
                _emit({"event":"heartbeat", "pid":os.getpid()})
                last_heartbeat = now
        return 0
    except Exception:
        _emit({"event":"failed", "registered":False, "error":"stop_hotkey_unavailable",
               "winerror":int(last_winerr), "pid":os.getpid()})
        return 2
    finally:
        stop_event.set()
        handles.close()
        # Closing a relay must never clear another installation's live stop.
        with _STOP_EVENT_LOCK:
            handle = _STOP_EVENT_HANDLES.pop(active_stop_event, None)
            if handle:
                kernel32.CloseHandle(handle)
        if registered:
            user32.UnregisterHotKey(None, HOTKEY_ID)
        _emit({"event": "stopped", "pid": os.getpid()})


def main(argv=None) -> int:
    _isolate_protocol_stdout()
    parser = argparse.ArgumentParser(description="Gemini Office global emergency-stop hotkey daemon")
    parser.add_argument("--runtime-dir", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--allow-test-trigger", action="store_true")
    args = parser.parse_args(argv)
    return run_daemon(
        Path(args.runtime_dir),
        parent_pid=args.parent_pid,
        allow_test_trigger=bool(args.allow_test_trigger),
    )


if __name__ == "__main__":
    raise SystemExit(main())
