"""Capture one HWND's client pixels without reading the surrounding desktop."""
import atexit
import ctypes
import importlib.util
import os
import sys
import threading
import time
from collections import OrderedDict
from concurrent.futures import Future, TimeoutError as FrameTimeout
from ctypes import wintypes as wt

import win32gui
import win32process
import psutil
from PIL import Image

from win_input import effective_window_pid, ensure_dpi_awareness


ensure_dpi_awareness()


class BitmapInfoHeader(ctypes.Structure):
    _fields_ = [
        ("size", wt.DWORD), ("width", wt.LONG), ("height", wt.LONG),
        ("planes", wt.WORD), ("bit_count", wt.WORD), ("compression", wt.DWORD),
        ("image_size", wt.DWORD), ("x_resolution", wt.LONG), ("y_resolution", wt.LONG),
        ("colors_used", wt.DWORD), ("colors_important", wt.DWORD),
    ]


def _api(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.argtypes = list(args)
    fn.restype = result
    return fn


_dib = _api(ctypes.windll.gdi32, "CreateDIBSection", wt.HBITMAP, wt.HDC,
            ctypes.POINTER(BitmapInfoHeader), wt.UINT, ctypes.POINTER(ctypes.c_void_p),
            wt.HANDLE, wt.DWORD)
_print_window = _api(ctypes.windll.user32, "PrintWindow", wt.BOOL, wt.HWND, wt.HDC, wt.UINT)
_is_hung = _api(ctypes.windll.user32, "IsHungAppWindow", wt.BOOL, wt.HWND)
_affinity = _api(ctypes.windll.user32, "GetWindowDisplayAffinity", wt.BOOL,
                 wt.HWND, ctypes.POINTER(wt.DWORD))
_dwm_attribute = _api(ctypes.windll.dwmapi, "DwmGetWindowAttribute", wt.LONG,
                      wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD)
_window_dpi_context = _api(ctypes.windll.user32, "GetWindowDpiAwarenessContext", wt.HANDLE, wt.HWND)
_set_thread_dpi = _api(ctypes.windll.user32, "SetThreadDpiAwarenessContext", wt.HANDLE, wt.HANDLE)
_physical_point = _api(ctypes.windll.user32, "LogicalToPhysicalPointForPerMonitorDPI", wt.BOOL,
                       wt.HWND, ctypes.POINTER(wt.POINT))


def client_bounds(hwnd):
    if not win32gui.IsWindow(hwnd) or not win32gui.IsWindowVisible(hwnd):
        raise ValueError("目标窗口已关闭或不可见")
    if win32gui.IsIconic(hwnd):
        raise ValueError("window_minimized：窗口已最小化，请先显式恢复")
    previous = _set_thread_dpi(_window_dpi_context(hwnd))
    if not previous:
        raise OSError("无法读取目标窗口的 DPI 上下文")
    try:
        left, top, right, bottom = win32gui.GetClientRect(hwnd)
        origin = wt.POINT(*win32gui.ClientToScreen(hwnd, (left, top)))
        end = wt.POINT(*win32gui.ClientToScreen(hwnd, (right, bottom)))
        if not _physical_point(hwnd, ctypes.byref(origin)) or not _physical_point(hwnd, ctypes.byref(end)):
            raise OSError("无法转换窗口物理坐标")
        return origin.x, origin.y, end.x, end.y
    finally:
        _set_thread_dpi(previous)


def _print_client(hwnd, width, height):
    # Legacy GDI windows paint at their own logical DPI. Map their client bitmap to the
    # physical coordinate space used by UI Automation, WGC and the privacy masks.
    previous = _set_thread_dpi(_window_dpi_context(hwnd))
    if not previous:
        return None
    try:
        _, _, raster_width, raster_height = win32gui.GetClientRect(hwnd)
    finally:
        _set_thread_dpi(previous)
    if raster_width <= 0 or raster_height <= 0 or raster_width * raster_height > 40_000_000:
        return None
    # A top-down 32-bit DIB has deterministic row order and no device-dependent stride.
    header = BitmapInfoHeader(ctypes.sizeof(BitmapInfoHeader), raster_width, -raster_height, 1, 32)
    pixels = ctypes.c_void_p()
    dc = win32gui.CreateCompatibleDC(0)
    bitmap = old = None
    try:
        bitmap = _dib(dc, ctypes.byref(header), 0, ctypes.byref(pixels), None, 0)
        if not bitmap or not pixels:
            raise OSError("无法建立窗口位图")
        old = win32gui.SelectObject(dc, bitmap)
        # PW_CLIENTONLY | PW_RENDERFULLCONTENT. Do not crop a second time at screen x/y.
        if not _print_window(hwnd, dc, 3):
            return None
        ctypes.windll.gdi32.GdiFlush()
        data = ctypes.string_at(pixels, raster_width * raster_height * 4)
        image = Image.frombytes("RGB", (raster_width, raster_height), data, "raw", "BGRX")
        if image.size == (width, height):
            return image
        with image:
            return image.resize((width, height), Image.Resampling.BILINEAR)
    finally:
        if old:
            win32gui.SelectObject(dc, old)
        if bitmap:
            win32gui.DeleteObject(bitmap)
        win32gui.DeleteDC(dc)


_print_lock = threading.Lock()
_active_prints = 0
_inflight_hwnds = set()
_inflight_tokens = {}
_hung_print_hwnds = {}
_MAX_ACTIVE_PRINTS = 4
_MAX_INFLIGHT_HWNDS = 16


def _timed_print(hwnd, width, height, seconds=.45):
    # PrintWindow is synchronous even when the app looked responsive just before
    # capture. Track per-HWND hang isolation and release both the active concurrency
    # slot and _inflight_hwnds entry on timeout so 16 hung windows NEVER permanently
    # wedge healthy HWNDs (P2-22).
    global _active_prints
    now = time.monotonic()
    call_token = object()
    with _print_lock:
        if _hung_print_hwnds.get(hwnd, 0.0) > now:
            return None
        if len(_hung_print_hwnds) > 64:
            for k, until in list(_hung_print_hwnds.items()):
                if until <= now:
                    _hung_print_hwnds.pop(k, None)
        # Reap any stale inflight entries whose tokens expired/cleaned up.
        for k in list(_inflight_hwnds):
            if k not in _inflight_tokens:
                _inflight_hwnds.discard(k)
        if hwnd in _inflight_hwnds or _active_prints >= _MAX_ACTIVE_PRINTS or len(_inflight_hwnds) >= _MAX_INFLIGHT_HWNDS:
            return None
        _inflight_hwnds.add(hwnd)
        _inflight_tokens[hwnd] = call_token
        _active_prints += 1

    done = Future()
    slot_released = [False]

    def _release_slot(*, release_inflight=False):
        global _active_prints
        with _print_lock:
            if not slot_released[0]:
                slot_released[0] = True
                _active_prints = max(0, _active_prints - 1)
            if release_inflight and _inflight_tokens.get(hwnd) is call_token:
                _inflight_tokens.pop(hwnd, None)
                _inflight_hwnds.discard(hwnd)

    def render():
        try:
            done.set_result(_print_client(hwnd, width, height))
        except Exception as exc:
            done.set_exception(exc)
        finally:
            _release_slot(release_inflight=True)

    def discard(future):
        if future.exception() is None and future.result() is not None:
            future.result().close()

    threading.Thread(target=render, daemon=True, name="WindowCapture").start()
    try:
        return done.result(timeout=seconds)
    except FrameTimeout:
        with _print_lock:
            _hung_print_hwnds[hwnd] = time.monotonic() + 120.0
        # Release BOTH concurrency slot and _inflight_hwnds immediately on timeout;
        # _hung_print_hwnds prevents duplicate threads for this hung HWND for 120s.
        _release_slot(release_inflight=True)
        done.add_done_callback(discard)
        return None


def _bounds_within_transient_jitter(a, b, tol=4):
    """Allow tiny +/-4px DWM/DPI rounding jitter during window animations while catching real moves/resizes."""
    if a == b:
        return True
    if not a or not b or len(a) != 4 or len(b) != 4:
        return False
    return max(abs(a[i] - b[i]) for i in range(4)) <= tol


def _wgc_crop(hwnd, bounds, frame_size):
    # WGC may include non-client pixels or render at a DPI-virtualized scale.
    # Accept exact match, +/-8px DWM/animation rounding, or proportional cross-monitor DPI scaling (<=15% aspect diff).
    extended = wt.RECT()
    candidates = []
    if _dwm_attribute(hwnd, 9, ctypes.byref(extended), ctypes.sizeof(extended)) == 0:
        candidates.append((extended.left, extended.top, extended.right, extended.bottom))
    candidates.extend((win32gui.GetWindowRect(hwnd), bounds))
    left, top, right, bottom = bounds
    fw, fh = frame_size
    if fw <= 0 or fh <= 0:
        raise ValueError("capture_geometry_changed：窗口帧尺寸无效")
    for x, y, r, b in candidates:
        if (r - x, b - y) == frame_size and x <= left < right <= r and y <= top < bottom <= b:
            return left - x, top - y, right - x, bottom - y
    tol = 8
    for x, y, r, b in candidates:
        if (abs((r - x) - fw) <= tol and abs((b - y) - fh) <= tol
                and x - tol <= left < right <= r + tol and y - tol <= top < bottom <= b + tol):
            cx0 = max(0, min(fw - 1, left - x))
            cy0 = max(0, min(fh - 1, top - y))
            cx1 = max(cx0 + 1, min(fw, right - x))
            cy1 = max(cy0 + 1, min(fh, bottom - y))
            if cx1 > cx0 and cy1 > cy0:
                return cx0, cy0, cx1, cy1
    # Proportional DPI scaling fallback for DPI-virtualized / cross-monitor windows (e.g. 125%-250% logical WGC frames).
    for x, y, r, b in candidates:
        rw, rh = r - x, b - y
        if rw <= 0 or rh <= 0:
            continue
        if not (x - tol <= left < right <= r + tol and y - tol <= top < bottom <= b + tol):
            continue
        sx, sy = fw / rw, fh / rh
        if 0.25 <= sx <= 4.0 and 0.25 <= sy <= 4.0 and abs(sx - sy) / max(sx, sy) <= 0.15:
            cx0 = max(0, min(fw - 1, round((left - x) * sx)))
            cy0 = max(0, min(fh - 1, round((top - y) * sy)))
            cx1 = max(cx0 + 1, min(fw, round((right - x) * sx)))
            cy1 = max(cy0 + 1, min(fh, round((bottom - y) * sy)))
            if cx1 > cx0 and cy1 > cy0:
                return cx0, cy0, cx1, cy1
    raise ValueError("capture_geometry_changed：窗口帧边界发生变化，请重新观察")


_wgc_pool_lock = threading.Lock()
_wgc_sessions = OrderedDict()
_wgc_reaper_timer = None
_WGC_POOL_MAX = 4
_WGC_SESSION_TTL = 25.0


class _WgcStaleDirty(TimeoutError):
    """Internal signal that frames were skipped while idle and window is now static; reopen session cleanly."""


def _is_desktop_interactive():
    try:
        import system_state
        return bool(system_state.is_input_desktop_interactive())
    except Exception:
        return True


def _safe_wait_controller(controller):
    try:
        controller.wait()
    except Exception:
        pass


def _stop_wgc_controller(controller, timeout=1.5):
    if controller is None:
        return
    try:
        controller.stop()
    except Exception:
        pass
    waiter = threading.Thread(target=_safe_wait_controller, args=(controller,), daemon=True, name="WgcWait")
    waiter.start()
    waiter.join(timeout)


class _WgcSession:
    """Keep one WGC capture session briefly alive per active HWND with on-demand pixel copy (0% idle CPU/RAM)."""

    def __init__(self, hwnd, identity, capture_cls):
        self.hwnd = hwnd
        self.identity = identity
        self.capture_cls = capture_cls
        self._cond = threading.Condition()
        self._latest = None
        self._seq = 0
        self._error = None
        self._closed = False
        self._waiters = 0
        self._want_first = True
        self._armed_until = 0.0
        self._dirty_while_idle = False
        self._idle_skipped = 0
        self.last_used = time.monotonic()
        self._controller = None

        capture = capture_cls(window_hwnd=hwnd, cursor_capture=False, draw_border=False)

        @capture.event
        def on_frame_arrived(frame, control):
            try:
                with self._cond:
                    if self._closed:
                        control.stop()
                        return
                    now = time.monotonic()
                    if not (self._want_first or self._waiters > 0 or now < self._armed_until):
                        self._dirty_while_idle = True
                        self._idle_skipped += 1
                        return
                raw = frame.frame_buffer
                copied = raw.copy() if hasattr(raw, "copy") else raw
                fw, fh = int(frame.width), int(frame.height)
                with self._cond:
                    if self._closed:
                        control.stop()
                        return
                    self._latest = (copied, fw, fh)
                    self._seq += 1
                    self._want_first = False
                    self._dirty_while_idle = False
                    self._error = None
                    self._cond.notify_all()
            except Exception as exc:
                with self._cond:
                    self._error = str(exc)
                    self._cond.notify_all()

        @capture.event
        def on_closed():
            with self._cond:
                self._closed = True
                self._cond.notify_all()

        try:
            self._controller = capture.start_free_threaded()
        except Exception as exc:
            self._closed = True
            raise ValueError("capture_unavailable：" + str(exc)) from exc

    def is_alive(self):
        with self._cond:
            if self._closed or self._controller is None:
                return False
            ctrl = self._controller
        is_fin = getattr(ctrl, "is_finished", None)
        if callable(is_fin):
            try:
                if is_fin():
                    return False
            except Exception:
                return False
        return True

    def seq(self):
        with self._cond:
            return self._seq

    def arm(self, duration=3.5):
        """Allow arriving WGC frames to be copied during an in-flight action without continuous idle polling."""
        with self._cond:
            now = time.monotonic()
            self._armed_until = max(self._armed_until, now + max(0.0, float(duration)))
            self.last_used = now
            return self._seq

    def grab(self, timeout=2.0, min_seq=1, *, fallback_latest=False):
        with self._cond:
            stale_dirty = self._dirty_while_idle and min_seq <= self._seq
            target_seq = (self._seq + 1) if stale_dirty else min_seq
            wait_limit = min(timeout, 0.08) if stale_dirty else timeout
            deadline = time.monotonic() + max(0.0, wait_limit)
            if self._seq < target_seq and not self._closed:
                self._waiters += 1
                try:
                    while self._seq < target_seq and not self._closed:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            break
                        self._cond.wait(remaining)
                finally:
                    self._waiters = max(0, self._waiters - 1)
            self.last_used = time.monotonic()
            if self._seq < target_seq:
                if stale_dirty and not self._closed and self._latest is not None:
                    # Idle window with a valid cached latest frame: return it cleanly without
                    # tearing down and rebuilding the WGC session (avoids 1.5s controller join stall).
                    self._dirty_while_idle = False
                    buf, fw, fh = self._latest
                    return buf, fw, fh, self._seq
                if self._dirty_while_idle and not self._closed:
                    raise _WgcStaleDirty("capture_stale_idle")
                if fallback_latest and not self._closed and self._latest is not None and not self._dirty_while_idle:
                    buf, fw, fh = self._latest
                    return buf, fw, fh, self._seq
                if self._closed:
                    raise ValueError("capture_unavailable：" + (self._error or "窗口已经关闭"))
                raise TimeoutError("capture_timeout：未收到目标窗口帧")
            if self._latest is None:
                raise ValueError("capture_unavailable：" + (self._error or "窗口已经关闭"))
            buf, fw, fh = self._latest
            return buf, fw, fh, self._seq

    def close(self):
        with self._cond:
            self._closed = True
            ctrl = self._controller
            self._controller = None
            self._latest = None
            self._cond.notify_all()
        _stop_wgc_controller(ctrl)


def wgc_session_seq(hwnd):
    """Return the current frame sequence number for an active pooled WGC session, or None."""
    with _wgc_pool_lock:
        sess = _wgc_sessions.get(hwnd)
        if sess is not None and sess.is_alive():
            return sess.seq()
    return None


def arm_wgc_fresh_frame(hwnd, duration=3.5):
    """Arm an existing WGC session to copy frames during an action and return its pre-action seq."""
    with _wgc_pool_lock:
        sess = _wgc_sessions.get(hwnd)
        if sess is not None and sess.is_alive():
            return sess.arm(duration)
    return None


def wait_wgc_fresh_frame(hwnd, min_seq, timeout=0.20):
    """Wait up to timeout for an active WGC session to reach min_seq. Returns True if observed."""
    if min_seq is None:
        return False
    with _wgc_pool_lock:
        sess = _wgc_sessions.get(hwnd)
        if sess is None or not sess.is_alive():
            return False
    try:
        _, _, _, seq = sess.grab(timeout=max(0.01, float(timeout)), min_seq=min_seq, fallback_latest=False)
        return seq >= min_seq
    except (TimeoutError, ValueError):
        return False


def _schedule_wgc_reaper_locked():
    global _wgc_reaper_timer
    if _wgc_reaper_timer is not None or not _wgc_sessions:
        return
    timer = threading.Timer(min(10.0, max(1.0, _WGC_SESSION_TTL / 2.0)), _reap_idle_wgc_sessions)
    timer.daemon = True
    _wgc_reaper_timer = timer
    timer.start()


def _reap_idle_wgc_sessions():
    global _wgc_reaper_timer
    now = time.monotonic()
    stale = []
    with _wgc_pool_lock:
        _wgc_reaper_timer = None
        for hwnd, sess in list(_wgc_sessions.items()):
            expired = (now - sess.last_used) >= _WGC_SESSION_TTL or not sess.is_alive()
            if not expired and sess.identity is not None:
                try:
                    if not win32gui.IsWindow(hwnd) or win32gui.IsIconic(hwnd):
                        expired = True
                except Exception:
                    expired = True
            if expired:
                stale.append(_wgc_sessions.pop(hwnd))
        if _wgc_sessions:
            _schedule_wgc_reaper_locked()
    for sess in stale:
        sess.close()


def close_wgc_session(hwnd=None):
    """Explicitly release one pooled WGC session (or all pooled sessions when hwnd is None)."""
    global _wgc_reaper_timer
    to_close = []
    with _wgc_pool_lock:
        if hwnd is None:
            to_close.extend(_wgc_sessions.values())
            _wgc_sessions.clear()
            if _wgc_reaper_timer is not None:
                _wgc_reaper_timer.cancel()
                _wgc_reaper_timer = None
        else:
            sess = _wgc_sessions.pop(hwnd, None)
            if sess is not None:
                to_close.append(sess)
    for sess in to_close:
        sess.close()


atexit.register(close_wgc_session)


def _drop_wgc_session(hwnd, sess):
    removed = None
    with _wgc_pool_lock:
        if _wgc_sessions.get(hwnd) is sess:
            removed = _wgc_sessions.pop(hwnd)
    if removed is not None:
        removed.close()
    elif sess is not None:
        sess.close()


def _wgc_client(hwnd, bounds, *, min_seq=None, fresh_timeout=0.16):
    try:
        from windows_capture import WindowsCapture
    except ImportError as exc:
        raise ValueError("capture_unavailable：受管环境缺少 Windows Graphics Capture 组件") from exc
    expected_size = (bounds[2] - bounds[0], bounds[3] - bounds[1])
    cur_identity = capture_identity(hwnd)

    for attempt in range(2):
        evicted = []
        reused = False
        with _wgc_pool_lock:
            sess = _wgc_sessions.get(hwnd)
            if (sess is not None and sess.is_alive()
                    and sess.capture_cls is WindowsCapture and sess.identity == cur_identity):
                reused = True
                sess.last_used = time.monotonic()
                _wgc_sessions.move_to_end(hwnd)
            else:
                if sess is not None:
                    evicted.append(_wgc_sessions.pop(hwnd))
                sess = None
        for old in evicted:
            old.close()
        if sess is None:
            # Windows applies its capture-indicator policy. Capture only the bound window.
            new_sess = _WgcSession(hwnd, cur_identity, WindowsCapture)
            evicted2 = []
            with _wgc_pool_lock:
                prev = _wgc_sessions.pop(hwnd, None)
                if prev is not None:
                    evicted2.append(prev)
                _wgc_sessions[hwnd] = new_sess
                while len(_wgc_sessions) > _WGC_POOL_MAX:
                    _, oldest = _wgc_sessions.popitem(last=False)
                    evicted2.append(oldest)
                _schedule_wgc_reaper_locked()
            for old in evicted2:
                old.close()
            sess = new_sess

        try:
            if reused and min_seq is not None:
                try:
                    buf, fw, fh, seq = sess.grab(timeout=fresh_timeout, min_seq=min_seq, fallback_latest=True)
                except TypeError:
                    buf, fw, fh, seq = sess.grab(timeout=2.0, min_seq=1)
            else:
                buf, fw, fh, seq = sess.grab(timeout=2.0, min_seq=1)
        except _WgcStaleDirty:
            _drop_wgc_session(hwnd, sess)
            if attempt == 0:
                continue
            raise ValueError("capture_timeout：未收到目标窗口帧") from None
        except TimeoutError:
            _drop_wgc_session(hwnd, sess)
            if reused and attempt == 0:
                continue
            raise ValueError("capture_timeout：未收到目标窗口帧") from None
        except ValueError:
            _drop_wgc_session(hwnd, sess)
            if reused and attempt == 0:
                continue
            raise

        if not _bounds_within_transient_jitter(client_bounds(hwnd), bounds):
            raise ValueError("capture_unavailable：窗口已移动，请重新观察")

        try:
            x, y, r, b = _wgc_crop(hwnd, bounds, (fw, fh))
        except ValueError:
            if reused:
                try:
                    buf, fw, fh, _ = sess.grab(timeout=0.35, min_seq=seq + 1)
                    if not _bounds_within_transient_jitter(client_bounds(hwnd), bounds):
                        raise ValueError("capture_unavailable：窗口已移动，请重新观察")
                    x, y, r, b = _wgc_crop(hwnd, bounds, (fw, fh))
                except (TimeoutError, ValueError):
                    _drop_wgc_session(hwnd, sess)
                    if attempt == 0:
                        continue
                    raise ValueError("capture_unavailable：capture_geometry_changed：窗口帧边界发生变化，请重新观察") from None
            else:
                raise

        data = buf[y:b, x:r].tobytes()
        img = Image.frombytes("RGB", (r - x, b - y), data, "raw", "BGRX")
        if img.size != expected_size:
            with img:
                img = img.resize(expected_size, Image.Resampling.LANCZOS)
        return img
    raise ValueError("capture_unavailable：无法获取目标窗口帧")


_wgc_preference = OrderedDict()
_PROC_META_LOCK = threading.Lock()
_PROC_META_CACHE = {}  # (hwnd, pid) -> (mono_ts, create_time, exe_norm)
_PROC_META_TTL = 1.0


def clear_process_meta_cache(hwnd=None):
    with _PROC_META_LOCK:
        if hwnd is None:
            _PROC_META_CACHE.clear()
        else:
            for k in [key for key in _PROC_META_CACHE if key[0] == hwnd]:
                _PROC_META_CACHE.pop(k, None)


def _process_meta(hwnd, pid):
    key = (hwnd, pid)
    now = time.monotonic()
    with _PROC_META_LOCK:
        cached = _PROC_META_CACHE.get(key)
        if cached is not None and (now - cached[0]) <= _PROC_META_TTL:
            return cached[1], cached[2]
    proc = psutil.Process(pid)
    born = proc.create_time()
    exe = ""
    try:
        exe = os.path.normcase(proc.exe() or "")
    except (psutil.Error, OSError):
        exe = ""
    with _PROC_META_LOCK:
        if len(_PROC_META_CACHE) > 64:
            for k, v in list(_PROC_META_CACHE.items()):
                if (now - v[0]) > _PROC_META_TTL:
                    _PROC_META_CACHE.pop(k, None)
            if len(_PROC_META_CACHE) > 64:
                _PROC_META_CACHE.clear()
        _PROC_META_CACHE[key] = (now, born, exe)
    return born, exe


def _family_for_identity(identity):
    if identity is None:
        return None
    hwnd, _, pid, _, cls = identity
    try:
        _, exe = _process_meta(hwnd, pid)
        if exe:
            return (exe, cls)
    except (psutil.Error, OSError):
        pass
    return None


def set_prefer_wgc_hint(hwnd, *, ttl=300.0):
    """Record a cross-worker WGC preference hint so sibling workers skip black-frame PrintWindow probes."""
    identity = capture_identity(hwnd)
    if identity is None:
        return False
    family = _family_for_identity(identity)
    expires = time.monotonic() + max(1.0, float(ttl))
    for key in (identity, family):
        if key is not None:
            _wgc_preference[key] = expires
            _wgc_preference.move_to_end(key)
    while len(_wgc_preference) > 32:
        _wgc_preference.popitem(last=False)
    return True


def prefers_wgc_hint(hwnd):
    identity = capture_identity(hwnd)
    if identity is None:
        return False
    family = _family_for_identity(identity)
    now = time.monotonic()
    return any(k is not None and now < _wgc_preference.get(k, 0) for k in (identity, family))


def capture_identity(hwnd):
    try:
        tid, _ = win32process.GetWindowThreadProcessId(hwnd)
        pid = effective_window_pid(hwnd)
        born, _ = _process_meta(hwnd, pid)
        return (hwnd, tid, pid, born, win32gui.GetClassName(hwnd))
    except (OSError, psutil.Error, win32gui.error):
        return None


_CHROMIUM_WGC_CLASSES = frozenset({"Chrome_WidgetWin_1", "Chrome_WidgetWin_0"})


def _is_wgc_available():
    if "windows_capture" in sys.modules:
        return sys.modules["windows_capture"] is not None
    try:
        return importlib.util.find_spec("windows_capture") is not None
    except Exception:
        return False


def _is_chromium_gpu_window(hwnd, identity=None):
    cls = None
    if isinstance(identity, (tuple, list)) and len(identity) >= 5 and isinstance(identity[4], str):
        cls = identity[4]
    if not cls:
        try:
            cls = win32gui.GetClassName(hwnd)
        except Exception:
            cls = ""
    return cls in _CHROMIUM_WGC_CLASSES


def _hwnd_belongs(owner, candidate):
    """Strict ownership check for DWM_Crop: ONLY the window itself, its child windows,
    or descendants whose GA_ROOT is owner. Deliberately excludes separate GW_OWNER top-level
    popups (e.g. login/2FA dialogs) whose own affinity & secret_rects are NOT checked here."""
    if not owner or not candidate:
        return False
    if candidate == owner:
        return True
    try:
        if win32gui.IsChild(owner, candidate):
            return True
    except Exception:
        pass
    try:
        if win32gui.GetAncestor(candidate, 2) == owner:  # GA_ROOT
            return True
    except Exception:
        pass
    return False


def _grab_desktop_bbox(bounds):
    from PIL import ImageGrab
    img = ImageGrab.grab(bbox=tuple(int(v) for v in bounds), all_screens=True)
    if img.mode != "RGB":
        rgb = img.convert("RGB")
        img.close()
        return rgb
    return img


def _dwm_secret_rects(hwnd, bounds):
    """Fail-closed password/secret rect lookup for DWM_Crop defense-in-depth.
    Raises if UIA or root lookup fails so callers NEVER receive an unmasked desktop crop."""
    import uiautomation as ui
    import win_observe
    root = ui.ControlFromHandle(hwnd)
    if root is None:
        raise RuntimeError("uia_root_unavailable")
    return tuple(win_observe.secret_rects(root, bounds, ttl=1.5, hwnd=hwnd))


def _apply_secret_masks(image, masks):
    if not masks:
        return
    from PIL import ImageDraw
    draw = ImageDraw.Draw(image)
    w, h = image.size
    for box in masks:
        if not isinstance(box, (list, tuple)) or len(box) != 4:
            continue
        l = max(0, min(w, int(box[0])))
        t = max(0, min(h, int(box[1])))
        r = max(0, min(w, int(box[2])))
        b = max(0, min(h, int(box[3])))
        if r > l and b > t:
            draw.rectangle((l, t, r, b), fill=(0, 0, 0))


def _dwm_foreground_crop(hwnd, bounds):
    """Strictly-gated DWM compositor crop fallback when WGC & PrintWindow both return pure-black frames.
    Allowed ONLY when display affinity == 0, window is foreground/non-iconic/unoccluded at sampled points,
    secret_rects are masked, and the grabbed frame is non-black. Raises capture_protected on affinity!=0 or occlusion."""
    aff = wt.DWORD()
    if _affinity(hwnd, ctypes.byref(aff)) and aff.value:
        raise ValueError("capture_protected：目标窗口启用了显示保护")
    if not win32gui.IsWindow(hwnd) or not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd):
        return None
    fg = win32gui.GetForegroundWindow()
    if not _hwnd_belongs(hwnd, fg):
        return None
    l, t, r, b = (int(v) for v in bounds)
    w, h = r - l, b - t
    if w <= 0 or h <= 0:
        return None
    ix = min(8, max(0, w // 10))
    iy = min(8, max(0, h // 10))
    sample_pts = (
        (l + ix, t + iy),
        (r - 1 - ix, t + iy),
        (l + ix, b - 1 - iy),
        (r - 1 - ix, b - 1 - iy),
        ((l + r) // 2, (t + b) // 2),
    )
    for px, py in sample_pts:
        hit = win32gui.WindowFromPoint((px, py))
        if not hit or not _hwnd_belongs(hwnd, hit):
            raise ValueError("capture_protected：目标窗口被其他窗口遮挡，拒绝桌面裁剪回退")
    try:
        image = _grab_desktop_bbox((l, t, r, b))
    except Exception:
        return None
    if image is None:
        return None
    try:
        if all(low == 0 and high == 0 for low, high in image.getextrema()):
            image.close()
            return None
        if image.size != (w, h):
            resized = image.resize((w, h), Image.Resampling.BILINEAR)
            image.close()
            image = resized
        try:
            masks = _dwm_secret_rects(hwnd, (l, t, r, b))
        except Exception as exc:
            image.close()
            raise ValueError("capture_protected：无法核实受保护输入区，拒绝桌面裁剪回退") from exc
        _apply_secret_masks(image, masks)
        return image
    except Exception:
        try:
            image.close()
        except Exception:
            pass
        raise


def capture_client(hwnd, *, min_seq=None, fresh_timeout=0.16):
    """Return (PIL RGB image, backend, physical client bounds) for the same frame."""
    if not _is_desktop_interactive():
        raise ValueError("desktop_locked：当前桌面已锁屏或处于非交互桌面，无法捕获窗口画面")
    bounds = client_bounds(hwnd)
    width, height = bounds[2] - bounds[0], bounds[3] - bounds[1]
    if width <= 0 or height <= 0 or width * height > 40_000_000:
        raise ValueError("窗口客户区尺寸无效或过大")
    affinity = wt.DWORD()
    if _affinity(hwnd, ctypes.byref(affinity)) and affinity.value:
        raise ValueError("capture_protected：目标窗口启用了显示保护")
    image = None
    backend = "PrintWindow"
    identity = capture_identity(hwnd)
    family = _family_for_identity(identity)
    prefer_wgc = any(k is not None and time.monotonic()<_wgc_preference.get(k,0) for k in (identity,family))
    if not prefer_wgc and _is_chromium_gpu_window(hwnd, identity) and _is_wgc_available():
        prefer_wgc = True
    def _is_solid(img):
        return all(low == high for low, high in img.getextrema())

    def _is_black(img):
        return all(low == 0 and high == 0 for low, high in img.getextrema())

    solid_fallback = None
    print_black = False
    wgc_black = False
    if not prefer_wgc and not _is_hung(hwnd):
        try:
            image = _timed_print(hwnd, width, height)
        except (OSError, win32gui.error):
            pass
        if image is not None and _is_solid(image):
            if _is_black(image):
                print_black = True
                image.close()
            else:
                # Keep non-black solid frames (e.g. blank white canvas/Notepad) as fallback if WGC agrees or is unavailable.
                solid_fallback = image
            image = None
    if image is None:
        backend = "WGC"
        try:
            if min_seq is not None:
                image = _wgc_client(hwnd, bounds, min_seq=min_seq, fresh_timeout=fresh_timeout)
            else:
                image = _wgc_client(hwnd, bounds)
            if _is_black(image):
                wgc_black = True
                image.close()
                image = None
                close_wgc_session(hwnd)
                raise ValueError("capture_unverified：目标窗口只有纯黑帧")
        except (RuntimeError, OSError, ValueError) as exc:
            _wgc_preference.pop(identity, None)
            _wgc_preference.pop(family, None)
            if solid_fallback is not None:
                image = solid_fallback
                solid_fallback = None
                backend = "PrintWindow"
            elif prefer_wgc and not _is_hung(hwnd):
                try:
                    image = _timed_print(hwnd, width, height)
                except (OSError, win32gui.error):
                    image = None
                backend = "PrintWindow"
                if image is not None and _is_black(image):
                    print_black = True
                    image.close()
                    image = None
            if image is None and wgc_black:
                dwm_img = _dwm_foreground_crop(hwnd, bounds)
                if dwm_img is not None:
                    image = dwm_img
                    backend = "DWM_Crop"
            if image is None:
                msg = str(exc)
                if isinstance(exc, ValueError) and msg.startswith((
                    "capture_timeout", "capture_unverified", "capture_geometry_changed",
                    "capture_protected", "capture_unavailable", "window_minimized",
                    "desktop_locked", "view_changed",
                )):
                    raise
                raise ValueError("capture_unavailable：无法读取目标窗口画面") from exc
        if _is_black(image):
            image.close()
            image = None
            if wgc_black or print_black:
                dwm_img = _dwm_foreground_crop(hwnd, bounds)
                if dwm_img is not None:
                    image = dwm_img
                    backend = "DWM_Crop"
            if image is None:
                raise ValueError("capture_unverified：目标窗口只有纯黑帧")
    if solid_fallback is not None:
        solid_fallback.close()
    try:
        if not _bounds_within_transient_jitter(client_bounds(hwnd), bounds) or identity is not None and capture_identity(hwnd) != identity:
            raise ValueError("capture_geometry_changed：取图时窗口已移动，请重新观察")
    except Exception:
        image.close()
        raise
    if backend == "WGC" and identity is not None:
        for key in (identity,family):
            if key is not None:
                _wgc_preference[key]=time.monotonic()+300
                _wgc_preference.move_to_end(key)
        while len(_wgc_preference) > 32:
            _wgc_preference.popitem(last=False)
    return image, backend, bounds
