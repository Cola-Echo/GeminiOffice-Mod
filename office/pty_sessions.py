"""Persistent Windows ConPTY terminal sessions (Codex unified_exec equivalent) with Job Object isolation and pipe fallback."""
import atexit
import codecs
import ctypes
from ctypes import wintypes as w
import json
import msvcrt
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from contextlib import nullcontext
from functools import wraps
from pathlib import Path

from job_approval import (candidate_session_keys, command_review_approved, create_command_review, exact_command_review, needs_dispatch_review,
                          normalize_session_key, review, session_prefix_permits, signature)
from program_jobs import (_hits_sensitive_runtime_or_browser_dir, _shell_tokens, command_risk,
                          development_read, evaluate_command_policy, managed_python_exe,
                          managed_pythonpath, readonly_local_path, readonly_powershell, unattended_powershell)
from project_space import (access_revision, allows_finance_auto, authorized_unbound_path,
                           effective_runtime_policy, is_controlled_skill_path, is_full_access,
                           is_revision_downgraded, ordinary_path, ordinary_read_path,
                           path_access_scope, state_directory, working_path, workstation_mode)
from reports import checked


MAX_LIVE_SESSIONS = 16
IDLE_TTL_SECONDS = 20 * 60  # 20 minutes (applies ONLY when idle, never while a command is running)
EXIT_TOMBSTONE_SECONDS = 10 * 60  # 10 minutes retention after shell exit so final output/exit code can be read
MAX_BUFFER_CHARS = 512 * 1024
MAX_RETURN_CHARS = 32 * 1024
PTY_LOG_MAX_BYTES = 16 * 1024 * 1024
PTY_LOG_KEEP_BYTES = 8 * 1024 * 1024
MAX_COMMAND_LOG_BYTES = 4 * 1024 * 1024


def _command_log_slice(path, start, fallback):
    if path is not None:
        try:
            with path.open("rb") as stream:
                stream.seek(start)
                return stream.read(MAX_COMMAND_LOG_BYTES).decode("utf-8", errors="replace")
        except OSError:
            pass
    return fallback


def _cap_output(text):
    if len(text) <= MAX_RETURN_CHARS:
        return text
    half = MAX_RETURN_CHARS // 2 - 80
    omitted = len(text) - half * 2
    return text[:half] + f"\n... [omitted {omitted} chars] ...\n" + text[-half:]


def _windows_to_wsl_path(win_path):
    raw = str(win_path or "").strip()
    if not raw:
        return raw
    if raw.startswith("/"):
        return raw
    m = re.match(r"^([A-Za-z]):[\\/](.*)$", raw)
    if m:
        drive = m.group(1).lower()
        rest = m.group(2).replace("\\", "/")
        return f"/mnt/{drive}/{rest}" if rest else f"/mnt/{drive}"
    if re.fullmatch(r"[A-Za-z]:", raw):
        return f"/mnt/{raw[0].lower()}"
    return raw.replace("\\", "/")


def _normalize_reported_cwd(raw_cwd, shell):
    if not raw_cwd:
        return raw_cwd
    if shell == "bash":
        m = re.fullmatch(r"/([a-zA-Z])(?:/(.*))?", raw_cwd)
        if m:
            drive = m.group(1).upper()
            rest = (m.group(2) or "").replace("/", "\\")
            return f"{drive}:\\{rest}" if rest else f"{drive}:\\"
    if shell == "wsl":
        m = re.fullmatch(r"/mnt/([a-zA-Z])(?:/(.*))?", raw_cwd)
        if m:
            drive = m.group(1).upper()
            rest = (m.group(2) or "").replace("/", "\\")
            return f"{drive}:\\{rest}" if rest else f"{drive}:\\"
    return raw_cwd


def _fallback_console_encoding():
    try:
        import locale
        enc = locale.getpreferredencoding(False)
        if enc and enc.lower() not in ("utf-8", "utf8", "ascii"):
            return enc
    except Exception:
        pass
    return "gb18030"

_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_P = ctypes.c_void_p
_SIZE = ctypes.c_size_t


def _bind(lib, name, ret, *args):
    fn = getattr(lib, name, None)
    if fn is None:
        return None
    fn.restype = ret
    fn.argtypes = list(args)
    return fn


_CreatePseudoConsole = _bind(_kernel32, "CreatePseudoConsole", w.LONG, w.DWORD, w.HANDLE, w.HANDLE, w.DWORD, ctypes.POINTER(_P))
_ResizePseudoConsole = _bind(_kernel32, "ResizePseudoConsole", w.LONG, _P, w.DWORD)
_ClosePseudoConsole = _bind(_kernel32, "ClosePseudoConsole", None, _P)
_InitializeProcThreadAttributeList = _bind(_kernel32, "InitializeProcThreadAttributeList", w.BOOL, _P, w.DWORD, w.DWORD, ctypes.POINTER(_SIZE))
_UpdateProcThreadAttribute = _bind(_kernel32, "UpdateProcThreadAttribute", w.BOOL, _P, w.DWORD, _SIZE, _P, _SIZE, _P, _P)
_DeleteProcThreadAttributeList = _bind(_kernel32, "DeleteProcThreadAttributeList", None, _P)
_CreateProcessW = _bind(
    _kernel32, "CreateProcessW", w.BOOL,
    w.LPCWSTR, w.LPWSTR, _P, _P, w.BOOL, w.DWORD, _P, w.LPCWSTR, _P, _P,
)
_SetConsoleCtrlHandler = _bind(_kernel32, "SetConsoleCtrlHandler", w.BOOL, _P, w.BOOL)
class _FileTime(ctypes.Structure):
    _fields_ = [("dwLowDateTime", w.DWORD), ("dwHighDateTime", w.DWORD)]


_OpenProcess = _bind(_kernel32, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
_GetExitCodeProcess = _bind(_kernel32, "GetExitCodeProcess", w.BOOL, w.HANDLE, ctypes.POINTER(w.DWORD))
_GetProcessTimes = _bind(
    _kernel32, "GetProcessTimes", w.BOOL,
    w.HANDLE, ctypes.POINTER(_FileTime), ctypes.POINTER(_FileTime),
    ctypes.POINTER(_FileTime), ctypes.POINTER(_FileTime),
)
_CloseHandle = _bind(_kernel32, "CloseHandle", w.BOOL, w.HANDLE)

_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_STILL_ACTIVE = 259


def _filetime_to_epoch(ft):
    ticks = (int(ft.dwHighDateTime) << 32) | int(ft.dwLowDateTime)
    if ticks <= 0:
        return None
    return ticks / 10_000_000.0 - 11644473600.0


def _process_create_time_win32(pid):
    if not isinstance(pid, int) or pid <= 0 or _OpenProcess is None or _GetProcessTimes is None:
        return None
    handle = _OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return None
    try:
        ct, et, kt, ut = _FileTime(), _FileTime(), _FileTime(), _FileTime()
        if _GetProcessTimes(handle, ctypes.byref(ct), ctypes.byref(et), ctypes.byref(kt), ctypes.byref(ut)):
            return _filetime_to_epoch(ct)
        return None
    finally:
        if _CloseHandle is not None:
            _CloseHandle(handle)


def _process_create_time(pid):
    if not isinstance(pid, int) or pid <= 0:
        return None
    try:
        import psutil
        return float(psutil.Process(pid).create_time())
    except Exception:
        pass
    return _process_create_time_win32(pid)


def _pid_is_alive(pid, *, created_time=None, allow_access_denied=None):
    if not isinstance(pid, int) or pid <= 0 or _OpenProcess is None or _GetExitCodeProcess is None:
        return False
    if allow_access_denied is None:
        allow_access_denied = created_time is None
    handle = _OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        # Access denied (5) indicates an elevated/different-integrity process.
        # When we expect a specific creation time (or disallow unverified AccessDenied),
        # never misreport a recycled high-privilege PID as our own running process.
        if ctypes.get_last_error() == 5:
            return bool(allow_access_denied)
        return False
    try:
        code = w.DWORD(0)
        ok = _GetExitCodeProcess(handle, ctypes.byref(code))
        if not (ok and code.value == _STILL_ACTIVE):
            return False
        if created_time is not None and _GetProcessTimes is not None:
            ct, et, kt, ut = _FileTime(), _FileTime(), _FileTime(), _FileTime()
            if _GetProcessTimes(handle, ctypes.byref(ct), ctypes.byref(et), ctypes.byref(kt), ctypes.byref(ut)):
                actual = _filetime_to_epoch(ct)
                if actual is not None and abs(actual - float(created_time)) > 2.0:
                    return False
        return True
    finally:
        if _CloseHandle is not None:
            _CloseHandle(handle)


def cleanup_orphan_temp_dirs(base_dir=None, *, stale_seconds=3600):
    """Remove leftover %TEMP%\\go-pty-* directories from crashed/dead PTY workers without touching live workers."""
    root = Path(base_dir) if base_dir is not None else Path(tempfile.gettempdir())
    if not root.is_dir():
        return 0
    active_dirs = set()
    try:
        with MANAGER._lock:
            for sess in MANAGER._sessions.values():
                td = getattr(sess, "tmp_dir", None)
                if td is not None:
                    active_dirs.add(os.path.normcase(os.path.normpath(str(td))))
    except Exception:
        pass
    now = time.time()
    removed = 0
    try:
        entries = list(root.glob("go-pty-*"))
    except OSError:
        return 0
    for entry in entries:
        try:
            if entry.is_symlink() or not entry.is_dir():
                continue
            norm = os.path.normcase(os.path.normpath(str(entry)))
            if norm in active_dirs:
                continue
            owner_file = entry / "owner.pid"
            if owner_file.is_file():
                owner_ct = None
                try:
                    raw_owner = owner_file.read_text(encoding="utf-8").strip()
                    parts = raw_owner.split(":", 1)
                    pid = int(parts[0]) if parts and parts[0].isdecimal() else 0
                    if len(parts) == 2 and parts[1]:
                        owner_ct = float(parts[1])
                except (OSError, ValueError):
                    pid = 0
                if pid > 0 and pid != os.getpid() and _pid_is_alive(pid, created_time=owner_ct):
                    continue
                shutil.rmtree(entry, ignore_errors=True)
                if not entry.exists():
                    removed += 1
                continue
            # Legacy directory without owner.pid: only clean when inactive beyond stale_seconds.
            newest = entry.stat().st_mtime
            try:
                for child in entry.iterdir():
                    try:
                        newest = max(newest, child.stat().st_mtime)
                    except OSError:
                        pass
            except OSError:
                pass
            if (now - newest) >= stale_seconds:
                shutil.rmtree(entry, ignore_errors=True)
                if not entry.exists():
                    removed += 1
        except OSError:
            continue
    return removed

PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
EXTENDED_STARTUPINFO_PRESENT = 0x00080000
CREATE_SUSPENDED = 0x00000004
CREATE_NO_WINDOW = 0x08000000
CREATE_UNICODE_ENVIRONMENT = 0x00000400
STARTF_USESHOWWINDOW = 0x00000001
STARTF_USESTDHANDLES = 0x00000100
SW_HIDE = 0


class _StartupInfoW(ctypes.Structure):
    _fields_ = [
        ("cb", w.DWORD), ("reserved", w.LPWSTR), ("desktop", w.LPWSTR), ("title", w.LPWSTR),
        ("x", w.DWORD), ("y", w.DWORD), ("width", w.DWORD), ("height", w.DWORD),
        ("cols", w.DWORD), ("rows", w.DWORD), ("fill", w.DWORD), ("flags", w.DWORD),
        ("show", w.WORD), ("reserved_size", w.WORD), ("reserved2", _P),
        ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE),
    ]


class _StartupInfoExW(ctypes.Structure):
    _fields_ = [("base", _StartupInfoW), ("attributes", _P)]


class _ProcessInfo(ctypes.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE), ("pid", w.DWORD), ("tid", w.DWORD)]


# Strip ANSI/VT escape sequences emitted by ConPTY (OSC, CSI, DCS, 2-char ESC).
# Convert CSI Cursor Forward (\x1b[nC) into literal spaces first so ConPTY
# cursor-jump whitespace compression never glues adjacent words together.
_CSI_CUF_RE = re.compile(r"\x1b\[(\d*)C")
_ANSI_RE = re.compile(
    r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"  # OSC sequences (e.g. window title)
    r"|\x1bP[^\x1b]*\x1b\\"               # DCS sequences
    r"|\x1b\[[0-?]*[ -/]*[@-~]"           # CSI sequences
    r"|\x1b[@-Z\\-_]"                     # 2-char ESC sequences
)
_INCOMPLETE_ESC_RE = re.compile(r"\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*|\][^\x07\x1b]*\x1b?|P[^\x1b]*\x1b?)?\Z")


def _expand_cuf(match):
    raw = match.group(1)
    count = int(raw) if raw else 1
    return " " * min(max(count, 1), 240)


def strip_ansi(text):
    if not text:
        return ""
    cleaned = _CSI_CUF_RE.sub(_expand_cuf, text)
    cleaned = _ANSI_RE.sub("", cleaned)
    cleaned = cleaned.replace("\r\n", "\n")
    # Collapse carriage-return progress overwrites cleanly while preserving normal lines.
    out_lines = []
    for line in cleaned.split("\n"):
        if "\r" in line:
            parts = [p for p in line.split("\r") if p]
            line = parts[-1] if parts else ""
        out_lines.append(line)
    return "\n".join(out_lines)


def _partial_sentinel_holdback(raw_text, sentinel_prefix):
    """Return how many trailing raw chars to hold back when raw_text may end mid-sentinel or mid-ESC."""
    if not raw_text:
        return 0
    hold = 0
    m_esc = _INCOMPLETE_ESC_RE.search(raw_text)
    if m_esc:
        hold = max(hold, len(raw_text) - m_esc.start())
    if sentinel_prefix:
        window_len = min(len(raw_text), max(len(sentinel_prefix) * 4, 256))
        tail_raw = raw_text[-window_len:]
        nl = tail_raw.rfind("\n")
        line_raw = tail_raw[nl + 1:] if nl >= 0 else tail_raw
        cleaned_line = strip_ansi(line_raw)
        if sentinel_prefix in cleaned_line:
            hold = max(hold, len(line_raw))
        else:
            max_k = min(len(cleaned_line), len(sentinel_prefix) - 1)
            for k in range(max_k, 0, -1):
                prefix = sentinel_prefix[:k]
                if cleaned_line.endswith(prefix):
                    if line_raw.endswith(prefix):
                        hold = max(hold, k)
                    else:
                        found = len(line_raw)
                        for pos in range(len(line_raw) - k, -1, -1):
                            if strip_ansi(line_raw[pos:]) == prefix:
                                found = len(line_raw) - pos
                                break
                        hold = max(hold, found)
                    break
    return min(hold, len(raw_text))


def _ps_single_quote(value):
    return "'" + str(value).replace("'", "''") + "'"


def _resolve_shell(shell_name):
    shell = (shell_name or "powershell").strip().lower()
    if shell == "powershell":
        exe = shutil.which("powershell.exe") or str(
            Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
        )
        return "powershell", exe
    if shell == "pwsh":
        exe = shutil.which("pwsh.exe") or shutil.which("pwsh")
        checked(bool(exe), "本机未找到 pwsh（PowerShell 7），请改用 powershell")
        return "pwsh", exe
    if shell == "cmd":
        exe = shutil.which("cmd.exe") or str(
            Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "cmd.exe"
        )
        return "cmd", exe
    if shell == "bash":
        exe = shutil.which("bash.exe") or shutil.which("bash")
        checked(bool(exe), "本机未找到 bash，请改用 powershell 或 cmd")
        return "bash", exe
    if shell == "wsl":
        exe = (
            shutil.which("wsl.exe")
            or shutil.which("wsl")
            or (
                str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "wsl.exe")
                if (Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "wsl.exe").is_file()
                else None
            )
        )
        checked(bool(exe), "本机未找到 wsl.exe，请先安装 WSL 或改用 powershell/bash")
        return "wsl", exe
    raise ValueError("shell 请选择 powershell、pwsh、cmd、bash 或 wsl")


DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC"


def _get_env_ci(env, key_upper):
    for k, v in env.items():
        if k.upper() == key_upper and v:
            return v
    return ""


MAX_YIELD_MS = 90000
DEFAULT_EXEC_YIELD_MS = 12000
DEFAULT_BUILD_EXEC_YIELD_MS = 25000
DEFAULT_STDIN_YIELD_MS = 8000
FINISHED_OUTPUT_SPILL_THRESHOLD = 10000
FAILED_OUTPUT_INLINE_LIMIT = 3000
_DETACHED_JOBS = {}

_BUILD_OR_SCRIPT_CMD_RE = re.compile(
    r"(?:^|[;&|]\s*|\s)(?:py(?:thon3?(?:\.\d+)?)?|pytest|unittest|node|npm|pnpm|yarn|npx|bun|deno|"
    r"tsc|vite|webpack|esbuild|rollup|cargo|rustc|go|dotnet|csc|msbuild|cmake|make|ninja|gradle|mvn|"
    r"pip|uv|poetry|ruff|mypy|flake8|eslint|jest|vitest|mocha|playwright|ffmpeg)(?:\.exe|\.cmd|\.bat)?(?=$|\s)"
    r"|\.(?:py|mjs|cjs|js|ts|tsx|ps1|bat|cmd|sh)(?:['\"]|\s|$)",
    re.IGNORECASE,
)


def _default_exec_yield_ms(command=None):
    """Use 25000ms default yield_ms for build/test/script commands to avoid splitting compiles/renders across turns."""
    if isinstance(command, str) and _BUILD_OR_SCRIPT_CMD_RE.search(command):
        return DEFAULT_BUILD_EXEC_YIELD_MS
    return DEFAULT_EXEC_YIELD_MS


def _write_pty_output_spill(text):
    """Atomically spill verbose PTY output into <state_dir>/.spills/pty_<hex>.txt for office.read_spill."""
    directory = state_directory() / ".spills"
    directory.mkdir(parents=True, exist_ok=True)
    spill_id = "pty_" + uuid.uuid4().hex[:16]
    target = directory / f"{spill_id}.txt"
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", errors="replace", newline="", dir=directory, delete=False, suffix=".tmp"
    ) as fh:
        tmp = Path(fh.name)
        try:
            fh.write(text)
            fh.flush()
        except BaseException:
            fh.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)
    return spill_id


def _compact_head_tail(text, *, spill_id=None, log_path=None, head_chars=1000, tail_chars=1500):
    if len(text) <= head_chars + tail_chars + 160:
        return text
    omitted = len(text) - head_chars - tail_chars
    marker = f" -> spill:{spill_id}" if spill_id else ""
    return f"{text[:head_chars]}\n... [omitted {omitted} chars{marker}] ...\n{text[-tail_chars:]}"


def _finalize_finished_pty_output(out_text, *, exit_code=None, log_path=None, phase=None, timed_out=False):
    """Keep a compact failure excerpt beside diagnostics and spill the full output."""
    text = out_text or ""
    non_zero = exit_code is not None and exit_code != 0
    is_failure = non_zero or bool(timed_out) or phase in ("failed", "timed_out", "error")
    if not is_failure and len(text) <= FINISHED_OUTPUT_SPILL_THRESHOLD:
        return text, {}
    extra = {}
    if is_failure:
        try:
            from diagnostic_slicer import slice_diagnostics
            diag_input = text if text.strip() else f"Command exited with non-zero exit code {exit_code}"
            extra["diagnostic_summary"] = slice_diagnostics(diag_input, exit_code=exit_code, max_chars=3000)
        except Exception:
            extra["diagnostic_summary"] = {
                "exit_code": exit_code,
                "summary": (text.strip()[-400:] or f"Exit code {exit_code}"),
            }
    if len(text) > (FAILED_OUTPUT_INLINE_LIMIT if is_failure else FINISHED_OUTPUT_SPILL_THRESHOLD):
        try:
            spill_id = _write_pty_output_spill(text)
        except OSError:
            spill_id = None
        if spill_id:
            extra["spill_id"] = spill_id
        extra["output_truncated"] = True
        extra["output_total_chars"] = len(text)
        compact = _compact_head_tail(text, spill_id=spill_id)
        return compact, extra
    return text, extra


def _tail_utf8_bytes(text, max_bytes):
    raw = (text or "").encode("utf-8", errors="replace")
    if len(raw) <= max_bytes:
        return text or ""
    if max_bytes <= 0:
        return ""
    tail = raw[-max_bytes:]
    idx = 0
    while idx < len(tail) and (tail[idx] & 0xC0) == 0x80:
        idx += 1
    return tail[idx:].decode("utf-8", errors="replace")


