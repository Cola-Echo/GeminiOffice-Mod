"""Reuse imported window helpers across requests. Each reply occupies one UTF-8 line."""
import importlib.util
import ctypes
from ctypes import wintypes
import json
import os
import sys
from pathlib import Path

_PROTO_OUT = None


def _isolate_protocol_stdout():
    """Keep original fd 1 exclusively for JSONL worker frames; redirect stray prints to stderr."""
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


if __name__ == "__main__":
    _isolate_protocol_stdout()

_argv = set(sys.argv[1:])
if "--vision-worker" in _argv:
    os.environ["GEMINI_WINDOW_WORKER_ROLE"] = "vision"
    os.environ["GEMINI_WINDOW_OCR_ALLOWED"] = "1"
elif "--probe-worker" in _argv:
    os.environ["GEMINI_WINDOW_WORKER_ROLE"] = "probe"
    os.environ["GEMINI_WINDOW_OCR_ALLOWED"] = "0"
elif "--window-worker" in _argv or "--no-ocr" in _argv:
    os.environ["GEMINI_WINDOW_WORKER_ROLE"] = "no-ocr"
    os.environ["GEMINI_WINDOW_OCR_ALLOWED"] = "0"
elif "--image-worker" in _argv:
    os.environ.setdefault("GEMINI_WINDOW_WORKER_ROLE", "image")
    os.environ.setdefault("GEMINI_WINDOW_OCR_ALLOWED", "0")
else:
    os.environ.setdefault("GEMINI_WINDOW_WORKER_ROLE", "standalone")
    os.environ.setdefault("GEMINI_WINDOW_OCR_ALLOWED", "1")

base = Path(__file__).resolve().parent
ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
ctypes.windll.user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
try:
    import pythoncom
    pythoncom.CoInitialize()
except Exception:
    pass
sys.path.insert(0, str(base))
sys.path.insert(1, str(base / "cua-v2"))
sys.path.insert(2, str(base / "office"))
modules = {}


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


_get_current_process = ctypes.windll.kernel32.GetCurrentProcess
_get_current_process.restype = wintypes.HANDLE
_get_mem_info = ctypes.windll.kernel32.K32GetProcessMemoryInfo
_get_mem_info.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESS_MEMORY_COUNTERS), wintypes.DWORD]
_get_mem_info.restype = wintypes.BOOL


def _current_rss_bytes():
    try:
        counters = _PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(counters)
        if _get_mem_info(_get_current_process(), ctypes.byref(counters), counters.cb):
            return int(counters.WorkingSetSize)
    except Exception:
        pass
    return None


def run(name, request):
    if name == './cua-v2/window_review.py':
        from window_review import decide
        return decide(request)
    names = {"./find-app.py", "./launch-window.py", "./scoped-screenshot.py", "./cua-v2/window_engine.py", "./cua-v2/system_state.py", "./office/window_handoff.py", "./cua-v2/win_media.py"}
    if name not in names:
        raise ValueError("未知窗口操作")
    if name not in modules:
        spec = importlib.util.spec_from_file_location(Path(name).stem, base / name)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        modules[name] = module
    module = modules[name]
    if name == "./office/window_handoff.py":
        return module.handle(request)
    if name in {"./cua-v2/window_engine.py","./cua-v2/system_state.py","./cua-v2/win_media.py"}:
        return module.run(request)
    if name == "./find-app.py":
        return module.main(request)
    if name == "./scoped-screenshot.py":
        if request.get("encoded"):
            return module.compact_encoded(request["encoded"],request.get("native_thumbnail") is True)
        return module.snapshot(request) if request.get("tree") else module.screenshot(request)
    if request.get("operation") in ("open", "status", "reconcile"):
        return module.open_entry(request)
    return module.observe(request)


def _write_protocol_reply(result):
    out = _PROTO_OUT or sys.stdout
    try:
        line = json.dumps(result, ensure_ascii=False, allow_nan=False)
    except Exception as exc:
        line = json.dumps({"error": f"worker_reply_serialize_error: {exc}"}, ensure_ascii=False)
    out.write(line + "\n")
    out.flush()


if __name__=="__main__":
    _isolate_protocol_stdout()
    for line in sys.stdin.buffer:
        try:
            item=json.loads(line)
            # The parent can recover or lose the stop listener while this worker remains warm.
            if isinstance(item.get("stop_daemon_ready"), bool):
                if item["stop_daemon_ready"]:
                    os.environ["GEMINI_OFFICE_HOTKEY_DAEMON"] = "1"
                else:
                    os.environ.pop("GEMINI_OFFICE_HOTKEY_DAEMON", None)
            result=run(item["name"],item["args"])
        except Exception as error:
            result={"error":str(error)}
        if isinstance(result, dict):
            rss = _current_rss_bytes()
            if rss is not None:
                result = {**result, "_worker_rss_bytes": rss}
        _write_protocol_reply(result)
