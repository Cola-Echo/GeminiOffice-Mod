"""Return evidence about a launched GUI process; a PID alone is not a window."""
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import time
from contextlib import contextmanager, nullcontext
from functools import lru_cache
from .app_entries import entry_path, fingerprint, is_uninstaller, normalized, recorded, remember, resolve_entry, state_file, store, version
from .project_space import IO_REPARSE_TAG_APPEXECLINK, access_rank, is_full_access, ordinary_path, workstation_mode


def window_state(title):
    if re.fullmatch(r"(?:.*(?:fatal error|application error|启动失败|应用程序错误|エラー)|error|错误)(?:\s*[:!！].*)?", title, re.I):
        return "blocked"
    initializing = re.search(r"(?:system\s+start[- ]?up|starting\s+up|initiali[sz](?:ing|ation)|"
                             r"\bloading(?:\s*[.…|]|\s*$)|正在(?:启动|加载|初始化)|起動中|読み込み中)",
                             title, re.I)
    return "starting" if initializing else "visible"


def pe_subsystem(path):
    try:
        with open(path, "rb") as exe:
            if exe.read(2) != b"MZ":
                return None
            exe.seek(0x3C)
            offset, = struct.unpack("<I", exe.read(4))
            exe.seek(offset)
            if exe.read(4) != b"PE\0\0":
                return None
            exe.seek(offset + 24 + 68)
            raw = exe.read(2)
            if len(raw) != 2:
                return None
            return struct.unpack("<H", raw)[0]
    except (OSError, struct.error):
        return None


def gui_executable(path):
    return pe_subsystem(path) == 2


_ALWAYS_BLOCKED_EXES = {"wscript.exe", "mshta.exe", "rundll32.exe", "regsvr32.exe", "powershell_ise.exe"}
_BACKGROUND_ONLY_BLOCKED_EXES = {
    "explorer.exe", "mmc.exe", "msiexec.exe", "pythonw.exe", "wt.exe", "windowsterminal.exe",
}
_APPEXECLINK_GUI_EXES = {"wt.exe", "windowsterminal.exe"}
_APPEXECLINK_KNOWN_TARGETS = {
    "wt.exe": ("windowsterminal.exe", "microsoft.windowsterminal"),
    "windowsterminal.exe": ("windowsterminal.exe", "microsoft.windowsterminal"),
}


def _is_appexeclink(path):
    try:
        info = os.lstat(path)
        return getattr(info, "st_reparse_tag", 0) == IO_REPARSE_TAG_APPEXECLINK
    except OSError:
        return False


@lru_cache(maxsize=64)
def _appexeclink_info(path_str):
    """Parse an IO_REPARSE_TAG_APPEXECLINK reparse point into (package_family, aumid, target_exe_path)."""
    try:
        if not _is_appexeclink(path_str):
            return None, None, None
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateFileW.restype = wintypes.HANDLE
        k32.CreateFileW.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
            ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
        ]
        k32.DeviceIoControl.restype = wintypes.BOOL
        k32.DeviceIoControl.argtypes = [
            wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
            ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p,
        ]
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        # FILE_FLAG_OPEN_REPARSE_POINT (0x00200000) | FILE_FLAG_BACKUP_SEMANTICS (0x02000000)
        handle = k32.CreateFileW(str(path_str), 0, 7, None, 3, 0x02200000, None)
        invalid = wintypes.HANDLE(-1).value
        if not handle or handle == invalid:
            return None, None, None
        try:
            buf = ctypes.create_string_buffer(16384)
            returned = wintypes.DWORD(0)
            # FSCTL_GET_REPARSE_POINT = 0x000900A8
            ok = k32.DeviceIoControl(handle, 0x000900A8, None, 0, buf, len(buf), ctypes.byref(returned), None)
            if not ok or returned.value < 12:
                return None, None, None
            tag, data_len, _ = struct.unpack_from("<IHH", buf.raw, 0)
            if tag != IO_REPARSE_TAG_APPEXECLINK or data_len < 4:
                return None, None, None
            payload = buf.raw[12:8 + data_len].decode("utf-16le", errors="ignore")
            parts = [p for p in payload.split("\x00") if p]
            pkg_family = parts[0] if len(parts) >= 1 else None
            aumid = parts[1] if len(parts) >= 2 else None
            target_exe = Path(parts[2]) if len(parts) >= 3 and Path(parts[2]).is_absolute() else None
            return pkg_family, aumid, target_exe
        finally:
            k32.CloseHandle(handle)
    except Exception:
        return None, None, None


def _process_aumid(pid):
    """Query Application User Model ID (AUMID) for a live process via kernel32."""
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.GetApplicationUserModelId.restype = wintypes.LONG
        k32.GetApplicationUserModelId.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.UINT), wintypes.LPWSTR]
        handle = k32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ""
        try:
            length = wintypes.UINT(260)
            buf = ctypes.create_unicode_buffer(length.value)
            rc = k32.GetApplicationUserModelId(handle, ctypes.byref(length), buf)
            if rc == 122 and length.value > 0:  # ERROR_INSUFFICIENT_BUFFER
                buf = ctypes.create_unicode_buffer(length.value)
                rc = k32.GetApplicationUserModelId(handle, ctypes.byref(length), buf)
            return buf.value if rc == 0 else ""
        finally:
            k32.CloseHandle(handle)
    except Exception:
        return ""


