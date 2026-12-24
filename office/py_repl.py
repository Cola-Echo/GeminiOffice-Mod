"""Warm, crash-isolated, stateful Python REPL kernel manager for office scripts.

Manages per-workspace (canonical project_root, session_key) persistent Python child
processes running under office-python with pre-imported office/analytics libraries.
Provides hard external timeouts, Job-Object process-tree cleanup, RSS watchdogs,
idle TTL reaping, LRU eviction, output spilling (>16 KiB), variable inspection,
and clean atexit teardown so zero orphan python.exe processes leak.
"""
from __future__ import annotations

import ast
import atexit
import builtins
from collections import OrderedDict
import ctypes
from ctypes import wintypes
import io
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import uuid

DEFAULT_TIMEOUT_SECONDS = 120.0
MAX_TIMEOUT_SECONDS = 300.0
MIN_TIMEOUT_SECONDS = 0.05
BOOT_TIMEOUT_SECONDS = 45.0
MAX_KERNEL_RSS_MB = 1500.0
IDLE_TTL_SECONDS = 600.0
MAX_KERNELS = 8
MAX_INLINE_OUTPUT_BYTES = 24 * 1024
MAX_CAPTURE_BYTES = 4 * 1024 * 1024
MAX_RESULT_REPR_CHARS = 8000
MAX_INSPECT_VARS = 100
MAX_COMPACT_REPL_VARS_BYTES = 300
_SPILL_TTL_SECONDS = 24 * 3600
_MAX_TRACK_FILES = 5000

_DEFAULT_OMIT_DIRS = frozenset({
    ".git", "node_modules", "__pycache__", ".venv", "venv",
    ".mypy_cache", ".pytest_cache", ".ruff_cache", ".cache",
    "dist", "build", ".tox", ".next", ".nuxt", ".turbo",
})

# (module_name, primary_binding, extra_bindings)
_PRELOAD_SPECS = (
    ("json", "json", ()),
    ("csv", "csv", ()),
    ("re", "re", ()),
    ("math", "math", ()),
    ("decimal", "decimal", ("Decimal",)),
    ("pathlib", "pathlib", ("Path",)),
    ("datetime", "datetime", ()),
    ("collections", "collections", ()),
    ("pandas", "pandas", ("__alias__:pd",)),
    ("duckdb", "duckdb", ()),
    ("openpyxl", "openpyxl", ()),
    ("docx", "docx", ()),
    ("pymupdf", "pymupdf", ("__alias__:fitz",)),
    ("PIL", "PIL", ("Image",)),
    ("gemini_office", "go", ("__alias__:gemini_office",)),
    ("sdk_bridge", "office_tools", ("__alias__:sdk_bridge",)),
    ("template_package", "template_package", ()),
    ("reports", "reports", ()),
)


# ---------------------------------------------------------------------------
# Win32 Process RSS & Job Object Helpers
# ---------------------------------------------------------------------------

class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("PageFaultCount", wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

if os.name == "nt":
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _psapi = ctypes.WinDLL("psapi", use_last_error=True)

    _OpenProcess = _kernel32.OpenProcess
    _OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _OpenProcess.restype = wintypes.HANDLE

    _CloseHandle = _kernel32.CloseHandle
    _CloseHandle.argtypes = [wintypes.HANDLE]
    _CloseHandle.restype = wintypes.BOOL

    _GetProcessMemoryInfo = _psapi.GetProcessMemoryInfo
    _GetProcessMemoryInfo.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(_PROCESS_MEMORY_COUNTERS),
        wintypes.DWORD,
    ]
    _GetProcessMemoryInfo.restype = wintypes.BOOL
else:
    _OpenProcess = _CloseHandle = _GetProcessMemoryInfo = None


def get_process_rss_bytes(pid, handle=None):
    """Return process working-set RSS in bytes via Win32 GetProcessMemoryInfo (or psutil fallback)."""
    if os.name == "nt" and _GetProcessMemoryInfo is not None:
        own_handle = None
        target = handle
        try:
            if not target:
                if not isinstance(pid, int) or pid <= 0:
                    return None
                own_handle = _OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
                if not own_handle:
                    target = None
                else:
                    target = own_handle
            if target:
                pmc = _PROCESS_MEMORY_COUNTERS()
                pmc.cb = ctypes.sizeof(_PROCESS_MEMORY_COUNTERS)
                if _GetProcessMemoryInfo(target, ctypes.byref(pmc), pmc.cb):
                    return int(pmc.WorkingSetSize)
        except Exception:
            pass
        finally:
            if own_handle and _CloseHandle is not None:
                try:
                    _CloseHandle(own_handle)
                except Exception:
                    pass
    if isinstance(pid, int) and pid > 0:
        try:
            import psutil
            return int(psutil.Process(pid).memory_info().rss)
        except Exception:
            pass
    return None