def _compact_pipe_streams(stdout_text, stderr_text, *, diag_extra=None, is_error=False, max_bytes=None):
    """Bound/compact separated stdout/stderr for PipeExecSession collect & status responses."""
    final_stdout = stdout_text or ""
    final_stderr = stderr_text or ""
    if isinstance(diag_extra, dict) and diag_extra.get("output_truncated"):
        spill_id = diag_extra.get("spill_id")
        if is_error and len(final_stdout) + len(final_stderr) > FAILED_OUTPUT_INLINE_LIMIT:
            err_budget = min(len(final_stderr), max(FAILED_OUTPUT_INLINE_LIMIT // 2, FAILED_OUTPUT_INLINE_LIMIT - len(final_stdout)))
            out_budget = FAILED_OUTPUT_INLINE_LIMIT - err_budget
            if len(final_stdout) > out_budget:
                final_stdout = _compact_head_tail(final_stdout, spill_id=spill_id, head_chars=400, tail_chars=out_budget - 560)
            if len(final_stderr) > err_budget:
                final_stderr = _compact_head_tail(final_stderr, spill_id=spill_id, head_chars=400, tail_chars=err_budget - 560)
        tail_n = 1500
        if len(final_stdout) > FINISHED_OUTPUT_SPILL_THRESHOLD:
            final_stdout = _compact_head_tail(final_stdout, spill_id=spill_id, tail_chars=tail_n)
        if len(final_stderr) > FINISHED_OUTPUT_SPILL_THRESHOLD:
            final_stderr = _compact_head_tail(final_stderr, spill_id=spill_id, tail_chars=tail_n)
        if len(final_stdout) + len(final_stderr) > FINISHED_OUTPUT_SPILL_THRESHOLD:
            half_cap = FINISHED_OUTPUT_SPILL_THRESHOLD // 2
            sub_tail = min(tail_n, max(1000, half_cap - 500))
            if len(final_stdout) > half_cap:
                final_stdout = _compact_head_tail(final_stdout, spill_id=spill_id, head_chars=400, tail_chars=sub_tail)
            if len(final_stderr) > half_cap:
                final_stderr = _compact_head_tail(final_stderr, spill_id=spill_id, head_chars=400, tail_chars=sub_tail)
    if max_bytes is not None:
        out_bytes = len(final_stdout.encode("utf-8", errors="replace"))
        err_bytes = len(final_stderr.encode("utf-8", errors="replace"))
        if out_bytes + err_bytes > max_bytes:
            err_budget = min(err_bytes, max(max_bytes // 2, max_bytes - out_bytes))
            out_budget = max(0, max_bytes - err_budget)
            if err_bytes > err_budget:
                final_stderr = _tail_utf8_bytes(final_stderr, err_budget)
            if out_bytes > out_budget:
                final_stdout = _tail_utf8_bytes(final_stdout, out_budget)
    return final_stdout, final_stderr


def _wait_hint_for(session_id, *, kind="pty_wait"):
    return f'Command still running; call office.wait({{"action":"start","kind":"{kind}","session_id":"{session_id}"}}) or office.write_stdin({{"session_id":"{session_id}"}})'


def _detect_project_env_paths(cwd=None, root=None):
    """Auto-detect project virtualenv Scripts and node_modules/.bin directories in priority order."""
    extra_bins = []
    venv_root = None
    seen = set()

    def _add_dir(p):
        try:
            rp = Path(p).resolve()
        except OSError:
            return False
        if not rp.is_dir():
            return False
        key = os.path.normcase(str(rp))
        if key in seen:
            return False
        seen.add(key)
        extra_bins.append(str(rp))
        return True

    bases = []
    if cwd:
        try:
            cwd_p = Path(cwd).resolve()
            bases.append(cwd_p)
            if cwd_p.parent != cwd_p:
                bases.append(cwd_p.parent)
        except OSError:
            pass
    if root:
        try:
            root_p = Path(root).resolve()
            if all(os.path.normcase(str(root_p)) != os.path.normcase(str(b)) for b in bases):
                bases.append(root_p)
        except OSError:
            pass

    # Priority: <cwd>/.venv/Scripts -> <cwd>/venv/Scripts -> <parent>/.venv/Scripts -> <root>/.venv/Scripts
    for idx, base in enumerate(bases):
        names = (".venv", "venv") if idx == 0 or (root and os.path.normcase(str(base)) == os.path.normcase(str(Path(root).resolve()))) else (".venv",)
        for vname in names:
            scripts_dir = base / vname / "Scripts"
            if scripts_dir.is_dir() and ((scripts_dir / "python.exe").is_file() or (scripts_dir / "activate").is_file() or (scripts_dir / "activate.bat").is_file()):
                if _add_dir(scripts_dir) and venv_root is None:
                    venv_root = str((base / vname).resolve())

    # Local node_modules/.bin (cwd first, then root if different)
    node_bases = []
    if cwd:
        try:
            node_bases.append(Path(cwd).resolve())
        except OSError:
            pass
    if root:
        try:
            rp = Path(root).resolve()
            if all(os.path.normcase(str(rp)) != os.path.normcase(str(b)) for b in node_bases):
                node_bases.append(rp)
        except OSError:
            pass
    for base in node_bases:
        nm_bin = base / "node_modules" / ".bin"
        if nm_bin.is_dir():
            _add_dir(nm_bin)

    return extra_bins, venv_root


def _strip_internal_runtime_from_env(env):
    """Ensure internal office-python / runtime/office never hijack user PTY shells."""
    office_dir = os.path.normcase(os.path.normpath(str(Path(__file__).resolve().parent)))
    managed_scripts = ""
    managed_root = ""
    try:
        m_py = Path(managed_python_exe()).resolve()
        managed_scripts = os.path.normcase(os.path.normpath(str(m_py.parent)))
        if m_py.parent.name.casefold() == "scripts":
            managed_root = os.path.normcase(os.path.normpath(str(m_py.parent.parent)))
    except OSError:
        pass

    # Clean PATH of office-python directories
    path_key = next((k for k in env if k.upper() == "PATH"), "PATH")
    raw_path = env.get(path_key, "")
    if raw_path:
        kept = []
        for entry in raw_path.split(os.pathsep):
            cleaned = entry.strip()
            if not cleaned:
                continue
            norm = os.path.normcase(os.path.normpath(cleaned))
            if managed_scripts and norm == managed_scripts:
                continue
            if managed_root and (norm == managed_root or norm.startswith(managed_root + os.sep)):
                continue
            if "\\geminioffice\\office-python" in norm:
                continue
            kept.append(cleaned)
        env[path_key] = os.pathsep.join(kept)

    # Clean PYTHONPATH of runtime/office and bundled xlrd wheel (never inject runtime/office into user shells!)
    for k in list(env.keys()):
        if k.upper() == "PYTHONPATH":
            raw_pp = env.pop(k, "")
            kept_pp = []
            for entry in raw_pp.split(os.pathsep):
                cleaned = entry.strip()
                if not cleaned:
                    continue
                norm = os.path.normcase(os.path.normpath(cleaned))
                if norm == office_dir or norm.startswith(office_dir + os.sep):
                    continue
                if norm.endswith("xlrd-2.0.2-py2.py3-none-any.whl"):
                    continue
                kept_pp.append(cleaned)
            if kept_pp:
                env["PYTHONPATH"] = os.pathsep.join(kept_pp)
        elif k.upper() == "PYTHONHOME":
            val = os.path.normcase(os.path.normpath(str(env.get(k, ""))))
            if (managed_root and val.startswith(managed_root)) or "\\geminioffice\\office-python" in val:
                env.pop(k, None)
        elif k.upper() == "VIRTUAL_ENV":
            val = os.path.normcase(os.path.normpath(str(env.get(k, ""))))
            if (managed_root and val.startswith(managed_root)) or "\\geminioffice\\office-python" in val:
                env.pop(k, None)


def _build_env(cwd=None, *, root=None):
    env = dict(os.environ)
    env.pop("GEMINI_OFFICE_PTY_OWNER", None)
    _strip_internal_runtime_from_env(env)
    windir = _get_env_ci(env, "WINDIR") or _get_env_ci(env, "SYSTEMROOT") or r"C:\Windows"
    if not _get_env_ci(env, "WINDIR"):
        env["WINDIR"] = windir
    if not _get_env_ci(env, "SYSTEMROOT"):
        env["SystemRoot"] = windir
    if not _get_env_ci(env, "PATHEXT"):
        env["PATHEXT"] = DEFAULT_PATHEXT
    if not _get_env_ci(env, "COMSPEC"):
        env["COMSPEC"] = str(Path(windir) / "System32" / "cmd.exe")
    env.update({
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUTF8": "1",
        "PYTHONUNBUFFERED": "1",
        "GIT_TERMINAL_PROMPT": "0",
        "CI": "1",
        "GCM_INTERACTIVE": "never",
        "PIP_NO_INPUT": "1",
        "NPM_CONFIG_YES": "true",
        "PAGER": "cat",
        "GIT_PAGER": "cat",
        "GH_PROMPT_DISABLED": "1",
        "TERM": "xterm-256color",
        "NO_COLOR": "1",
        "npm_config_update_notifier": "false",
    })
    extra_bins, venv_root = _detect_project_env_paths(cwd=cwd, root=root)
    if extra_bins:
        path_key = next((k for k in env if k.upper() == "PATH"), "PATH")
        current_path = env.get(path_key, "")
        existing_norm = {
            os.path.normcase(os.path.normpath(p.strip()))
            for p in current_path.split(os.pathsep) if p.strip()
        }
        to_prepend = [
            p for p in extra_bins
            if os.path.normcase(os.path.normpath(p)) not in existing_norm
        ]
        if to_prepend:
            env[path_key] = os.pathsep.join(to_prepend) + (os.pathsep + current_path if current_path else "")
    if venv_root:
        env["VIRTUAL_ENV"] = venv_root
    return env


def _env_block(env):
    pairs = sorted(env.items(), key=lambda kv: kv[0].upper())
    return ctypes.create_unicode_buffer("\0".join(f"{k}={v}" for k, v in pairs) + "\0\0")


def _create_isolated_job():
    import win32job
    job = win32job.CreateJobObject(None, "GeminiOfficePty-" + uuid.uuid4().hex)
    limits = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
    limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, limits)
    return job


def _apply_job_ui_limits(job, *, full_access=None):
    import win32job
    if full_access is None:
        full_access = is_full_access()
    # In autonomous/full modes, skip READCLIPBOARD | WRITECLIPBOARD | DESKTOP | HANDLES UI limits
    # so user-authorized scripts/shells can interoperate freely with clipboard & desktop APIs.
    if full_access:
        return
    flags = (
        win32job.JOB_OBJECT_UILIMIT_READCLIPBOARD
        | win32job.JOB_OBJECT_UILIMIT_WRITECLIPBOARD
        | win32job.JOB_OBJECT_UILIMIT_DESKTOP
        | win32job.JOB_OBJECT_UILIMIT_HANDLES
    )
    try:
        win32job.SetInformationJobObject(
            job,
            win32job.JobObjectBasicUIRestrictions,
            {"UIRestrictionsClass": flags},
        )
    except Exception:
        pass


def _spawn_with_conpty(argv, cwd, env, *, full_access=None, cols=240, rows=30):
    """Spawn a child process attached to a real Windows ConPTY + isolated Job Object."""
    import pywintypes
    import win32api
    import win32job
    import win32process

    if _CreatePseudoConsole is None or _ClosePseudoConsole is None:
        raise OSError("CreatePseudoConsole unavailable")

    in_r, in_w = os.pipe()
    out_r, out_w = os.pipe()
    hpc = _P()
    job = None
    attrs = None
    try:
        cols_i = max(20, min(500, int(cols or 240)))
        rows_i = max(5, min(200, int(rows or 30)))
        coord = (rows_i << 16) | cols_i
        hr = _CreatePseudoConsole(coord, msvcrt.get_osfhandle(in_r), msvcrt.get_osfhandle(out_w), 0, ctypes.byref(hpc))
        if hr < 0 or not hpc.value:
            raise OSError(f"CreatePseudoConsole failed: 0x{hr & 0xffffffff:08x}")

        size = _SIZE()
        _InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
        if not size.value:
            raise ctypes.WinError(ctypes.get_last_error())
        attrs = ctypes.create_string_buffer(size.value)
        if not _InitializeProcThreadAttributeList(attrs, 1, 0, ctypes.byref(size)):
            raise ctypes.WinError(ctypes.get_last_error())
        # PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE takes the HPCON value directly (not a pointer to it).
        if not _UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, ctypes.sizeof(_P), None, None):
            raise ctypes.WinError(ctypes.get_last_error())

        si = _StartupInfoExW()
        si.base.cb = ctypes.sizeof(si)
        # STARTF_USESTDHANDLES with NULL std handles prevents Windows from inheriting
        # the parent's redirected pipes instead of binding stdin/stdout/stderr to ConPTY.
        si.base.flags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW
        si.base.show = SW_HIDE
        si.attributes = ctypes.addressof(attrs)

        cmdline = ctypes.create_unicode_buffer(subprocess.list2cmdline([str(a) for a in argv]))
        env_buf = _env_block(env)
        info = _ProcessInfo()
        # Clear any inherited IGNORE_CTRL_C flag from parent daemon/test-runner process groups
        # so Ctrl+C (\x03) interrupts delivered through ConPTY reach the child shell reliably.
        try:
            _SetConsoleCtrlHandler(None, False)
        except Exception:
            pass
        flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT
        ok = _CreateProcessW(
            str(argv[0]), cmdline, None, None, False, flags, env_buf, str(cwd),
            ctypes.byref(si), ctypes.byref(info),
        )
        if not ok:
            raise ctypes.WinError(ctypes.get_last_error())

        proc = pywintypes.HANDLE(info.process)
        thread = pywintypes.HANDLE(info.thread)
        job = _create_isolated_job()
        try:
            win32job.AssignProcessToJobObject(job, proc)
            _apply_job_ui_limits(job, full_access=full_access)
            win32process.ResumeThread(thread)
        except BaseException:
            win32api.TerminateProcess(proc, 1)
            thread.Close()
            proc.Close()
            raise
        finally:
            try:
                thread.Close()
            except Exception:
                pass

        # Close child ends in parent so ClosePseudoConsole cleanly delivers EOF on out_r.
        os.close(in_r)
        os.close(out_w)
        return {
            "mode": "conpty",
            "hpc": hpc,
            "job": job,
            "proc": proc,
            "pid": int(info.pid),
            "in_fd": in_w,
            "out_fd": out_r,
        }
    except BaseException:
        for fd in (in_r, in_w, out_r, out_w):
            try:
                os.close(fd)
            except OSError:
                pass
        if job is not None:
            try:
                job.Close()
            except Exception:
                pass
        if hpc.value:
            try:
                _ClosePseudoConsole(hpc)
            except Exception:
                pass
        raise
    finally:
        if attrs is not None:
            try:
                _DeleteProcThreadAttributeList(attrs)
            except Exception:
                pass


def _spawn_with_pipes(argv, cwd, env, *, full_access=None):
    """Safe pipe fallback with the same isolated Windows Job Object when ConPTY is disabled/unavailable."""
    import win32api
    import win32con
    import win32job
    import win32process

    in_r, in_w = os.pipe()
    out_r, out_w = os.pipe()
    job = None
    try:
        h_in = msvcrt.get_osfhandle(in_r)
        h_out = msvcrt.get_osfhandle(out_w)
        os.set_handle_inheritable(h_in, True)
        os.set_handle_inheritable(h_out, True)

        si = win32process.STARTUPINFO()
        si.dwFlags = win32con.STARTF_USESTDHANDLES | win32con.STARTF_USESHOWWINDOW
        si.wShowWindow = win32con.SW_HIDE
        si.hStdInput = h_in
        si.hStdOutput = h_out
        si.hStdError = h_out

        flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT
        proc, thread, pid, _ = win32process.CreateProcess(
            str(argv[0]), subprocess.list2cmdline([str(a) for a in argv]),
            None, None, True, flags, env, str(cwd), si,
        )
        job = _create_isolated_job()
        try:
            win32job.AssignProcessToJobObject(job, proc)
            _apply_job_ui_limits(job, full_access=full_access)
            win32process.ResumeThread(thread)
        except BaseException:
            win32api.TerminateProcess(proc, 1)
            thread.Close()
            proc.Close()
            raise
        finally:
            try:
                thread.Close()
            except Exception:
                pass

        os.close(in_r)
        os.close(out_w)
        return {
            "mode": "pipe",
            "hpc": None,
            "job": job,
            "proc": proc,
            "pid": int(pid),
            "in_fd": in_w,
            "out_fd": out_r,
        }
    except BaseException:
        for fd in (in_r, in_w, out_r, out_w):
            try:
                os.close(fd)
            except OSError:
                pass
        if job is not None:
            try:
                job.Close()
            except Exception:
                pass
        raise


def _shell_launch_argv(shell, exe, ready_token):
    if shell in ("powershell", "pwsh"):
        init = (
            "Remove-Module PSReadLine -ErrorAction SilentlyContinue; "
            "$utf8 = New-Object System.Text.UTF8Encoding($false); "
            "[Console]::InputEncoding = $utf8; "
            "[Console]::OutputEncoding = $utf8; "
            "$OutputEncoding = $utf8; "
            "function global:prompt { ' ' }; "
            "function global:__go_run($__f, $__t) { "
            "$global:LASTEXITCODE = 0; $LASTEXITCODE = 0; $__go_ok = $true; $__go_use_call = $false; "
            "try { "
            "$__go_src = [System.IO.File]::ReadAllText($__f); "
            "if ($__go_src -match '(?i)\\bexit\\b') { "
            "$__go_tok = $null; $__go_err = $null; "
            "$__go_ast = [System.Management.Automation.Language.Parser]::ParseInput($__go_src, [ref]$__go_tok, [ref]$__go_err); "
            "if ($null -ne $__go_ast -and $null -ne $__go_ast.Find({ $args[0] -is [System.Management.Automation.Language.ExitStatementAst] }, $true)) { $__go_use_call = $true } "
            "}; "
            "if ($__go_use_call) { & $__f; $__go_ok = $? } else { . $__f; $__go_ok = $? } "
            "} catch { "
            "$__go_em = ($_ | Out-String).TrimEnd(); "
            "if ($__go_em.Length -gt 2048) { $__go_em = $__go_em.Substring(0, 2048) + '... [error truncated, total=' + $__go_em.Length + ' chars]' }; "
            "[Console]::Error.WriteLine($__go_em); $__go_ok = $false "
            "} "
            "finally { "
            "$__go_ec = if ($global:LASTEXITCODE) { [int]$global:LASTEXITCODE } elseif ($LASTEXITCODE) { [int]$LASTEXITCODE } elseif (-not $__go_ok) { 1 } else { 0 }; "
            "$global:LASTEXITCODE = 0; $LASTEXITCODE = 0; "
            "[Console]::Out.WriteLine(('__GO_' + 'DONE_' + $__t + '__:' + $__go_ec + ':' + (Get-Location).Path)) "
            "} }; "
            f"[Console]::Out.WriteLine('__GO_' + 'READY_{ready_token}__')"
        )
        return [exe, "-NoLogo", "-NoProfile", "-NoExit", "-Command", init]
    if shell == "cmd":
        return [exe, "/Q", "/K", f"chcp 65001>nul & prompt  & echo __GO_READY_{ready_token}__"]
    if shell == "wsl":
        return [exe, "--", "bash", "--norc", "--noprofile"]
    # bash
    return [exe, "--norc", "--noprofile"]


def _is_incomplete_utf8_tail(data, start, end, reason=None):
    """True when a UnicodeDecodeError at the end of a chunk is a truncated trailing UTF-8 sequence."""
    if end != len(data):
        return False
    if reason is not None and reason != "unexpected end of data":
        return False
    rem_len = len(data) - start
    if not (1 <= rem_len <= 3):
        return False
    lead = data[start]
    if not (0xC2 <= lead <= 0xF4):
        return False
    expected = 2 if lead < 0xE0 else (3 if lead < 0xF0 else 4)
    if rem_len >= expected:
        return False
    return all(0x80 <= b <= 0xBF for b in data[start + 1:])


def _decode_non_ascii_run_bytes(run, fallback_enc, *, allow_holdback=False):
    try:
        return run.decode("utf-8"), b""
    except UnicodeDecodeError as exc:
        # Hold back trailing incomplete UTF-8 multi-byte sequence (1-3 bytes) before GB18030 fallback.
        if allow_holdback and _is_incomplete_utf8_tail(run, exc.start, exc.end, exc.reason):
            prefix = run[: exc.start].decode("utf-8") if exc.start > 0 else ""
            return prefix, run[exc.start :]
        if allow_holdback:
            try:
                dec = codecs.getincrementaldecoder(fallback_enc)(errors="replace")
                text = dec.decode(run, final=False)
                state = dec.getstate()
                rem = state[0] if isinstance(state, tuple) and state and isinstance(state[0], (bytes, bytearray)) else b""
                return text, bytes(rem)
            except Exception:
                pass
        return run.decode(fallback_enc, errors="replace"), b""


def _decode_chunk_bytes(chunk, pending_bytes, fallback_enc):
    """Incrementally decode UTF-8 chunks with multi-byte holdback across read() boundaries,
    falling back per-line/per-run to fallback_enc only for genuinely non-UTF-8 console output."""
    buf = pending_bytes + chunk
    if not buf:
        return "", b""
    try:
        return buf.decode("utf-8"), b""
    except UnicodeDecodeError as exc:
        if _is_incomplete_utf8_tail(buf, exc.start, exc.end, exc.reason):
            prefix = buf[: exc.start].decode("utf-8") if exc.start > 0 else ""
            return prefix, buf[exc.start :]
    out = []
    holdback = b""
    lines = buf.splitlines(keepends=True)
    last_idx = len(lines) - 1
    for idx, line in enumerate(lines):
        is_last_partial = idx == last_idx and not line.endswith(b"\n")
        try:
            out.append(line.decode("utf-8"))
            continue
        except UnicodeDecodeError as exc:
            if is_last_partial and _is_incomplete_utf8_tail(line, exc.start, exc.end, exc.reason):
                if exc.start > 0:
                    out.append(line[: exc.start].decode("utf-8"))
                holdback = line[exc.start :]
                continue
        # Mixed-encoding line: decode ASCII cleanly and each non-ASCII run UTF-8 first, fallback_enc second.
        pos = 0
        n = len(line)
        while pos < n:
            if line[pos] < 0x80:
                start = pos
                while pos < n and line[pos] < 0x80:
                    pos += 1
                out.append(line[start:pos].decode("ascii"))
            else:
                start = pos
                while pos < n and line[pos] >= 0x80:
                    pos += 1
                seg_text, seg_rem = _decode_non_ascii_run_bytes(
                    line[start:pos], fallback_enc, allow_holdback=(is_last_partial and pos == n)
                )
                if seg_text:
                    out.append(seg_text)
                if seg_rem:
                    holdback = seg_rem
    return "".join(out), holdback


class _PipeOutputDict(dict):
    """Pipe result dict that omits redundant stdout/output keys from serialized JSON
    when stderr is empty (eliminating 2x receipt bloat), while remaining compatible with
    in-process Python callers indexing res['stdout'] / res['stderr'] / res['output']."""

    def __missing__(self, key):
        if key == "stdout":
            if "output" in self and not self.get("stderr"):
                return self["output"]
            if "stderr" in self:
                return ""
        elif key == "stderr":
            if "output" in self:
                return ""
        elif key == "output":
            if "stdout" in self or "stderr" in self:
                return "\n".join(p for p in (self.get("stdout", ""), self.get("stderr", "")) if p)
        raise KeyError(key)


class PtySession:
    def __init__(self, session_id, shell, exe, cwd, want_pty=True, *, full_access=None, cols=240, rows=30, root=None):
        self.session_id = session_id
        self.shell = shell
        self.exe = exe
        self.cwd = str(cwd)
        self.cols = max(20, min(500, int(cols or 240)))
        self.rows = max(5, min(200, int(rows or 30)))
        self.created_at = time.monotonic()
        self.started_wall_time = time.time()
        self.last_used = self.created_at
        self.tmp_dir = Path(tempfile.mkdtemp(prefix=f"go-pty-{session_id}-"))
        try:
            own_ct = _process_create_time(os.getpid())
            owner_val = f"{os.getpid()}:{own_ct:.3f}" if own_ct is not None else str(os.getpid())
            (self.tmp_dir / "owner.pid").write_text(owner_val, encoding="utf-8")
        except OSError:
            pass
        self.ready_token = uuid.uuid4().hex[:10]

        env = _build_env(self.cwd, root=root)
        argv = _shell_launch_argv(shell, exe, self.ready_token)

        if want_pty:
            try:
                handle = _spawn_with_conpty(argv, self.cwd, env, full_access=full_access, cols=self.cols, rows=self.rows)
            except OSError:
                handle = _spawn_with_pipes(argv, self.cwd, env, full_access=full_access)
        else:
            handle = _spawn_with_pipes(argv, self.cwd, env, full_access=full_access)

        self.mode = handle["mode"]
        self.hpc = handle["hpc"]
        self.job = handle["job"]
        self.proc = handle["proc"]
        self.pid = handle["pid"]
        self.in_fd = handle["in_fd"]
        self.out_fd = handle["out_fd"]

        self._lock = threading.Lock()
        self._op_lock = threading.Lock()
        self._io_lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._buffer = ""
        self._buffer_base = 0
        self._read_cursor = 0
        self._cmd_start_cursor = 0
        self._cmd_log_start_offset = 0
        self._cmd_output_wrapped = False
        self._command_seq = 0
        self._stdin_seq = 0
        self._eof = False
        self._closed = False
        self._shell_exit_code = None
        self._exited_at = None
        self._last_command = ""
        self._owner_session_id = "default"
        self._owner_run_id = None
        self._owner_chat_session_id = None

        self._log_path = None
        self._log_bytes = 0
        try:
            log_dir = state_directory() / ".pty-logs"
            log_dir.mkdir(parents=True, exist_ok=True)
            self._log_path = log_dir / f"{self.session_id}.log"
            if self._log_path.exists():
                self._log_bytes = self._log_path.stat().st_size
        except OSError:
            self._log_path = None

        # Active command state inside this persistent shell.
        self._cmd_token = None
        self._last_cmd_token = None
        self._cmd_wrapper_marker = None
        self._cmd_submission_line = None
        self._cmd_probe_tokens = []
        self._cmd_started = None
        self._cmd_timeout = 120.0
        self._cmd_running = False
        self._cmd_interactive = False
        self._last_exit_code = None
        self._pending_finished_output = []

        self._reader_thread = threading.Thread(target=self._drain_loop, daemon=True)
        self._reader_thread.start()

        if self.shell in ("bash", "wsl"):
            self._write_raw(f"export PS1=''; printf '__GO_''READY_{self.ready_token}__\\n'\n".encode("utf-8"))

        self._wait_ready(timeout=6.0)

    def resize(self, cols, rows):
        checked(type(cols) is int and 20 <= cols <= 500, "cols 需在 20–500 之间")
        checked(type(rows) is int and 5 <= rows <= 200, "rows 需在 5–200 之间")
        checked(self.is_shell_alive(), f"终端会话已退出：{self.session_id}")
        resized = False
        if self.mode == "conpty" and self.hpc is not None and self.hpc.value and _ResizePseudoConsole is not None:
            coord = (rows << 16) | cols
            hr = _ResizePseudoConsole(self.hpc, coord)
            checked(hr >= 0, f"ResizePseudoConsole 失败：0x{hr & 0xffffffff:08x}")
            resized = True
        self.cols = cols
        self.rows = rows
        self.last_used = time.monotonic()
        return {
            "ok": True,
            "session_id": self.session_id,
            "process_id": self.session_id,
            "cols": self.cols,
            "rows": self.rows,
            "pty_mode": self.mode,
            "resized": resized,
        }

    def _append_log(self, text):
        if self._log_path is None or not text:
            return
        try:
            data = text.encode("utf-8", errors="replace")
            if self._log_bytes + len(data) > PTY_LOG_MAX_BYTES and self._log_path.is_file():
                try:
                    raw = self._log_path.read_bytes()
                    keep = raw[-PTY_LOG_KEEP_BYTES:]
                    self._log_path.write_bytes(keep)
                    self._cmd_log_start_offset = max(0, self._cmd_log_start_offset - (len(raw) - len(keep)))
                    self._log_bytes = len(keep)
                except OSError:
                    self._log_bytes = 0
            with self._log_path.open("ab") as fh:
                fh.write(data)
            self._log_bytes += len(data)
        except OSError:
            pass

    def _decode_non_ascii_run(self, run, fallback_enc, *, allow_holdback=False):
        return _decode_non_ascii_run_bytes(run, fallback_enc, allow_holdback=allow_holdback)

    def _decode_chunk(self, chunk, pending_bytes, fallback_enc):
        return _decode_chunk_bytes(chunk, pending_bytes, fallback_enc)

    def _drain_loop(self):
        fallback_enc = _fallback_console_encoding()
        pending = b""
        fd = self.out_fd
        try:
            while fd is not None:
                try:
                    chunk = os.read(fd, 8192)
                except OSError:
                    break
                if not chunk:
                    break
                text, pending = self._decode_chunk(chunk, pending, fallback_enc)
                if text:
                    with self._cond:
                        self._append_log(text)
                        self._buffer += text
                        if len(self._buffer) > MAX_BUFFER_CHARS:
                            drop = len(self._buffer) - MAX_BUFFER_CHARS
                            if drop > self._cmd_start_cursor:
                                self._cmd_output_wrapped = True
                            self._buffer = self._buffer[drop:]
                            self._buffer_base += drop
                            self._read_cursor = max(0, self._read_cursor - drop)
                            self._cmd_start_cursor = max(0, getattr(self, "_cmd_start_cursor", 0) - drop)
                        self._cond.notify_all()
        finally:
            tail = ""
            if pending:
                try:
                    tail = pending.decode("utf-8")
                except UnicodeDecodeError:
                    tail = pending.decode(fallback_enc, errors="replace")
            with self._cond:
                if tail:
                    self._append_log(tail)
                    self._buffer += tail
                self._eof = True
                if self._exited_at is None and self._poll_process() is not None:
                    self._exited_at = time.monotonic()
                self._cond.notify_all()

    def _poll_process(self):
        if self._shell_exit_code is not None:
            if self._exited_at is None:
                self._exited_at = time.monotonic()
            return self._shell_exit_code
        if self.proc is None:
            if self._exited_at is None:
                self._exited_at = time.monotonic()
            return 0
        try:
            import win32event
            import win32process
            if win32event.WaitForSingleObject(self.proc, 0) == 0:
                self._shell_exit_code = int(win32process.GetExitCodeProcess(self.proc))
                if self._exited_at is None:
                    self._exited_at = time.monotonic()
                return self._shell_exit_code
        except Exception:
            pass
        return None

    def is_shell_alive(self):
        return not self._closed and self._poll_process() is None

    def _write_raw(self, data: bytes):
        io_lock = getattr(self, "_io_lock", None)
        ctx = io_lock if io_lock is not None else nullcontext()
        with ctx:
            if self._closed or self.in_fd is None:
                raise ValueError(f"终端会话已关闭：{self.session_id}")
            fd = self.in_fd
            view = memoryview(data)
            total = 0
            while total < len(view):
                written = os.write(fd, view[total:])
                if written <= 0:
                    raise OSError("终端标准输入写入失败")
                total += written

    def _wait_ready(self, timeout=6.0):
        marker = f"__GO_READY_{self.ready_token}__"
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                cleaned = strip_ansi(self._buffer)
                idx = cleaned.find(marker)
                if idx >= 0:
                    # Wait a tiny beat for trailing newline of ready marker, then discard startup noise.
                    after = idx + len(marker)
                    nl = cleaned.find("\n", after)
                    if nl >= 0 or time.monotonic() >= deadline:
                        self._buffer = ""
                        self._read_cursor = 0
                        return True
                if self._eof or self._poll_process() is not None:
                    return False
                left = deadline - time.monotonic()
                if left <= 0:
                    self._buffer = ""
                    self._read_cursor = 0
                    return False
                self._cond.wait(timeout=min(0.05, left))

    def _build_command_submission(self, command, token, explicit_cwd=None):
        cmd_id = f"c_{token}"
        if self.shell in ("powershell", "pwsh"):
            script_path = self.tmp_dir / f"{cmd_id}.ps1"
            body = ""
            if explicit_cwd:
                body += f"Set-Location -LiteralPath {_ps_single_quote(explicit_cwd)}\n"
            body += command.replace("\r\n", "\n") + "\n"
            # UTF-8 with BOM ensures Windows PowerShell 5.1 parses Chinese characters cleanly.
            script_path.write_text(body, encoding="utf-8-sig")
            # Dot-sourcing __go_run keeps $var, $env:, cd, and venv activation in global scope
            # while keeping the echoed stdin line tiny and unambiguous.
            line = f". __go_run {_ps_single_quote(str(script_path))} {_ps_single_quote(token)}\r\n"
            return line, str(script_path)

        if self.shell == "cmd":
            script_path = self.tmp_dir / f"{cmd_id}.cmd"
            sentinel_path = self.tmp_dir / f"s_{token}.cmd"
            body = "@echo off\r\n"
            if explicit_cwd:
                body += f'cd /d "{explicit_cwd}"\r\n'
            body += command.replace("\r\n", "\n").replace("\n", "\r\n") + "\r\n"
            script_path.write_text(body, encoding="utf-8")
            sentinel_path.write_text(
                f"@echo off\r\necho __GO_DONE_{token}__:%ERRORLEVEL%:%CD%\r\n",
                encoding="utf-8",
            )
            line = f'call "{script_path}" & call "{sentinel_path}"\r\n'
            return line, str(script_path)

        # bash / wsl
        script_path = self.tmp_dir / f"{cmd_id}.sh"
        posix_script = _windows_to_wsl_path(script_path) if self.shell == "wsl" else str(script_path).replace("\\", "/")
        body = ""
        if explicit_cwd:
            posix_cwd = _windows_to_wsl_path(explicit_cwd) if self.shell == "wsl" else str(explicit_cwd).replace("\\", "/")
            body += f"cd {_ps_single_quote(posix_cwd)}\n"
        body += command.replace("\r\n", "\n") + "\n"
        script_path.write_text(body, encoding="utf-8")
        line = f"source {_ps_single_quote(posix_script)}; __go_ec=$?; printf '\\n__GO_''DONE_%s__:%s:%s\\n' '{token}' \"$__go_ec\" \"$PWD\"\n"
        return line, str(script_path)

    def _clean_chunk(self, raw_text, *, stop_at_done=False):
        """Filter ONLY exact per-command wrapper echoes and sentinel lines matching this
        command's unique random token/nonce or temp wrapper path (never static substrings)."""
        cleaned = strip_ansi(raw_text)
        kept = []
        marker = getattr(self, "_cmd_wrapper_marker", None)
        tok = getattr(self, "_cmd_token", None) or getattr(self, "_last_cmd_token", None)
        if stop_at_done and tok:
            cleaned = cleaned.partition(f"__GO_DONE_{tok}__:")[0]
        lines = cleaned.split("\n")
        sub_line = getattr(self, "_cmd_submission_line", None) or ""
        probe_tokens = tuple(getattr(self, "_cmd_probe_tokens", ()) or ())
        ready_tok = getattr(self, "ready_token", None)
        tmp_dir = getattr(self, "tmp_dir", None)
        tmp_name = tmp_dir.name if isinstance(tmp_dir, Path) else ""
        wrapped_rest = ""
        for ln in lines:
            stripped = ln.strip()
            if wrapped_rest:
                if stripped and wrapped_rest.startswith(stripped):
                    wrapped_rest = wrapped_rest[len(stripped):].lstrip()
                    continue
                wrapped_rest = ""
            if marker and marker in ln:
                continue
            if ready_tok and f"__GO_READY_{ready_tok}__" in ln:
                continue
            if tok:
                if f"__GO_DONE_{tok}__" in ln:
                    continue
                if f"c_{tok}." in ln or f"s_{tok}." in ln:
                    continue
                if f"'{tok}'" in ln and (". __go_run " in ln or "'__GO_'" in ln or "__go_ec=" in ln):
                    continue
            if sub_line and stripped:
                if stripped == sub_line:
                    continue
                if (len(stripped) >= 12
                        and sub_line.startswith(stripped)
                        and stripped.startswith((". __go_run ", 'call "', "source "))
                        and (not tmp_name or tmp_name in stripped or len(sub_line) > len(stripped))):
                    wrapped_rest = sub_line[len(stripped):].lstrip()
                    continue
                if tmp_name and tmp_name in stripped and stripped in sub_line:
                    continue
            if probe_tokens:
                hit_probe = False
                for pt in probe_tokens:
                    if (f"__GO_INT_{pt}__" in ln
                            or f"__GO_^INT_{pt}__" in ln
                            or f"INT_{pt}__" in ln
                            or (f"'{pt}'" in ln and "'__GO_'" in ln)):
                        hit_probe = True
                        break
                if hit_probe:
                    continue
            kept.append(ln)
        return "\n".join(kept)

    def _command_output_locked(self):
        raw = self._buffer[self._cmd_start_cursor:]
        if self._cmd_output_wrapped:
            raw = _command_log_slice(self._log_path, self._cmd_log_start_offset, raw)
        return self._clean_chunk(raw, stop_at_done=True).strip("\n")

    def _finish_output(self, delta, exit_code, *, timed_out=False):
        with self._cond:
            complete = self._command_output_locked()
        compact, extra = _finalize_finished_pty_output(complete, exit_code=exit_code, timed_out=timed_out)
        # For small replies keep the incremental polling contract.
        return (compact if extra.get("output_truncated") else delta), extra

    def _collect_until(self, yield_ms, done_re=None, sentinel_prefix=None, *, ignore_timeout=False):
        """Read incremental output up to yield_ms or until done_re / process exit / timeout."""
        started = time.monotonic()
        deadline = started + max(0, yield_ms) / 1000.0
        matched_exit = None
        matched_cwd = None
        timed_out = False
        if sentinel_prefix is None and done_re is not None:
            m_pat = re.match(r"(__GO_(?:DONE|INT)_[A-Za-z0-9_]+__)", done_re.pattern)
            if m_pat:
                sentinel_prefix = m_pat.group(1)
        with self._cond:
            overlap = 256
            scan_cursor = None
            clean_tail = ""
            pending_escape = ""
            pending_match = False
            while True:
                cmd_start = getattr(self, "_cmd_start_cursor", 0)
                if done_re is not None:
                    scan_start = max(cmd_start, self._read_cursor - overlap)
                    base = getattr(self, "_buffer_base", 0)
                    end = base + len(self._buffer)
                    if scan_cursor is None or scan_cursor < base or scan_cursor > end:
                        scan_cursor = base + scan_start
                        clean_tail = pending_escape = ""
                        pending_match = False
                    complete = False
                    if end > scan_cursor:
                        raw = pending_escape + self._buffer[scan_cursor-base:]
                        scan_cursor = end
                        dangling = _INCOMPLETE_ESC_RE.search(raw)
                        cut = dangling.start() if dangling else len(raw.rstrip("\r"))
                        pending_escape = raw[cut:]
                        if pending_escape.startswith(("\x1b]", "\x1bP")):
                            # The control string payload is invisible. Only retain its kind and a split terminator.
                            pending_escape = pending_escape[:2] + ("\x1b" if pending_escape.endswith("\x1b") else "")
                        clean = strip_ansi(clean_tail + raw[:cut])
                        match = done_re.search(clean)
                        complete = ((pending_match and "\n" in raw[:cut]) or
                                    bool(match and "\n" in clean[match.start():]))
                        pending_match = pending_match or bool(match)
                        clean_tail = clean[-overlap:]
                    if pending_match and (complete or self._eof or self._poll_process() is not None or time.monotonic() >= deadline):
                        # Materialize the result once, using the unconsumed raw bytes for the receipt.
                        scan_cleaned = strip_ansi(self._buffer[scan_start:])
                        m = done_re.search(scan_cleaned)
                        if m is None:
                            pending_match = False
                    else:
                        m = None
                    if m:
                        matched_exit = int(m.group(1))
                        new_cwd = _normalize_reported_cwd(m.group(2).strip(), self.shell)
                        if new_cwd:
                            matched_cwd = new_cwd
                        # Emit only newly arrived output after _read_cursor and before the sentinel.
                        already_len = len(strip_ansi(self._buffer[scan_start : self._read_cursor]))
                        before = "" if m.start() <= already_len else scan_cleaned[already_len : m.start()]
                        self._read_cursor = len(self._buffer)
                        out_text = self._clean_chunk(before).strip("\n")
                        return out_text, True, matched_exit, matched_cwd, False

                shell_ec = self._poll_process()
                if shell_ec is not None and (self._eof or time.monotonic() >= started + 0.15):
                    pending_raw = self._buffer[self._read_cursor :]
                    self._read_cursor = len(self._buffer)
                    out_text = self._clean_chunk(pending_raw).strip("\n")
                    return out_text, True, shell_ec, None, False

                now = time.monotonic()
                if (not ignore_timeout and self._cmd_running and self._cmd_started is not None
                        and (now - self._cmd_started) >= self._cmd_timeout):
                    timed_out = True
                    break
                left = deadline - now
                if left <= 0:
                    break
                self._cond.wait(timeout=min(0.05, left))

            pending_raw = self._buffer[self._read_cursor :]
            hold = _partial_sentinel_holdback(pending_raw, sentinel_prefix) if (done_re is not None and not timed_out) else 0
            emit_raw = pending_raw[:-hold] if hold else pending_raw
            self._read_cursor = len(self._buffer) - hold
            out_text = self._clean_chunk(emit_raw)
            if not timed_out:
                out_text = _cap_output(out_text)
            return out_text, False, None, None, timed_out

    def _clear_cmd_state_locked(self, *, exit_code=None):
        self._cmd_running = False
        self._cmd_token = None
        self._cmd_started = None
        self._cmd_interactive = False
        if exit_code is not None:
            self._last_exit_code = exit_code

    def _take_pending_output_locked(self):
        if not self._pending_finished_output:
            return ""
        joined = "\n".join(p for p in self._pending_finished_output if p)
        self._pending_finished_output.clear()
        return joined

    def _refresh_command_state(self, *, settle_ms=0):
        """Refresh _cmd_running from buffered output / process liveness under _cond.
        Caller must hold _op_lock. Returns True if a command is still running."""
        deadline = time.monotonic() + max(0, settle_ms) / 1000.0
        with self._cond:
            if not self._cmd_running:
                return False
            while True:
                shell_ec = self._poll_process()
                if self._closed or shell_ec is not None:
                    self._clear_cmd_state_locked(exit_code=shell_ec)
                    return False
                token = self._cmd_token
                if token:
                    sentinel_prefix = f"__GO_DONE_{token}__"
                    done_re = re.compile(rf"__GO_DONE_{token}__:(-?\d+):([^\r\n]*)")
                    overlap = max(len(sentinel_prefix) + 32, 64)
                    cmd_start = getattr(self, "_cmd_start_cursor", 0)
                    scan_start = max(cmd_start, self._read_cursor - overlap)
                    scan_raw = self._buffer[scan_start:]
                    scan_cleaned = strip_ansi(scan_raw)
                    m = done_re.search(scan_cleaned)
                    if m:
                        now_m = time.monotonic()
                        if ("\n" not in scan_cleaned[m.start():] and not self._eof
                                and self._poll_process() is None and now_m < deadline):
                            self._cond.wait(timeout=min(0.03, deadline - now_m))
                            continue
                        matched_exit = int(m.group(1))
                        new_cwd = _normalize_reported_cwd(m.group(2).strip(), self.shell)
                        if new_cwd:
                            self.cwd = new_cwd
                        already_len = len(strip_ansi(self._buffer[scan_start : self._read_cursor]))
                        before = "" if m.start() <= already_len else scan_cleaned[already_len : m.start()]
                        cleaned_before = self._clean_chunk(before).strip("\n")
                        self._pending_finished_output.append(cleaned_before)
                        self._read_cursor = len(self._buffer)
                        self._clear_cmd_state_locked(exit_code=matched_exit)
                        return False
                now = time.monotonic()
                left = deadline - now
                if left <= 0:
                    return bool(self._cmd_running)
                self._cond.wait(timeout=min(0.02, left))

    def _recover_after_interrupt(self, done_re, sentinel_prefix, *, wait_ms=500, total_ms=1200):
        """Send Ctrl+C and verify shell returned to prompt via sentinel or __GO_INT_ probe without hitting _cmd_timeout."""
        t0 = time.monotonic()
        self._write_raw(b"\x03")
        out1, finished, exit_code, new_cwd, _ = self._collect_until(
            wait_ms, done_re=done_re, sentinel_prefix=sentinel_prefix, ignore_timeout=True
        )
        if finished:
            if new_cwd:
                self.cwd = new_cwd
            with self._cond:
                self._clear_cmd_state_locked(exit_code=exit_code)
            return out1, True, exit_code

        if self.shell == "cmd" and any(k in out1.lower() for k in ("terminate batch job", "终止批处理", "(y/n)?")):
            try:
                self._write_raw(b"Y\r\n")
                extra, fin2, ec2, cwd2, _ = self._collect_until(
                    150, done_re=done_re, sentinel_prefix=sentinel_prefix, ignore_timeout=True
                )
                if extra:
                    out1 = "\n".join(p for p in (out1, extra) if p).strip("\n")
                if fin2:
                    if cwd2:
                        self.cwd = cwd2
                    with self._cond:
                        self._clear_cmd_state_locked(exit_code=ec2)
                    return out1, True, ec2
            except OSError:
                pass

        # In PowerShell/cmd/bash, Ctrl+C can abort the sentinel pipeline too; probe shell readiness!
        probe_tok = uuid.uuid4().hex[:10]
        with self._cond:
            probes = getattr(self, "_cmd_probe_tokens", None)
            if isinstance(probes, list):
                probes.append(probe_tok)
                if len(probes) > 8:
                    del probes[:-8]
            else:
                self._cmd_probe_tokens = [probe_tok]
        probe_re = re.compile(rf"__GO_INT_{probe_tok}__:(-?\d+):([^\r\n]*)")
        if self.shell in ("powershell", "pwsh"):
            probe_cmd = f"[Console]::Out.WriteLine(('__GO_' + 'INT_{probe_tok}__:130:' + (Get-Location).Path))\r\n"
        elif self.shell == "cmd":
            # Batch caret escape prevents the echoed input line from self-matching probe_re with literal %CD%.
            probe_cmd = f"echo __GO_^INT_{probe_tok}__:130:%CD%\r\n"
        else:
            probe_cmd = f"printf '\\n__GO_''INT_%s__:130:%s\\n' '{probe_tok}' \"$PWD\"\n"
        try:
            self._write_raw(probe_cmd.encode("utf-8"))
        except OSError:
            pass
        rem_ms = max(350, total_ms - round((time.monotonic() - t0) * 1000))
        out2, probe_done, probe_ec, probe_cwd, _ = self._collect_until(
            rem_ms, done_re=probe_re, sentinel_prefix=f"__GO_INT_{probe_tok}__", ignore_timeout=True
        )
        combined = "\n".join(p for p in (out1, out2) if p).strip("\n")
        if probe_cwd:
            self.cwd = probe_cwd
        if probe_done:
            with self._cond:
                self._clear_cmd_state_locked(exit_code=probe_ec)
            return combined, True, probe_ec
        return combined, False, None

    def run_command(self, command, *, cwd=None, yield_ms=DEFAULT_EXEC_YIELD_MS, timeout_seconds=120, allow_stdin=True):
        self.last_used = time.monotonic()
        if not self.is_shell_alive():
            raise ValueError(f"终端会话已退出：{self.session_id}")
        self._refresh_command_state(settle_ms=0)
        with self._cond:
            still_running = self._cmd_running
        if still_running:
            raise ValueError(f"会话 {self.session_id} 仍有命令运行中，请先用 write_stdin 发送输入/中断或等待完成")

        token = uuid.uuid4().hex[:12]
        line, marker = self._build_command_submission(command, token, explicit_cwd=cwd)
        sentinel_prefix = f"__GO_DONE_{token}__"
        done_re = re.compile(rf"__GO_DONE_{token}__:(-?\d+):([^\r\n]*)")

        with self._cond:
            self._read_cursor = len(self._buffer)
            self._cmd_start_cursor = self._read_cursor
            self._cmd_log_start_offset = self._log_bytes
            self._cmd_output_wrapped = False
            self._pending_finished_output.clear()
            self._cmd_token = token
            self._last_cmd_token = token
            self._cmd_wrapper_marker = marker
            self._cmd_submission_line = line.strip()
            self._cmd_probe_tokens = []
            self._cmd_started = time.monotonic()
            self._cmd_timeout = float(timeout_seconds)
            self._cmd_running = True
            self._cmd_interactive = bool(allow_stdin)
            self._last_exit_code = None
            self._last_command = str(command or "")[:2000]

        t0 = time.monotonic()
        self._write_raw(line.encode("utf-8"))
        out_text, finished, exit_code, new_cwd, timed_out = self._collect_until(
            yield_ms, done_re=done_re, sentinel_prefix=sentinel_prefix
        )
        elapsed_ms = round((time.monotonic() - t0) * 1000)
        self.last_used = time.monotonic()

        if new_cwd:
            self.cwd = new_cwd
        if finished:
            with self._cond:
                self._clear_cmd_state_locked(exit_code=exit_code)
        elif timed_out:
            # Timeout exceeded: send Ctrl+C and wait with ignore_timeout=True so interrupt & probe actually run.
            try:
                rec_out, recovered, rec_ec = self._recover_after_interrupt(
                    done_re, sentinel_prefix, wait_ms=400, total_ms=1000
                )
                if rec_out:
                    out_text = "\n".join(p for p in (out_text, rec_out) if p).strip("\n")
                if recovered and exit_code is None:
                    exit_code = rec_ec
            except Exception:
                pass

        alive = self.is_shell_alive()
        with self._cond:
            cmd_running_now = self._cmd_running
        running_now = cmd_running_now and alive
        reported_ec = exit_code if (finished or (timed_out and not cmd_running_now)) else (self._shell_exit_code if not alive else None)
        diag_extra = {}
        final_output = out_text
        if finished or timed_out:
            final_output, diag_extra = self._finish_output(out_text, reported_ec, timed_out=timed_out)
        is_error_or_active = running_now or timed_out or (reported_ec is not None and reported_ec != 0) or not alive
        return {
            "ok": not timed_out,
            "session_id": self.session_id,
            "running": running_now,
            "session_alive": alive,
            "exit_code": reported_ec,
            "output": final_output,
            "cwd": self.cwd,
            **({"pty_mode": self.mode} if is_error_or_active else {}),
            **({"log_path": str(self._log_path)} if (is_error_or_active and self._log_path is not None) else {}),
            **({"wait_hint": _wait_hint_for(self.session_id, kind="pty_wait")} if running_now else {}),
            **({"elapsed_ms": elapsed_ms} if is_error_or_active else {}),
            **diag_extra,
            **({"timed_out": True, "error": f"命令执行超过 {timeout_seconds} 秒超时"} if timed_out else {}),
        }

    def write_stdin(self, *, chars="", interrupt=False, yield_ms=DEFAULT_STDIN_YIELD_MS, close=False):
        t0 = time.monotonic()
        self.last_used = t0

        if close:
            # Drain any pending output before terminating the entire Job Object tree.
            with self._cond:
                carried = self._take_pending_output_locked()
                pending = self._clean_chunk(self._buffer[self._read_cursor :]).strip("\n")
                self._read_cursor = len(self._buffer)
            if carried:
                pending = "\n".join(p for p in (carried, pending) if p).strip("\n")
            self.close()
            pending, extra = self._finish_output(pending, self._shell_exit_code)
            return {
                "ok": True,
                "session_id": self.session_id,
                "running": False,
                "session_alive": False,
                "closed": True,
                "exit_code": self._shell_exit_code,
                "output": pending,
                **extra,
                "cwd": self.cwd,
                "elapsed_ms": round((time.monotonic() - t0) * 1000),
            }

        if not self.is_shell_alive():
            with self._cond:
                carried = self._take_pending_output_locked()
                pending = self._clean_chunk(self._buffer[self._read_cursor :]).strip("\n")
                self._read_cursor = len(self._buffer)
                self._clear_cmd_state_locked(exit_code=self._shell_exit_code)
            if carried:
                pending = "\n".join(p for p in (carried, pending) if p).strip("\n")
            pending, extra = self._finish_output(pending, self._shell_exit_code)
            return {
                "ok": True,
                "session_id": self.session_id,
                "running": False,
                "session_alive": False,
                "exit_code": self._shell_exit_code,
                "output": pending,
                **extra,
                "cwd": self.cwd,
                "elapsed_ms": round((time.monotonic() - t0) * 1000),
            }

        with self._cond:
            pending_finish = bool(self._pending_finished_output)
            carried = self._take_pending_output_locked()
            token = self._cmd_token
        sentinel_prefix = f"__GO_DONE_{token}__" if token else None
        done_re = re.compile(rf"__GO_DONE_{token}__:(-?\d+):([^\r\n]*)") if token else None

        if interrupt:
            combined, recovered, rec_ec = self._recover_after_interrupt(
                done_re, sentinel_prefix, wait_ms=min(yield_ms, 500), total_ms=max(yield_ms, 900)
            )
            if carried:
                combined = "\n".join(p for p in (carried, combined) if p).strip("\n")
            alive = self.is_shell_alive()
            with self._cond:
                cmd_running_now = self._cmd_running
            ec = rec_ec if recovered else (self._shell_exit_code if not alive else None)
            combined, extra = self._finish_output(combined, ec) if recovered or not alive else (_cap_output(combined), {})
            return {
                "ok": True,
                "session_id": self.session_id,
                "running": cmd_running_now and alive,
                "session_alive": alive,
                "interrupted": recovered or not alive,
                "exit_code": ec,
                "output": combined,
                **extra,
                "cwd": self.cwd,
                "elapsed_ms": round((time.monotonic() - t0) * 1000),
            }

        if chars:
            # ConPTY expects \r or \r\n for Enter on Windows console apps.
            normalized = chars.replace("\r\n", "\n").replace("\n", "\r\n") if self.mode == "conpty" else chars
            self._write_raw(normalized.encode("utf-8"))

        if pending_finish and not token and not chars:
            out_text, finished, exit_code, new_cwd, timed_out = "", True, self._last_exit_code, None, False
        else:
            out_text, finished, exit_code, new_cwd, timed_out = self._collect_until(
                yield_ms, done_re=done_re, sentinel_prefix=sentinel_prefix
            )
        if carried:
            out_text = "\n".join(p for p in (carried, out_text) if p).strip("\n")
        self.last_used = time.monotonic()
        if new_cwd:
            self.cwd = new_cwd
        interrupted_flag = False
        if finished:
            with self._cond:
                self._clear_cmd_state_locked(exit_code=exit_code)
        elif timed_out:
            # Regular poll hit _cmd_timeout: advance the interrupt/probe recovery state machine cleanly.
            try:
                rec_out, recovered, rec_ec = self._recover_after_interrupt(
                    done_re, sentinel_prefix, wait_ms=400, total_ms=1000
                )
                if rec_out:
                    out_text = "\n".join(p for p in (out_text, rec_out) if p).strip("\n")
                if recovered:
                    interrupted_flag = True
                    exit_code = rec_ec
            except Exception:
                pass
        alive = self.is_shell_alive()
        with self._cond:
            cmd_running_now = self._cmd_running
        running_now = cmd_running_now and alive
        reported_ec = exit_code if (finished or interrupted_flag) else (self._shell_exit_code if not alive else None)
        diag_extra = {}
        final_output = out_text
        if finished or timed_out or interrupted_flag or not alive or carried:
            if reported_ec is None and not cmd_running_now:
                reported_ec = self._last_exit_code
            final_output, diag_extra = self._finish_output(out_text, reported_ec, timed_out=timed_out)
        return {
            "ok": not timed_out,
            "session_id": self.session_id,
            "running": running_now,
            "session_alive": alive,
            "exit_code": reported_ec,
            "output": final_output,
            "cwd": self.cwd,
            **({"wait_hint": _wait_hint_for(self.session_id, kind="pty_wait")} if running_now else {}),
            "elapsed_ms": round((time.monotonic() - t0) * 1000),
            **diag_extra,
            **({"interrupted": True} if interrupted_flag else {}),
            **({"timed_out": True} if timed_out else {}),
        }

    def close(self):
        with self._cond:
            if self._closed:
                return
            self._closed = True
            self._clear_cmd_state_locked()
            self._cond.notify_all()
        try:
            import win32job
            if self.job is not None:
                win32job.TerminateJobObject(self.job, 1)
        except Exception:
            pass
        if self.hpc is not None and self.hpc.value and _ClosePseudoConsole is not None:
            try:
                _ClosePseudoConsole(self.hpc)
            except Exception:
                pass
            self.hpc = None
        io_lock = getattr(self, "_io_lock", None)
        ctx = io_lock if io_lock is not None else nullcontext()
        with ctx:
            fd = self.in_fd
            self.in_fd = None
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        # Wait for the reader thread to exit on EOF BEFORE closing out_fd to avoid closing an in-use FD.
        try:
            self._reader_thread.join(timeout=1.5)
        except Exception:
            pass
        if self.out_fd is not None:
            fd = self.out_fd
            self.out_fd = None
            try:
                os.close(fd)
            except OSError:
                pass
        if self._reader_thread.is_alive():
            try:
                self._reader_thread.join(timeout=0.3)
            except Exception:
                pass
        if self.proc is not None:
            try:
                self._poll_process()
                self.proc.Close()
            except Exception:
                pass
            self.proc = None
        if self.job is not None:
            try:
                self.job.Close()
            except Exception:
                pass
            self.job = None
        shutil.rmtree(self.tmp_dir, ignore_errors=True)


_REAL_PTY_SESSION_CLS = PtySession


def _pipe_command_argv(shell, exe, command, tmp_dir, token):
    if shell in ("powershell", "pwsh"):
        script_path = tmp_dir / f"p_{token}.ps1"
        body = (
            "$utf8 = New-Object System.Text.UTF8Encoding($false)\n"
            "[Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8\n"
            + command.replace("\r\n", "\n") + "\n"
        )
        script_path.write_text(body, encoding="utf-8-sig")
        return [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(script_path)]
    if shell == "cmd":
        script_path = tmp_dir / f"p_{token}.cmd"
        body = "@echo off\r\nchcp 65001>nul\r\n" + command.replace("\r\n", "\n").replace("\n", "\r\n") + "\r\n"
        script_path.write_text(body, encoding="utf-8")
        return [exe, "/d", "/c", str(script_path)]
    script_path = tmp_dir / f"p_{token}.sh"
    script_path.write_text(command.replace("\r\n", "\n") + "\n", encoding="utf-8")
    if shell == "wsl":
        return [exe, "--", "bash", "--norc", "--noprofile", _windows_to_wsl_path(script_path)]
    return [exe, "--norc", "--noprofile", str(script_path).replace("\\", "/")]


class PipeExecSession:
    """Non-PTY process session with independent stdout and stderr pipes, Job Object isolation,
    and unified list/status/logs/stop compatibility with SessionManager."""

    def __init__(self, session_id, shell, exe, cwd, command, *, timeout_seconds=120, full_access=None, root=None):
        import win32api
        import win32con
        import win32job

        self.session_id = session_id
        self.shell = shell
        self.exe = exe
        self.cwd = str(cwd)
        self._root = root
        self.mode = "pipe"
        self.cols = None
        self.rows = None
        self.created_at = time.monotonic()
        self.started_wall_time = time.time()
        self.last_used = self.created_at
        self.ready_token = uuid.uuid4().hex[:10]
        self.tmp_dir = Path(tempfile.mkdtemp(prefix=f"go-pty-{session_id}-"))
        try:
            own_ct = _process_create_time(os.getpid())
            owner_val = f"{os.getpid()}:{own_ct:.3f}" if own_ct is not None else str(os.getpid())
            (self.tmp_dir / "owner.pid").write_text(owner_val, encoding="utf-8")
        except OSError:
            pass

        self._lock = threading.Lock()
        self._op_lock = threading.Lock()
        self._io_lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._buffer = ""
        self._stdout_buf = ""
        self._stderr_buf = ""
        self._stdout_cursor = 0
        self._stderr_cursor = 0
        self._cmd_output_wrapped = False
        self._cmd_log_start_offset = 0
        self._read_cursor = 0
        self._command_seq = 1
        self._stdin_seq = 0
        self._stdout_eof = False
        self._stderr_eof = False
        self._closed = False
        self._shell_exit_code = None
        self._last_exit_code = None
        self._exited_at = None
        self._cmd_started = self.created_at
        self._cmd_timeout = float(timeout_seconds)
        self._cmd_running = True
        self._cmd_interactive = True
        self._last_command = str(command or "")[:2000]
        self._pool_key = None
        self._owner_session_id = "default"
        self._owner_run_id = None
        self._owner_chat_session_id = None

        self._log_path = None
        try:
            log_dir = state_directory() / ".pty-logs"
            log_dir.mkdir(parents=True, exist_ok=True)
            self._log_path = log_dir / f"{self.session_id}.log"
        except OSError:
            self._log_path = None

        argv = _pipe_command_argv(shell, exe, command, self.tmp_dir, self.ready_token)
        if self._log_path is not None and self._log_path.exists():
            self._cmd_log_start_offset = self._log_path.stat().st_size
        env = _build_env(self.cwd, root=getattr(self, "_root", None))
        self._popen = subprocess.Popen(
            argv,
            cwd=self.cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP,
        )
        self.pid = int(self._popen.pid)
        self.job = None
        try:
            self.job = _create_isolated_job()
            proc_handle = win32api.OpenProcess(
                win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE, False, self.pid
            )
            try:
                win32job.AssignProcessToJobObject(self.job, proc_handle)
                _apply_job_ui_limits(self.job, full_access=full_access)
            finally:
                proc_handle.Close()
        except Exception:
            if self.job is not None:
                try:
                    self.job.Close()
                except Exception:
                    pass
                self.job = None

        self._out_thread = threading.Thread(target=self._drain_stream, args=(self._popen.stdout, "stdout"), daemon=True)
        self._err_thread = threading.Thread(target=self._drain_stream, args=(self._popen.stderr, "stderr"), daemon=True)
        self._wait_thread = threading.Thread(target=self._wait_process, daemon=True)
        self._out_thread.start()
        self._err_thread.start()
        self._wait_thread.start()

    def _append_log(self, text):
        if self._log_path is None or not text:
            return
        try:
            with self._log_path.open("ab") as fh:
                fh.write(text.encode("utf-8", errors="replace"))
        except OSError:
            pass

    def _append_stream_text(self, which, text):
        if not text:
            return
        with self._cond:
            self._append_log(text)
            if which == "stdout":
                self._stdout_buf += text
                if len(self._stdout_buf) > MAX_BUFFER_CHARS:
                    drop = len(self._stdout_buf) - MAX_BUFFER_CHARS
                    self._stdout_buf = self._stdout_buf[drop:]
                    self._stdout_cursor = max(0, self._stdout_cursor - drop)
            else:
                self._stderr_buf += text
                if len(self._stderr_buf) > MAX_BUFFER_CHARS:
                    drop = len(self._stderr_buf) - MAX_BUFFER_CHARS
                    self._stderr_buf = self._stderr_buf[drop:]
                    self._stderr_cursor = max(0, self._stderr_cursor - drop)
            self._buffer += text
            if len(self._buffer) > MAX_BUFFER_CHARS:
                self._cmd_output_wrapped = True
                drop = len(self._buffer) - MAX_BUFFER_CHARS
                self._buffer = self._buffer[drop:]
                self._read_cursor = max(0, self._read_cursor - drop)
            self._cond.notify_all()

    def _drain_stream(self, stream, which):
        fallback_enc = _fallback_console_encoding()
        pending = b""
        try:
            while stream is not None:
                chunk = stream.read(8192)
                if not chunk:
                    break
                text, pending = _decode_chunk_bytes(chunk, pending, fallback_enc)
                if text:
                    self._append_stream_text(which, text)
        except OSError:
            pass
        finally:
            if pending:
                try:
                    tail = pending.decode("utf-8")
                except UnicodeDecodeError:
                    tail = pending.decode(fallback_enc, errors="replace")
                if tail:
                    self._append_stream_text(which, tail)
            with self._cond:
                if which == "stdout":
                    self._stdout_eof = True
                else:
                    self._stderr_eof = True
                self._cond.notify_all()

    def _wait_process(self):
        try:
            ec = self._popen.wait()
        except Exception:
            ec = self._popen.poll()
        with self._cond:
            if ec is not None:
                self._shell_exit_code = int(ec)
                self._last_exit_code = int(ec)
            self._cmd_running = False
            if self._exited_at is None:
                self._exited_at = time.monotonic()
            self._cond.notify_all()

    def _poll_process(self):
        if self._shell_exit_code is not None:
            return self._shell_exit_code
        rc = self._popen.poll()
        if rc is not None:
            self._shell_exit_code = int(rc)
            self._last_exit_code = int(rc)
            self._cmd_running = False
            if self._exited_at is None:
                self._exited_at = time.monotonic()
            return self._shell_exit_code
        return None

    def is_shell_alive(self):
        return not self._closed and self._poll_process() is None

    def _refresh_command_state(self, *, settle_ms=0):
        return self.is_shell_alive()

    def _kill_process_tree(self):
        if self.job is not None:
            try:
                import win32job
                win32job.TerminateJobObject(self.job, 1)
            except Exception:
                pass
        try:
            if self._popen.poll() is None:
                self._popen.kill()
        except Exception:
            pass

    def collect(self, yield_ms=DEFAULT_EXEC_YIELD_MS):
        started = time.monotonic()
        deadline = started + max(0, yield_ms) / 1000.0
        timed_out = False
        with self._cond:
            while True:
                rc = self._poll_process()
                if rc is not None and self._stdout_eof and self._stderr_eof:
                    break
                now = time.monotonic()
                if self._cmd_started is not None and (now - self._cmd_started) >= self._cmd_timeout:
                    timed_out = True
                    break
                left = deadline - now
                if left <= 0:
                    break
                self._cond.wait(timeout=min(0.05, left))
        if timed_out:
            self._kill_process_tree()
            self._out_thread.join(timeout=0.5)
            self._err_thread.join(timeout=0.5)
            self._poll_process()
        with self._cond:
            out_delta = self._stdout_buf[self._stdout_cursor :]
            err_delta = self._stderr_buf[self._stderr_cursor :]
            self._stdout_cursor = len(self._stdout_buf)
            self._stderr_cursor = len(self._stderr_buf)
            self._read_cursor = len(self._buffer)
            ec = self._shell_exit_code
            running = self.is_shell_alive()
            self._cmd_running = running
            complete = self._command_output_locked() if not running or timed_out else None
        stdout_text = strip_ansi(out_delta).rstrip("\n")
        stderr_text = strip_ansi(err_delta).rstrip("\n")
        if complete is None:
            stdout_text, stderr_text = _cap_output(stdout_text), _cap_output(stderr_text)
        combined = "\n".join(p for p in (stdout_text, stderr_text) if p)
        self.last_used = time.monotonic()
        diag_extra = {}
        final_combined = combined
        final_stdout = stdout_text
        final_stderr = stderr_text
        log_path_str = str(self._log_path) if self._log_path is not None else None
        if not running or timed_out:
            final_combined, diag_extra = _finalize_finished_pty_output(
                complete,
                exit_code=ec,
                log_path=log_path_str,
                phase="timed_out" if timed_out else ("failed" if ec not in (None, 0) else "completed"),
                timed_out=timed_out,
            )
            if diag_extra.get("output_truncated"):
                final_stdout, final_stderr = _compact_pipe_streams(
                    final_stdout,
                    final_stderr,
                    diag_extra=diag_extra,
                    is_error=((ec is not None and ec != 0) or timed_out),
                )
        is_error_or_active = running or timed_out or (ec is not None and ec != 0)
        if not diag_extra.get("output_truncated"):
            final_combined = combined
        res = _PipeOutputDict({
            "ok": not timed_out,
            "session_id": self.session_id,
            "mode": "pipe",
            "running": running,
            "exit_code": ec,
            "cwd": self.cwd,
        })
        if running:
            res["process_id"] = self.session_id
            res["pid"] = self.pid
            res["session_alive"] = True
            res["wait_hint"] = _wait_hint_for(self.session_id, kind="process_exit")
        if is_error_or_active:
            if log_path_str is not None:
                res["log_path"] = log_path_str
            res["elapsed_ms"] = round((time.monotonic() - started) * 1000)
        if final_stderr:
            if final_stdout:
                res["stdout"] = final_stdout
            res["stderr"] = final_stderr
        else:
            res["output"] = final_combined
        if diag_extra:
            res.update(diag_extra)
        if timed_out:
            res["timed_out"] = True
            res["error"] = f"命令执行超过 {int(self._cmd_timeout)} 秒超时"
        return res

    def _command_output_locked(self):
        raw = self._buffer
        if self._cmd_output_wrapped:
            raw = _command_log_slice(self._log_path, self._cmd_log_start_offset, raw)
        return strip_ansi(raw).rstrip("\n")

    def snapshot_streams(self):
        with self._cond:
            stdout_full = _cap_output(strip_ansi(self._stdout_buf).rstrip("\n"))
            stderr_full = _cap_output(strip_ansi(self._stderr_buf).rstrip("\n"))
        return stdout_full, stderr_full

    def write_stdin(self, *, chars="", interrupt=False, yield_ms=DEFAULT_STDIN_YIELD_MS, close=False):
        if close:
            res = self.collect(yield_ms=0)
            self.close()
            res.update(ok=True, running=False, session_alive=False, closed=True)
            return res
        if interrupt:
            self._kill_process_tree()
            res = self.collect(yield_ms=min(yield_ms, 500))
            res["interrupted"] = True
            return res
        if chars and self._popen.stdin is not None and self.is_shell_alive():
            with self._io_lock:
                self._popen.stdin.write(chars.encode("utf-8"))
                self._popen.stdin.flush()
        return self.collect(yield_ms=yield_ms)

    def close(self):
        with self._cond:
            if self._closed:
                return
            self._closed = True
            self._cmd_running = False
            self._cond.notify_all()
        self._kill_process_tree()
        try:
            if self._popen.stdin is not None:
                self._popen.stdin.close()
        except Exception:
            pass
        for t in (self._out_thread, self._err_thread, self._wait_thread):
            try:
                t.join(timeout=1.0)
            except Exception:
                pass
        for stream in (self._popen.stdout, self._popen.stderr):
            try:
                if stream is not None:
                    stream.close()
            except Exception:
                pass
        if self.job is not None:
            try:
                self.job.Close()
            except Exception:
                pass
            self.job = None
        shutil.rmtree(self.tmp_dir, ignore_errors=True)


class SessionManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._sessions: dict[str, PtySession] = {}
        self._tombstones: dict[str, dict] = {}
        self._usage_seq = 0
        self._pending_approvals = set()

    @staticmethod
    def _close_reaped(to_close):
        for sess, op_lock in to_close:
            try:
                sess.close()
            except Exception:
                pass
            finally:
                if op_lock is not None:
                    try:
                        op_lock.release()
                    except RuntimeError:
                        pass

    def _reap_locked(self):
        """Pop expired sessions while holding self._lock, NEVER closing/joining under self._lock.
        Returns [(sess, held_op_lock_or_None), ...] for the caller to close after releasing self._lock."""
        now = time.monotonic()
        to_close = []
        for sid, sess in list(self._sessions.items()):
            alive = sess.is_shell_alive()
            op_lock = getattr(sess, "_op_lock", None)
            has_real_lock = isinstance(op_lock, type(threading.Lock()))
            if not alive:
                if sess._exited_at is None:
                    sess._exited_at = now
                if (now - sess._exited_at) >= EXIT_TOMBSTONE_SECONDS:
                    if has_real_lock:
                        if not op_lock.acquire(False):
                            continue
                        self._sessions.pop(sid, None)
                        to_close.append((sess, op_lock))
                    else:
                        self._sessions.pop(sid, None)
                        to_close.append((sess, None))
            elif (now - sess.last_used) >= IDLE_TTL_SECONDS:
                if has_real_lock:
                    if not op_lock.acquire(False):
                        continue
                    try:
                        if hasattr(sess, "_refresh_command_state"):
                            sess._refresh_command_state(settle_ms=0)
                        idle_now = not getattr(sess, "_cmd_running", False)
                    except Exception:
                        op_lock.release()
                        continue
                    if idle_now:
                        self._sessions.pop(sid, None)
                        self._tombstones[sid] = {
                            "exit_code": getattr(sess, "_shell_exit_code", None)
                            if getattr(sess, "_shell_exit_code", None) is not None
                            else getattr(sess, "_last_exit_code", None),
                            "cwd": getattr(sess, "cwd", None),
                            "log_path": str(sess._log_path) if getattr(sess, "_log_path", None) is not None else None,
                            "owner_session_id": getattr(sess, "_owner_session_id", "default"),
                            "owner_run_id": getattr(sess, "_owner_run_id", None),
                            "owner_chat_session_id": getattr(sess, "_owner_chat_session_id", None),
                            "closed_at": now,
                        }
                        to_close.append((sess, op_lock))
                    else:
                        op_lock.release()
                elif not getattr(sess, "_cmd_running", False):
                    self._sessions.pop(sid, None)
                    to_close.append((sess, None))
        expired_tombstones = [
            sid for sid, rec in self._tombstones.items()
            if (now - rec.get("closed_at", 0)) >= EXIT_TOMBSTONE_SECONDS
        ]
        for sid in expired_tombstones:
            self._tombstones.pop(sid, None)
        return to_close

    def record_tombstone(self, session):
        with self._lock:
            self._tombstones[session.session_id] = {
                "exit_code": session._shell_exit_code if session._shell_exit_code is not None else session._last_exit_code,
                "cwd": session.cwd,
                "log_path": str(session._log_path) if session._log_path is not None else None,
                "owner_session_id": getattr(session, "_owner_session_id", "default"),
                "owner_run_id": getattr(session, "_owner_run_id", None),
                "owner_chat_session_id": getattr(session, "_owner_chat_session_id", None),
                "closed_at": time.monotonic(),
            }

    def get_tombstone(self, session_id):
        with self._lock:
            to_close = self._reap_locked()
            res = self._tombstones.get(session_id)
        self._close_reaped(to_close)
        return res

    def count_live(self):
        return self.worker_usage(reap=True)["active_pty_count"]

    def worker_usage(self, result=None, *, reap=False):
        # An unstarted command can still own an approval pipe tied to this worker.
        settled = set()
        if reap:
            from job_approval import handle_program_approval_status
            with self._lock:
                tickets = tuple(self._pending_approvals)
            for ticket in tickets:
                status = handle_program_approval_status({"request_id": ticket})
                if status.get("status") in ("cancelled", "denied", "expired", "not_found") or "result" in status:
                    settled.add(ticket)
        with self._lock:
            self._pending_approvals.difference_update(settled)
            if result and result.get("phase") == "needs_confirmation":
                ticket = result.get("approval_id") or result.get("review_id")
                if isinstance(ticket, str) and re.fullmatch(r"[0-9a-f]{64}", ticket):
                    self._pending_approvals.add(ticket)
            to_close = self._reap_locked() if reap else []
            cnt = sum(1 for sess in self._sessions.values() if sess.is_shell_alive())
            self._usage_seq += 1
            usage = {"active_pty_count": cnt, "_worker_usage_seq": self._usage_seq,
                     "_worker_pending_approvals": len(self._pending_approvals)}
        self._close_reaped(to_close)
        return usage

    def get(self, session_id):
        with self._lock:
            to_close = self._reap_locked()
            sess = self._sessions.get(session_id)
        self._close_reaped(to_close)
        return sess

    def list_sessions(self, *, owner_scope=None):
        with self._lock:
            to_close = self._reap_locked()
            sessions = list(self._sessions.values())
        self._close_reaped(to_close)
        rows = []
        for sess in sorted(sessions, key=lambda s: getattr(s, "last_used", 0), reverse=True):
            if not _session_matches_owner(sess, owner_scope):
                continue
            op_lock = getattr(sess, "_op_lock", None)
            if isinstance(op_lock, type(threading.Lock())) and op_lock.acquire(False):
                try:
                    if hasattr(sess, "_refresh_command_state"):
                        sess._refresh_command_state(settle_ms=0)
                finally:
                    op_lock.release()
            alive = sess.is_shell_alive()
            cmd_running = bool(getattr(sess, "_cmd_running", False)) and alive
            lp = getattr(sess, "_log_path", None)
            log_bytes = lp.stat().st_size if (isinstance(lp, Path) and lp.is_file()) else 0
            rows.append({
                "process_id": sess.session_id,
                "session_id": sess.session_id,
                "pid": getattr(sess, "pid", None),
                "running": cmd_running,
                "session_alive": alive,
                "detached": False,
                "mode": getattr(sess, "mode", None),
                "pty_mode": getattr(sess, "mode", None),
                **({"cols": sess.cols, "rows": sess.rows} if getattr(sess, "cols", None) is not None and getattr(sess, "rows", None) is not None else {}),
                "exit_code": sess._shell_exit_code if not alive else getattr(sess, "_last_exit_code", None),
                "shell": getattr(sess, "shell", None),
                "cwd": getattr(sess, "cwd", None),
                "command": (getattr(sess, "_last_command", "") or "")[:200],
                "log_path": str(lp) if lp is not None else None,
                "log_bytes": log_bytes,
                "started_at": getattr(sess, "started_wall_time", None),
            })
        return rows

    def borrow_idle(self, key, cwd):
        """Reserve the most recently used matching idle shell before releasing the manager lock.
        Prefers exact cwd match, then allows reusing same-key pooled sessions even after `cd`."""
        wanted_cwd = os.path.normcase(os.path.normpath(str(cwd)))
        chosen = None
        with self._lock:
            to_close = self._reap_locked()
            ordered = sorted(self._sessions.values(), key=lambda s: s.last_used, reverse=True)
            for exact_cwd in (True, False):
                for session in ordered:
                    if getattr(session, "_pool_key", None) != key:
                        continue
                    sess_cwd = os.path.normcase(os.path.normpath(str(session.cwd)))
                    if exact_cwd and sess_cwd != wanted_cwd:
                        continue
                    if not exact_cwd and sess_cwd == wanted_cwd:
                        continue
                    if session.is_shell_alive() and session._op_lock.acquire(False):
                        try:
                            if hasattr(session, "_refresh_command_state"):
                                session._refresh_command_state(settle_ms=0)
                            if not session._cmd_running and not getattr(session, "_closed", False):
                                chosen = session
                                break
                        except Exception:
                            session._op_lock.release()
                            continue
                        session._op_lock.release()
                if chosen is not None:
                    break
        self._close_reaped(to_close)
        return chosen

    def pop(self, session_id):
        with self._lock:
            return self._sessions.pop(session_id, None)

    def _try_acquire_idle_locked(self, candidates, *, pooled_only=False):
        for s in candidates:
            if pooled_only and not getattr(s, "_pool_key", None):
                continue
            if not s.is_shell_alive():
                continue
            if not s._op_lock.acquire(False):
                continue
            try:
                if hasattr(s, "_refresh_command_state"):
                    s._refresh_command_state(settle_ms=0)
                if not s._cmd_running:
                    return s
            except Exception:
                s._op_lock.release()
                continue
            s._op_lock.release()
        return None

    def register(self, session):
        with self._lock:
            to_close = self._reap_locked()
            if session.session_id in self._sessions:
                self._lock.release()
                try:
                    self._close_reaped(to_close)
                finally:
                    self._lock.acquire()
                raise ValueError(f"终端编号已由另一个调用创建，请使用原会话：{session.session_id}")
            self._tombstones.pop(session.session_id, None)
            live_count = sum(1 for sess in self._sessions.values() if sess.is_shell_alive())
            if live_count >= MAX_LIVE_SESSIONS:
                candidates = sorted(self._sessions.values(), key=lambda s: s.last_used)
                new_owner = (
                    getattr(session, "_owner_session_id", "default"),
                    getattr(session, "_owner_run_id", None),
                    getattr(session, "_owner_chat_session_id", None),
                )
                same_owner = [s for s in candidates if _session_matches_owner(s, new_owner)]
                other_owner = [s for s in candidates if not _session_matches_owner(s, new_owner)]
                # Conflict #15: same-session priority eviction; never cross-session kill stateful
                # terminals owned by another actively running window/session.
                idle = self._try_acquire_idle_locked(same_owner, pooled_only=True)
                if idle is None:
                    idle = self._try_acquire_idle_locked(same_owner, pooled_only=False)
                if idle is None and other_owner:
                    other_inactive_pooled = [
                        s for s in other_owner
                        if getattr(s, "_pool_key", None) and _session_run_state(s) != "active"
                    ]
                    idle = self._try_acquire_idle_locked(other_inactive_pooled, pooled_only=True)
                if idle is None and other_owner:
                    other_closed_stateful = [
                        s for s in other_owner
                        if not getattr(s, "_pool_key", None) and _session_run_state(s) == "inactive"
                    ]
                    idle = self._try_acquire_idle_locked(other_closed_stateful, pooled_only=False)
                if idle is None and other_owner:
                    other_default_pooled = [
                        s for s in other_owner
                        if getattr(s, "_pool_key", None)
                        and getattr(s, "_owner_session_id", "default") == "default"
                        and _session_run_state(s) != "active"
                    ]
                    idle = self._try_acquire_idle_locked(other_default_pooled, pooled_only=True)
                if idle is None:
                    handles = ", ".join(s.session_id for s in candidates if s.is_shell_alive())
                    self._lock.release()
                    try:
                        self._close_reaped(to_close)
                    finally:
                        self._lock.acquire()
                    raise ValueError(f"终端会话均在使用或由调用方保留，可按原编号继续或关闭：{handles}")
                self._sessions.pop(idle.session_id)
                self._tombstones[idle.session_id] = {
                    "exit_code": idle._last_exit_code,
                    "cwd": idle.cwd,
                    "log_path": str(idle._log_path) if idle._log_path else None,
                    "owner_session_id": getattr(idle, "_owner_session_id", "default"),
                    "owner_run_id": getattr(idle, "_owner_run_id", None),
                    "owner_chat_session_id": getattr(idle, "_owner_chat_session_id", None),
                    "closed_at": time.monotonic(),
                }
                to_close.append((idle, idle._op_lock))
            self._sessions[session.session_id] = session
        self._close_reaped(to_close)

    def close_all(self):
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for sess in sessions:
            try:
                sess.close()
            except Exception:
                pass


MANAGER = SessionManager()
atexit.register(MANAGER.close_all)
def owner_id():
    owner = os.environ.get("GEMINI_OFFICE_PTY_OWNER", "")
    return owner if re.fullmatch("[0-9a-f]{64}", owner) else None


def _check_desktop_policy():
    stop_file = Path(__file__).resolve().parents[1] / "desktop-stop.txt"
    try:
        stop_file.stat()
        stopped = True
    except FileNotFoundError:
        stopped = False
    except OSError:
        stopped = True
    checked(not stopped, "桌面操作已急停")
    access = workstation_mode()
    checked(access != "readonly", "当前电脑权限为只读。可用 office.files 列目录、office.inspect 预览文件，或用 office.query 汇总数据。")
    return access


def _is_readonly_pty_command(command, shell, cwd=None):
    if not isinstance(command, str) or "\n" in command.strip() or "\r" in command.strip():
        return False
    if shell in ("powershell", "pwsh"):
        return readonly_powershell(command, cwd)
    # Conservative check for cmd/bash read-only single commands.
    text = (command or "").strip()
    if not text or any(ch in text for ch in (";", "|", "&", ">", "<", "`", "$", "%", "!", "^", "(", ")")):
        return False
    tokens = _shell_tokens(text)
    if not tokens:
        return False
    head, args = tokens[0].lower(), tokens[1:]
    if head == "echo":
        return True
    if head in ("pwd", "whoami", "hostname"):
        return not args
    if head in ("cd", "dir", "ls"):
        if head == "cd":
            paths = args[1:] if shell == "cmd" and args and args[0].lower() == "/d" else args
            if len(paths) > 1 or (shell != "cmd" and not paths):
                return False
        else:
            options = {"/b", "/a", "/w", "/n"} if head == "dir" and shell == "cmd" else {"-a", "-l", "-la", "-al", "-1"}
            paths = [arg for arg in args if arg.lower() not in options]
        return all(not p.startswith(("-", "/")) and readonly_local_path(p, cwd) for p in paths)
    return development_read(tokens, cwd)


_TERMINAL_RUN_PHASES = frozenset({
    "completed", "done", "cancelled", "canceled", "failed", "closed", "abandoned", "stopped", "error",
})
_SC2_16_SUMMARY = "SC2-16: 访问受保护的 GeminiOffice 运行态或浏览器凭据目录需要显式审批"


def _run_manifest_state(run_id):
    """Return 'active', 'inactive', or 'missing' for state_directory()/.runs/<run_id>/manifest.json."""
    if not isinstance(run_id, str) or not run_id.strip():
        return "missing"
    rid = run_id.strip()
    if rid.startswith("run:"):
        rid = rid[4:].strip()
    if not rid:
        return "missing"
    manifest = state_directory() / ".runs" / rid / "manifest.json"
    if not manifest.is_file():
        return "missing"
    try:
        data = json.loads(manifest.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return "active"
    if not isinstance(data, dict):
        return "missing"
    if data.get("closed_at"):
        return "inactive"
    phase = str(data.get("phase") or "").strip().lower()
    if phase in _TERMINAL_RUN_PHASES:
        return "inactive"
    return "active"


def _session_run_state(sess):
    run_id = getattr(sess, "_owner_run_id", None)
    if not run_id:
        sid = getattr(sess, "_owner_session_id", None)
        if isinstance(sid, str) and sid.startswith("run:"):
            run_id = sid[4:]
    return _run_manifest_state(run_id)


def _attach_policy_meta(result, runtime_pol, bypassed_gates):
    if isinstance(result, dict):
        if isinstance(runtime_pol, dict) and runtime_pol.get("mode"):
            result.setdefault("policy_mode", runtime_pol["mode"])
        if bypassed_gates:
            result["_bypassed_gates"] = list(dict.fromkeys(bypassed_gates))
    return result


def _enforce_command_policy(
    command, shell, cwd, session_id, root, args, access, *,
    existing=None, approved_review_id=None, approved_key=None,
    bypassed_out=None, runtime_pol=None, executable=None, pool_key=None,
):
    from worker import canonical_digest
    standalone = root is None
    session_key = normalize_session_key(args)
    session_keys = candidate_session_keys(args)
    saved_args = {**args, "session_id": session_id, "shell": shell}
    command_seq = getattr(existing, "_command_seq", 0) if existing is not None else 0
    policy_spec = {
        "tool": "exec_pty",
        "project": str(root or cwd),
        "directory": str(cwd),
        "run_id": session_id,
        "language": shell,
        "script": command,
        "interactive": True,
        "timeout_seconds": args.get("timeout_seconds", 120),
        "pty_owner": owner_id(),
        "session_instance": existing.ready_token if existing else None,
        "session_directory": existing.cwd if existing else None,
        "command_seq": command_seq,
    }
    if pool_key is not None:
        policy_spec["pool_scope"] = canonical_digest(pool_key)
    runtime_pol = runtime_pol if isinstance(runtime_pol, dict) else effective_runtime_policy(mode=access)
    if needs_dispatch_review(runtime_pol, approved_key, approved_review_id):
        policy_spec["executable"] = str(executable or "")
        policy_spec["stdin_seq"] = getattr(existing, "_stdin_seq", 0) if existing else 0
        policy = evaluate_command_policy(command, language=shell, cwd=cwd, root=root)
        risk = command_risk(command, language=shell)
        if policy["risk_kind"] in ("destructive", "finance"):
            risk = (policy["risk_kind"], policy["summary"])
        if _hits_sensitive_runtime_or_browser_dir(command, language=shell) or policy["credential_access"] or policy["catastrophic_destructive"]:
            risk = ("destructive", policy["summary"] or _SC2_16_SUMMARY)
        tainted = args.get("_tainted_external") or args.get("tainted_external")
        if tainted:
            kind, summary = risk or ("program", "外部来源的命令需要确认")
            risk = (kind, "[外部输入污点拦截] " + summary)
        pristine = existing is None or (not command_seq and not getattr(existing, "_stdin_seq", 0)
                                        and not getattr(existing, "_cmd_running", False))
        if (not risk and pristine and approved_review_id is None and approved_key is None
                and shell == "powershell" and not args.get("detached")
                and unattended_powershell(command, executable, cwd)):
            return None
        result = exact_command_review("office.exec_pty", policy_spec, saved_args, risk, root, standalone,
                                      False, runtime_pol, approved_review_id, approved_key)
        if tainted and isinstance(result, dict):
            result["tainted_external"] = True
        return result
    if approved_review_id is not None:
        checked(command_review_approved(approved_review_id, canonical_digest(policy_spec)), "原终端会话或审批内容已改变，请重新核对")
        return None
    if approved_key is not None:
        checked(signature(policy_spec) == approved_key, "原终端会话或审批内容已改变，请重新核对")
        return None
    pol_mode = runtime_pol.get("mode", "supervised")
    pol_overrides = runtime_pol.get("overrides") or {}
    autonomous = (pol_mode == "autonomous")
    allow_prot_read = bool(autonomous and pol_overrides.get("allow_protected_read") is True)
    confirm_destructive = bool(pol_overrides.get("confirm_destructive", True))
    confirm_finance = bool(pol_overrides.get("confirm_finance", True))
    confirm_program_exec = bool(pol_overrides.get("confirm_program_exec", True))
    taint_downgrade = bool(pol_overrides.get("taint_downgrade", True))
    if pol_mode == "supervised" and not runtime_pol.get("explicit_v2") and is_full_access(access):
        confirm_program_exec = False
    use_full_gate = autonomous or (not confirm_program_exec)

    def _note_bypass(gate):
        if bypassed_out is not None and gate and gate not in bypassed_out:
            bypassed_out.append(gate)

    tainted_external = bool(
        isinstance(args, dict)
        and (args.get("_tainted_external") is True or args.get("tainted_external") is True)
    )
    effective_tainted = bool(tainted_external and taint_downgrade)
    if tainted_external and not effective_tainted:
        _note_bypass("taint_downgrade")

    # Call module-level command_risk directly so existing test mocks on pty_sessions.command_risk remain effective.
    risk = command_risk(command, language=shell)
    policy = evaluate_command_policy(command, language=shell, cwd=cwd, root=(None if standalone else root))
    sensitive_dir_hit = _hits_sensitive_runtime_or_browser_dir(
        command, [str(cwd)] if cwd else None, language=shell
    )
    if policy["risk_kind"] in ("finance", "destructive") and (risk is None or risk[0] == "program"):
        risk = (policy["risk_kind"], policy["summary"])
    if sensitive_dir_hit and (risk is None or risk[0] != "destructive"):
        # Never reuse a dynamic-call ("program") summary on an SC2-16 destructive review.
        risk = ("destructive", _SC2_16_SUMMARY)
    elif sensitive_dir_hit and risk is not None and not any(
        tok in str(risk[1] or "") for tok in ("SC2-16", "受保护", "凭据", "GeminiOffice")
    ):
        risk = ("destructive", _SC2_16_SUMMARY)
    if risk is None and (policy["credential_access"] or policy["catastrophic_destructive"]):
        risk = ("destructive", policy["summary"] or "检测到受保护凭据读取或不可逆高危破坏操作")

    # Evaluate explicit SC2-16 / credential / catastrophic gates first against v2 overrides.
    blocked_review_kind = None
    blocked_summary = None
    if sensitive_dir_hit:
        if allow_prot_read and not effective_tainted:
            _note_bypass("sc2_16_sensitive_dir")
        else:
            blocked_review_kind = "destructive"
            blocked_summary = _SC2_16_SUMMARY
    if blocked_review_kind is None and policy["credential_access"]:
        if allow_prot_read and not effective_tainted:
            _note_bypass("credential_access")
        else:
            blocked_review_kind = "destructive"
            blocked_summary = (risk[1] if risk and risk[0] == "destructive" else None) or policy["summary"] or "检测到受保护凭据读取或不可逆高危破坏操作"
    if blocked_review_kind is None and policy["catastrophic_destructive"]:
        if autonomous and not confirm_destructive and not effective_tainted:
            _note_bypass("catastrophic_destructive")
            _note_bypass("confirm_destructive")
        else:
            blocked_review_kind = "destructive"
            blocked_summary = (risk[1] if risk and risk[0] == "destructive" else None) or policy["summary"] or "检测到受保护凭据读取或不可逆高危破坏操作"

    if blocked_review_kind is not None:
        summary = blocked_summary
        if effective_tainted and "[外部输入污点拦截]" not in str(summary or ""):
            summary = f"[外部输入污点拦截] {summary}"
        sig = canonical_digest(policy_spec)
        res = create_command_review(blocked_review_kind, "office.exec_pty", summary, session_id, root, standalone, saved_args, False, sig,
                                    pty_owner=policy_spec["pty_owner"], pool_scope=policy_spec.get("pool_scope"))
        if effective_tainted and isinstance(res, dict):
            res["tainted_external"] = True
        return res

    # Verified controlled skill script (checked via project_space.is_controlled_skill_path + AST/redline body scan)
    # is allowlisted without program approval unless escalated to finance/destructive/credential/SC2-16.
    if (policy.get("controlled_skill_script")
            and not sensitive_dir_hit
            and not policy["credential_access"]
            and not policy["catastrophic_destructive"]
            and (risk is None or risk[0] == "program")):
        return None

    preview = " ".join(str(command or "").split())[:200]
    if risk:
        kind, summary = risk
        if kind == "finance":
            if not confirm_finance and not effective_tainted:
                _note_bypass("confirm_finance")
                return None
            if effective_tainted and "[外部输入污点拦截]" not in str(summary or ""):
                summary = f"[外部输入污点拦截] {summary}"
            sig = canonical_digest(policy_spec)
            res = create_command_review("finance", "office.exec_pty", summary, session_id, root, standalone, saved_args, False, sig,
                                        pty_owner=policy_spec["pty_owner"], pool_scope=policy_spec.get("pool_scope"))
            if effective_tainted and isinstance(res, dict):
                res["tainted_external"] = True
            return res
        if kind == "destructive":
            # If destructive came solely from an already-bypassed SC2-16/credential/catastrophic hit,
            # do not double-block it when confirm_destructive is False or allow_prot_read handled it.
            pure_bypassed_read = (
                (sensitive_dir_hit or policy["credential_access"])
                and allow_prot_read
                and not effective_tainted
                and policy["risk_kind"] != "destructive"
            )
            if pure_bypassed_read:
                return None
            if not confirm_destructive and not effective_tainted:
                if autonomous:
                    _note_bypass("confirm_destructive")
                return None
            if effective_tainted and "[外部输入污点拦截]" not in str(summary or ""):
                summary = f"[外部输入污点拦截] {summary}"
            sig = canonical_digest(policy_spec)
            res = create_command_review("destructive", "office.exec_pty", summary, session_id, root, standalone, saved_args, False, sig,
                                        pty_owner=policy_spec["pty_owner"], pool_scope=policy_spec.get("pool_scope"))
            if effective_tainted and isinstance(res, dict):
                res["tainted_external"] = True
            return res
        if kind == "program":
            if use_full_gate:
                if autonomous and not confirm_program_exec:
                    _note_bypass("confirm_program_exec")
                return None
            if not standalone and policy.get("workspace_script_safe"):
                if session_prefix_permits(args, root, cwd, command=command, language=shell):
                    return None
                return review(
                    policy_spec,
                    {"standalone": standalone, "inputs": [], "tool": "exec_pty", "args": saved_args,
                     "session_key": session_key, "session_keys": session_keys},
                    exact=False,
                    risk_kind="program",
                    reason_summary="后台模式下的工作区脚本执行需要确认（可按会话前缀复用）",
                    command_preview=preview,
                )
            return review(
                policy_spec,
                {"standalone": standalone, "inputs": [], "tool": "exec_pty", "args": saved_args,
                 "session_key": session_key, "session_keys": session_keys},
                exact=True,
                risk_kind="program",
                reason_summary=summary,
                command_preview=preview,
            )
        sig = canonical_digest(policy_spec)
        return create_command_review(kind, "office.exec_pty", summary, session_id, root, standalone, saved_args, False, sig,
                                     pty_owner=policy_spec["pty_owner"], pool_scope=policy_spec.get("pool_scope"))
    if not use_full_gate and not _is_readonly_pty_command(command, shell, cwd):
        if not standalone and session_prefix_permits(args, root, cwd, command=command, language=shell):
            return None
        return review(
            policy_spec,
            {"standalone": standalone, "inputs": [], "tool": "exec_pty", "args": saved_args,
             "session_key": session_key, "session_keys": session_keys},
            risk_kind="program",
            reason_summary="后台模式下的终端命令执行需要确认",
            command_preview=preview,
        )
    return None


def _resolve_cwd(raw_cwd, root, desktop, existing_session=None, *, runtime_pol=None):
    if raw_cwd is None or (isinstance(raw_cwd, str) and not raw_cwd.strip()):
        if existing_session is not None:
            return Path(existing_session.cwd)
        if root is not None:
            return Path(root)
        default_dir = ordinary_path(desktop / "Gemini办公成果")
        default_dir.mkdir(parents=True, exist_ok=True)
        return default_dir
    pol = runtime_pol if isinstance(runtime_pol, dict) else effective_runtime_policy()
    cwd_access = "read" if (pol.get("mode") == "autonomous" and (pol.get("overrides") or {}).get("allow_protected_read") is True) else "write"
    if root is not None:
        target = working_path(root, raw_cwd, desktop, access=cwd_access, policy=pol)
    else:
        target = authorized_unbound_path(raw_cwd, desktop=desktop, access=cwd_access, policy=pol)
    checked(target.is_dir(), f"工作目录不存在：{raw_cwd}")
    return target


def _resolve_owner_scope(args):
    """Resolve canonical (owner_session_id, owner_run_id, owner_chat_session_id) for B-09 session isolation."""
    if not isinstance(args, dict):
        return "default", None, None
    action = args.get("action")
    run_is_target_alias = (
        action in ("status", "logs", "stop", "resize")
        and not args.get("session_id")
        and not args.get("process_id")
        and not args.get("_run_id")
    )
    run_val = None
    run_fields = ("_run_id",) if run_is_target_alias else ("_run_id", "run_id", "runId")
    for field in run_fields:
        val = args.get(field)
        if isinstance(val, str) and val.strip():
            run_val = val.strip()[:128]
            break
    chat_val = None
    for field in ("_chat_session_id", "chat_session_id", "chatSessionId"):
        val = args.get(field)
        if isinstance(val, str) and val.strip():
            chat_val = val.strip()[:128]
            break
    if run_val:
        owner_sid = f"run:{run_val}"
    elif chat_val:
        owner_sid = f"chat:{chat_val}"
    else:
        owner_sid = "default"
    return owner_sid, run_val, chat_val


def _owner_matches(rec_sid, rec_run, rec_chat, owner_scope):
    if owner_scope is None:
        return True
    caller_sid, caller_run, caller_chat = owner_scope
    norm_rec_sid = rec_sid if (isinstance(rec_sid, str) and rec_sid.strip()) else "default"
    if norm_rec_sid == caller_sid:
        return True
    if rec_run and caller_run:
        return rec_run == caller_run
    if (rec_chat and caller_chat
            and rec_chat != "default" and caller_chat != "default"
            and rec_chat == caller_chat):
        return True
    return False


def _session_matches_owner(sess, owner_scope):
    return _owner_matches(
        getattr(sess, "_owner_session_id", "default"),
        getattr(sess, "_owner_run_id", None),
        getattr(sess, "_owner_chat_session_id", None),
        owner_scope,
    )


def _check_session_owner(sess, owner_scope, target_id):
    checked(_session_matches_owner(sess, owner_scope), f"无权限访问其他会话的终端：{target_id}")


def _check_record_owner(record, owner_scope, target_id):
    checked(
        _owner_matches(
            record.get("owner_session_id"),
            record.get("owner_run_id"),
            record.get("owner_chat_session_id"),
            owner_scope,
        ),
        f"无权限访问其他会话的终端：{target_id}",
    )


def _apply_owner_scope(session, owner_scope):
    if owner_scope is None:
        return
    owner_sid, owner_run, owner_chat = owner_scope
    session._owner_session_id = owner_sid
    session._owner_run_id = owner_run
    session._owner_chat_session_id = owner_chat


def _derive_default_task_id(root, args):
    explicit = args.get("task_id")
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()
    for field in ("_run_id", "run_id", "runId"):
        val = args.get(field)
        if isinstance(val, str) and val.strip():
            return f"auto:run_id:{val.strip()}"
    for field in ("_chat_session_id", "chat_session_id", "chatSessionId"):
        val = args.get(field)
        if isinstance(val, str) and val.strip():
            return f"auto:{field}:{val.strip()}"
    if root is not None:
        return f"auto:project:{os.path.normcase(os.path.normpath(str(root)))}"
    return "auto:default"


CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000


_DETACHED_LOCK = threading.Lock()
_DETACHED_CHILDREN: dict[str, dict] = {}


def _process_logs_dir():
    d = state_directory() / ".process-logs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _detached_meta_path(proc_id):
    return _process_logs_dir() / f"{proc_id}.json"


def _detached_log_path(proc_id):
    return _process_logs_dir() / f"{proc_id}.log"


def _detached_exitcode_path(proc_id):
    return _process_logs_dir() / f"{proc_id}.exitcode"


def _save_detached_meta(proc_id, meta):
    path = _detached_meta_path(proc_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    try:
        for attempt in range(5):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.02 * (attempt + 1))
    finally:
        tmp.unlink(missing_ok=True)


def _load_detached_meta(proc_id):
    if not isinstance(proc_id, str) or not re.fullmatch(r"[\w-]{1,64}", proc_id):
        return None
    path = _detached_meta_path(proc_id)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _read_detached_exit_code(meta):
    if meta.get("exit_code") is not None:
        return meta.get("exit_code")
    proc_id = meta.get("process_id") or meta.get("session_id")
    if isinstance(proc_id, str) and re.fullmatch(r"[\w-]{1,64}", proc_id):
        ec_path = _detached_exitcode_path(proc_id)
        if ec_path.is_file():
            try:
                raw = ec_path.read_text(encoding="utf-8").strip()
                if re.fullmatch(r"-?\d+", raw):
                    ec = int(raw)
                    meta["exit_code"] = ec
                    meta.setdefault("exited_at", time.time())
                    try:
                        _save_detached_meta(proc_id, meta)
                    except OSError:
                        pass
                    return ec
            except (OSError, ValueError):
                pass
    return None


def _reap_detached_child(proc_id, child, meta):
    """Wait in a daemon thread to capture exit code beyond 5s and reap Popen handles cleanly."""
    try:
        ec = child.wait()
    except Exception:
        ec = child.poll()
    now = time.time()
    with _DETACHED_LOCK:
        entry = _DETACHED_CHILDREN.get(proc_id)
        if entry is not None and entry.get("proc") is child:
            _DETACHED_CHILDREN.pop(proc_id, None)
        if ec is not None:
            meta["exit_code"] = int(ec)
            meta["exited_at"] = now
            try:
                current = _load_detached_meta(proc_id)
                if isinstance(current, dict) and current.get("pid") == meta.get("pid") and current.get("started_at") == meta.get("started_at"):
                    current["exit_code"] = int(ec)
                    current.setdefault("exited_at", now)
                    _save_detached_meta(proc_id, current)
            except OSError:
                pass


def _detached_pid_status(meta):
    """Verify PID liveness AND creation-time match so recycled/elevated PIDs are never misidentified."""
    proc_id = meta.get("process_id") or meta.get("session_id")
    pid = meta.get("pid")
    if not isinstance(pid, int) or pid <= 0:
        return False, _read_detached_exit_code(meta)
    # Check live in-process Popen handle first for immediate reaping and exact exit code.
    if isinstance(proc_id, str):
        with _DETACHED_LOCK:
            entry = _DETACHED_CHILDREN.get(proc_id)
            child = entry.get("proc") if (entry and entry.get("pid") == pid) else None
        if child is not None:
            rc = child.poll()
            if rc is None:
                return True, None
            with _DETACHED_LOCK:
                if _DETACHED_CHILDREN.get(proc_id, {}).get("proc") is child:
                    _DETACHED_CHILDREN.pop(proc_id, None)
            meta["exit_code"] = int(rc)
            meta.setdefault("exited_at", time.time())
            try:
                _save_detached_meta(proc_id, meta)
            except OSError:
                pass
            return False, int(rc)

    born = meta.get("created_time")
    try:
        import psutil
        proc = psutil.Process(pid)
        actual_ct = proc.create_time()
        if born is not None and abs(actual_ct - float(born)) > 2.0:
            return False, _read_detached_exit_code(meta)
        if proc.is_running() and proc.status() != psutil.STATUS_ZOMBIE:
            return True, None
        return False, _read_detached_exit_code(meta)
    except Exception as exc:
        exc_name = type(exc).__name__
        if exc_name == "NoSuchProcess":
            return False, _read_detached_exit_code(meta)
        if exc_name == "AccessDenied":
            # Detached processes are spawned at our own integrity level; if psutil gets AccessDenied
            # and Win32 GetProcessTimes cannot confirm a matching creation time, never misreport alive.
            alive = _pid_is_alive(pid, created_time=born, allow_access_denied=False)
            return (True, None) if alive else (False, _read_detached_exit_code(meta))
    alive = _pid_is_alive(pid, created_time=born, allow_access_denied=False)
    return (True, None) if alive else (False, _read_detached_exit_code(meta))


def _decode_log_page(raw, start, limit):
    # A byte offset or page boundary can fall inside a UTF-8 character.
    left = 0
    while left < len(raw) and (raw[left] & 0xC0) == 0x80:
        left += 1
    end = min(len(raw), limit)
    while end < len(raw) and (raw[end] & 0xC0) == 0x80:
        end += 1
    try:
        return raw[left:end].decode("utf-8"), start + end
    except UnicodeDecodeError:
        return raw[:limit].decode(_fallback_console_encoding(), errors="replace"), start + min(len(raw), limit)


def _read_detached_log(log_path, *, offset=None, limit=16384):
    p = Path(log_path)
    if not p.is_file():
        return "", 0, 0, None
    try:
        size = p.stat().st_size
        start = max(0, size - limit) if offset is None else min(max(0, offset), size)
        with p.open("rb") as fh:
            fh.seek(start)
            raw = fh.read(min(size - start, limit + 3))
        text, end = _decode_log_page(raw, start, limit)
        next_off = end if end < size else None
        return _cap_output(strip_ansi(text)), size, start, next_off
    except OSError:
        return "", 0, 0, None


def _detached_command_argv(shell, exe, command, proc_id, cwd):
    log_dir = _process_logs_dir()
    ec_path = _detached_exitcode_path(proc_id)
    if shell in ("powershell", "pwsh"):
        body_path = log_dir / f"{proc_id}.body.ps1"
        script_path = log_dir / f"{proc_id}.ps1"
        body_path.write_text(command.replace("\r\n", "\n") + "\n", encoding="utf-8-sig")
        wrapper = (
            "$utf8 = New-Object System.Text.UTF8Encoding($false)\n"
            "[Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8\n"
            "$global:LASTEXITCODE = 0; $LASTEXITCODE = 0; $__go_ok = $true\n"
            f"try {{ & {_ps_single_quote(str(body_path))}; $__go_ok = $? }} catch {{ "
            "$__go_em = ($_ | Out-String).TrimEnd(); "
            "if ($__go_em.Length -gt 2048) { $__go_em = $__go_em.Substring(0, 2048) + '... [error truncated, total=' + $__go_em.Length + ' chars]' }; "
            "[Console]::Error.WriteLine($__go_em); $__go_ok = $false }\n"
            "finally {\n"
            "  $__go_ec = if ($global:LASTEXITCODE) { [int]$global:LASTEXITCODE } elseif ($LASTEXITCODE) { [int]$LASTEXITCODE } elseif (-not $__go_ok) { 1 } else { 0 }\n"
            f"  try {{ [System.IO.File]::WriteAllText({_ps_single_quote(str(ec_path))}, [string]$__go_ec) }} catch {{}}\n"
            "}\n"
            "exit $__go_ec\n"
        )
        script_path.write_text(wrapper, encoding="utf-8-sig")
        return [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(script_path)]
    if shell == "cmd":
        body_path = log_dir / f"{proc_id}.body.cmd"
        script_path = log_dir / f"{proc_id}.cmd"
        body_path.write_text(
            "@echo off\r\n" + command.replace("\r\n", "\n").replace("\n", "\r\n") + "\r\n",
            encoding="utf-8",
        )
        wrapper = (
            "@echo off\r\nchcp 65001>nul\r\n"
            f'call "{body_path}"\r\n'
            "set __GO_EC=%ERRORLEVEL%\r\n"
            f'>"{ec_path}" echo %__GO_EC%\r\n'
            "exit /b %__GO_EC%\r\n"
        )
        script_path.write_text(wrapper, encoding="utf-8")
        return [exe, "/d", "/c", str(script_path)]
    body_path = log_dir / f"{proc_id}.body.sh"
    script_path = log_dir / f"{proc_id}.sh"
    body_path.write_text(command.replace("\r\n", "\n") + "\n", encoding="utf-8")
    posix_body = _windows_to_wsl_path(body_path) if shell == "wsl" else str(body_path).replace("\\", "/")
    posix_ec = _windows_to_wsl_path(ec_path) if shell == "wsl" else str(ec_path).replace("\\", "/")
    wrapper = (
        f"bash --norc --noprofile {_ps_single_quote(posix_body)}\n"
        "__go_ec=$?\n"
        f"printf '%s' \"$__go_ec\" > {_ps_single_quote(posix_ec)}\n"
        "exit \"$__go_ec\"\n"
    )
    script_path.write_text(wrapper, encoding="utf-8")
    if shell == "wsl":
        return [exe, "--", "bash", "--norc", "--noprofile", _windows_to_wsl_path(script_path)]
    return [exe, "--norc", "--noprofile", str(script_path).replace("\\", "/")]


def _create_detached_job(proc_id):
    """Create a dedicated named Windows Job Object for a detached dev server WITHOUT KILL_ON_JOB_CLOSE,
    so worker recycle never kills the server while stop_detached_process can TerminateJobObject the entire tree."""
    try:
        import win32job
        job_name = f"GeminiOfficeDetached-{proc_id}-{uuid.uuid4().hex[:8]}"
        job = win32job.CreateJobObject(None, job_name)
        limits = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
        # Explicitly keep KILL_ON_JOB_CLOSE off so detached servers survive worker restarts,
        # and enable BREAKAWAY_OK off so child processes stay bound to this job for clean teardown.
        limits["BasicLimitInformation"]["LimitFlags"] &= ~win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, limits)
        return job, job_name
    except Exception:
        return None, None


def _assign_pid_to_detached_job(job, pid):
    if job is None or not isinstance(pid, int) or pid <= 0:
        return False
    try:
        import win32api
        import win32con
        import win32job
        proc_handle = win32api.OpenProcess(
            win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE, False, pid
        )
        try:
            win32job.AssignProcessToJobObject(job, proc_handle)
            return True
        finally:
            proc_handle.Close()
    except Exception:
        return False


def _terminate_detached_job(proc_id, job_name=None):
    """Terminate the dedicated Job Object for proc_id (kills entire npm -> node -> vite grandchild tree)."""
    terminated = False
    job_handle = None
    with _DETACHED_LOCK:
        saved = _DETACHED_JOBS.pop(proc_id, None)
        if saved is not None:
            job_handle, saved_name = saved
            job_name = job_name or saved_name
    try:
        import win32job
    except Exception:
        win32job = None
    if job_handle is not None:
        try:
            if win32job is not None:
                win32job.TerminateJobObject(job_handle, 1)
                terminated = True
        except Exception:
            pass
        finally:
            try:
                job_handle.Close()
            except Exception:
                pass
    if not terminated and job_name and win32job is not None:
        try:
            opened = win32job.OpenJobObject(win32job.JOB_OBJECT_TERMINATE, False, job_name)
            try:
                win32job.TerminateJobObject(opened, 1)
                terminated = True
            finally:
                opened.Close()
        except Exception:
            pass
    return terminated


def _start_detached_process(root, args, desktop, *, approved_review_id=None, approved_key=None):
    initial_revision = access_revision()
    access = _check_desktop_policy()
    runtime_pol = effective_runtime_policy(mode=access)
    bypassed_gates = []
    owner_scope = _resolve_owner_scope(args)
    owner_sid, owner_run, owner_chat = owner_scope
    command = args.get("command")
    checked(isinstance(command, str) and 1 <= len(command.strip()) <= 65000, "command 需要 1–65000 字符的命令")
    yield_ms = args.get("yield_ms", 1200)
    checked(type(yield_ms) is int and 0 <= yield_ms <= MAX_YIELD_MS, f"yield_ms 需在 0–{MAX_YIELD_MS} 毫秒之间")

    proc_id = args.get("process_id") or args.get("session_id") or args.get("run_id")
    if proc_id is not None:
        checked(isinstance(proc_id, str) and re.fullmatch(r"[\w-]{1,64}", proc_id), "process_id / session_id 格式无效")
        live_pty = MANAGER.get(proc_id)
        if live_pty is not None:
            _check_session_owner(live_pty, owner_scope, proc_id)
            checked(not live_pty.is_shell_alive(), f"终端会话仍在运行，禁止复用编号：{proc_id}")
        prev_meta = _load_detached_meta(proc_id)
        if prev_meta is not None:
            prev_alive, _ = _detached_pid_status(prev_meta)
            if prev_alive:
                _check_record_owner(prev_meta, owner_scope, proc_id)
            checked(not prev_alive, f"后台进程仍在运行，禁止复用编号：{proc_id}")
    else:
        proc_id = "proc_" + uuid.uuid4().hex[:10]

    shell, exe = _resolve_shell(args.get("shell") or "powershell")
    target_cwd = _resolve_cwd(args.get("cwd"), root, desktop, runtime_pol=runtime_pol)
    blocked = _enforce_command_policy(
        command, shell, target_cwd, proc_id, root, args, access,
        existing=None, approved_review_id=approved_review_id, approved_key=approved_key,
        bypassed_out=bypassed_gates, runtime_pol=runtime_pol, executable=exe,
    )
    if blocked is not None:
        return blocked
    checked(not is_revision_downgraded(initial_revision, access_revision()), "终端权限已降级，请重新核对")

    log_path = _detached_log_path(proc_id)
    _detached_exitcode_path(proc_id).unlink(missing_ok=True)
    argv = _detached_command_argv(shell, exe, command, proc_id, target_cwd)
    env = _build_env(target_cwd, root=root)
    t0 = time.monotonic()
    # Spawn outside worker KILL_ON_JOB_CLOSE and assign to a dedicated per-server Job Object
    # (without KILL_ON_JOB_CLOSE) so entire npm -> node -> vite trees terminate cleanly on stop!
    base_flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    with log_path.open("wb") as log_fh:
        try:
            child = subprocess.Popen(
                argv, cwd=str(target_cwd), env=env,
                stdin=subprocess.DEVNULL, stdout=log_fh, stderr=subprocess.STDOUT,
                creationflags=base_flags | CREATE_BREAKAWAY_FROM_JOB, close_fds=True,
            )
        except OSError:
            child = subprocess.Popen(
                argv, cwd=str(target_cwd), env=env,
                stdin=subprocess.DEVNULL, stdout=log_fh, stderr=subprocess.STDOUT,
                creationflags=base_flags, close_fds=True,
            )

    detached_job, detached_job_name = _create_detached_job(proc_id)
    if detached_job is not None:
        if _assign_pid_to_detached_job(detached_job, int(child.pid)):
            with _DETACHED_LOCK:
                if len(_DETACHED_JOBS) >= 64:
                    oldest_key = next(iter(_DETACHED_JOBS))
                    old_j, _ = _DETACHED_JOBS.pop(oldest_key)
                    try:
                        old_j.Close()
                    except Exception:
                        pass
                _DETACHED_JOBS[proc_id] = (detached_job, detached_job_name)
        else:
            try:
                detached_job.Close()
            except Exception:
                pass
            detached_job = None
            detached_job_name = None

    born = _process_create_time(child.pid)
    meta = {
        "process_id": proc_id,
        "session_id": proc_id,
        "pid": int(child.pid),
        "created_time": born,
        "shell": shell,
        "cwd": str(target_cwd),
        "command": command[:2000],
        "log_path": str(log_path),
        "started_at": time.time(),
        "detached": True,
        "exit_code": None,
        "owner_session_id": owner_sid,
        **({"owner_run_id": owner_run} if owner_run else {}),
        **({"owner_chat_session_id": owner_chat} if owner_chat else {}),
        **({"job_name": detached_job_name} if detached_job_name else {}),
    }
    _save_detached_meta(proc_id, meta)

    exit_code = None
    wait_sec = max(0, yield_ms) / 1000.0
    if wait_sec > 0:
        try:
            exit_code = child.wait(timeout=wait_sec)
        except subprocess.TimeoutExpired:
            exit_code = child.poll()
    else:
        exit_code = child.poll()

    if exit_code is not None:
        meta["exit_code"] = int(exit_code)
        meta["exited_at"] = time.time()
        _save_detached_meta(proc_id, meta)
        alive = False
    else:
        with _DETACHED_LOCK:
            _DETACHED_CHILDREN[proc_id] = {"proc": child, "meta": meta, "pid": int(child.pid)}
        reaper = threading.Thread(target=_reap_detached_child, args=(proc_id, child, meta), daemon=True)
        reaper.start()
        alive, exit_code = _detached_pid_status(meta)

    text, log_bytes, _, next_off = _read_detached_log(log_path, offset=0, limit=16384)
    return _attach_policy_meta({
        "ok": True,
        "detached": True,
        "session_id": proc_id,
        "process_id": proc_id,
        "pid": int(child.pid),
        "running": alive,
        "session_alive": alive,
        "exit_code": exit_code,
        "cwd": str(target_cwd),
        "log_path": str(log_path),
        "log_bytes": log_bytes,
        "output": text,
        **({"next_offset": next_off} if next_off is not None else {}),
        "elapsed_ms": round((time.monotonic() - t0) * 1000),
    }, runtime_pol, bypassed_gates)


def list_detached_processes(*, include_pty=True, owner_scope=None):
    rows = []
    seen = set()
    if include_pty:
        for row in MANAGER.list_sessions(owner_scope=owner_scope):
            rows.append(row)
            seen.add(row["process_id"])
    log_dir = _process_logs_dir()
    for meta_file in sorted(log_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:64]:
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(meta, dict) or not meta.get("detached"):
            continue
        if not _owner_matches(
            meta.get("owner_session_id"),
            meta.get("owner_run_id"),
            meta.get("owner_chat_session_id"),
            owner_scope,
        ):
            continue
        pid_key = meta.get("process_id") or meta_file.stem
        if pid_key in seen:
            continue
        alive, exit_code = _detached_pid_status(meta)
        lp = Path(meta.get("log_path", ""))
        rows.append({
            "process_id": pid_key,
            "session_id": meta.get("session_id") or meta_file.stem,
            "pid": meta.get("pid"),
            "running": alive,
            "session_alive": alive,
            "detached": True,
            "exit_code": exit_code,
            "shell": meta.get("shell"),
            "cwd": meta.get("cwd"),
            "command": (meta.get("command") or "")[:200],
            "log_path": meta.get("log_path"),
            "log_bytes": lp.stat().st_size if lp.is_file() else 0,
            "started_at": meta.get("started_at"),
        })
    return {"ok": True, "detached": not any(not r.get("detached", True) for r in rows), "processes": rows, "total": len(rows)}


def _status_live_pty_session(sess, *, offset=None, limit=16384, raw_logs=False):
    if offset is not None:
        checked(type(offset) is int and offset >= 0, "offset 需要是非负整数")
    checked(type(limit) is int and 1 <= limit <= 131072, "limit 需在 1–131072 之间")
    op_lock = getattr(sess, "_op_lock", None)
    if isinstance(op_lock, type(threading.Lock())) and op_lock.acquire(False):
        try:
            if hasattr(sess, "_refresh_command_state"):
                sess._refresh_command_state(settle_ms=0)
        finally:
            op_lock.release()
    alive = sess.is_shell_alive()
    cmd_running = bool(getattr(sess, "_cmd_running", False)) and alive
    lp = getattr(sess, "_log_path", None)
    is_pipe = isinstance(sess, PipeExecSession)
    stdout_snap, stderr_snap = sess.snapshot_streams() if is_pipe else ("", "")
    exit_code_val = sess._shell_exit_code if not alive else getattr(sess, "_last_exit_code", None)
    diag_extra = {}

    if not raw_logs and offset is None:
        if not cmd_running and isinstance(sess, (_REAL_PTY_SESSION_CLS, PipeExecSession)):
            with sess._cond:
                cleaned = sess._command_output_locked()
        elif is_pipe:
            cleaned = "\n".join(p for p in (stdout_snap, stderr_snap) if p)
        else:
            with sess._cond:
                cmd_start = getattr(sess, "_cmd_start_cursor", 0)
                raw_slice = sess._buffer[cmd_start:]
            if hasattr(sess, "_clean_chunk"):
                cleaned = _cap_output(sess._clean_chunk(raw_slice).strip("\n"))
            else:
                cleaned = _cap_output(strip_ansi(raw_slice).strip("\n"))
        raw_bytes = cleaned.encode("utf-8", errors="replace")
        slice_total = len(raw_bytes)
        log_bytes = lp.stat().st_size if (isinstance(lp, Path) and lp.is_file()) else slice_total
        start_off = max(0, slice_total - limit)
        slice_bytes = raw_bytes[start_off : start_off + limit]
        end_off = start_off + len(slice_bytes)
        if start_off > 0:
            trim = 0
            while trim < len(slice_bytes) and (slice_bytes[trim] & 0xC0) == 0x80:
                trim += 1
            text = slice_bytes[trim:].decode("utf-8", errors="replace")
        else:
            text = slice_bytes.decode("utf-8", errors="replace")
        next_off = end_off if end_off < slice_total else None
        if not cmd_running and (len(cleaned) > FINISHED_OUTPUT_SPILL_THRESHOLD or exit_code_val not in (None, 0)):
            compact, diag_extra = _finalize_finished_pty_output(
                cleaned,
                exit_code=exit_code_val,
                log_path=str(lp) if lp is not None else None,
                phase="failed" if exit_code_val not in (None, 0) else "completed",
            )
            if diag_extra.get("output_truncated"):
                text = _tail_utf8_bytes(compact, limit)
    elif isinstance(lp, Path) and lp.is_file():
        text, log_bytes, start_off, next_off = _read_detached_log(lp, offset=offset, limit=limit)
    else:
        with sess._cond:
            raw_buf = sess._buffer
        cleaned = _cap_output(strip_ansi(raw_buf))
        raw_bytes = cleaned.encode("utf-8", errors="replace")
        log_bytes = len(raw_bytes)
        start_off = max(0, log_bytes - limit) if offset is None else min(max(0, offset), log_bytes)
        text, end_off = _decode_log_page(raw_bytes[start_off : start_off + limit + 3], start_off, limit)
        next_off = end_off if end_off < log_bytes else None

    base_cls = _PipeOutputDict if is_pipe else dict
    out = base_cls({
        "ok": True,
        "detached": False,
        "session_id": sess.session_id,
        "process_id": sess.session_id,
        "pid": getattr(sess, "pid", None),
        "running": cmd_running,
        "session_alive": alive,
        "mode": getattr(sess, "mode", None),
        "exit_code": exit_code_val,
        "cwd": sess.cwd,
        "log_bytes": log_bytes,
        "offset": start_off,
        "next_offset": next_off,
    })
    if raw_logs or cmd_running or (exit_code_val is not None and exit_code_val != 0):
        out["log_path"] = str(lp) if lp is not None else None
    if getattr(sess, "cols", None) is not None and getattr(sess, "rows", None) is not None:
        out["cols"] = sess.cols
        out["rows"] = sess.rows
    if not raw_logs and offset is None and is_pipe and stderr_snap:
        final_stdout, final_stderr = _compact_pipe_streams(
            stdout_snap,
            stderr_snap,
            diag_extra=diag_extra,
            is_error=(exit_code_val is not None and exit_code_val != 0),
            max_bytes=limit,
        )
        if final_stderr:
            if final_stdout:
                out["stdout"] = final_stdout
            out["stderr"] = final_stderr
        else:
            out["output"] = final_stdout if final_stdout else text
    else:
        out["output"] = text
    if diag_extra:
        out.update(diag_extra)
    return out


def status_detached_process(proc_id, *, offset=None, limit=16384, owner_scope=None, raw_logs=False):
    if offset is not None:
        checked(type(offset) is int and offset >= 0, "offset 需要是非负整数")
    checked(type(limit) is int and 1 <= limit <= 131072, "limit 需在 1–131072 之间")
    live_sess = MANAGER.get(proc_id)
    if live_sess is not None:
        _check_session_owner(live_sess, owner_scope, proc_id)
        return _status_live_pty_session(live_sess, offset=offset, limit=limit, raw_logs=raw_logs)
    meta = _load_detached_meta(proc_id)
    if meta is None:
        tombstone = MANAGER.get_tombstone(proc_id)
        if tombstone is not None:
            _check_record_owner(tombstone, owner_scope, proc_id)
            lp = tombstone.get("log_path")
            text, log_bytes, start_off, next_off = _read_detached_log(lp, offset=offset, limit=limit) if lp else ("", 0, 0, None)
            return {
                "ok": True,
                "detached": False,
                "session_id": proc_id,
                "process_id": proc_id,
                "pid": None,
                "running": False,
                "session_alive": False,
                "closed": True,
                "exit_code": tombstone.get("exit_code"),
                "cwd": tombstone.get("cwd"),
                "log_path": lp,
                "log_bytes": log_bytes,
                "offset": start_off,
                "next_offset": next_off,
                "output": text,
            }
        checked(False, f"找不到终端会话或后台守护进程记录：{proc_id}")
    _check_record_owner(meta, owner_scope, proc_id)
    alive, exit_code = _detached_pid_status(meta)
    text, log_bytes, start_off, next_off = _read_detached_log(meta["log_path"], offset=offset, limit=limit)
    return {
        "ok": True,
        "detached": True,
        "session_id": meta.get("session_id") or proc_id,
        "process_id": meta.get("process_id") or proc_id,
        "pid": meta.get("pid"),
        "running": alive,
        "session_alive": alive,
        "exit_code": exit_code,
        "cwd": meta.get("cwd"),
        "log_path": meta.get("log_path"),
        "log_bytes": log_bytes,
        "offset": start_off,
        "next_offset": next_off,
        "output": text,
    }


def stop_detached_process(proc_id, *, owner_scope=None):
    _check_desktop_policy()
    live_sess = MANAGER.get(proc_id)
    if live_sess is not None:
        _check_session_owner(live_sess, owner_scope, proc_id)
        close_args = {"session_id": proc_id, "close": True}
        if owner_scope is not None:
            _, run_val, chat_val = owner_scope
            if run_val:
                close_args["_run_id"] = run_val
            if chat_val:
                close_args["_chat_session_id"] = chat_val
        res = write_stdin(close_args, _skip_owner_check=(owner_scope is None))
        res["detached"] = False
        res["process_id"] = proc_id
        res["stopped"] = True
        res["pid"] = getattr(live_sess, "pid", None)
        return res
    meta = _load_detached_meta(proc_id)
    if meta is None:
        tombstone = MANAGER.get_tombstone(proc_id)
        if tombstone is not None:
            _check_record_owner(tombstone, owner_scope, proc_id)
            return {
                "ok": True,
                "detached": False,
                "session_id": proc_id,
                "process_id": proc_id,
                "running": False,
                "session_alive": False,
                "closed": True,
                "stopped": False,
                "exit_code": tombstone.get("exit_code"),
                "cwd": tombstone.get("cwd"),
                "output": "",
            }
        return {"ok": True, "detached": True, "session_id": proc_id, "process_id": proc_id,
                "running": False, "session_alive": False, "closed": True, "output": ""}
    _check_record_owner(meta, owner_scope, proc_id)
    alive, exit_code = _detached_pid_status(meta)
    pid = meta.get("pid")
    stopped_now = False
    job_killed = _terminate_detached_job(proc_id, meta.get("job_name"))
    if job_killed:
        stopped_now = True
    if alive and isinstance(pid, int) and pid > 0:
        still_alive, _ = _detached_pid_status(meta) if job_killed else (True, None)
        if still_alive:
            try:
                subprocess.run(
                    ["taskkill.exe", "/PID", str(pid), "/T", "/F"],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=CREATE_NO_WINDOW, timeout=5,
                )
                stopped_now = True
            except Exception:
                try:
                    import psutil
                    p = psutil.Process(pid)
                    for ch in p.children(recursive=True):
                        try:
                            ch.kill()
                        except Exception:
                            pass
                    p.kill()
                    stopped_now = True
                except Exception:
                    pass
        with _DETACHED_LOCK:
            entry = _DETACHED_CHILDREN.get(proc_id)
            child = entry.get("proc") if (entry and entry.get("pid") == pid) else None
        if child is not None:
            try:
                child.wait(timeout=1.5)
            except Exception:
                pass
        meta["stopped_at"] = time.time()
        _save_detached_meta(proc_id, meta)
        alive, exit_code = _detached_pid_status(meta)
    text, log_bytes, _, _ = _read_detached_log(meta["log_path"], offset=None, limit=16384)
    return {
        "ok": True,
        "detached": True,
        "session_id": meta.get("session_id") or proc_id,
        "process_id": meta.get("process_id") or proc_id,
        "pid": pid,
        "running": alive,
        "session_alive": alive,
        "closed": not alive,
        "stopped": stopped_now,
        "exit_code": exit_code,
        "cwd": meta.get("cwd"),
        "log_path": meta.get("log_path"),
        "log_bytes": log_bytes,
        "output": text,
    }


def resize_pty_session(session_id, cols, rows, *, owner_scope=None):
    _check_desktop_policy()
    checked(isinstance(session_id, str) and re.fullmatch(r"[\w-]{1,64}", session_id), "需要有效的 session_id")
    sess = MANAGER.get(session_id)
    checked(sess is not None, f"找不到活跃的终端会话：{session_id}")
    _check_session_owner(sess, owner_scope, session_id)
    checked(hasattr(sess, "resize"), f"该会话不支持 resize（当前模式：{getattr(sess, 'mode', 'unknown')}）")
    op_lock = getattr(sess, "_op_lock", None)
    ctx = op_lock if isinstance(op_lock, type(threading.Lock())) else nullcontext()
    with ctx:
        return sess.resize(cols, rows)


def _run_pipe_mode(root, args, desktop, *, approved_review_id=None, approved_key=None):
    """Non-PTY execution with strictly independent stdout/stderr pipes, Job Object isolation,
    and unified list/status/logs/stop tracking."""
    initial_revision = access_revision()
    access = _check_desktop_policy()
    runtime_pol = effective_runtime_policy(mode=access)
    bypassed_gates = []
    command = args.get("command")
    checked(isinstance(command, str) and 1 <= len(command.strip()) <= 65000, "command 需要 1–65000 字符的命令")
    yield_ms = args.get("yield_ms", _default_exec_yield_ms(command))
    timeout_seconds = args.get("timeout_seconds", 120)
    checked(type(yield_ms) is int and 0 <= yield_ms <= MAX_YIELD_MS, f"yield_ms 需在 0–{MAX_YIELD_MS} 毫秒之间")
    checked(type(timeout_seconds) is int and 1 <= timeout_seconds <= 3600, "timeout_seconds 需在 1–3600 秒之间")
    session_id = args.get("session_id") or args.get("process_id") or args.get("run_id")
    if session_id is not None:
        checked(isinstance(session_id, str) and re.fullmatch(r"[\w-]{1,64}", session_id), "session_id 格式无效")
    else:
        session_id = "pipe_" + uuid.uuid4().hex[:10]
    shell, exe = _resolve_shell(args.get("shell") or "powershell")
    target_cwd = _resolve_cwd(args.get("cwd"), root, desktop, runtime_pol=runtime_pol)
    policy_args = args if args.get("mode") == "pipe" else {**args, "mode": "pipe"}
    blocked = _enforce_command_policy(
        command, shell, target_cwd, session_id, root, policy_args, access,
        existing=None, approved_review_id=approved_review_id, approved_key=approved_key,
        bypassed_out=bypassed_gates, runtime_pol=runtime_pol, executable=exe,
    )
    if blocked is not None:
        return blocked
    cur_access = _check_desktop_policy()
    checked(not is_revision_downgraded(initial_revision, access_revision()), "终端权限已降级，请重新核对")
    owner_scope = _resolve_owner_scope(args)
    session = PipeExecSession(
        session_id, shell, exe, target_cwd, command,
        timeout_seconds=timeout_seconds, full_access=is_full_access(cur_access), root=root,
    )
    _apply_owner_scope(session, owner_scope)
    try:
        MANAGER.register(session)
    except BaseException:
        session.close()
        raise
    result = session.collect(yield_ms=yield_ms)
    if not result.get("running") and not result.get("session_alive"):
        # Release OS process/pipe/Job handles immediately while retaining buffered stdout/stderr
        # in MANAGER under EXIT_TOMBSTONE_SECONDS TTL so post-exit status/list queries still work.
        try:
            session.close()
        except Exception:
            pass
        if getattr(session, "_exited_at", None) is None:
            try:
                session._exited_at = time.monotonic()
            except Exception:
                pass
        result["closed"] = True
    return _attach_policy_meta(result, runtime_pol, bypassed_gates)


def _with_pty_usage(operation):
    @wraps(operation)
    def with_usage(*args, **kwargs):
        result = operation(*args, **kwargs)
        result.update(MANAGER.worker_usage(result))
        return result
    return with_usage


@_with_pty_usage
def exec_pty(root, args, desktop, *, approved_review_id=None, approved_key=None, approved_pool_scope=None):
    """Start or reuse a persistent ConPTY shell session, run in separate stdout/stderr pipe mode,
    resize ConPTY, or manage detached background processes."""
    owner_scope = _resolve_owner_scope(args)
    owner_session_id = owner_scope[0]
    action = args.get("action")
    if action is not None:
        checked(action in ("run", "start", "status", "list", "logs", "stop", "resize"),
                "action 请选择 run、start、status、list、logs、stop 或 resize")
        if action == "list":
            return list_detached_processes(owner_scope=owner_scope)
        target_id = args.get("process_id") or args.get("session_id") or args.get("run_id")
        if action in ("status", "logs"):
            checked(isinstance(target_id, str) and target_id.strip(), "status/logs 需要 process_id 或 session_id")
            return status_detached_process(
                target_id.strip(),
                offset=args.get("offset"),
                limit=args.get("limit", 16384),
                owner_scope=owner_scope,
                raw_logs=(action == "logs"),
            )
        if action == "stop":
            checked(isinstance(target_id, str) and target_id.strip(), "stop 需要 process_id 或 session_id")
            return stop_detached_process(target_id.strip(), owner_scope=owner_scope)
        if action == "resize":
            checked(isinstance(target_id, str) and target_id.strip(), "resize 需要 session_id 或 process_id")
            return resize_pty_session(target_id.strip(), args.get("cols"), args.get("rows"), owner_scope=owner_scope)
    if args.get("detached") is True:
        return _start_detached_process(root, args, desktop, approved_review_id=approved_review_id, approved_key=approved_key)
    mode = args.get("mode")
    if mode is not None:
        checked(mode in ("conpty", "pty", "pipe"), "mode 请选择 conpty、pty 或 pipe")
    # C1-01: Default non-interactive one-shot action:"run" commands to mode:"pipe" (clean UTF-8,
    # zero ConPTY 240-col wrapping, zero sentinel echo) while keeping explicit conpty/pty,
    # named sessions, resize/cols/rows, and interactive start/omitted-action sessions 100% intact.
    use_default_pipe = (
        mode is None
        and action == "run"
        and not args.get("session_id")
        and not args.get("process_id")
        and not args.get("new_session")
        and args.get("pty") is not True
        and args.get("cols") is None
        and args.get("rows") is None
        and approved_review_id is None
        and approved_key is None
    )
    if mode == "pipe" or use_default_pipe:
        return _run_pipe_mode(root, args, desktop, approved_review_id=approved_review_id, approved_key=approved_key)
    key = None
    borrowed = None
    implicit_session = not (args.get("session_id") or args.get("process_id") or args.get("new_session") is True or approved_review_id or approved_key)
    if implicit_session or approved_pool_scope is not None:
        task = _derive_default_task_id(root, args)
        shell = (args.get("shell") or "powershell").strip().lower()
        cwd = _resolve_cwd(args.get("cwd"), root, desktop)
        key = ((owner_session_id, task), str(root or ""), shell, args.get("pty", True), is_full_access(), access_revision())
        if approved_pool_scope is not None:
            from worker import canonical_digest
            checked((approved_review_id or approved_key) and canonical_digest(key) == approved_pool_scope,
                    "原终端池的身份、权限或任务已改变，请重新核对")
        else:
            borrowed = MANAGER.borrow_idle(key, cwd)
    try:
        return _execute_in_session(root, args, desktop, approved_review_id, approved_key, key, borrowed, owner_scope=owner_scope)
    finally:
        if borrowed is not None:
            borrowed._op_lock.release()


def _execute_in_session(root, args, desktop, approved_review_id, approved_key, pool_key, borrowed, *, owner_scope=None):
    if owner_scope is None:
        owner_scope = _resolve_owner_scope(args)
    initial_revision = access_revision()
    if borrowed is not None:
        checked(not is_revision_downgraded(pool_key[-1], initial_revision), "终端权限已降级，请重新核对")
    access = _check_desktop_policy()
    runtime_pol = effective_runtime_policy(mode=access)
    bypassed_gates = []
    command = args.get("command")
    checked(isinstance(command, str) and 1 <= len(command.strip()) <= 65000, "command 需要 1–65000 字符的命令")

    yield_ms = args.get("yield_ms", _default_exec_yield_ms(command))
    timeout_seconds = args.get("timeout_seconds", 120)
    want_pty = args.get("pty", True)
    checked(type(yield_ms) is int and 0 <= yield_ms <= MAX_YIELD_MS, f"yield_ms 需在 0–{MAX_YIELD_MS} 毫秒之间")
    checked(type(timeout_seconds) is int and 1 <= timeout_seconds <= 3600, "timeout_seconds 需在 1–3600 秒之间")
    checked(type(want_pty) is bool, "pty 需要布尔值")

    session_id = borrowed.session_id if borrowed is not None else args.get("session_id") or args.get("process_id") or args.get("run_id")
    if session_id is not None:
        checked(isinstance(session_id, str) and re.fullmatch(r"[\w-]{1,64}", session_id), "session_id 格式无效")
    else:
        session_id = "pty_" + uuid.uuid4().hex[:10]

    existing = borrowed if borrowed is not None else MANAGER.get(session_id)
    if existing is not None and borrowed is None:
        _check_session_owner(existing, owner_scope, session_id)
    shell, exe = _resolve_shell(args.get("shell") or (existing.shell if existing else "powershell"))
    if existing is not None:
        checked(shell == existing.shell, "已有终端会话使用不同的 shell，请使用原 shell 或新的 session_id")
    target_cwd = _resolve_cwd(args.get("cwd"), root, desktop, existing_session=existing, runtime_pol=runtime_pol)

    def session_position():
        return (existing.ready_token, existing.cwd, getattr(existing, "_command_seq", 0),
                getattr(existing, "_stdin_seq", 0))
    policy_cwd = target_cwd
    initial_position = session_position() if existing and needs_dispatch_review(runtime_pol, approved_key, approved_review_id) else None
    blocked = _enforce_command_policy(
        command, shell, target_cwd, session_id, root, args, access,
        existing=existing, approved_review_id=approved_review_id, approved_key=approved_key,
        bypassed_out=bypassed_gates, runtime_pol=runtime_pol, executable=exe, pool_key=pool_key,
    )
    if blocked is not None:
        return blocked

    cur_access = _check_desktop_policy()
    checked(not is_revision_downgraded(initial_revision, access_revision()), "终端权限已降级，请重新核对")
    explicit_cwd = None
    if existing is not None:
        if args.get("cwd"):
            if os.path.normcase(os.path.normpath(str(existing.cwd))) != os.path.normcase(os.path.normpath(str(target_cwd))):
                explicit_cwd = str(target_cwd)
        elif not Path(existing.cwd).is_dir():
            fallback_cwd = _resolve_cwd(None, root, desktop, existing_session=None)
            target_cwd = fallback_cwd
            explicit_cwd = str(fallback_cwd)
    if existing is None:
        cols_arg = args.get("cols", 240)
        rows_arg = args.get("rows", 30)
        checked(type(cols_arg) is int and 20 <= cols_arg <= 500, "cols 需在 20–500 之间")
        checked(type(rows_arg) is int and 5 <= rows_arg <= 200, "rows 需在 5–200 之间")
        session = PtySession(
            session_id, shell, exe, target_cwd, want_pty=want_pty,
            full_access=is_full_access(cur_access), cols=cols_arg, rows=rows_arg, root=root,
        )
        session._pool_key = pool_key
        _apply_owner_scope(session, owner_scope)
        try:
            MANAGER.register(session)
        except BaseException:
            session.close()
            raise
    else:
        session = existing
        if args.get("cols") is not None and args.get("rows") is not None and hasattr(session, "resize"):
            session.resize(args["cols"], args["rows"])

    if is_revision_downgraded(initial_revision, access_revision()):
        if existing is None:
            MANAGER.pop(session_id)
            session.close()
        raise ValueError("终端权限已降级，请重新核对")
    allow_stdin = bool(
        allows_finance_auto(cur_access)
        or is_full_access(cur_access)
        or approved_review_id is not None
        or approved_key is not None
        or not _is_readonly_pty_command(command, shell, target_cwd)
    )
    op_lock = getattr(session, "_op_lock", None)
    ctx = op_lock if borrowed is None and isinstance(op_lock, type(threading.Lock())) else nullcontext()
    with ctx:
        if initial_position is not None and (session_position() != initial_position or Path(target_cwd) != Path(policy_cwd)):
            raise ValueError("终端状态或工作目录已改变，请重新核对")
        if getattr(session, "_closed", False):
            raise ValueError(f"终端会话已关闭：{session_id}")
        if isinstance(session, _REAL_PTY_SESSION_CLS):
            result = session.run_command(
                command, cwd=explicit_cwd, yield_ms=yield_ms, timeout_seconds=timeout_seconds, allow_stdin=allow_stdin
            )
        else:
            result = session.run_command(command, cwd=explicit_cwd, yield_ms=yield_ms, timeout_seconds=timeout_seconds)
        try:
            session._command_seq = getattr(session, "_command_seq", 0) + 1
        except Exception:
            pass
        return _attach_policy_meta(result, runtime_pol, bypassed_gates)


@_with_pty_usage
def write_stdin(args, *, approved_review_id=None, approved_key=None, _skip_owner_check=False):
    """Write stdin text, send Ctrl+C interrupt, poll incremental output, or close a live PTY session."""
    owner_scope = None if _skip_owner_check else _resolve_owner_scope(args)
    session_id = args.get("session_id")
    checked(isinstance(session_id, str) and re.fullmatch(r"[\w-]{1,64}", session_id), "需要有效的 session_id")

    chars = args.get("chars", "")
    interrupt = args.get("interrupt", False)
    yield_ms = args.get("yield_ms", DEFAULT_STDIN_YIELD_MS)
    close = args.get("close", False)
    checked(isinstance(chars, str) and len(chars) <= 32000, "chars 需为不超过 32000 字符的文本")
    checked(type(interrupt) is bool and type(close) is bool, "interrupt 和 close 需要布尔值")
    checked(type(yield_ms) is int and 0 <= yield_ms <= MAX_YIELD_MS, f"yield_ms 需在 0–{MAX_YIELD_MS} 毫秒之间")

    session = MANAGER.get(session_id)
    if session is None:
        _check_desktop_policy()
        detached_meta = _load_detached_meta(session_id)
        if detached_meta is not None:
            _check_record_owner(detached_meta, owner_scope, session_id)
            if close or interrupt:
                return stop_detached_process(session_id, owner_scope=owner_scope)
            checked(not chars, "后台守护进程不支持 stdin 交互写入；可传 close:true 停止或省略 chars 查状态与日志")
            return status_detached_process(session_id, offset=args.get("offset"), limit=args.get("limit", 16384), owner_scope=owner_scope)
        tombstone = MANAGER.get_tombstone(session_id)
        if tombstone is not None:
            _check_record_owner(tombstone, owner_scope, session_id)
            return {
                "ok": True,
                "session_id": session_id,
                "running": False,
                "session_alive": False,
                "closed": True,
                "exit_code": tombstone.get("exit_code"),
                "cwd": tombstone.get("cwd"),
                **({"log_path": tombstone["log_path"]} if tombstone.get("log_path") else {}),
                "output": "",
            }
        if close:
            return {"ok": True, "session_id": session_id, "running": False, "session_alive": False, "closed": True, "output": ""}
        raise ValueError(f"找不到活跃的终端会话：{session_id}")
    _check_session_owner(session, owner_scope, session_id)

    op_lock = getattr(session, "_op_lock", None)
    ctx = op_lock if isinstance(op_lock, type(threading.Lock())) else nullcontext()
    with ctx:
        access = _check_desktop_policy()
        if getattr(session, "_closed", False):
            return {
                "ok": True,
                "session_id": session_id,
                "running": False,
                "session_alive": False,
                "closed": True,
                "exit_code": getattr(session, "_shell_exit_code", None),
                "cwd": getattr(session, "cwd", None),
                "output": "",
            }
        if args.get("cols") is not None and args.get("rows") is not None and hasattr(session, "resize") and not close:
            resize_res = session.resize(args["cols"], args["rows"])
            if not chars and not interrupt and yield_ms == 0:
                return resize_res
        runtime_pol = effective_runtime_policy(mode=access)
        pol_mode = runtime_pol.get("mode", "supervised")
        pol_overrides = runtime_pol.get("overrides") or {}
        bypassed_gates = []
        if chars and needs_dispatch_review(runtime_pol, approved_key, approved_review_id):
            risk = command_risk(chars, language=session.shell)
            if _hits_sensitive_runtime_or_browser_dir(chars, language=session.shell):
                risk = ("destructive", _SC2_16_SUMMARY)
            if args.get("_tainted_external") or args.get("tainted_external"):
                kind, summary = risk or ("program", "外部来源的终端输入需要确认")
                risk = (kind, "[外部输入污点拦截] " + summary)
            spec = {"tool": "write_stdin", "run_id": session_id, "language": session.shell, "project": str(session.cwd),
                    "directory": str(session.cwd), "pty_owner": owner_id(), "session_instance": session.ready_token,
                    "command_seq": getattr(session, "_command_seq", 0), "stdin_seq": getattr(session, "_stdin_seq", 0)}
            blocked = exact_command_review("office.write_stdin", spec, dict(args), risk, None, True, False,
                                           runtime_pol, approved_review_id, approved_key)
            if blocked is not None:
                return blocked
        elif chars and not close:
            autonomous = (pol_mode == "autonomous")
            allow_prot_read = bool(autonomous and pol_overrides.get("allow_protected_read") is True)
            confirm_destructive = bool(pol_overrides.get("confirm_destructive", True))
            confirm_finance = bool(pol_overrides.get("confirm_finance", True))
            confirm_program_exec = bool(pol_overrides.get("confirm_program_exec", True))
            taint_downgrade = bool(pol_overrides.get("taint_downgrade", True))
            if pol_mode == "supervised" and not runtime_pol.get("explicit_v2") and is_full_access(access):
                confirm_program_exec = False
            use_full_gate = autonomous or (not confirm_program_exec)
            tainted_external = bool(
                isinstance(args, dict)
                and (args.get("_tainted_external") is True or args.get("tainted_external") is True)
            )
            effective_tainted = bool(tainted_external and taint_downgrade)
            if tainted_external and not effective_tainted:
                bypassed_gates.append("taint_downgrade")
            if hasattr(session, "_refresh_command_state"):
                started_at = getattr(session, "_cmd_started", None)
                recent = started_at is not None and (time.monotonic() - started_at) < 0.25
                settle_ms = 150 if (not use_full_gate and recent) else 0
                session._refresh_command_state(settle_ms=settle_ms)
            cmd_running = bool(getattr(session, "_cmd_running", False))
            interactive_running = cmd_running and bool(getattr(session, "_cmd_interactive", True))
            risk = command_risk(chars, language=session.shell)
            policy = evaluate_command_policy(chars, language=session.shell, cwd=session.cwd, root=None)
            sensitive_dir_hit = _hits_sensitive_runtime_or_browser_dir(chars, language=session.shell)
            if sensitive_dir_hit and (risk is None or risk[0] != "destructive"):
                risk = ("destructive", _SC2_16_SUMMARY)
            elif sensitive_dir_hit and risk is not None and not any(
                tok in str(risk[1] or "") for tok in ("SC2-16", "受保护", "凭据", "GeminiOffice")
            ):
                risk = ("destructive", _SC2_16_SUMMARY)
            if risk is None and (policy["credential_access"] or policy["catastrophic_destructive"]):
                risk = ("destructive", policy["summary"] or "检测到受保护凭据读取或不可逆高危破坏操作")
            if risk:
                kind, summary = risk
                needs_review = False
                if sensitive_dir_hit:
                    if allow_prot_read and not effective_tainted:
                        bypassed_gates.append("sc2_16_sensitive_dir")
                    else:
                        needs_review = True
                        kind = "destructive"
                        summary = _SC2_16_SUMMARY
                if not needs_review and policy["credential_access"]:
                    if allow_prot_read and not effective_tainted:
                        bypassed_gates.append("credential_access")
                    else:
                        needs_review = True
                        kind = "destructive"
                if not needs_review and policy["catastrophic_destructive"] and not interactive_running:
                    if autonomous and not confirm_destructive and not effective_tainted:
                        bypassed_gates.append("catastrophic_destructive")
                        bypassed_gates.append("confirm_destructive")
                    else:
                        needs_review = True
                        kind = "destructive"
                if not needs_review:
                    if kind == "finance":
                        if not confirm_finance and not effective_tainted:
                            bypassed_gates.append("confirm_finance")
                        else:
                            needs_review = True
                    elif kind == "destructive":
                        pure_bypassed_read = (
                            (sensitive_dir_hit or policy["credential_access"])
                            and allow_prot_read
                            and not effective_tainted
                            and policy["risk_kind"] != "destructive"
                        )
                        if pure_bypassed_read:
                            pass
                        elif not confirm_destructive and not effective_tainted:
                            if autonomous:
                                bypassed_gates.append("confirm_destructive")
                        elif interactive_running and not use_full_gate:
                            needs_review = True
                        elif not interactive_running:
                            needs_review = True
                    elif kind == "program":
                        if interactive_running:
                            # Interactive stdin (e.g. JSON payloads or URLs fed to a running process)
                            # must never be rejected as shell 'program' syntax.
                            needs_review = False
                        elif use_full_gate:
                            if autonomous and not confirm_program_exec:
                                bypassed_gates.append("confirm_program_exec")
                        else:
                            return {"ok": False, "phase": "needs_confirmation", "session_id": session_id,
                                    "error": "请通过同一会话的 exec_pty 核对完整命令"}
                if needs_review:
                    from worker import canonical_digest
                    saved_args = {"session_id": session_id, "chars": chars, "yield_ms": yield_ms}
                    for _sf in ("_run_id", "run_id", "runId", "_chat_session_id", "chat_session_id", "chatSessionId"):
                        if isinstance(args.get(_sf), str) and args[_sf].strip():
                            saved_args[_sf] = args[_sf]
                    policy_spec = {
                        "tool": "write_stdin",
                        "run_id": session_id,
                        "language": session.shell,
                        "chars": chars,
                        "pty_owner": owner_id(),
                        "session_instance": session.ready_token,
                        "stdin_seq": getattr(session, "_stdin_seq", 0),
                    }
                    sig = canonical_digest(policy_spec)
                    if approved_review_id is not None:
                        checked(command_review_approved(approved_review_id, sig), "原终端输入审批内容已改变，请重新核对")
                    else:
                        if effective_tainted and "[外部输入污点拦截]" not in str(summary or ""):
                            summary = f"[外部输入污点拦截] {summary}"
                        res = create_command_review(kind, "office.write_stdin", summary, session_id, None, True, saved_args, False, sig,
                                                    pty_owner=policy_spec["pty_owner"])
                        if effective_tainted and isinstance(res, dict):
                            res["tainted_external"] = True
                        return res
            if not use_full_gate and not interactive_running and not _is_readonly_pty_command(chars, session.shell, session.cwd):
                raise ValueError("后台模式下请通过 exec_pty 核对后再向空闲终端提交写操作命令")
        result = session.write_stdin(chars=chars, interrupt=interrupt, yield_ms=yield_ms, close=close)
        if chars and not close:
            try:
                session._stdin_seq = getattr(session, "_stdin_seq", 0) + 1
            except Exception:
                pass
    log_path = getattr(session, "_log_path", None)
    if isinstance(log_path, Path):
        result.setdefault("log_path", str(log_path))
    if close or not result.get("session_alive"):
        if hasattr(MANAGER, "record_tombstone"):
            MANAGER.record_tombstone(session)
        MANAGER.pop(session_id)
        if not close:
            session.close()
    return _attach_policy_meta(result, runtime_pol, bypassed_gates)