def _process_package_family(pid):
    """Query MSIX/UWP PackageFamilyName for a live process via kernel32."""
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.GetPackageFamilyName.restype = wintypes.LONG
        k32.GetPackageFamilyName.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.UINT), wintypes.LPWSTR]
        handle = k32.OpenProcess(0x1000, False, int(pid))
        if not handle:
            return ""
        try:
            length = wintypes.UINT(260)
            buf = ctypes.create_unicode_buffer(length.value)
            rc = k32.GetPackageFamilyName(handle, ctypes.byref(length), buf)
            if rc == 122 and length.value > 0:
                buf = ctypes.create_unicode_buffer(length.value)
                rc = k32.GetPackageFamilyName(handle, ctypes.byref(length), buf)
            return buf.value if rc == 0 else ""
        finally:
            k32.CloseHandle(handle)
    except Exception:
        return ""


class _LaunchJobTracker:
    """Track launched process and all descendants via Windows JobObject (non-killing) + psutil tree."""

    def __init__(self):
        self.root_pids = set()
        self._job = None
        try:
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CreateJobObjectW.restype = wintypes.HANDLE
            k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
            handle = k32.CreateJobObjectW(None, None)
            if handle:
                self._job = handle
        except Exception:
            self._job = None

    def attach(self, proc):
        if proc is None:
            return
        pid = getattr(proc, "pid", None)
        if pid:
            self.root_pids.add(int(pid))
        raw_handle = getattr(proc, "_handle", None)
        if self._job and raw_handle:
            try:
                k32 = ctypes.WinDLL("kernel32", use_last_error=True)
                k32.AssignProcessToJobObject.restype = wintypes.BOOL
                k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
                k32.AssignProcessToJobObject(self._job, wintypes.HANDLE(int(raw_handle)))
            except Exception:
                pass

    def _job_pids(self):
        if not self._job:
            return set()
        try:
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.QueryInformationJobObject.restype = wintypes.BOOL
            k32.QueryInformationJobObject.argtypes = [
                wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
            ]
            # JOBOBJECT_BASIC_PROCESS_ID_LIST (class 3):
            # DWORD NumberOfAssignedProcesses; DWORD NumberOfProcessIdsInList; ULONG_PTR ProcessIdList[N]
            ptr_size = ctypes.sizeof(ctypes.c_void_p)
            max_ids = 256
            buf = ctypes.create_string_buffer(8 + max_ids * ptr_size)
            ret = wintypes.DWORD(0)
            ok = k32.QueryInformationJobObject(self._job, 3, buf, len(buf), ctypes.byref(ret))
            if not ok or ret.value < 8:
                return set()
            _, count = struct.unpack_from("<II", buf.raw, 0)
            count = min(count, max_ids)
            fmt = "<Q" if ptr_size == 8 else "<I"
            out = set()
            for idx in range(count):
                val, = struct.unpack_from(fmt, buf.raw, 8 + idx * ptr_size)
                if val:
                    out.add(int(val))
            return out
        except Exception:
            return set()

    def pids(self):
        import psutil
        found = self._job_pids()
        for rpid in list(self.root_pids):
            try:
                p = psutil.Process(rpid)
                is_running = getattr(p, "is_running", None)
                if callable(is_running) and not is_running():
                    continue
                found.add(rpid)
                children_fn = getattr(p, "children", None)
                if callable(children_fn):
                    for child in children_fn(recursive=True):
                        found.add(child.pid)
            except (psutil.Error, AttributeError):
                pass
        return found

    def close(self):
        if self._job:
            try:
                k32 = ctypes.WinDLL("kernel32", use_last_error=True)
                k32.CloseHandle.argtypes = [wintypes.HANDLE]
                k32.CloseHandle(self._job)
            except Exception:
                pass
            self._job = None