class _WinJobObject:
    """Per-kernel Windows Job Object with KILL_ON_JOB_CLOSE so no child trees leak."""

    def __init__(self):
        self._handle = None
        if os.name != "nt":
            return
        try:
            import win32job
            job = win32job.CreateJobObject(None, "")
            info = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
            info["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, info)
            self._handle = job
        except Exception:
            self._handle = None

    def assign(self, proc_handle):
        if not self._handle or not proc_handle:
            return False
        try:
            import win32job
            win32job.AssignProcessToJobObject(self._handle, proc_handle)
            return True
        except Exception:
            return False

    def terminate_and_close(self):
        handle = self._handle
        self._handle = None
        if not handle:
            return
        try:
            import win32job
            win32job.TerminateJobObject(handle, 1)
        except Exception:
            pass
        try:
            import win32api
            win32api.CloseHandle(handle)
        except Exception:
            pass

    def close(self):
        handle = self._handle
        self._handle = None
        if not handle:
            return
        try:
            import win32api
            win32api.CloseHandle(handle)
        except Exception:
            pass


def _kill_process_tree_fallback(pid):
    """Best-effort child process tree kill when Job Object is unavailable."""
    if not isinstance(pid, int) or pid <= 0:
        return
    try:
        import psutil
        parent = psutil.Process(pid)
        children = parent.children(recursive=True)
        for child in children:
            try:
                child.kill()
            except Exception:
                pass
        try:
            parent.kill()
        except Exception:
            pass
        psutil.wait_procs([*children, parent], timeout=1.0)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Environment, Path & Spill Helpers
# ---------------------------------------------------------------------------

_OFFICE_ONLY_MODULES = frozenset({"gemini_office", "sdk_bridge", "template_package", "reports"})
_VALID_PYTHON_ENVS = frozenset({"auto", "project", "office"})
_OFFICE_STACK_HINT_RE = re.compile(
    r"\b(?:gemini_office|template_package|reports)\b|\bgo\.(?:write_excel|read_rows|write_word|read_table|write_csv|read_csv|write_json|read_json)\b"
)


def _office_dir():
    return Path(__file__).resolve().parent


def _managed_python_exe():
    runtime_dir = _office_dir().parent
    for candidate in (
        runtime_dir / "office-python" / "Scripts" / "python.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "GeminiOffice" / "office-python" / "Scripts" / "python.exe",
    ):
        try:
            if candidate.is_file():
                return str(candidate)
        except OSError:
            continue
    return sys.executable


def _is_windows_store_stub(exe_path):
    try:
        p = Path(exe_path)
        low = str(p).replace("/", "\\").casefold()
        if "\\microsoft\\windowsapps\\" in low:
            st = p.lstat()
            if st.st_size == 0 or getattr(st, "st_reparse_tag", 0) == 0x8000001B:
                return True
    except OSError:
        return True
    return False


def _find_project_venv_python(project_root, cwd=None):
    """Locate project .venv/Scripts/python.exe or venv/Scripts/python.exe inside project_root."""
    bases = []
    root_p = None
    if project_root:
        try:
            root_p = Path(project_root).resolve()
        except OSError:
            root_p = None
    if cwd:
        try:
            cur = Path(cwd).resolve()
            for _ in range(5):
                if root_p is not None and not cur.is_relative_to(root_p):
                    break
                bases.append(cur)
                if root_p is not None and cur == root_p:
                    break
                if cur.parent == cur:
                    break
                cur = cur.parent
        except OSError:
            pass
    if root_p is not None and all(os.path.normcase(str(root_p)) != os.path.normcase(str(b)) for b in bases):
        bases.append(root_p)

    for base in bases:
        for vname in (".venv", "venv"):
            py_exe = base / vname / "Scripts" / "python.exe"
            try:
                if py_exe.is_file():
                    return str(py_exe.resolve()), str((base / vname).resolve())
            except OSError:
                continue
    return None, None


def _strip_internal_env_for_project(env):
    """Strip office-python and runtime/office from env so project kernels never leak internal runtime."""
    try:
        from pty_sessions import _strip_internal_runtime_from_env
        _strip_internal_runtime_from_env(env)
        return
    except Exception:
        pass
    office_dir = os.path.normcase(os.path.normpath(str(_office_dir())))
    managed_scripts = ""
    managed_root = ""
    try:
        m_py = Path(_managed_python_exe()).resolve()
        managed_scripts = os.path.normcase(os.path.normpath(str(m_py.parent)))
        if m_py.parent.name.casefold() == "scripts":
            managed_root = os.path.normcase(os.path.normpath(str(m_py.parent.parent)))
    except OSError:
        pass
    path_key = next((k for k in env if k.upper() == "PATH"), "PATH")
    raw_path = env.get(path_key, "")
    if raw_path:
        kept = []
        for entry in raw_path.split(os.pathsep):
            cleaned = entry.strip()
            if not cleaned:
                continue
            norm = os.path.normcase(os.path.normpath(cleaned))
            if (managed_scripts and norm == managed_scripts) or (managed_root and (norm == managed_root or norm.startswith(managed_root + os.sep))) or "\\geminioffice\\office-python" in norm:
                continue
            kept.append(cleaned)
        env[path_key] = os.pathsep.join(kept)
    for k in list(env.keys()):
        ku = k.upper()
        if ku == "PYTHONPATH":
            raw_pp = env.pop(k, "")
            kept_pp = [
                e.strip() for e in raw_pp.split(os.pathsep)
                if e.strip() and not os.path.normcase(os.path.normpath(e.strip())).startswith(office_dir)
                and not e.strip().casefold().endswith("xlrd-2.0.2-py2.py3-none-any.whl")
            ]
            if kept_pp:
                env["PYTHONPATH"] = os.pathsep.join(kept_pp)
        elif ku in ("PYTHONHOME", "VIRTUAL_ENV"):
            val = os.path.normcase(os.path.normpath(str(env.get(k, ""))))
            if (managed_root and val.startswith(managed_root)) or "\\geminioffice\\office-python" in val:
                env.pop(k, None)


def _find_clean_system_python():
    """Locate a user system python.exe outside office-python and WindowsApps Store stubs."""
    clean_env = dict(os.environ)
    _strip_internal_env_for_project(clean_env)
    path_key = next((k for k in clean_env if k.upper() == "PATH"), "PATH")
    clean_path = clean_env.get(path_key, "")
    if not clean_path:
        return None
    for cand_name in ("python.exe", "python3.exe", "python"):
        found = shutil.which(cand_name, path=clean_path)
        if found and not _is_windows_store_stub(found):
            try:
                if Path(found).is_file():
                    return str(Path(found).resolve())
            except OSError:
                continue
    return None


def _resolve_kernel_python(python_env, project_root, cwd=None, code="", has_office_outputs=False):
    """Resolve (env_mode, executable, venv_root) for python_env in ('auto', 'project', 'office')."""
    mode = "auto" if python_env is None else python_env
    if not isinstance(mode, str) or mode not in _VALID_PYTHON_ENVS:
        raise ValueError("python_env 仅支持 auto、project 或 office")
    if mode == "office":
        return "office", _managed_python_exe(), None
    venv_py, venv_root = _find_project_venv_python(project_root, cwd=cwd)
    if mode == "project":
        if venv_py:
            return "project", venv_py, venv_root
        sys_py = _find_clean_system_python()
        if sys_py:
            return "project", sys_py, None
        return "office", _managed_python_exe(), None
    # mode == "auto": prefer project .venv when present and not explicitly invoking office-only stack
    if venv_py and not has_office_outputs and not _OFFICE_STACK_HINT_RE.search(code or ""):
        return "project", venv_py, venv_root
    return "office", _managed_python_exe(), None


def _managed_pythonpath(extra_entries=()):
    office_dir = _office_dir()
    entries = [str(office_dir)]
    xlrd = office_dir / "vendor" / "xlrd-2.0.2-py2.py3-none-any.whl"
    if xlrd.is_file():
        entries.append(str(xlrd))
    seen = {os.path.normcase(p) for p in entries}
    for item in extra_entries:
        if item and os.path.normcase(item) not in seen:
            entries.append(item)
            seen.add(os.path.normcase(item))
    existing = os.environ.get("PYTHONPATH", "")
    if existing:
        for part in existing.split(os.pathsep):
            if part and os.path.normcase(part) not in seen:
                entries.append(part)
                seen.add(os.path.normcase(part))
    return os.pathsep.join(entries)


def _canonical_root(project_root):
    if project_root is None:
        raw = Path.cwd()
    else:
        raw = Path(project_root)
    try:
        resolved = raw.resolve()
    except OSError:
        resolved = raw
    return str(resolved), os.path.normcase(os.path.normpath(str(resolved)))


def _canonical_session_key(session_key):
    if isinstance(session_key, str) and session_key.strip():
        return session_key.strip()[:128]
    return "default"


def _repl_spills_dir():
    """Store REPL overflow spills inside standard <state_dir>/.spills/ so office.read_spill reads them directly."""
    try:
        from project_space import state_directory
        return state_directory() / ".spills"
    except Exception:
        override = os.environ.get("GEMINI_OFFICE_STATE")
        if override:
            return Path(override) / ".spills"
        return Path(tempfile.gettempdir()) / "gemini-office-repl-spills"


def _prune_old_repl_spills(directory):
    try:
        files = sorted(directory.glob("repl_*.txt"), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return
    cutoff = time.time() - _SPILL_TTL_SECONDS
    for idx, entry in enumerate(files):
        try:
            if idx >= 500 or entry.stat().st_mtime < cutoff:
                entry.unlink(missing_ok=True)
        except OSError:
            continue


def _write_output_spill(text):
    directory = _repl_spills_dir()
    directory.mkdir(parents=True, exist_ok=True)
    spill_id = f"repl_{uuid.uuid4().hex[:16]}"
    target = directory / f"{spill_id}.txt"
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", errors="replace", newline="", dir=directory, delete=False, suffix=".tmp"
    ) as out:
        tmp = Path(out.name)
        try:
            out.write(text)
            out.flush()
        except BaseException:
            out.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)
    try:
        _prune_old_repl_spills(directory)
    except Exception:
        pass
    return str(target), spill_id


def _truncate_utf8(text, max_bytes):
    if max_bytes <= 0 or not text:
        return ""
    raw = text.encode("utf-8", errors="replace")
    if len(raw) <= max_bytes:
        return text
    return raw[:max_bytes].decode("utf-8", errors="ignore")


def _apply_output_cap(stdout_text, stderr_text, *, child_stdout_truncated=False, child_stderr_truncated=False,
                      child_stdout_total=None, child_stderr_total=None):
    cap = max(1024, int(MAX_INLINE_OUTPUT_BYTES))
    out_bytes = len(stdout_text.encode("utf-8", errors="replace"))
    err_bytes = len(stderr_text.encode("utf-8", errors="replace"))
    total_bytes = (
        (child_stdout_total if isinstance(child_stdout_total, int) else out_bytes)
        + (child_stderr_total if isinstance(child_stderr_total, int) else err_bytes)
    )
    needs_spill = (out_bytes + err_bytes > cap) or child_stdout_truncated or child_stderr_truncated
    if not needs_spill:
        return stdout_text, stderr_text, False, None, None, total_bytes

    combined_full = stdout_text if not stderr_text else (
        f"{stdout_text}\n--- STDERR ---\n{stderr_text}" if stdout_text else stderr_text
    )
    spill_path, spill_id = _write_output_spill(combined_full)
    notice = (
        f'\n... [output truncated at {cap} bytes; full output saved to spill_id={spill_id} '
        f'({spill_path}); read via office.read_spill(spill_id="{spill_id}")] ...\n'
    )
    notice_bytes = len(notice.encode("utf-8"))
    budget = max(512, cap - notice_bytes)

    if stdout_text and stderr_text:
        err_budget = min(err_bytes, max(512, budget // 4))
        out_budget = max(256, budget - err_budget)
    elif stdout_text:
        out_budget, err_budget = budget, 0
    else:
        out_budget, err_budget = 0, budget

    if out_bytes > out_budget:
        head_b = max(128, (out_budget * 2) // 3)
        tail_b = max(0, out_budget - head_b)
        raw_out = stdout_text.encode("utf-8", errors="replace")
        head = raw_out[:head_b].decode("utf-8", errors="ignore")
        tail = raw_out[-tail_b:].decode("utf-8", errors="ignore") if tail_b > 0 else ""
        stdout_capped = head + notice + tail
    else:
        stdout_capped = stdout_text

    if err_bytes > err_budget:
        stderr_capped = _truncate_utf8(stderr_text, err_budget) + ("" if out_bytes > out_budget else notice)
    else:
        stderr_capped = stderr_text

    return stdout_capped, stderr_capped, True, spill_path, spill_id, total_bytes


def _omit_dirs():
    try:
        from ignore_rules import DEFAULT_OMIT_DIRS
        return DEFAULT_OMIT_DIRS
    except Exception:
        return _DEFAULT_OMIT_DIRS


def _snapshot_cwd_files(root_dir):
    """Fast bounded snapshot of files under root_dir: {rel_posix: (size, mtime_ns)}."""
    omit = _omit_dirs()
    snap = {}
    root_path = Path(root_dir)
    if not root_path.is_dir():
        return snap, True
    stack = [root_path]
    complete = True
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    name = entry.name
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if name in omit or name.endswith(".egg-info"):
                                continue
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            if len(snap) >= _MAX_TRACK_FILES:
                                complete = False
                                return snap, complete
                            st = entry.stat(follow_symlinks=False)
                            rel = Path(entry.path).relative_to(root_path).as_posix()
                            snap[rel] = (st.st_size, st.st_mtime_ns)
                    except OSError:
                        continue
        except OSError:
            continue
    return snap, complete


# ---------------------------------------------------------------------------
# Kernel Child Process Wrapper (Host Side)
# ---------------------------------------------------------------------------

class _ReplKernel:
    """Single warm persistent Python child process with Job Object & hard timeout."""

    def __init__(self, key, project_root_str, session_key, *, env_mode="office", executable=None, venv_root=None):
        self.key = key
        self.project_root = project_root_str
        self.session_key = session_key
        self.env_mode = env_mode
        self.executable = executable or _managed_python_exe()
        self.venv_root = venv_root
        self._exec_lock = threading.Lock()
        self._proc = None
        self._job = None
        self._reader_thread = None
        self._reply_queue: queue.Queue = queue.Queue()
        self._closed = False
        self._starting = False
        self._ready_event = threading.Event()
        self._boot_error = None
        self.busy = False
        self.pid = None
        self.run_id = None
        self._active_req_id = None
        self._cancelled_event = threading.Event()
        self.boot_ms = 0.0
        self.preloaded = []
        self.failed_preloads = {}
        self.created_at = time.monotonic()
        self.last_used = self.created_at
        self.exec_count = 0

    def is_alive(self):
        return (not self._closed) and (self._proc is not None) and (self._proc.poll() is None)

    def _proc_handle(self):
        proc = self._proc
        if proc is None or proc.poll() is not None:
            return None
        return getattr(proc, "_handle", None)

    def rss_bytes(self):
        if not self.is_alive():
            return None
        return get_process_rss_bytes(self.pid, handle=self._proc_handle())

    def start(self, boot_timeout=None):
        t0 = time.perf_counter()
        executable = self.executable
        env = os.environ.copy()
        if self.env_mode == "project":
            _strip_internal_env_for_project(env)
            if self.venv_root:
                env["VIRTUAL_ENV"] = self.venv_root
                scripts_dir = str(Path(self.venv_root) / "Scripts")
                path_key = next((k for k in env if k.upper() == "PATH"), "PATH")
                cur_path = env.get(path_key, "")
                env[path_key] = scripts_dir + (os.pathsep + cur_path if cur_path else "")
            env["GEMINI_REPL_ENV_MODE"] = "project"
        else:
            extra_pypath = []
            try:
                from office_python_env import resolve_direct_python
                launch = resolve_direct_python(executable, env=env)
                if launch.get("is_direct_venv"):
                    executable = launch["executable"]
                    env.update(launch["env"])
                    if launch.get("site_packages"):
                        extra_pypath.append(launch["site_packages"])
            except Exception:
                pass
            env["PYTHONPATH"] = _managed_pythonpath(extra_entries=extra_pypath)
            env["GEMINI_REPL_ENV_MODE"] = "office"

        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        env["MPLBACKEND"] = "Agg"
        env["GEMINI_REPL_WORKSPACE"] = self.project_root
        env["GEMINI_REPL_SESSION"] = self.session_key

        creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        self._job = _WinJobObject()
        cmd = [executable, "-B", "-u", "-X", "utf8", str(Path(__file__).resolve()), "--kernel", "--env-mode", self.env_mode]
        proc = subprocess.Popen(
            cmd,
            cwd=self.project_root,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            creationflags=creationflags,
        )
        self._proc = proc
        self.pid = proc.pid
        if self._job is not None:
            self._job.assign(getattr(proc, "_handle", None))

        def _reader(stream=proc.stdout, q=self._reply_queue):
            try:
                while True:
                    line = stream.readline()
                    if not line:
                        q.put(None)
                        return
                    q.put(line)
            except (OSError, ValueError):
                q.put(None)

        self._reader_thread = threading.Thread(target=_reader, name=f"py-repl-reader-{self.pid}", daemon=True)
        self._reader_thread.start()

        wait_sec = BOOT_TIMEOUT_SECONDS if boot_timeout is None else max(1.0, float(boot_timeout))
        try:
            raw = self._reply_queue.get(timeout=wait_sec)
        except queue.Empty:
            self.terminate(force=True)
            raise RuntimeError(f"Python REPL 内核启动超时（>{wait_sec:g}s）")
        if not raw:
            code = proc.poll()
            self.terminate(force=True)
            raise RuntimeError(f"Python REPL 内核启动失败（exit_code={code}）")
        try:
            ready = json.loads(raw.decode("utf-8", errors="replace"))
        except ValueError as exc:
            self.terminate(force=True)
            raise RuntimeError(f"Python REPL 内核握手响应无效：{exc}") from exc
        if ready.get("event") != "ready":
            self.terminate(force=True)
            raise RuntimeError(f"Python REPL 内核未就绪：{ready}")
        self.boot_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        self.preloaded = list(ready.get("preloaded") or [])
        self.failed_preloads = dict(ready.get("failed_preloads") or {})
        self.last_used = time.monotonic()
        return self

    def request(self, payload, timeout_seconds):
        """Send one JSONL frame to the kernel and wait up to timeout_seconds for reply.

        Returns (status, data) where status is 'ok', 'timeout', or 'crashed'.
        Caller must hold self._exec_lock.
        """
        if not self.is_alive():
            return "crashed", {"exit_code": self._proc.poll() if self._proc is not None else None}
        # Drain any unexpected stale entries defensively
        while True:
            try:
                self._reply_queue.get_nowait()
            except queue.Empty:
                break
        req_id = payload.get("req_id") or uuid.uuid4().hex[:12]
        payload = {**payload, "req_id": req_id}
        self._cancelled_event.clear()
        self._active_req_id = req_id
        frame = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8", errors="replace") + b"\n")
        try:
            self._proc.stdin.write(frame)
            self._proc.stdin.flush()
        except (OSError, ValueError):
            self._active_req_id = None
            code = self._proc.poll() if self._proc is not None else None
            self.terminate(force=True)
            return ("cancelled", {"cancelled": True}) if self._cancelled_event.is_set() else ("crashed", {"exit_code": code})

        deadline = time.monotonic() + float(timeout_seconds)
        try:
            while True:
                if self._cancelled_event.is_set():
                    self.terminate(force=True)
                    return "cancelled", {"cancelled": True}
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self.terminate(force=True)
                    return "timeout", {}
                try:
                    raw = self._reply_queue.get(timeout=min(remaining, 0.25))
                except queue.Empty:
                    if self._cancelled_event.is_set():
                        self.terminate(force=True)
                        return "cancelled", {"cancelled": True}
                    continue
                if not raw:
                    if self._cancelled_event.is_set():
                        self.terminate(force=True)
                        return "cancelled", {"cancelled": True}
                    code = self._proc.poll() if self._proc is not None else None
                    self.terminate(force=True)
                    return "crashed", {"exit_code": code}
                try:
                    msg = json.loads(raw.decode("utf-8", errors="replace"))
                except ValueError:
                    continue
                if isinstance(msg, dict) and msg.get("req_id") == req_id:
                    self.last_used = time.monotonic()
                    return "ok", msg
        finally:
            self._active_req_id = None

    def cancel(self):
        """B-08: Precisely terminate ONLY this kernel's Windows Job Object and unblock any active wait."""
        self._cancelled_event.set()
        try:
            self._reply_queue.put_nowait(None)
        except Exception:
            pass
        self.terminate(force=True)

    def terminate(self, *, force=False):
        if self._closed and self._proc is None:
            return
        self._closed = True
        proc = self._proc
        self._proc = None
        job = self._job
        self._job = None
        reader = self._reader_thread
        self._reader_thread = None

        if proc is not None and not force and proc.poll() is None:
            try:
                frame = b'{"req_id":"shutdown","op":"shutdown"}\n'
                proc.stdin.write(frame)
                proc.stdin.flush()
            except Exception:
                pass
        if proc is not None and proc.stdin is not None:
            try:
                proc.stdin.close()
            except Exception:
                pass

        if proc is not None and not force and proc.poll() is None:
            try:
                proc.wait(timeout=0.35)
            except subprocess.TimeoutExpired:
                pass

        if job is not None:
            if proc is None or proc.poll() is None or force:
                job.terminate_and_close()
            else:
                job.close()

        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
                proc.wait(timeout=1.5)
            except Exception:
                _kill_process_tree_fallback(proc.pid)
        elif proc is not None:
            try:
                proc.wait(timeout=0.5)
            except Exception:
                pass

        if reader is not None and reader.is_alive():
            reader.join(timeout=0.5)

        if proc is not None and proc.stdout is not None and (reader is None or not reader.is_alive()):
            try:
                proc.stdout.close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Kernel Pool Manager
# ---------------------------------------------------------------------------

class _ReplManager:
    def __init__(self):
        self._lock = threading.RLock()
        self._kernels: OrderedDict[tuple[str, str], _ReplKernel] = OrderedDict()
        self._idle_timer: threading.Timer | None = None

    def _cancel_idle_timer_locked(self):
        timer = self._idle_timer
        self._idle_timer = None
        if timer is not None:
            timer.cancel()

    def _arm_idle_timer_locked(self):
        self._cancel_idle_timer_locked()
        ttl = float(IDLE_TTL_SECONDS)
        if ttl <= 0 or not self._kernels:
            return
        now = time.monotonic()
        min_remaining = None
        for kernel in self._kernels.values():
            if kernel.busy:
                rem = ttl
            else:
                rem = max(0.02, ttl - (now - kernel.last_used))
            if min_remaining is None or rem < min_remaining:
                min_remaining = rem
        if min_remaining is None:
            return
        timer = threading.Timer(min_remaining, self._on_idle_timer)
        timer.daemon = True
        timer.start()
        self._idle_timer = timer

    def _on_idle_timer(self):
        expired = []
        with self._lock:
            self._idle_timer = None
            expired = self._reap_expired_locked()
            self._arm_idle_timer_locked()
        for kernel in expired:
            kernel.terminate(force=False)

    def _reap_expired_locked(self):
        ttl = float(IDLE_TTL_SECONDS)
        now = time.monotonic()
        stale_keys = []
        for key, kernel in self._kernels.items():
            if kernel._starting:
                continue
            if not kernel.is_alive():
                stale_keys.append(key)
            elif ttl > 0 and (not kernel.busy) and (now - kernel.last_used) >= ttl:
                stale_keys.append(key)
        removed = []
        for key in stale_keys:
            k = self._kernels.pop(key, None)
            if k is not None:
                removed.append(k)
        return removed

    def _evict_lru_locked(self, reserve_slots=1):
        max_k = max(1, int(MAX_KERNELS))
        evicted = []
        while len(self._kernels) > max(0, max_k - reserve_slots):
            victim_key = None
            for key, kernel in self._kernels.items():
                if not kernel.busy:
                    victim_key = key
                    break
            if victim_key is None:
                break
            victim = self._kernels.pop(victim_key, None)
            if victim is not None:
                evicted.append(victim)
        return evicted

    def _pop_kernel(self, key, expected=None):
        with self._lock:
            cur = self._kernels.get(key)
            if cur is None:
                return None
            if expected is not None and cur is not expected:
                return None
            self._kernels.pop(key, None)
            self._arm_idle_timer_locked()
            return cur

    def _get_or_spawn(self, key, project_root_str, session_key, *, env_mode="office", executable=None, venv_root=None):
        while True:
            to_close = []
            wait_kernel = None
            with self._lock:
                to_close.extend(self._reap_expired_locked())
                existing = self._kernels.get(key)
                if existing is not None and existing._starting:
                    wait_kernel = existing
                    cold_start = False
                    kernel = None
                elif existing is not None and existing.is_alive():
                    self._kernels.move_to_end(key)
                    self._arm_idle_timer_locked()
                    kernel = existing
                    cold_start = False
                else:
                    if existing is not None:
                        self._kernels.pop(key, None)
                        to_close.append(existing)
                    to_close.extend(self._evict_lru_locked(reserve_slots=1))
                    kernel = _ReplKernel(
                        key, project_root_str, session_key,
                        env_mode=env_mode, executable=executable, venv_root=venv_root,
                    )
                    kernel._starting = True
                    kernel.busy = True
                    self._kernels[key] = kernel
                    self._kernels.move_to_end(key)
                    cold_start = True

            for victim in to_close:
                victim.terminate(force=False)

            if wait_kernel is not None:
                wait_kernel._ready_event.wait(timeout=BOOT_TIMEOUT_SECONDS + 5.0)
                if wait_kernel._boot_error is not None:
                    raise RuntimeError(str(wait_kernel._boot_error))
                if wait_kernel.is_alive():
                    return wait_kernel, False
                continue

            if cold_start:
                try:
                    kernel.start()
                except BaseException as exc:
                    kernel._boot_error = exc
                    self._pop_kernel(key, expected=kernel)
                    kernel.terminate(force=True)
                    raise
                finally:
                    with self._lock:
                        kernel._starting = False
                        kernel.busy = False
                        self._arm_idle_timer_locked()
                    kernel._ready_event.set()
            return kernel, cold_start

    def _pop_session_kernels(self, norm_root, norm_session):
        removed = []
        with self._lock:
            matching = [k for k in list(self._kernels.keys()) if len(k) >= 2 and k[0] == norm_root and k[1] == norm_session]
            for k in matching:
                kern = self._kernels.pop(k, None)
                if kern is not None:
                    removed.append(kern)
            self._arm_idle_timer_locked()
        return removed

    def shutdown_kernel(self, project_root, session_key="default"):
        _, norm_root = _canonical_root(project_root)
        norm_session = _canonical_session_key(session_key)
        removed = self._pop_session_kernels(norm_root, norm_session)
        for kernel in removed:
            kernel.terminate(force=False)
        return bool(removed)

    def cancel_session_op(self, *, session_key=None, project_root=None, req_id=None, chat_session_id=None, run_id=None, session_id=None, task_id=None):
        """B-08 / Conflict #16: Terminate ONLY the targeted session's child REPL kernel Job Object
        without touching sibling sessions or exiting the parent worker process."""
        norm_req = req_id.strip() if isinstance(req_id, str) and req_id.strip() else None
        norm_run = run_id.strip() if isinstance(run_id, str) and run_id.strip() else None
        norm_chat = chat_session_id.strip() if isinstance(chat_session_id, str) and chat_session_id.strip() else None
        candidate_sessions = set()
        for raw in (session_key, session_id, task_id, norm_chat):
            if isinstance(raw, str) and raw.strip():
                cleaned = raw.strip()[:128]
                candidate_sessions.add(_canonical_session_key(cleaned))
        if norm_run:
            candidate_sessions.add(_canonical_session_key(norm_run))
            if not norm_run.startswith("run:"):
                candidate_sessions.add(_canonical_session_key(f"run:{norm_run}"))
            else:
                candidate_sessions.add(_canonical_session_key(norm_run[4:]))
        if norm_chat and not norm_chat.startswith("chat:"):
            candidate_sessions.add(_canonical_session_key(f"chat:{norm_chat}"))
        norm_root = None
        if project_root:
            try:
                _, norm_root = _canonical_root(project_root)
            except Exception:
                norm_root = None
        if not (norm_req or candidate_sessions or norm_run):
            return {
                "ok": False,
                "cancelled": False,
                "terminated_count": 0,
                "terminated_pids": [],
                "error": "cancel_session_op 需要指定 session_key、chat_session_id、run_id 或 req_id",
            }
        targets = []
        with self._lock:
            matched_keys = []
            for k, kern in list(self._kernels.items()):
                if norm_root is not None and len(k) >= 1 and k[0] != norm_root:
                    continue
                hit = False
                if norm_req and kern._active_req_id == norm_req:
                    hit = True
                elif candidate_sessions and len(k) >= 2 and k[1] in candidate_sessions:
                    hit = True
                elif norm_run and (kern.run_id == norm_run or (kern.run_id and f"run:{kern.run_id}" == norm_run)):
                    hit = True
                if hit:
                    matched_keys.append(k)
            for k in matched_keys:
                kern = self._kernels.pop(k, None)
                if kern is not None:
                    targets.append(kern)
            remaining = len(self._kernels)
            self._arm_idle_timer_locked()
        terminated_pids = []
        for kern in targets:
            if kern.pid is not None:
                terminated_pids.append(kern.pid)
            try:
                kern.cancel()
            except Exception:
                pass
        return {
            "ok": True,
            "cancelled": bool(targets),
            "terminated_count": len(targets),
            "terminated_pids": terminated_pids,
            "remaining_kernels": remaining,
        }

    def shutdown_all(self):
        with self._lock:
            self._cancel_idle_timer_locked()
            kernels = list(self._kernels.values())
            self._kernels.clear()
        for kernel in kernels:
            try:
                kernel.terminate(force=True)
            except Exception:
                pass
        return len(kernels)

    def list_kernels(self):
        with self._lock:
            expired = self._reap_expired_locked()
            now = time.monotonic()
            snapshot = []
            for kernel in self._kernels.values():
                rss = kernel.rss_bytes()
                snapshot.append({
                    "project_root": kernel.project_root,
                    "session_key": kernel.session_key,
                    "python_env": kernel.env_mode,
                    "python_executable": kernel.executable,
                    "pid": kernel.pid,
                    "alive": kernel.is_alive(),
                    "busy": kernel.busy,
                    "exec_count": kernel.exec_count,
                    "idle_seconds": round(max(0.0, now - kernel.last_used), 2),
                    "rss_mb": round(rss / (1024 * 1024), 2) if rss is not None else None,
                    "boot_ms": kernel.boot_ms,
                })
            self._arm_idle_timer_locked()
        for kernel in expired:
            kernel.terminate(force=False)
        return snapshot

    def run_stateful(
        self,
        code="",
        *,
        project_root=None,
        session_key="default",
        cwd=None,
        timeout_seconds=DEFAULT_TIMEOUT_SECONDS,
        reset=False,
        inspect_vars=False,
        track_files=False,
        env_updates=None,
        run_id=None,
        python_env="auto",
        has_office_outputs=False,
    ):
        t_start = time.perf_counter()
        if not isinstance(code, str):
            raise ValueError("code/script 需要字符串")
        if type(reset) is not bool:
            raise ValueError("reset 需要布尔值")
        if type(inspect_vars) is not bool:
            raise ValueError("inspect_vars 需要布尔值")
        if type(track_files) is not bool:
            raise ValueError("track_files 需要布尔值")
        if timeout_seconds is None:
            timeout_val = float(DEFAULT_TIMEOUT_SECONDS)
        else:
            if isinstance(timeout_seconds, bool) or not isinstance(timeout_seconds, (int, float)):
                raise ValueError("timeout_seconds 需要数值")
            timeout_val = float(timeout_seconds)
            if timeout_val < MIN_TIMEOUT_SECONDS or timeout_val > MAX_TIMEOUT_SECONDS:
                raise ValueError(f"timeout_seconds 需在 {MIN_TIMEOUT_SECONDS}–{int(MAX_TIMEOUT_SECONDS)} 秒之间")

        root_str, norm_root = _canonical_root(project_root)
        norm_session = _canonical_session_key(session_key)

        target_cwd = root_str if cwd is None else str(Path(cwd).resolve())
        if not Path(target_cwd).is_dir():
            raise ValueError(f"工作目录不存在：{target_cwd}")

        env_mode, py_exe, venv_root = _resolve_kernel_python(
            python_env, root_str, cwd=target_cwd, code=code, has_office_outputs=has_office_outputs,
        )
        env_tag = "office" if env_mode == "office" else f"project:{os.path.normcase(py_exe)}"
        key = (norm_root, norm_session, env_tag)

        was_reset = False
        if reset:
            old_kernels = self._pop_session_kernels(norm_root, norm_session)
            for old in old_kernels:
                old.terminate(force=False)
            was_reset = True
            if not code.strip():
                elapsed_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                res = {
                    "ok": True,
                    "status": "reset",
                    "phase": "passed",
                    "stateful": True,
                    "session_key": norm_session,
                    "python_env": env_mode,
                    "python_executable": py_exe,
                    "cwd": target_cwd,
                    "stdout": "",
                    "stderr": "",
                    "output_truncated": False,
                    "kernel_restarted": True,
                    "kernel_cold_start": False,
                    "kernel_pid": None,
                    "elapsed_ms": elapsed_ms,
                }
                if inspect_vars:
                    res["vars"] = {}
                if run_id:
                    res["run_id"] = run_id
                return res

        # Pure variable inspection without code: avoid booting a brand-new kernel if none exists.
        if not code.strip() and inspect_vars:
            with self._lock:
                existing = self._kernels.get(key)
                if existing is not None and existing.is_alive():
                    self._kernels.move_to_end(key)
                else:
                    existing = None
                    for k_cand, kern_cand in reversed(list(self._kernels.items())):
                        if len(k_cand) >= 2 and k_cand[0] == norm_root and k_cand[1] == norm_session and kern_cand.is_alive():
                            existing = kern_cand
                            key = k_cand
                            self._kernels.move_to_end(k_cand)
                            break
            if existing is None:
                elapsed_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                res = {
                    "ok": True,
                    "status": "ok",
                    "phase": "passed",
                    "stateful": True,
                    "session_key": norm_session,
                    "python_env": env_mode,
                    "python_executable": py_exe,
                    "cwd": target_cwd,
                    "stdout": "",
                    "stderr": "",
                    "output_truncated": False,
                    "vars": {},
                    "kernel_pid": None,
                    "kernel_cold_start": False,
                    "kernel_restarted": was_reset,
                    "elapsed_ms": elapsed_ms,
                }
                if run_id:
                    res["run_id"] = run_id
                return res
            with existing._exec_lock:
                existing.busy = True
                try:
                    st, reply = existing.request({"op": "inspect"}, timeout_seconds=min(timeout_val, 15.0))
                finally:
                    existing.busy = False
                    with self._lock:
                        self._arm_idle_timer_locked()
            elapsed_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
            if st != "ok":
                self._pop_kernel(key, expected=existing)
                return {
                    "ok": False,
                    "status": st,
                    "phase": st,
                    "error": "Python REPL 内核检查变量时无响应，已自动清理",
                    "stateful": True,
                    "session_key": norm_session,
                    "python_env": existing.env_mode,
                    "python_executable": existing.executable,
                    "cwd": target_cwd,
                    "stdout": "",
                    "stderr": "",
                    "output_truncated": False,
                    "kernel_restarted": True,
                    "kernel_pid": existing.pid,
                    "elapsed_ms": elapsed_ms,
                    **({"run_id": run_id} if run_id else {}),
                }
            rss_b = existing.rss_bytes()
            return {
                "ok": True,
                "status": "ok",
                "phase": "passed",
                "stateful": True,
                "session_key": norm_session,
                "python_env": existing.env_mode,
                "python_executable": existing.executable,
                "cwd": target_cwd,
                "stdout": "",
                "stderr": "",
                "output_truncated": False,
                "vars": reply.get("vars") or {},
                "kernel_pid": existing.pid,
                "kernel_cold_start": False,
                "kernel_restarted": was_reset,
                "kernel_rss_mb": round(rss_b / (1024 * 1024), 2) if rss_b is not None else None,
                "exec_count": existing.exec_count,
                "elapsed_ms": elapsed_ms,
                **({"run_id": run_id} if run_id else {}),
            }

        kernel, cold_start = self._get_or_spawn(
            key, root_str, norm_session, env_mode=env_mode, executable=py_exe, venv_root=venv_root,
        )

        before_snap = None
        if track_files:
            before_snap, _ = _snapshot_cwd_files(target_cwd)

        clean_env = {}
        if isinstance(env_updates, dict):
            for ek, ev in env_updates.items():
                if isinstance(ek, str) and isinstance(ev, str):
                    clean_env[ek] = ev
        for sdk_key in ("GO_SDK_BRIDGE_URL", "GO_SDK_BRIDGE_TOKEN"):
            if sdk_key in os.environ and os.environ[sdk_key]:
                clean_env[sdk_key] = os.environ[sdk_key]

        with kernel._exec_lock:
            # Handle race where another caller recycled/killed this kernel while waiting for _exec_lock.
            if not kernel.is_alive():
                self._pop_kernel(key, expected=kernel)
                kernel, cold_start = self._get_or_spawn(
                    key, root_str, norm_session, env_mode=env_mode, executable=py_exe, venv_root=venv_root,
                )
                kernel._exec_lock.acquire()
                relocked = True
            else:
                relocked = False
            try:
                kernel.busy = True
                if run_id:
                    kernel.run_id = run_id
                try:
                    req = {
                        "op": "exec",
                        "code": code,
                        "cwd": target_cwd,
                        "env": clean_env,
                        "inspect_vars": inspect_vars,
                    }
                    status, reply = kernel.request(req, timeout_seconds=timeout_val)
                    if status == "ok":
                        kernel.exec_count += 1
                finally:
                    kernel.busy = False
                    with self._lock:
                        if key in self._kernels and self._kernels[key] is kernel:
                            self._kernels.move_to_end(key)
                        self._arm_idle_timer_locked()
            finally:
                if relocked:
                    kernel._exec_lock.release()

        elapsed_ms = round((time.perf_counter() - t_start) * 1000.0, 2)

        if status == "cancelled":
            self._pop_kernel(key, expected=kernel)
            out = {
                "ok": False,
                "status": "cancelled",
                "phase": "cancelled",
                "cancelled": True,
                "error": "Python REPL 当前会话操作已取消，内核已终止并将在下次调用时自动重建",
                "stateful": True,
                "session_key": norm_session,
                "python_env": kernel.env_mode,
                "python_executable": kernel.executable,
                "cwd": target_cwd,
                "stdout": "",
                "stderr": "",
                "output_truncated": False,
                "kernel_restarted": True,
                "kernel_cold_start": cold_start,
                "kernel_pid": kernel.pid,
                "elapsed_ms": elapsed_ms,
            }
            if run_id:
                out["run_id"] = run_id
            return out

        if status == "timeout":
            self._pop_kernel(key, expected=kernel)
            out = {
                "ok": False,
                "status": "timeout",
                "phase": "timeout",
                "error": f"Python REPL 执行超时（>{timeout_val:g}s），内核已终止并将在下次调用时自动重建",
                "timeout_seconds": timeout_val,
                "stateful": True,
                "session_key": norm_session,
                "python_env": kernel.env_mode,
                "python_executable": kernel.executable,
                "cwd": target_cwd,
                "stdout": "",
                "stderr": "",
                "output_truncated": False,
                "kernel_restarted": True,
                "kernel_cold_start": cold_start,
                "kernel_pid": kernel.pid,
                "elapsed_ms": elapsed_ms,
            }
            if run_id:
                out["run_id"] = run_id
            return out

        if status == "crashed":
            self._pop_kernel(key, expected=kernel)
            out = {
                "ok": False,
                "status": "crashed",
                "phase": "crashed",
                "error": f"Python REPL 内核意外退出（exit_code={reply.get('exit_code')}），下次调用将自动重建",
                "exit_code": reply.get("exit_code"),
                "stateful": True,
                "session_key": norm_session,
                "python_env": kernel.env_mode,
                "python_executable": kernel.executable,
                "cwd": target_cwd,
                "stdout": "",
                "stderr": "",
                "output_truncated": False,
                "kernel_restarted": True,
                "kernel_cold_start": cold_start,
                "kernel_pid": kernel.pid,
                "elapsed_ms": elapsed_ms,
            }
            if run_id:
                out["run_id"] = run_id
            return out

        raw_stdout = reply.get("stdout") or ""
        raw_stderr = reply.get("stderr") or ""
        stdout_capped, stderr_capped, truncated, spill_path, spill_id, total_out_bytes = _apply_output_cap(
            raw_stdout,
            raw_stderr,
            child_stdout_truncated=bool(reply.get("stdout_truncated")),
            child_stderr_truncated=bool(reply.get("stderr_truncated")),
            child_stdout_total=reply.get("stdout_total_bytes"),
            child_stderr_total=reply.get("stderr_total_bytes"),
        )

        # RSS memory watchdog (post-execution, while idle)
        rss_bytes = kernel.rss_bytes()
        rss_mb = round(rss_bytes / (1024 * 1024), 2) if rss_bytes is not None else None
        recycled = False
        recycle_reason = None
        if rss_mb is not None and rss_mb > float(MAX_KERNEL_RSS_MB):
            popped = self._pop_kernel(key, expected=kernel)
            if popped is not None:
                popped.terminate(force=False)
                recycled = True
                recycle_reason = "rss_limit_exceeded"

        ok = bool(reply.get("ok"))
        out = {
            "ok": ok,
            "status": "ok" if ok else (reply.get("status") or "error"),
            "phase": "passed" if ok else "failed",
            "stateful": True,
            "session_key": norm_session,
            "python_env": kernel.env_mode,
            "python_executable": kernel.executable,
            "cwd": target_cwd,
            "stdout": stdout_capped,
            "stderr": stderr_capped,
            "output_truncated": truncated,
            "elapsed_ms": elapsed_ms,
            "exec_ms": reply.get("exec_ms"),
            "kernel_pid": kernel.pid,
            "kernel_cold_start": cold_start,
            "kernel_restarted": was_reset or recycled,
            "kernel_rss_mb": rss_mb,
            "exec_count": kernel.exec_count,
        }
        if cold_start:
            out["kernel_boot_ms"] = kernel.boot_ms
            out["preloaded"] = list(kernel.preloaded)
        if recycled:
            out["kernel_recycled"] = True
            out["recycle_reason"] = recycle_reason
        if truncated and spill_path:
            out["output_path"] = spill_path
            if spill_id:
                out["spill_id"] = spill_id
            out["total_output_bytes"] = total_out_bytes
        if "result" in reply and reply["result"] is not None:
            out["result"] = reply["result"]
        if not ok:
            out["error"] = reply.get("error") or "Python REPL 执行出错"
            if reply.get("error_type"):
                out["error_type"] = reply["error_type"]
            if reply.get("traceback"):
                out["traceback"] = reply["traceback"]
            if "exit_code" in reply:
                out["exit_code"] = reply["exit_code"]
        if inspect_vars:
            out["vars"] = reply.get("vars") or {}
        if track_files and before_snap is not None:
            after_snap, snap_complete = _snapshot_cwd_files(target_cwd)
            created = sorted(p for p in after_snap if p not in before_snap)
            modified = sorted(p for p in after_snap if p in before_snap and after_snap[p] != before_snap[p])
            deleted = sorted(p for p in before_snap if p not in after_snap)
            out["files_created"] = created
            out["files_modified"] = modified
            out["files_deleted"] = deleted
            out["modified_files"] = sorted(set(created) | set(modified))
            if not snap_complete:
                out["file_tracking_truncated"] = True
        if run_id:
            out["run_id"] = run_id
        out["repl_vars"] = reply.get("repl_vars") if isinstance(reply.get("repl_vars"), dict) else {}
        return out


_MANAGER = _ReplManager()


def run_stateful(
    code="",
    *,
    project_root=None,
    session_key="default",
    cwd=None,
    timeout_seconds=DEFAULT_TIMEOUT_SECONDS,
    reset=False,
    inspect_vars=False,
    track_files=False,
    env_updates=None,
    run_id=None,
    python_env="auto",
    has_office_outputs=False,
):
    """Execute Python code inside a warm, crash-isolated, stateful workspace kernel."""
    return _MANAGER.run_stateful(
        code,
        project_root=project_root,
        session_key=session_key,
        cwd=cwd,
        timeout_seconds=timeout_seconds,
        reset=reset,
        inspect_vars=inspect_vars,
        track_files=track_files,
        env_updates=env_updates,
        run_id=run_id,
        python_env=python_env,
        has_office_outputs=has_office_outputs,
    )


def reset_kernel(project_root, session_key="default"):
    """Reset/terminate the warm kernel for (project_root, session_key)."""
    return _MANAGER.run_stateful("", project_root=project_root, session_key=session_key, reset=True)


def inspect_kernel_vars(project_root, session_key="default"):
    """Return compact variable summary for an active kernel (or empty dict if none)."""
    res = _MANAGER.run_stateful("", project_root=project_root, session_key=session_key, inspect_vars=True)
    return res.get("vars") or {}


def shutdown_kernel(project_root, session_key="default"):
    """Cleanly terminate a specific kernel if present."""
    return _MANAGER.shutdown_kernel(project_root, session_key=session_key)


def cancel_session_op(session_key=None, project_root=None, req_id=None, chat_session_id=None, run_id=None, session_id=None, task_id=None):
    """B-08 / Conflict #16: Cancel and terminate ONLY the targeted session's child REPL kernel Job Object."""
    if isinstance(session_key, dict) and project_root is None and req_id is None and chat_session_id is None and run_id is None:
        payload = session_key
        return _MANAGER.cancel_session_op(
            session_key=payload.get("session_key"),
            project_root=payload.get("project_root"),
            req_id=payload.get("target_req_id") or payload.get("req_id"),
            chat_session_id=payload.get("chat_session_id") or payload.get("_chat_session_id"),
            run_id=payload.get("run_id") or payload.get("_run_id"),
            session_id=payload.get("session_id"),
            task_id=payload.get("task_id"),
        )
    return _MANAGER.cancel_session_op(
        session_key=session_key,
        project_root=project_root,
        req_id=req_id,
        chat_session_id=chat_session_id,
        run_id=run_id,
        session_id=session_id,
        task_id=task_id,
    )


def shutdown_all():
    """Cleanly terminate all active REPL kernels (registered with atexit)."""
    return _MANAGER.shutdown_all()


def list_kernels():
    """Inspect active warm REPL kernels and their RSS/idle stats."""
    return _MANAGER.list_kernels()


atexit.register(shutdown_all)


# ---------------------------------------------------------------------------
# Child Kernel Entrypoint (`python py_repl.py --kernel`)
# ---------------------------------------------------------------------------

class _BoundedCaptureWriter:
    """Bounded in-memory text stream capturing stdout/stderr without OOM risk."""

    encoding = "utf-8"
    errors = "replace"

    def __init__(self, max_bytes=MAX_CAPTURE_BYTES):
        self._max_bytes = max_bytes
        self._chunks = []
        self._captured_bytes = 0
        self.total_bytes = 0
        self.truncated = False

    def write(self, data):
        if data is None:
            return 0
        text = data if isinstance(data, str) else str(data)
        if not text:
            return 0
        raw = text.encode("utf-8", errors="replace")
        n = len(raw)
        self.total_bytes += n
        if self._captured_bytes < self._max_bytes:
            rem = self._max_bytes - self._captured_bytes
            if n <= rem:
                self._chunks.append(text)
                self._captured_bytes += n
            else:
                self._chunks.append(raw[:rem].decode("utf-8", errors="ignore"))
                self._captured_bytes = self._max_bytes
                self.truncated = True
        else:
            self.truncated = True
        return len(text)

    def writelines(self, lines):
        for line in lines:
            self.write(line)

    def flush(self):
        pass

    def isatty(self):
        return False

    def writable(self):
        return True

    def readable(self):
        return False

    def seekable(self):
        return False

    def getvalue(self):
        return "".join(self._chunks)


def _safe_repr(value, limit=MAX_RESULT_REPR_CHARS):
    try:
        text = repr(value)
    except Exception as exc:
        text = f"<unreprable {type(value).__name__}: {exc}>"
    if len(text) > limit:
        return text[: limit - 24] + f"... <{len(text)} chars>"
    return text


def _describe_var(value):
    tname = type(value).__name__
    try:
        if value is None or isinstance(value, (bool, int, float)):
            return f"{tname}({value!r})"
        if type(value).__name__ == "Decimal":
            return f"Decimal({str(value)[:40]})"
        if isinstance(value, (str, bytes)):
            return f"{tname}(len={len(value)})"
        # Pandas DataFrame / Series (duck-typed so we never force-import pandas)
        mod = getattr(type(value), "__module__", "")
        if mod.startswith("pandas") and tname == "DataFrame" and hasattr(value, "shape") and hasattr(value, "columns"):
            cols = [str(c) for c in list(value.columns)[:8]]
            more = f", +{len(value.columns) - 8}" if len(value.columns) > 8 else ""
            return f"DataFrame(shape={tuple(value.shape)}, cols={cols}{more})"
        if mod.startswith("pandas") and tname == "Series" and hasattr(value, "dtype"):
            return f"Series(len={len(value)}, dtype={value.dtype})"
        if mod.startswith("numpy") and hasattr(value, "shape") and hasattr(value, "dtype"):
            return f"{tname}(shape={tuple(value.shape)}, dtype={value.dtype})"
        if mod.startswith("openpyxl") and hasattr(value, "sheetnames"):
            sheets = list(value.sheetnames)[:8]
            return f"{tname}(sheets={sheets})"
        if isinstance(value, (list, tuple, set, frozenset, dict)):
            return f"{tname}(len={len(value)})"
        if hasattr(value, "shape"):
            return f"{tname}(shape={value.shape})"
        if hasattr(value, "__len__"):
            return f"{tname}(len={len(value)})"
    except Exception:
        pass
    return tname


def _describe_var_compact(value):
    """Strict zero-value-leak type/shape/length descriptor for auto-attached <=300B repl_vars."""
    tname = type(value).__name__
    try:
        if value is None:
            return "None"
        if isinstance(value, (bool, int, float, complex)):
            return tname
        if tname == "Decimal":
            return "Decimal"
        if isinstance(value, (str, bytes, bytearray)):
            return f"{tname}({len(value)})"
        mod = getattr(type(value), "__module__", "")
        if mod.startswith("pandas") and tname == "DataFrame" and hasattr(value, "shape"):
            return f"DataFrame({value.shape[0]}x{value.shape[1]})"
        if mod.startswith("pandas") and tname == "Series":
            return f"Series({len(value)})"
        if mod.startswith("numpy") and hasattr(value, "shape") and hasattr(value, "dtype"):
            shape_str = "x".join(str(d) for d in value.shape)
            return f"ndarray({shape_str},{value.dtype})"[:36]
        if mod.startswith("openpyxl") and hasattr(value, "sheetnames"):
            return f"Workbook({len(value.sheetnames)}sh)"
        if mod.startswith("PIL.") and hasattr(value, "size"):
            sz = value.size
            if isinstance(sz, tuple) and len(sz) == 2:
                return f"Image({sz[0]}x{sz[1]})"
        if isinstance(value, (list, tuple, set, frozenset, dict)):
            return f"{tname}({len(value)})"
        if hasattr(value, "shape"):
            return f"{tname}({value.shape})"[:32]
        if hasattr(value, "__len__"):
            return f"{tname}({len(value)})"[:32]
    except Exception:
        pass
    return tname[:24]


def _summarize_repl_vars_compact(namespace, boot_identities, max_bytes=MAX_COMPACT_REPL_VARS_BYTES):
    """Return compact <=300B UTF-8 JSON-serializable dict of user variable types (never leaks values)."""
    import types as _types
    summary = {}
    items = []
    for name, val in namespace.items():
        if name.startswith("__") and name.endswith("__"):
            continue
        if name.startswith("_"):
            continue
        if name in boot_identities and id(val) == boot_identities[name]:
            continue
        if isinstance(val, _types.ModuleType):
            continue
        items.append((name[:32], _describe_var_compact(val)))
    omitted = 0
    for k, desc in items:
        cand = {**summary, k: desc}
        encoded_len = len(json.dumps(cand, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if encoded_len > max_bytes:
            omitted += 1
            continue
        summary = cand
    if omitted > 0:
        cand = {**summary, "_more": f"+{omitted}"}
        while cand and len(json.dumps(cand, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > max_bytes:
            keys = [k for k in summary.keys()]
            if not keys:
                cand = {}
                break
            summary.pop(keys[-1], None)
            omitted += 1
            cand = {**summary, "_more": f"+{omitted}"}
        if cand:
            summary = cand
    return summary


def _summarize_vars(namespace, boot_identities):
    summary = {}
    extra_count = 0
    for name, val in namespace.items():
        if name.startswith("__") and name.endswith("__"):
            continue
        if name == "_":
            continue
        if name in boot_identities and id(val) == boot_identities[name]:
            continue
        if len(summary) >= MAX_INSPECT_VARS:
            extra_count += 1
            continue
        summary[name] = _describe_var(val)
    if extra_count:
        summary["_truncated_vars"] = f"+{extra_count} more"
    return summary


def _isolate_kernel_protocol():
    """Duplicate OS fd 0/1 for private JSONL protocol, redirect stdio fds to devnull."""
    proto_in_fd = os.dup(0)
    proto_out_fd = os.dup(1)
    for fd in (proto_in_fd, proto_out_fd):
        try:
            os.set_inheritable(fd, False)
        except OSError:
            pass
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    try:
        devnull_r = os.open(os.devnull, os.O_RDONLY)
        try:
            os.dup2(devnull_r, 0)
        finally:
            os.close(devnull_r)
    except OSError:
        pass
    try:
        devnull_w = os.open(os.devnull, os.O_WRONLY)
        try:
            os.dup2(devnull_w, 1)
            os.dup2(devnull_w, 2)
        finally:
            os.close(devnull_w)
    except OSError:
        pass
    sys.stdin = io.StringIO("")
    sys.stdout = io.StringIO()
    sys.stderr = io.StringIO()
    return os.fdopen(proto_in_fd, "rb"), os.fdopen(proto_out_fd, "wb", buffering=0)


def _write_protocol_frame(proto_out, obj):
    try:
        raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError, OverflowError):
        raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), default=str)
    proto_out.write(raw.encode("utf-8", errors="replace") + b"\n")
    proto_out.flush()


def _preload_namespace(env_mode="office"):
    ns = {"__name__": "__main__", "__builtins__": builtins}
    preloaded = []
    failed = {}
    office_dir = str(_office_dir())
    office_norm = os.path.normcase(os.path.normpath(office_dir))
    cwd_str = os.getcwd()
    if env_mode == "project":
        sys.path[:] = [p for p in sys.path if os.path.normcase(os.path.normpath(p)) != office_norm]
        if cwd_str and cwd_str not in sys.path:
            sys.path.insert(0, cwd_str)
    else:
        if office_dir not in sys.path:
            sys.path.insert(0, office_dir)
        if cwd_str and cwd_str not in sys.path:
            sys.path.append(cwd_str)

    import importlib
    for mod_name, primary_bind, extras in _PRELOAD_SPECS:
        if env_mode == "project" and mod_name in _OFFICE_ONLY_MODULES:
            continue
        try:
            mod = importlib.import_module(mod_name)
            ns[primary_bind] = mod
            for extra in extras:
                if extra.startswith("__alias__:"):
                    ns[extra.split(":", 1)[1]] = mod
                else:
                    if hasattr(mod, extra):
                        ns[extra] = getattr(mod, extra)
                    else:
                        try:
                            sub = importlib.import_module(f"{mod_name}.{extra}")
                            ns[extra] = sub
                        except Exception:
                            pass
            preloaded.append(mod_name)
        except Exception as exc:
            # Fallback for fitz if pymupdf wasn't found under that name
            if mod_name == "pymupdf":
                try:
                    mod = importlib.import_module("fitz")
                    ns["fitz"] = mod
                    ns["pymupdf"] = mod
                    preloaded.append("fitz")
                    continue
                except Exception as exc2:
                    failed["fitz"] = str(exc2)[:160]
                    continue
            failed[mod_name] = str(exc)[:160]
    boot_identities = {k: id(v) for k, v in ns.items()}
    return ns, boot_identities, preloaded, failed


def _exec_in_namespace(code, namespace):
    """Execute code in namespace, returning (ok, status, result_repr, error_info)."""
    if not code or not code.strip():
        return True, "ok", None, None
    try:
        tree = ast.parse(code, "<repl>", "exec")
    except SyntaxError as exc:
        return False, "error", None, {
            "error": str(exc)[:1000],
            "error_type": type(exc).__name__,
            "traceback": traceback.format_exc()[-4000:],
        }

    result_repr = None
    try:
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            prefix = tree.body[:-1]
            tail_expr = tree.body[-1].value
            if prefix:
                mod = ast.Module(body=prefix, type_ignores=[])
                ast.fix_missing_locations(mod)
                exec(compile(mod, "<repl>", "exec"), namespace)
            expr_ast = ast.Expression(body=tail_expr)
            ast.fix_missing_locations(expr_ast)
            val = eval(compile(expr_ast, "<repl>", "eval"), namespace)
            if val is not None:
                namespace["_"] = val
                result_repr = _safe_repr(val)
        else:
            exec(compile(tree, "<repl>", "exec"), namespace)
        return True, "ok", result_repr, None
    except SystemExit as exc:
        code_val = exc.code
        if code_val in (None, 0):
            return True, "ok", None, None
        exit_int = code_val if isinstance(code_val, int) else 1
        return False, "error", None, {
            "error": f"SystemExit: {code_val}",
            "error_type": "SystemExit",
            "exit_code": exit_int,
            "traceback": traceback.format_exc()[-4000:],
        }
    except BaseException as exc:
        return False, "error", None, {
            "error": str(exc)[:1000],
            "error_type": type(exc).__name__,
            "traceback": traceback.format_exc()[-4000:],
        }


def _kernel_main(env_mode="office"):
    t0 = time.perf_counter()
    proto_in, proto_out = _isolate_kernel_protocol()
    namespace, boot_identities, preloaded, failed = _preload_namespace(env_mode=env_mode)
    boot_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    _write_protocol_frame(proto_out, {
        "event": "ready",
        "pid": os.getpid(),
        "boot_ms": boot_ms,
        "env_mode": env_mode,
        "preloaded": preloaded,
        "failed_preloads": failed,
    })

    while True:
        raw_line = proto_in.readline()
        if not raw_line:
            break
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        try:
            req = json.loads(raw_line.decode("utf-8", errors="replace"))
        except ValueError:
            continue
        req_id = req.get("req_id", "")
        op = req.get("op", "exec")
        if op == "shutdown":
            _write_protocol_frame(proto_out, {"req_id": req_id, "ok": True, "status": "shutdown"})
            break
        if op == "ping":
            _write_protocol_frame(proto_out, {"req_id": req_id, "ok": True, "status": "ok", "pid": os.getpid()})
            continue
        if op == "inspect":
            _write_protocol_frame(proto_out, {
                "req_id": req_id,
                "ok": True,
                "status": "ok",
                "vars": _summarize_vars(namespace, boot_identities),
            })
            continue

        # op == "exec"
        target_cwd = req.get("cwd")
        if target_cwd:
            try:
                os.chdir(target_cwd)
                if target_cwd not in sys.path:
                    sys.path.append(target_cwd)
            except OSError as exc:
                _write_protocol_frame(proto_out, {
                    "req_id": req_id,
                    "ok": False,
                    "status": "error",
                    "error": f"切换工作目录失败：{exc}",
                    "error_type": type(exc).__name__,
                    "stdout": "",
                    "stderr": "",
                    "exec_ms": 0.0,
                })
                continue

        env_updates = req.get("env")
        if isinstance(env_updates, dict):
            for k, v in env_updates.items():
                if isinstance(k, str) and isinstance(v, str):
                    os.environ[k] = v

        out_cap = _BoundedCaptureWriter()
        err_cap = _BoundedCaptureWriter()
        prev_out, prev_err, prev_in = sys.stdout, sys.stderr, sys.stdin
        sys.stdout = out_cap
        sys.stderr = err_cap
        sys.stdin = io.StringIO("")
        t_exec = time.perf_counter()
        try:
            ok, status, result_repr, err_info = _exec_in_namespace(req.get("code") or "", namespace)
        finally:
            os.environ.pop("GO_SDK_BRIDGE_TOKEN", None)
            exec_ms = round((time.perf_counter() - t_exec) * 1000.0, 2)
            sys.stdout = prev_out
            sys.stderr = prev_err
            sys.stdin = prev_in

        reply = {
            "req_id": req_id,
            "ok": ok,
            "status": status,
            "stdout": out_cap.getvalue(),
            "stderr": err_cap.getvalue(),
            "stdout_truncated": out_cap.truncated,
            "stderr_truncated": err_cap.truncated,
            "stdout_total_bytes": out_cap.total_bytes,
            "stderr_total_bytes": err_cap.total_bytes,
            "exec_ms": exec_ms,
        }
        if result_repr is not None:
            reply["result"] = result_repr
        if err_info:
            reply.update(err_info)
        if req.get("inspect_vars"):
            reply["vars"] = _summarize_vars(namespace, boot_identities)
        reply["repl_vars"] = _summarize_repl_vars_compact(namespace, boot_identities)
        _write_protocol_frame(proto_out, reply)


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "--kernel":
        _mode = os.environ.get("GEMINI_REPL_ENV_MODE", "office")
        if "--env-mode" in sys.argv:
            _idx = sys.argv.index("--env-mode")
            if _idx + 1 < len(sys.argv):
                _mode = sys.argv[_idx + 1]
        _kernel_main(env_mode=_mode if _mode in ("office", "project") else "office")