def application_executable(exe, *, full_access=None):
    exe_path = Path(exe)
    name = exe_path.name.casefold()
    if is_uninstaller(exe_path) or name in _ALWAYS_BLOCKED_EXES:
        return False
    if full_access is None:
        full_access = is_full_access(workstation_mode(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT")))
    if not full_access and name in _BACKGROUND_ONLY_BLOCKED_EXES:
        return False
    subsys = pe_subsystem(exe_path)
    if subsys == 2:
        return True
    if full_access:
        if subsys == 3:
            return True
        if _is_appexeclink(exe_path):
            return True
    return False


@lru_cache(maxsize=128)
def product(exe, stamp):
    import win32api
    try:
        lang, cp = win32api.GetFileVersionInfo(str(exe), r"\VarFileInfo\Translation")[0]
        base = f"\\StringFileInfo\\{lang:04x}{cp:04x}\\"
        return tuple(normalized(win32api.GetFileVersionInfo(str(exe),base+k) or "") for k in ("CompanyName","ProductName"))
    except (OSError, IndexError, win32api.error):
        return "", ""


def same_application(entry, image):
    if image == entry or os.path.normcase(str(image)) == os.path.normcase(str(entry)):
        return True
    # AppExecLink aliases (e.g., %LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe -> Program Files\WindowsApps\...\WindowsTerminal.exe)
    pkg_family, _, target_exe = _appexeclink_info(str(entry))
    if target_exe is not None:
        if os.path.normcase(str(image)) == os.path.normcase(str(target_exe)):
            return True
        if target_exe.parent != Path(target_exe.anchor) and image.is_relative_to(target_exe.parent):
            return True
    entry_low = entry.name.casefold()
    if entry_low in _APPEXECLINK_KNOWN_TARGETS and "\\windowsapps\\" in str(entry).casefold():
        expected_name, expected_pkg = _APPEXECLINK_KNOWN_TARGETS[entry_low]
        image_str_low = str(image).casefold()
        if image.name.casefold() == expected_name and expected_pkg in image_str_low:
            return True
    if pkg_family and "\\windowsapps\\" in str(image).casefold():
        prefix = pkg_family.split("_", 1)[0].casefold()
        if prefix and prefix in str(image).casefold():
            return True
    # A versioned GUI can live below a small launcher (either same exe name in a versioned
    # subfolder, or a differently named main binary under the same dedicated app directory).
    # A shared parent folder or generic system root alone can never identify an installation.
    if (not image.is_relative_to(entry.parent)
            or entry.parent == Path(entry.anchor)
            or entry.parent in {Path(os.environ[k]) for k in ("ProgramFiles","ProgramFiles(x86)","LOCALAPPDATA","USERPROFILE") if os.getenv(k)}):
        return False
    if image.name.casefold() == entry.name.casefold() and image.parent == entry.parent:
        return False
    try:
        publisher, name = product(entry,tuple(version(entry)))
        other, title = product(image,tuple(version(image)))
    except OSError:
        return False
    family = re.sub(r"[\s._-]+(?:launcher|bootstrapper|updater|helper|启动器)$", "", name)
    other_family = re.sub(r"[\s._-]+(?:launcher|bootstrapper|updater|helper|启动器)$", "", title)
    if not (publisher and publisher == other and family and other_family):
        return False
    if image.name.casefold() == entry.name.casefold():
        return family == title or family == other_family
    return family == other_family or (len(family) >= 3 and (other_family.startswith(family) or family.startswith(other_family)))


def _visible_hwnds_for(pids):
    import win32gui
    import win32process
    out = set()
    if not pids:
        return out
    def collect(hwnd, _):
        try:
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            if pid in pids and win32gui.IsWindowVisible(hwnd):
                out.add(hwnd)
        except win32gui.error:
            pass
        return True
    try:
        win32gui.EnumWindows(collect, None)
    except win32gui.error:
        pass
    return out


def windows_for(pids, document=None, *, ignore_hwnds=None):
    import win32gui
    import win32process
    windows = []
    skip = set(ignore_hwnds) if ignore_hwnds else set()
    def candidate(hwnd, _):
        try:
            if hwnd in skip:
                return True
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            if pid not in pids or not win32gui.IsWindowVisible(hwnd):
                return True
            cloaked = wintypes.DWORD()
            ctypes.windll.dwmapi.DwmGetWindowAttribute(ctypes.c_void_p(hwnd),14,ctypes.byref(cloaked),ctypes.sizeof(cloaked))
            if cloaked.value or win32gui.GetWindowLong(hwnd,-20) & 0x80:  # tool windows include tray flyouts
                return True
            title = win32gui.GetWindowText(hwnd).strip()
            if document and document.name.casefold() not in title.casefold() and document.stem.casefold() not in title.casefold():
                return True
            minimized = bool(win32gui.IsIconic(hwnd))
            left, top, right, bottom = win32gui.GetWindowRect(hwnd)
            if minimized:
                left, top, right, bottom = win32gui.GetWindowPlacement(hwnd)[4]
            if title and right-left >= 100 and bottom-top >= 60:
                info = {"state":window_state(title), "pid":pid, "hwnd":hwnd, "title":title[:240], "minimized":minimized,
                        "responding":not ctypes.windll.user32.IsHungAppWindow(ctypes.c_void_p(hwnd)),
                        "foreground":hwnd==win32gui.GetForegroundWindow()}
                windows.append(((info["state"]=="visible", info["responding"], (right-left)*(bottom-top)), hwnd, info))
        except win32gui.error:
            pass  # A window may close while EnumWindows is visiting it.
        return True
    if pids:
        try:
            win32gui.EnumWindows(candidate,None)
        except win32gui.error as exc:
            if exc.winerror not in (0,2,1400): raise
    return max(windows, key=lambda w:w[0])[1:] if windows else (None, None)


def matching_pids(exe, directory=None):
    import psutil
    result = set()
    pkg_family, aumid, _ = (None, None, None) if directory is not None else _appexeclink_info(str(exe))
    aumid_cf = aumid.casefold() if aumid else ""
    pkg_cf = pkg_family.casefold() if pkg_family else ""
    for process in psutil.process_iter(["exe"]):
        image = process.info["exe"]
        if image and (Path(image).is_relative_to(directory) if directory else same_application(exe,Path(image))):
            result.add(process.pid)
            continue
        if directory is None and (aumid_cf or pkg_cf):
            if aumid_cf and _process_aumid(process.pid).casefold() == aumid_cf:
                result.add(process.pid)
            elif pkg_cf and _process_package_family(process.pid).casefold() == pkg_cf:
                result.add(process.pid)
    return result


def wait_window(exe, pid, timeout=6, directory=None, document=None, *, family=False, check=lambda: None,
                tracker=None, ignore_hwnds=None):
    import psutil
    start = time.monotonic()
    stable, since, last = None, start, None
    while time.monotonic() - start < timeout:
        check()
        if family or directory is not None or pid is None:
            pids = set(matching_pids(exe, directory))
        else:
            try:
                pids = {pid} if same_application(exe, Path(psutil.Process(pid).exe())) else set()
            except psutil.Error:
                pids = set()
        if tracker is not None:
            pids |= tracker.pids()
        if not pids and not (family or directory is not None or pid is None):
            return {"state":"not_verified","reason":"launcher_exited_or_changed"}
        hwnd, last = (
            windows_for(pids, document, ignore_hwnds=ignore_hwnds)
            if ignore_hwnds else windows_for(pids, document)
        )
        mark = (hwnd, last["title"]) if last else None
        if mark != stable:
            stable, since = mark, time.monotonic()
        if last:
            last["observed_after_ms"] = round((time.monotonic()-start)*1000)
            if last["responding"] and last["state"] == "visible" and time.monotonic()-since >= .28:
                return last
        time.sleep(.15 if directory is None else .35)
    return last or {"state":"not_verified","reason":"no_visible_window_yet"}


def observe(request):
    pid = request["pid"]
    if type(pid) is not int or pid < 1:
        raise ValueError("缺少有效启动 PID")
    target = Path(request["target"]).resolve()
    if not gui_executable(target) and not _is_appexeclink(target):
        return {"state":"not_checked","reason":"non_gui_or_unavailable"}
    if target.name.lower() == "explorer.exe":
        return {"state":"not_checked","reason":"shell_launcher"}
    observation=wait_window(target,pid)
    if observation["state"]=="not_verified":
        # Some launchers hand off to an existing process with the same executable.
        return windows_for(matching_pids(target))[1] or observation
    return observation


@contextmanager
def launch_lock(key):
    import win32event
    handle = win32event.CreateMutex(None, False, "Local\\GeminiOffice-App-" + fingerprint(key))
    try:
        if win32event.WaitForSingleObject(handle, 12000) not in (0, 128):
            raise ValueError("此程序正在启动。请用 windows.App 的 launch_status 查看原窗口")
        try:
            yield
        finally:
            win32event.ReleaseMutex(handle)
    finally:
        handle.Close()


def pending_pid(prior, exe, steam):
    import psutil
    if steam and not 0 <= time.time() - prior.get("sent", 0) < 30:
        return None
    try:
        proc = psutil.Process(prior["pid"])
        if proc.create_time() == prior["born"] and Path(proc.exe()) == exe:
            # Steam often passes requests to its main client. Keep the game's own PID distinct.
            return proc.pid
    except (psutil.Error, KeyError):
        pass
    if steam and 0 <= time.time() - prior.get("sent", 0) < 30:
        return prior.get("pid")


def _is_foreground_launch_mode(root):
    from win_input import mode
    return mode(root) in ("autonomous", "full")


def tray_retry_budget_s(root, *, window_request=False):
    if _is_foreground_launch_mode(root):
        return 1.2 if window_request else 6.0
    return 0.0 if window_request else 18.0


def watch_launch_focus(check, root, owns_window):
    """Return the original focus if the new application activates itself during startup."""
    if _is_foreground_launch_mode(root):
        return check
    import psutil
    import win32event
    import win32gui
    import win32process
    from win_input import foreground_allowed, input_tick, keys_down, set_foreground

    original = win32gui.GetForegroundWindow()
    tick = input_tick()
    if not original or tick is None or not foreground_allowed(root):
        return check
    try:
        original_owner = win32process.GetWindowThreadProcessId(original)
    except win32gui.error:
        return check
    attempted = None
    released = False

    def observe():
        nonlocal attempted, released
        check()
        if released:
            return
        current = win32gui.GetForegroundWindow()
        if current == original:
            attempted = None
            return
        if input_tick() != tick or keys_down():
            released = True
            return
        if not current or current == attempted:
            return
        try:
            if not owns_window(current):
                released = True
                return
            lock = win32event.CreateMutex(None, False, r"Local\GeminiOffice.CuaForeground")
            try:
                if win32event.WaitForSingleObject(lock, 0) not in (0, 128):
                    return
                try:
                    check()
                    if (win32gui.GetForegroundWindow() == current and input_tick() == tick and not keys_down()
                            and win32process.GetWindowThreadProcessId(original) == original_owner):
                        attempted = current
                        set_foreground(original)
                finally:
                    win32event.ReleaseMutex(lock)
            finally:
                lock.Close()
        except (OSError, win32gui.error, psutil.Error):
            # A splash screen or the user's previous window may already have closed.
            return
    return observe


def named_game(request, check_request):
    import psutil
    from artifact_io import read_action_receipt, write_once
    from .app_entries import known_folder, normalized
    from .game_entries import discover_scoped
    name, folder = request.get("name"), request.get("folder")
    if not isinstance(name, str) or not name.strip() or len(name) > 240 or not isinstance(folder, str) or not folder:
        raise ValueError("按名称启动游戏需要 name 和已知 folder")
    identity = {"request_id":request["request_id"], "name":normalized(name),
                "folder":os.path.normcase(os.path.normpath(folder))}

    def launch():
        found = discover_scoped(folder, name, known_folder)
        matches = [m for m in found["matches"] if normalized(m["name"]) == identity["name"]]
        if not found["complete"] or found["result_truncated"]:
            phase = "incomplete"
        elif not matches:
            phase = "not_found"
        elif len(matches) != 1 or not matches[0].get("path") or matches[0].get("entry_type") == "shortcut":
            phase = "needs_selection"
        else:
            target = matches[0]["path"]
            launched = open_entry({"operation":"open","target":target}, check_request)
            born = None
            if launched.get("pid"):
                try: born = psutil.Process(launched["pid"]).create_time()
                except psutil.Error: pass
            resolved_game_dir = None
            try:
                _, _, gdir = resolve_entry(entry_path(target))
                if gdir:
                    resolved_game_dir = str(gdir)
            except (OSError, ValueError):
                pass
            return {**launched, "kind":"game", "name":matches[0]["name"],
                    "game_dir": resolved_game_dir or matches[0].get("folder"),
                    "is_steam": bool(resolved_game_dir),
                    "original_started":born}
        return {**found,"phase":phase,"exact_count":len(matches),"requested":False,"verified":False,
                "next":"没有启动程序。请依据扫描范围、候选名称和目录继续核实。"}

    if request["operation"] == "status":
        receipt = read_action_receipt("named_game_launch", identity)
    else:
        receipt = write_once("named_game_launch", identity, launch)
        if not receipt.get("replayed"):
            return receipt
    if not receipt.get("path"):
        return receipt
    pid, born = receipt.get("pid"), receipt.get("original_started")
    is_steam = bool(receipt.get("is_steam"))
    game_dir_str = receipt.get("game_dir")
    if not is_steam:
        try:
            _, _, gdir = resolve_entry(entry_path(receipt["path"]))
            if gdir:
                is_steam = True
                game_dir_str = str(gdir)
        except (OSError, ValueError):
            pass
    original = {"kind":"game","name":receipt["name"],"path":receipt["path"],"request_id":identity["request_id"],
                "pid":pid,"original_started":born,"original_phase":receipt["phase"],"original_requested":receipt["requested"],
                "requested":False,**({"replayed":True} if receipt.get("replayed") else {})}
    if is_steam and game_dir_str:
        # Steam launcher (`steam.exe -applaunch`) exits immediately after handing off to Steam;
        # verify the actual game process inside the Steam install directory instead of `steam.exe` PID.
        exe_hint = Path(receipt.get("executable") or receipt["path"])
        game_pids = matching_pids(exe_hint, Path(game_dir_str))
        if not game_pids:
            return {**original,"verified":False,"phase":"closed","window":{"state":"not_running"}}
        _, window = windows_for(game_pids)
        verified = bool(window and window["state"]=="visible" and window["responding"])
        live_pid = window["pid"] if window and "pid" in window else min(game_pids)
        return {**original,"pid":live_pid,"verified":verified,"phase":"opened" if verified else "background_only",
                "window":window or {"state":"not_verified","reason":"no_matching_window"}}
    if not pid or born is None:
        return {**original,"verified":False,"phase":"needs_observation","next":"原启动未能取得进程身份，请只读核对窗口。"}
    try:
        same = psutil.Process(pid).create_time() == born
    except psutil.NoSuchProcess:
        same = False
    except psutil.AccessDenied:
        return {**original,"verified":False,"phase":"needs_observation","next":"当前无法读取原进程身份。"}
    if not same:
        return {**original,"verified":False,"phase":"closed","window":{"state":"not_running"}}
    # An externally opened second instance must not become proof for this request.
    _, window = windows_for({pid})
    verified = bool(window and window["state"]=="visible" and window["responding"])
    return {**original,"verified":verified,"phase":"opened" if verified else "background_only",
            "window":window or {"state":"not_verified","reason":"no_matching_window"}}


def _stop_generation_digest(root):
    path = Path(root) / "desktop-stop-generation.txt"
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except FileNotFoundError:
        return None
    except OSError:
        return f"err:{time.monotonic_ns()}"


def _stop_flag_present(root):
    try:
        (Path(root) / "desktop-stop.txt").stat()
        return True
    except FileNotFoundError:
        return False
    except OSError:
        return True


def open_entry(request, check_request=lambda: None):
    from win_input import mode, revision
    root=Path(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT",Path(__file__).resolve().parents[1]))
    initial_mode=mode(root)
    initial=revision(root)
    def _stop_gen():
        return _stop_generation_digest(root)
    initial_stop_gen=_stop_gen()
    def check():
        check_request()
        if request["operation"]!="status":
            cur_mode=mode(root)
            downgraded=access_rank(cur_mode)<access_rank(initial_mode)
            if cur_mode=="readonly" or downgraded or _stop_gen()!=initial_stop_gen or _stop_flag_present(root):
                raise ValueError("mode_changed：原应用请求已停止或权限已改变")
    check()
    if request.get("kind")=="game":
        return named_game(request, check)
    if "app_id" in request:
        from office.registered_apps import open_registered
        def registered(status):
            return open_registered(request["app_id"], status, launch_lock,root,check,watch_launch_focus)
        status = request["operation"] == "status"
        if "request_id" not in request:
            return registered(status)
        from artifact_io import read_action_receipt, write_once
        identity = {key: request[key] for key in ("app_id", "request_id")}
        if status:
            receipt = read_action_receipt("registered_app_launch", identity)
        else:
            receipt = write_once("registered_app_launch", identity, lambda: registered(False),
                                 receipt_fields={"app_id", "phase", "requested"})
            if not receipt.get("replayed"):
                return receipt
        if "app_id" not in receipt:
            return receipt
        return {**registered(True), "request_id": identity["request_id"], "request_phase": receipt["phase"],
                **({"replayed": True} if receipt.get("replayed") else {})}
    import psutil
    import win32con
    import win32gui
    fg_mode = _is_foreground_launch_mode(root)
    entry = entry_path(request["target"])
    exe, arguments, game_dir = resolve_entry(entry, allow_arguments=fg_mode)
    if is_uninstaller(exe, arguments):
        raise ValueError("不自动执行卸载入口")
    launch_cwd = exe.parent
    if request.get("cwd") is not None:
        req_cwd = Path(request["cwd"]).resolve(strict=True)
        if fg_mode:
            if not req_cwd.is_dir():
                raise ValueError("应用工作目录不存在")
            launch_cwd = ordinary_path(req_cwd)
        elif req_cwd != exe.parent:
            raise ValueError("应用工作目录应与发现的程序目录相符")
    if not application_executable(exe, full_access=fg_mode):
        raise ValueError("请选择已安装的图形应用入口")
    raw_docs = request.get("documents") or []
    raw_cli_args = request.get("args") or []
    new_instance = bool(request.get("new_instance"))
    formats = {".txt",".rtf",".csv",".tsv",".md",".pdf",".docx",".xlsx",".pptx",".odt",".ods",".odp",
               ".png",".jpg",".jpeg",".webp",".gif",".bmp",".tif",".tiff",".wav",".mp3",".mp4",".webm",".zip",".7z"}
    paths = []
    target_dirs = []
    extra_args = []
    if fg_mode:
        if not isinstance(raw_docs, list) or not isinstance(raw_cli_args, list):
            raise ValueError("启动参数需为文本列表")
        combined_inputs = [*raw_docs, *raw_cli_args]
        if len(combined_inputs) > 32 or not all(
            isinstance(v, str) and len(v) <= 4096 and "\0" not in v for v in combined_inputs
        ):
            raise ValueError("启动参数需为不超过 32 项的文本列表")
        if is_uninstaller(exe, combined_inputs):
            raise ValueError("不自动执行卸载参数")
        for value in combined_inputs:
            extra_args.append(value)
            try:
                cand = Path(value)
                if cand.is_absolute():
                    resolved = cand.resolve(strict=True)
                    if resolved.is_file():
                        paths.append(entry_path(str(resolved)))
                    elif resolved.is_dir():
                        target_dirs.append(ordinary_path(resolved))
            except (OSError, ValueError):
                pass
    else:
        if not isinstance(raw_docs, list) or not isinstance(raw_cli_args, list):
            raise ValueError("文档列表须由本机完整路径组成")
        combined_inputs = [*raw_docs, *raw_cli_args]
        if len(combined_inputs) > 8:
            raise ValueError("文档列表须由本机完整路径组成")
        paths = [entry_path(value) for value in combined_inputs]
        if any(path.suffix.casefold() not in formats for path in paths) or paths and (arguments or game_dir):
            raise ValueError("此入口接受普通文档、图像、媒体或压缩包。其他文档可从应用的打开对话框选择")
        extra_args = [str(p) for p in paths]
    document = paths[-1] if paths else (target_dirs[-1] if target_dirs else None)
    has_explicit_payload = bool(extra_args)
    has_cli_flags = len(extra_args) > (len(paths) + len(target_dirs))
    arguments = [*arguments, *extra_args]
    key = os.path.normcase(str(game_dir or exe)) + "".join("|"+os.path.normcase(str(path)) for path in paths)
    if target_dirs:
        key += "".join("|dir:" + os.path.normcase(str(d)) for d in target_dirs)
    if has_cli_flags:
        key += "|args:" + fingerprint(json.dumps(extra_args, ensure_ascii=False))
    status_only = request["operation"] == "status"
    reconcile = request["operation"] == "reconcile"
    before = win32gui.GetForegroundWindow()
    tracker = _LaunchJobTracker()
    try:
        with (nullcontext() if status_only else launch_lock(key)):
            slot = state_file("sessions", key)
            prior = recorded(slot)
            pids = matching_pids(exe, game_dir)
            _, window = (None, None) if new_instance else windows_for(pids, document)
            pending = None if new_instance else pending_pid(prior, exe, game_dir is not None)
            pid = window["pid"] if window else pending
            # A user or another launcher may already be starting this image.
            # Never reuse an existing bare process when explicit files, directories, CLI args, or new_instance were requested.
            if pid is None and pids and not document and not has_explicit_payload and not new_instance:
                pid = min(pids)
            ages = []
            for running in pids:
                try: ages.append(time.time()-psutil.Process(running).create_time())
                except psutil.Error: pass
            starting = bool(
                not new_instance
                and not has_cli_flags
                and (ages and max(ages)<12 or pending and 0<=time.time()-prior.get("sent",0)<12)
            )
            if new_instance:
                reused = False
            elif has_explicit_payload:
                # Only treat as reused if a visible window already matches the exact requested file/dir and no CLI flags were passed.
                reused = bool(window and document and not has_cli_flags)
                if not reused:
                    window = None
                    pid = None
            else:
                reused = bool(pid)
            pre_hwnds = _visible_hwnds_for(pids) if new_instance else set()
            child = None
            history_saved = True
            wake = None
            def start(activate=False):
                check()
                info = subprocess.STARTUPINFO()
                info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
                info.wShowWindow = win32con.SW_SHOWNORMAL if activate else win32con.SW_SHOWNOACTIVATE
                proc = subprocess.Popen([str(exe), *arguments], executable=str(exe), cwd=launch_cwd, startupinfo=info,
                                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,close_fds=True)
                tracker.attach(proc)
                return proc
            def owns_window(hwnd):
                import win32process
                wpid = win32process.GetWindowThreadProcessId(hwnd)[1]
                if wpid in tracker.pids():
                    return True
                image = Path(psutil.Process(wpid).exe())
                return image.is_relative_to(game_dir) if game_dir else same_application(exe, image)
            want_activate = bool(request.get("activate")) or fg_mode
            if not reused and not status_only and not reconcile:
                if not want_activate:
                    check = watch_launch_focus(check, root, owns_window)
                child = start(activate=want_activate)
                pid = child.pid
                try:
                    born = psutil.Process(pid).create_time()
                except psutil.Error:
                    born = None
                try:
                    store(slot, {"pid":pid, "born":born, "sent":time.time()})
                except OSError:
                    history_saved = False
            if not status_only and (not window or window["state"] == "starting") and (pid or not reconcile):
                existing = reused and not document and not game_dir and not has_explicit_payload
                wait_kwargs = {"directory": game_dir, "document": document, "family": True, "check": check}
                if child is not None:
                    wait_kwargs["tracker"] = tracker
                if pre_hwnds:
                    wait_kwargs["ignore_hwnds"] = pre_hwnds
                window = wait_window(exe, pid, timeout=.75 if existing and not starting else 7, **wait_kwargs)
                if not game_dir and window["state"] == "not_verified":
                    # Single-instance apps / AppExecLink / Electron launchers may show a window in an existing or child process.
                    live_pids = set(matching_pids(exe)) | tracker.pids()
                    fallback_doc = None if (has_cli_flags or target_dirs) else document
                    found_win = (
                        windows_for(live_pids, fallback_doc, ignore_hwnds=pre_hwnds)[1]
                        if pre_hwnds else windows_for(live_pids, fallback_doc)[1]
                    )
                    if not found_win and has_explicit_payload and child is not None:
                        found_win = windows_for(live_pids)[1]
                    window = found_win or window
                    pids = live_pids
                    if pids and not document and not has_explicit_payload and not new_instance and window["state"]=="not_verified":
                        from .app_tray import wake_once
                        from win_input import foreground_allowed
                        prior_wake_pids = set(pids)
                        if reused and not reconcile and not want_activate:
                            check = watch_launch_focus(check, root, owns_window)
                        def reactivate():
                            nonlocal child
                            child = start(activate=want_activate or foreground_allowed(root))
                        def find_live_window():
                            return windows_for(set(matching_pids(exe)) | tracker.pids())[1]
                        names=[entry.stem,exe.stem,product(exe,tuple(version(exe)))[1]]
                        until=time.monotonic()+tray_retry_budget_s(root, window_request=bool(request.get("window_request")))
                        while True:
                            wake=wake_once(slot,pids,names,find_live_window,root,check,
                                           reactivate if reused and not starting and not reconcile and not arguments else None)
                            delay=max(0.0, wake.get("retry_after_ms",0)/1000.0)
                            remaining=until-time.monotonic()
                            if wake["reason"]!="tray_input_busy" or delay<=0 or delay>remaining: break
                            retry=time.monotonic()+delay
                            while time.monotonic()<retry and not find_live_window():
                                check()
                                time.sleep(min(.15,max(0,retry-time.monotonic())))
                            if find_live_window(): break
                        check()
                        # A window may finish starting while the notification area is inspected.
                        end = time.monotonic()+(4 if wake["reason"] in ("entry_dispatched","tray_dispatched","tray_already_dispatched","tray_not_found","tray_icon_not_exposed","tray_overflow_unavailable","tray_unavailable") else (1.5 if wake["reason"]=="hidden_window_restored" else .25))
                        while True:
                            found = find_live_window()
                            if found:
                                window=found
                                if found["state"]=="visible" and found["responding"]: break
                            if time.monotonic()>=end: break
                            check()
                            time.sleep(.12)
            if not status_only:
                check()
            if window and window.get("hwnd"):
                window["foreground"] = window["hwnd"] == win32gui.GetForegroundWindow()
            verified = bool(window and window["state"] == "visible" and window["responding"])
            duplicate_instance_warning = False
            existing_hidden_windows = []
            existing_older_pids = []
            if reused and child is not None and not status_only:
                active_pid = window["pid"] if (window and "pid" in window) else pid
                prior_set = set(locals().get("prior_wake_pids") or pids or ())
                older_pids = sorted(p for p in prior_set if p != child.pid and p != active_pid)
                if older_pids and (child.pid not in prior_set or (active_pid and active_pid not in prior_set)):
                    try:
                        from .app_tray import hidden_main_details
                        existing_hidden_windows = hidden_main_details(
                            set(older_pids),
                            locals().get("names") or [entry.stem, exe.stem],
                        )
                    except Exception:
                        existing_hidden_windows = []
                    if existing_hidden_windows:
                        duplicate_instance_warning = True
                        existing_older_pids = older_pids
            if verified and not status_only and (previous:=recorded(slot)).get("tray_owners"):
                previous.pop("tray_owners",None)
                previous.pop("tray_dispatched_at",None)
                previous.pop("tray_method",None)
                store(slot,previous)
            if verified and not status_only and request.get("name"):
                try:
                    remember(request["name"], entry)
                except OSError:
                    history_saved = False
            phase = ("opened" if verified else "starting" if child or starting or document and pending or game_dir and pid
                     else "background_only" if pid else "not_running")
            exit_code = child.poll() if child is not None else None
            if not verified and window and window["state"] == "blocked":
                phase = "blocked"
            elif not verified and exit_code is not None and game_dir is None:
                phase = "exited"
            if verified:
                if duplicate_instance_warning:
                    first_hidden = existing_hidden_windows[0]
                    next_step=(f"注意：检测到新进程实例（可能为多开登录窗），而旧进程 PID {first_hidden['pid']} 仍持有隐藏主窗口 hwnd {first_hidden['hwnd']}（{first_hidden.get('title') or ''}）。如当前窗口提示已登录或按钮灰显，请优先激活旧实例窗口或检查 existing_hidden_windows。")
                else:
                    next_step=("用 windows.Window 的 restore 恢复并观察此 hwnd。" if window.get("minimized")
                               else "用 windows.Window 的 snapshot 传此 hwnd 继续操作。")
            elif wake:
                next_step={
                    "tray_ambiguous":"托盘中有多个匹配项。请核对目标应用的入口和窗口，再继续原任务。",
                    "tray_input_busy":"键鼠空闲后可用原入口继续唤起。",
                    "tray_foreground_unavailable":"当前桌面模式只允许后台操作。可以继续只读查窗。",
                    "tray_not_found":"未找到可核实的通知图标。可按应用名称核对其他已注册的启动入口。",
                }.get(wake["reason"],"按 status_call 核对原入口的窗口。")
            elif status_only and phase=="background_only":
                next_step="进程在后台运行。用原入口 launch_executable 唤起窗口。"
            else:
                next_step=None if status_only or verified else "按 status_call 核对原入口的窗口。"
            return {"path":str(entry), "executable":str(exe), "pid":window["pid"] if window and "pid" in window else pid,
                    **({"status_call":{"name":"windows.App", "arguments":{"mode":"launch_status", "executable":str(entry),
                        **({"args":[str(path) for path in paths]} if paths else {})}}} if not status_only and not verified else {}),
                    "requested":child is not None, "reused":reused, "verified":verified,
                    **({"duplicate_instance_warning": True, "existing_hidden_windows": existing_hidden_windows,
                        "existing_pids": existing_older_pids} if duplicate_instance_warning else {}),
                    **({"requested_documents":[str(path) for path in paths], "observed_document":str(document) if verified else None} if paths else {}),
                    **({"requested_args":list(extra_args)} if extra_args else {}),
                    "window":window or {"state":"not_verified","reason":"no_matching_window"},
                    "phase":("waiting_for_idle" if wake["reason"]=="tray_input_busy" else "needs_observation") if wake and not verified else phase,
                    **({"wake":wake} if wake else {}), "launcher_exit_code":exit_code, "history_saved":history_saved,
                    "desktop_mode": "full" if fg_mode else ("idle_tray" if wake and wake.get("matched_by") else "parallel"),
                    "foreground_unchanged":before==win32gui.GetForegroundWindow(),"next":next_step}
    finally:
        tracker.close()
