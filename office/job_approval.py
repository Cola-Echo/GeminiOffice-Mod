"""Local review for free-form programs submitted from a web conversation."""
import ctypes
from ctypes import wintypes as _wintypes
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import sys
import tempfile
import threading
import time
from pathlib import Path
if __name__=="__main__":
    sys.path.insert(0,str(Path(__file__).resolve().parent))
from job_lock import Busy, locked
from project_space import (binding_file, canonical_root, effective_runtime_policy, folder_key,
                           is_full_access, state_directory, workstation_mode)

ROOT = state_directory() / ".program-review"
PTY_COMMAND_ORIGINS = ("office.exec_pty", "office.write_stdin")
REPL_APPROVAL_WORKER = False
_repl_owner = None
_repl_event = None
_repl_tickets = set()
_repl_lock = threading.Lock()
DISPATCH_GRACE_SECONDS = 30
REPL_RECEIPT_WAIT_SECONDS = 7.0


class _ReplStillRunning(dict):
    """Temporary native response. Only the owning check worker writes the final receipt."""

_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_STILL_ACTIVE = 259


class _FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", _wintypes.DWORD), ("dwHighDateTime", _wintypes.DWORD)]


if os.name == "nt":
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _OpenProcess = _kernel32.OpenProcess
    _OpenProcess.argtypes = [_wintypes.DWORD, _wintypes.BOOL, _wintypes.DWORD]
    _OpenProcess.restype = _wintypes.HANDLE
    _GetExitCodeProcess = _kernel32.GetExitCodeProcess
    _GetExitCodeProcess.argtypes = [_wintypes.HANDLE, ctypes.POINTER(_wintypes.DWORD)]
    _GetExitCodeProcess.restype = _wintypes.BOOL
    _GetProcessTimes = _kernel32.GetProcessTimes
    _GetProcessTimes.argtypes = [
        _wintypes.HANDLE,
        ctypes.POINTER(_FILETIME),
        ctypes.POINTER(_FILETIME),
        ctypes.POINTER(_FILETIME),
        ctypes.POINTER(_FILETIME),
    ]
    _GetProcessTimes.restype = _wintypes.BOOL
    _CloseHandle = _kernel32.CloseHandle
    _CloseHandle.argtypes = [_wintypes.HANDLE]
    _CloseHandle.restype = _wintypes.BOOL
else:
    _OpenProcess = _GetExitCodeProcess = _GetProcessTimes = _CloseHandle = None


def _filetime_to_int(ft):
    return (int(ft.dwHighDateTime) << 32) | int(ft.dwLowDateTime)


def _pid_creation_time(pid):
    if os.name != "nt" or _OpenProcess is None or _GetProcessTimes is None:
        return None
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return None
    handle = _OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return None
    try:
        created, exited, kernel, user = _FILETIME(), _FILETIME(), _FILETIME(), _FILETIME()
        if _GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel), ctypes.byref(user)):
            val = _filetime_to_int(created)
            return val if val != 0 else None
        return None
    finally:
        if _CloseHandle is not None:
            _CloseHandle(handle)


def _pid_is_alive(pid, expected_created_at=None):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    if os.name != "nt" or _OpenProcess is None or _GetExitCodeProcess is None:
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    handle = _OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        # Access denied (5) indicates an elevated/different-integrity process; if we expect a specific
        # creation time from our own worker PID, never misidentify a recycled high-privilege PID as alive.
        return False if expected_created_at is not None else (ctypes.get_last_error() == 5)
    try:
        code = _wintypes.DWORD(0)
        ok = _GetExitCodeProcess(handle, ctypes.byref(code))
        if not ok or code.value != _STILL_ACTIVE:
            return False
        if expected_created_at is not None and _GetProcessTimes is not None:
            created, exited, kernel, user = _FILETIME(), _FILETIME(), _FILETIME(), _FILETIME()
            if _GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel), ctypes.byref(user)):
                actual = _filetime_to_int(created)
                if actual != 0 and actual != expected_created_at:
                    return False
        return True
    finally:
        if _CloseHandle is not None:
            _CloseHandle(handle)


def _dispatch_owner_active(record, prefix, now):
    pid = record.get(prefix + "_pid")
    if pid is not None:
        return _pid_is_alive(pid, expected_created_at=record.get(prefix + "_pid_created_at"))

    # Older tickets have no process identity. Use the approved command's own time budget.
    started = record.get(prefix + "_started_at")
    if type(started) not in (int, float):
        started = record.get("created_at")
    if type(started) not in (int, float):
        return False
    spec = record.get("spec") or {}
    args = record.get("args") or (record.get("resume") or {}).get("args") or {}
    short_default = prefix == "pty_dispatch" or spec.get("repl_owner") or record.get("repl_owner")
    timeout = 120 if short_default else 300
    for source in (spec, args, record):
        seconds = source.get("timeout_seconds")
        if type(seconds) in (int, float) and 0 < seconds <= 3600:
            timeout = seconds
            break
    return (time.time() if now is None else now) - started <= timeout + DISPATCH_GRACE_SECONDS


def _is_dispatch_active(record, now=None):
    return (isinstance(record, dict) and record.get("dispatch_state") == "started"
            and _dispatch_owner_active(record, "dispatch", now))


def _dispatch_claim_fields(existing=None):
    pid = os.getpid()
    created = _pid_creation_time(pid)
    attempts = 0
    if isinstance(existing, dict):
        try:
            attempts = int(existing.get("dispatch_attempts") or 0)
        except (TypeError, ValueError):
            attempts = 0
    fields = {
        "dispatch_state": "started",
        "dispatch_pid": pid,
        "dispatch_started_at": time.time(),
        "dispatch_attempts": attempts + 1,
    }
    if created is not None:
        fields["dispatch_pid_created_at"] = created
    else:
        fields["dispatch_pid_created_at"] = None
    return fields


def command_review_dir():
    return state_directory() / ".command-reviews"


def _command_preview(spec=None, args=None):
    src = spec if isinstance(spec, dict) else {}
    alt = args if isinstance(args, dict) else {}
    raw = (
        src.get("command")
        or src.get("script")
        or src.get("chars")
        or alt.get("command")
        or alt.get("script")
        or alt.get("code")
        or alt.get("chars")
        or alt.get("text")
        or (" ".join(str(x) for x in (src.get("argv") or alt.get("argv") or [])))
    )
    return " ".join(str(raw or "").split())[:200]


def _approval_lock_dir(base_dir, key):
    return base_dir / ".locks" / key


def _audit_log_path():
    state_env = (os.environ.get("GEMINI_OFFICE_STATE") or "").strip()
    base = Path(state_env).resolve() if state_env else Path(__file__).resolve().parents[1]
    return base / "runtime-audit.jsonl"


def _audit_run_ref(run_id):
    if not isinstance(run_id, str) or not run_id.strip():
        return None
    return hashlib.sha256(run_id.strip().encode("utf-8")).hexdigest()[:24]


def _extract_audit_run_id(record=None, fallback_run_id=None):
    if isinstance(record, dict):
        for container in (record.get("args"), (record.get("resume") or {}).get("args") if isinstance(record.get("resume"), dict) else None):
            if isinstance(container, dict):
                for key in ("_run_id", "run_id", "runId"):
                    val = container.get(key)
                    if isinstance(val, str) and val.strip():
                        return val.strip()
        if isinstance(record.get("run_id"), str) and record["run_id"].strip():
            return record["run_id"].strip()
        spec = record.get("spec")
        if isinstance(spec, dict) and isinstance(spec.get("run_id"), str) and spec["run_id"].strip():
            return spec["run_id"].strip()
    if isinstance(fallback_run_id, str) and fallback_run_id.strip():
        return fallback_run_id.strip()
    return None


def _extract_exit_code(result):
    if not isinstance(result, dict):
        return None
    for key in ("exit_code", "returncode", "return_code"):
        val = result.get(key)
        if isinstance(val, int) and not isinstance(val, bool):
            return val
    return None


def _append_approval_audit(*, tool, action, approval_decision, run_id=None, elapsed_ms=0,
                           result=None, risk_kind=None, policy_mode=None):
    """S8-03: Record completed approval decisions (approved/denied/cancelled) with run_ref, elapsed_ms & exit_code."""
    try:
        pol_mode = policy_mode
        if not pol_mode:
            try:
                pol_mode = effective_runtime_policy().get("mode")
            except Exception:
                pol_mode = None
        decision = str(approval_decision or "").strip().lower()
        allowed = decision == "approved"
        res_dict = result if isinstance(result, dict) else {}
        phase = res_dict.get("phase")
        exit_code = _extract_exit_code(res_dict)
        if decision in ("denied", "cancelled"):
            outcome = decision
            business_outcome = decision
            if not phase:
                phase = "cancelled"
        else:
            ok_flag = res_dict.get("ok")
            if ok_flag is True:
                outcome = "ok"
                business_outcome = "ok"
            elif ok_flag is False:
                outcome = str(phase or "tool_error")
                business_outcome = str(phase or "tool_error")
            else:
                outcome = "approved"
                business_outcome = "approved"
        entry = {
            "time": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "event_type": "approval_resolution",
            "tool": str(tool or "office.approval")[:64],
            "action": str(action or "approval")[:64],
            "allowed": allowed,
            "approval_decision": decision or "approved",
            "outcome": outcome[:64],
            "business_outcome": business_outcome[:64],
            "elapsed_ms": max(0, int(round(float(elapsed_ms or 0)))),
        }
        rref = _audit_run_ref(run_id)
        if rref:
            entry["run_ref"] = rref
        if isinstance(phase, str) and phase.strip():
            entry["phase"] = phase.strip()[:64]
        if exit_code is not None:
            entry["exit_code"] = exit_code
        if isinstance(risk_kind, str) and risk_kind.strip():
            entry["risk_dims"] = [risk_kind.strip()[:64]]
        if isinstance(pol_mode, str) and pol_mode.strip():
            entry["policy_mode"] = pol_mode.strip()[:64]
        target = _audit_log_path()
        target.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n"
        for attempt in range(6):
            try:
                with target.open("a", encoding="utf-8") as fh:
                    fh.write(line)
                break
            except PermissionError as exc:
                if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                    break
                time.sleep(0.015 * (attempt + 1))
    except Exception:
        pass


def needs_dispatch_review(policy, approved_key=None, approved_review_id=None):
    if (policy.get("mode") == "autonomous" or
            (policy.get("legacy_mode") == "full" and not policy.get("explicit_v2")) or
            (policy.get("overrides") or {}).get("confirm_program_exec") is False):
        return True
    # Keep the issuing policy in the signature even if the desktop changed modes before the click.
    for key, directory in ((approved_key, ROOT), (approved_review_id, command_review_dir())):
        if key and re.fullmatch("[0-9a-f]{64}", key):
            path = directory / (key + ".json")
            if path.is_file():
                ticket = json.loads(path.read_text(encoding="utf-8"))
                return bool(ticket.get("strict_dispatch") or ticket.get("spec", {}).get("dispatch_signature"))
    return False


def repl_approval_owner():
    """The event only wakes the issuing worker. It carries no arguments or decision."""
    global _repl_owner, _repl_event
    if not REPL_APPROVAL_WORKER:
        return None
    import win32event
    with _repl_lock:
        if _repl_owner is None:
            event_name = "Local\\GeminiOffice.ReplReview." + os.urandom(20).hex()
            _repl_event = win32event.CreateEvent(None, False, False, event_name)
            _repl_owner = {"pid": os.getpid(), "created": _pid_creation_time(os.getpid()), "event": event_name}
            threading.Thread(target=_serve_repl_approvals, daemon=True, name="repl-approval").start()
        return _repl_owner


def watch_repl_approval(response):
    if not _repl_owner or response.get("phase") not in {
        "needs_confirmation", "needs_financial_confirmation", "needs_destructive_confirmation"
    }:
        return
    command = bool(response.get("review_id"))
    key = response.get("review_id") or response.get("approval_id")
    if key:
        import win32event
        with _repl_lock:
            _repl_tickets.add((command, key))
        win32event.SetEvent(_repl_event)


def _next_repl_backoff(seconds):
    return min(0.5, max(0.05, seconds * 2))


def _serve_repl_approvals():
    import win32event
    backoff = 0
    while True:
        win32event.WaitForSingleObject(_repl_event, int(backoff * 1000) if backoff else win32event.INFINITE)
        retry_pending = False
        with _repl_lock:
            pending = list(_repl_tickets)
        for command, key in pending:
            directory = command_review_dir() if command else ROOT
            path = directory / (key + ".json")
            try:
                ticket = json.loads(path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                ticket = {}
            except (OSError, ValueError):
                continue
            owner = (ticket if command else ticket.get("spec", {})).get("repl_owner")
            if owner == _repl_owner and ticket.get("decision") not in ("cancelled", "denied"):
                if ticket.get("decision") != "approved":
                    continue
                try:
                    with locked(_approval_lock_dir(directory, key), wait_seconds=0):
                        ticket = json.loads(path.read_text(encoding="utf-8"))
                        active = ticket.get("phase") == "approved" if command else ticket.get("approved") is True
                        claimed = active and not ticket.get("expired") and ticket.get("dispatch_state") == "started" and not ticket.get("repl_claimed")
                        if claimed:
                            save(path, {**ticket, "repl_claimed": time.time()})
                except Busy:
                    retry_pending = True
                    continue
                except (OSError, ValueError):
                    continue
                if claimed:
                    # A busy REPL must not hold up handoffs to independent kernels in this worker.
                    threading.Thread(target=_finish_owned_repl, args=(path, ticket, command), daemon=True).start()
            with _repl_lock:
                _repl_tickets.discard((command, key))
        backoff = _next_repl_backoff(backoff) if retry_pending else 0


def _finish_owned_repl(path, ticket, command):
    try:
        result = _run_command_ticket(ticket) if command else resume_approved(ticket, in_repl_owner=True)
    except Exception as error:
        result = {"ok": False, "phase": "needs_review", "error": str(error)[:500]}
    final = {"phase": "done", "result": result} if command else {"resume_result": result}
    backoff = 0
    while True:
        try:
            with locked(_approval_lock_dir(path.parent, path.stem), wait_seconds=1):
                latest = json.loads(path.read_text(encoding="utf-8"))
                save(path, {**latest, **final, "dispatch_state": "done", "dispatch_finished_at": time.time()})
            return
        except Busy:
            # The command already ran. Only retry publishing its receipt.
            backoff = _next_repl_backoff(backoff)
            time.sleep(backoff)


def _working_repl_receipt(ticket):
    return _ReplStillRunning(ok=False, phase="working", run_id=(ticket.get("spec") or ticket).get("run_id"),
                             awaiting_approved_result=True, message="正在等待原检查进程写回本次审批的最终结果")


def _repl_receipt_state(ticket):
    spec = ticket.get("spec") or ticket
    owner = spec.get("repl_owner")
    if owner is None or ticket.get("decision") in ("denied", "cancelled"):
        return None
    run_id = spec.get("run_id")
    if ticket.get("expired"):
        error = "本次审批已失效，请重新提交"
    elif ticket.get("decision") != "approved":
        return None
    elif not isinstance(owner, dict) or not _pid_is_alive(owner.get("pid"), owner.get("created")):
        error = "原常驻 Python 会话已关闭，请重新提交"
    elif ticket.get("dispatch_state") != "started":
        error = "原检查进程没有可查询的运行中任务，请核对回执后重新提交"
    else:
        claimed = ticket.get("repl_claimed")
        started = claimed or ticket.get("dispatch_started_at")
        timeout = (ticket.get("spec") or ticket.get("args") or {}).get("timeout_seconds", 120)
        budget = REPL_RECEIPT_WAIT_SECONDS + 1
        if claimed and type(timeout) is int and 0 < timeout <= 3600:
            budget = timeout + 15
        if type(started) in (int, float) and started <= time.time() <= started + budget:
            return _working_repl_receipt(ticket)
        error = "原检查进程未在任务时限内写回回执，请先核对结果"
    return {"ok": False, "phase": "needs_review", "run_id": run_id, "error": error}


def _await_repl_receipt(owner, path):
    import win32event
    if not _pid_is_alive(owner["pid"], owner["created"]):
        raise ValueError("原常驻 Python 会话已关闭，请重新提交")
    event = win32event.OpenEvent(2, False, owner["event"])
    try:
        win32event.SetEvent(event)
        deadline = time.monotonic() + REPL_RECEIPT_WAIT_SECONDS
        backoff = 0
        while True:
            value = json.loads(path.read_text(encoding="utf-8"))
            final = value.get("resume_result") if "spec" in value else value.get("result")
            if final is not None:
                return final
            if not _pid_is_alive(owner["pid"], owner["created"]):
                raise ValueError("原常驻 Python 会话已关闭，请重新提交")
            if time.monotonic() >= deadline:
                try:
                    with locked(_approval_lock_dir(path.parent, path.stem), wait_seconds=0):
                        latest = json.loads(path.read_text(encoding="utf-8"))
                        final = latest.get("resume_result") if "spec" in latest else latest.get("result")
                        if final is not None:
                            return final
                        if not latest.get("repl_claimed"):
                            if backoff:
                                win32event.SetEvent(event)
                                return _working_repl_receipt(latest)
                            save(path, {**latest, "dispatch_state": "failed_handoff"})
                            raise ValueError("原检查进程未接收批准，请重新提交本次操作")
                        return _repl_receipt_state(latest)
                except Busy:
                    win32event.SetEvent(event)
                    if time.monotonic() >= deadline + 1:
                        return _working_repl_receipt(value)
                    backoff = _next_repl_backoff(backoff)
                    time.sleep(backoff)
                    continue
            if not value.get("repl_claimed"):
                win32event.SetEvent(event)
            time.sleep(0.1)
    finally:
        event.Close()


def _autonomous_chat_refusal(policy, args, origin, kind, run_id):
    # The worker reads policy from disk. callOffice replaces these private IDs
    # with the bound session's values. They can only restrict ticket issuance.
    run, chat = args.get("_run_id"), args.get("_chat_session_id")
    if (policy.get("mode") != "autonomous" or not policy.get("explicit_v2")
            or not isinstance(run, str) or not re.fullmatch(r"[\w.-]{1,80}", run, re.ASCII)
            or not isinstance(chat, str) or not re.fullmatch(
                r"chat:/(?:u/\d+/)?(?:app|gem/[\w-]+)/[\w-]+|draft:[\w-]+", chat, re.ASCII)):
        return None
    unsafe = kind != "program" or args.get("_tainted_external") or args.get("tainted_external")
    if unsafe:
        reason = {"finance": "资金操作", "destructive": "破坏性操作或受保护资源访问"}.get(kind, "外部来源的程序")
        hint = f"此请求涉及{reason}。停止这项操作，不要换工具重试。"
    elif origin == "office.write_stdin":
        hint = "未写入终端。可用 office.write_stdin 仅传原 session_id 查询状态。"
    elif args.get("action") == "input":
        hint = f'未写入作业。可用 {origin}(action="status") 和原 run_id 查询状态。'
    elif origin in ("office.exec_pty", "office.code_exec"):
        hint = ('如需打开普通应用，用 windows.Window(action="list") 查找已有窗口。'
                '未打开时用 windows.App(mode="find") 按名称查找，再用 mode="launch" 和返回的 app_id 启动。'
                '文件操作用 office.files 或 office.apply_patch。')
    else:
        hint = "读取文档用 office.inspect，汇总数据用 office.query，编辑文本用 office.apply_patch。"
    return {"ok": False, "phase": "not_executed", "executed": False, "retryable": False,
            "error_code": "policy_denied", **({"status": "denied"} if unsafe else {}),
            "risk_kind": kind, "origin": origin, "run_id": run_id,
            "message": f"本次未执行 {origin}。此请求超出当前自主任务的程序执行权限。{hint}"}


def _missing_program_receipt(run_id):
    return {"ok": False, "phase": "unknown", "run_id": run_id, "retryable": False,
            "message": "原任务的执行结果未知。不要重复派发。"}


def _approved_program_state(ticket, run_id, refusal):
    if (refusal is not None and (ticket.get("dispatch_state") or ticket.get("pty_dispatch"))
            and not _is_dispatch_active(ticket) and not _is_pty_dispatch_active(ticket)):
        return _missing_program_receipt(run_id)
    return {"ok": False, "phase": "working", "run_id": run_id, "message": "正在恢复已批准的原任务"}


def exact_command_review(origin, spec, args, risk, root, standalone, office_script, policy, approved_review_id=None, approved_key=None):
    """Only the local confirmation dispatcher may consume a matching approval."""
    kind, summary = risk or ("program", "请核对本次程序、工作目录和任务")
    sig = signature({"origin": origin, "spec": spec, "args": args, "mode": policy.get("mode"),
                     "legacy_mode": policy.get("legacy_mode"), "overrides": policy.get("overrides")})
    run_id = spec["run_id"]
    refusal = _autonomous_chat_refusal(policy, args, origin, kind, run_id)
    if kind == "program":
        if approved_review_id is not None:
            raise ValueError("原命令复核与本次请求不符")
        spec = {**spec, "dispatch_signature": sig}
        return review(spec, {"args": args, "standalone": standalone, "office_script": office_script},
                      exact=True, reason_summary=summary, command_preview=_command_preview(spec, args),
                      dispatch_only=True, approved_key=approved_key, refusal=refusal)
    if approved_review_id is not None:
        expected = signature({"kind": kind, "origin": origin, "run_id": run_id, "spec_sig": sig})
        if approved_review_id != expected or not command_review_approved(approved_review_id, sig, active_only=True):
            raise ValueError("执行内容、任务或原审批已改变，请重新核对")
        return None
    if approved_key is not None:
        raise ValueError("原程序审批与本次命令风险不符，请重新核对")
    return create_command_review(kind, origin, summary, run_id, root, standalone, args, office_script,
                                 sig, pty_owner=spec.get("pty_owner"), receipt_only=True, pool_scope=spec.get("pool_scope"),
                                 repl_owner=spec.get("repl_owner"), strict_dispatch=True, refusal=refusal)


def create_command_review(kind, origin, summary, run_id, root, standalone, args, office_script, spec_sig, *, pty_owner=None, receipt_only=False, pool_scope=None, repl_owner=None, strict_dispatch=False, refusal=None):
    status = {"finance": "needs_financial_confirmation", "destructive": "needs_destructive_confirmation"}.get(kind, "needs_confirmation")
    review_id = signature({"kind": kind, "origin": origin, "run_id": run_id, "spec_sig": spec_sig})
    review_dir = command_review_dir()
    path = review_dir / (review_id + ".json")
    if refusal is not None and not path.is_file():
        return refusal
    preview = _command_preview(args, args)
    with locked(_approval_lock_dir(review_dir, review_id), wait_seconds=3):
        if path.is_file():
            existing = json.loads(path.read_text(encoding="utf-8"))
            if existing.get("spec_sig") == spec_sig:
                if existing.get("phase") == "approved":
                    if origin in PTY_COMMAND_ORIGINS or receipt_only:
                        return _approved_program_state(existing, run_id, refusal)
                    return None
                if existing.get("phase") == "done":
                    res = existing.get("result") or {}
                    if refusal is not None and (not res or not isinstance(res, dict)):
                        return _missing_program_receipt(run_id)
                    if receipt_only or origin in PTY_COMMAND_ORIGINS or res.get("phase") == "cancelled":
                        return res
        if refusal is not None:
            return refusal
        record = {
            "review_id": review_id,
            "surface": "command",
            "kind": kind,
            "risk_kind": kind,
            "status": status,
            "origin": origin,
            "summary": str(summary)[:360],
            "reason_summary": str(summary)[:360],
            "command_preview": preview,
            "decision": None,
            "run_id": run_id,
            "root": str(root) if root is not None else None,
            "standalone": bool(standalone),
            "args": args,
            "office_script": bool(office_script),
            "spec_sig": spec_sig,
            **({"receipt_only": True} if receipt_only else {}),
            **({"strict_dispatch": True} if strict_dispatch else {}),
            **({"pool_scope": pool_scope} if pool_scope is not None else {}),
            **({"repl_owner": repl_owner} if repl_owner is not None else {}),
            "phase": "pending",
            "created_at": time.time(),
            **({"pty_owner": pty_owner} if origin in PTY_COMMAND_ORIGINS else {}),
        }
        save(path, record, create_only=True)
    return {
        "ok": False,
        "phase": "needs_confirmation",
        "status": status,
        "surface": "command",
        "review_id": review_id,
        "origin": origin,
        "summary": record["summary"],
        "risk_kind": kind,
        "reason_summary": record["reason_summary"],
        "command_preview": preview,
        "run_id": run_id,
    }


def command_review_approved(review_id, spec_sig, *, active_only=False):
    if not isinstance(review_id, str) or not re.fullmatch("[0-9a-f]{64}", review_id):
        return False
    path = command_review_dir() / (review_id + ".json")
    if not path.is_file():
        return False
    record = json.loads(path.read_text(encoding="utf-8"))
    valid_phases = ("approved",) if active_only or record.get("origin") in PTY_COMMAND_ORIGINS else ("approved", "done")
    return record.get("spec_sig") == spec_sig and record.get("phase") in valid_phases


def pty_resume_notice(key_name, key, owner, run_id):
    if not isinstance(owner, str) or not re.fullmatch("[0-9a-f]{64}", owner):
        return {"ok":False, "phase":"needs_review", "run_id":run_id, "error":"该票据缺少原终端进程标识，请从原请求重新核对"}
    return {"ok":True, "phase":"approved", "run_id":run_id, "pty_resume":{"owner":owner, key_name:key}}


def _is_pty_dispatch_active(record, now=None):
    return (isinstance(record, dict) and record.get("pty_dispatch") == "started"
            and _dispatch_owner_active(record, "pty_dispatch", now))


def _pty_dispatch_claim_fields(existing=None):
    pid = os.getpid()
    created = _pid_creation_time(pid)
    attempts = 0
    if isinstance(existing, dict):
        try:
            attempts = int(existing.get("pty_dispatch_attempts") or 0)
        except (TypeError, ValueError):
            attempts = 0
    return {
        "pty_dispatch": "started",
        "pty_dispatch_pid": pid,
        "pty_dispatch_pid_created_at": created,
        "pty_dispatch_started_at": time.time(),
        "pty_dispatch_attempts": attempts + 1,
    }


def _ticket_lock_dir(command_review, key):
    """Single canonical lock directory per ticket JSON file so writers never race across separate lock trees."""
    return _approval_lock_dir(command_review_dir() if command_review else ROOT, key)


def _pty_claim_dir(key_name, key):
    return _ticket_lock_dir(key_name == "review_id", key)


def _run_command_ticket(record):
    from project_space import folder_scope
    from worker import DESKTOP, wire_answer
    from program_jobs import run
    from readback import attach_readback
    with folder_scope(None if record.get("standalone") else record.get("root")) as root:
        if record.get("origin") == "office.git":
            from code_project import git_op
            git_args = {k: v for k, v in record["args"].items() if k != "argv"}
            return wire_answer("git", git_op(root, git_args, desktop=DESKTOP, approved_review_id=record["review_id"]))
        office_script = bool(record.get("office_script"))
        result = run(root, dict(record["args"]), office_script, approved_review_id=record["review_id"])
        attach_readback(result)
        return wire_answer("python_script" if office_script else "code_exec", result)


def handle_command_review(msg):
    review_id = msg.get("id", "")
    decision = msg.get("decision", "status")
    if not isinstance(review_id, str) or not re.fullmatch("[0-9a-f]{64}", review_id):
        raise ValueError("无效的命令复核编号")
    if decision not in ("status", "cancel", "continue"):
        raise ValueError("未知命令复核操作")
    path = command_review_dir() / (review_id + ".json")
    if not path.is_file():
        raise ValueError("找不到该命令复核记录")
    record = json.loads(path.read_text(encoding="utf-8"))
    if record.get("review_id") != review_id:
        raise ValueError("命令复核记录不一致")
    if decision == "status":
        if record.get("phase") == "done":
            return {
                "ok": True, "phase": "done", "review_id": review_id, "surface": "command",
                "status": record["status"], "origin": record["origin"], "summary": record["summary"],
                "run_id": record["run_id"], "result": record.get("result"),
            }
        status_reply = {
            "ok": False, "phase": "pending", "review_id": review_id, "surface": "command",
            "status": record["status"], "origin": record["origin"], "summary": record["summary"],
            "run_id": record["run_id"],
        }
        _add_repl_receipt_status(status_reply, record)
        return status_reply
    if record.get("origin") in ("office.exec_pty", "office.write_stdin"):
        t_cmd = time.monotonic()
        with locked(_ticket_lock_dir(True, review_id), wait_seconds=3):
            record = json.loads(path.read_text(encoding="utf-8"))
            if record.get("phase") == "done":
                return record["result"]
            if decision == "cancel":
                if _is_pty_dispatch_active(record):
                    return {"ok": False, "phase": "needs_review", "run_id": record["run_id"], "error": "原终端已接收该请求，请查询终端状态"}
                result = {"ok": False, "phase": "cancelled", "run_id": record["run_id"]}
                save(path, {**record, "phase": "done", "decision": "cancelled", "pty_dispatch": "cancelled", "result": result})
                _append_approval_audit(
                    tool=record.get("origin") or "office.exec_pty",
                    action="command_review",
                    approval_decision="cancelled",
                    run_id=_extract_audit_run_id(record, record.get("run_id")),
                    elapsed_ms=(time.monotonic() - t_cmd) * 1000.0,
                    result=result,
                    risk_kind=record.get("risk_kind") or record.get("kind"),
                )
                return result
            save(path, {**record, "phase": "approved", "decision": "approved"})
            return {**pty_resume_notice("review_id", review_id, record.get("pty_owner"), record["run_id"]),
                    "surface": "command", "review_id": review_id}
    lock_dir = _approval_lock_dir(command_review_dir(), review_id)
    t_cmd = time.monotonic()
    with locked(lock_dir, wait_seconds=3):
        record = json.loads(path.read_text(encoding="utf-8"))
        if record.get("phase") == "done":
            return record.get("result") or {"ok": False, "phase": "cancelled", "run_id": record["run_id"]}
        repl_state = _repl_receipt_state(record)
        if decision == "continue" and repl_state is not None:
            return repl_state
        active_dispatch = _is_dispatch_active(record)
        if decision == "cancel":
            if active_dispatch or isinstance(repl_state, _ReplStillRunning):
                return {"ok": False, "phase": "needs_review", "run_id": record["run_id"], "error": "该命令已开始执行，请查询状态"}
            result = {"ok": False, "phase": "cancelled", "run_id": record["run_id"], "reason": "用户取消了该高风险操作"}
            save(path, {**record, "phase": "done", "decision": "cancelled", "dispatch_state": "cancelled", "result": result})
            _append_approval_audit(
                tool=record.get("origin") or "office.code_exec",
                action="command_review",
                approval_decision="cancelled",
                run_id=_extract_audit_run_id(record, record.get("run_id")),
                elapsed_ms=(time.monotonic() - t_cmd) * 1000.0,
                result=result,
                risk_kind=record.get("risk_kind") or record.get("kind"),
            )
            return result
        if active_dispatch:
            return {"ok": False, "phase": "working", "run_id": record["run_id"], "message": "已批准的命令正在执行"}
        stale_recovery = {"recovered_from_stale_dispatch": True, "previous_dispatch_state": "failed_stale", "stale_recovered_at": time.time()} if record.get("dispatch_state") == "started" else {}
        record = {**record, "phase": "approved", "decision": "approved", **stale_recovery, **_dispatch_claim_fields(record)}
        save(path, record)
    dispatch_saved = False
    try:
        try:
            final = (_await_repl_receipt(record["repl_owner"], path)
                     if record.get("repl_owner") else _run_command_ticket(record))
            if isinstance(final, _ReplStillRunning):
                dispatch_saved = True
                _append_approval_audit(tool=record["origin"], action="command_review", approval_decision="approved",
                                       run_id=record["run_id"], elapsed_ms=(time.monotonic()-t_cmd)*1000, result=final)
                return final
        except Exception as error:
            final = {"ok": False, "phase": "needs_review", "run_id": record["run_id"], "error": str(error)[:500]}
        with locked(lock_dir, wait_seconds=6):
            latest = json.loads(path.read_text(encoding="utf-8"))
            if record.get("repl_owner") and latest.get("result") is not None:
                final = latest["result"]
            save(path, {**latest, "phase": "done", "decision": "approved", "dispatch_state": "done", "dispatch_finished_at": time.time(), "result": final})
            dispatch_saved = True
    finally:
        if not dispatch_saved:
            try:
                with locked(lock_dir, wait_seconds=3):
                    latest = json.loads(path.read_text(encoding="utf-8"))
                    if latest.get("dispatch_state") == "started" and latest.get("dispatch_pid") == os.getpid():
                        save(path, {**latest, "dispatch_state": "failed_stale", "dispatch_failed_at": time.time()})
            except Exception:
                pass
    _append_approval_audit(
        tool=record.get("origin") or ("office.python_script" if record.get("office_script") else "office.code_exec"),
        action="command_review",
        approval_decision="approved",
        run_id=_extract_audit_run_id(record, record.get("run_id")),
        elapsed_ms=(time.monotonic() - t_cmd) * 1000.0,
        result=final,
        risk_kind=record.get("risk_kind") or record.get("kind"),
        policy_mode=final.get("policy_mode") if isinstance(final, dict) else None,
    )
    return final


def save(path, value, *, create_only=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as out:
        temp=Path(out.name)
        json.dump(value,out,ensure_ascii=False)
    try:
        if create_only:
            try:
                os.link(temp,path)
            except FileExistsError:
                pass
        else:
            for attempt in range(6):
                try:
                    os.replace(temp,path)
                    break
                except PermissionError as exc:
                    if attempt==5 or getattr(exc,"winerror",None) not in (5,32,33):
                        raise
                    time.sleep(0.015*(attempt+1))
    finally:
        temp.unlink(missing_ok=True)


def signature(spec):
    return hashlib.sha256(json.dumps(spec,sort_keys=True,ensure_ascii=False,separators=(",",":")).encode()).hexdigest()


def repeatable(spec):
    # Only an inline script can bind the entire reviewed program to this approval.
    if "script" in spec and not spec.get("interactive") and not spec.get("overwrite"):
        return {k:v for k,v in spec.items() if k!="run_id"}


def full_mode():
    return is_full_access()


def can_use_grants():
    """Remembered scripts and trusted-project grants work in background, full, and autonomous (not readonly)."""
    return workstation_mode() != "readonly"


def _format_run_session_key(value):
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    return cleaned[:128] if cleaned.startswith("run:") else f"run:{cleaned}"[:128]


def normalize_session_key(source=None):
    """Derive a stable per-run/chat scope key for session-level command prefix grants.
    Prioritizes explicit session_key, then gateway-injected _run_id / _parent_run_id / _chat_session_id,
    then run_id ('run:<run_id>') so approved prefixes survive compaction rollover across chat routes,
    falling back to chat_session_id."""
    if isinstance(source, str) and source.strip():
        return source.strip()[:128]
    if isinstance(source, dict):
        explicit = source.get("session_key")
        if isinstance(explicit, str) and explicit.strip():
            return explicit.strip()[:128]
        for field in ("_run_id", "_parent_run_id"):
            val = source.get(field)
            formatted = _format_run_session_key(val)
            if formatted:
                return formatted
        gw_chat = source.get("_chat_session_id")
        if isinstance(gw_chat, str) and gw_chat.strip():
            return gw_chat.strip()[:128]
        for field in ("run_id", "runId"):
            val = source.get(field)
            formatted = _format_run_session_key(val)
            if formatted:
                return formatted
        for field in ("chat_session_id", "chatSessionId", "task_id"):
            val = source.get(field)
            if isinstance(val, str) and val.strip():
                return val.strip()[:128]
    return "default"


def candidate_session_keys(source=None, *, run_id=None, chat_session_id=None):
    """Collect all distinct session scope keys (explicit, gateway _run_id/_chat_session_id,
    run:<run_id>, and chat_session_id) so grants survive both compaction rollovers (same run_id,
    new chat route) and multi-job chat sessions (same chat_session_id, new per-command run_id)."""
    keys = []

    def _add(val):
        if isinstance(val, str) and val.strip():
            norm = val.strip()[:128]
            if norm not in keys:
                keys.append(norm)

    if isinstance(run_id, str) and run_id.strip():
        _add(_format_run_session_key(run_id))

    if isinstance(source, str):
        _add(source)
    elif isinstance(source, (list, tuple, set)):
        for item in source:
            if isinstance(item, str):
                _add(item)
            elif isinstance(item, dict):
                for sub in candidate_session_keys(item):
                    _add(sub)
    elif isinstance(source, dict):
        _add(source.get("session_key"))
        for field in ("_run_id", "_parent_run_id"):
            _add(_format_run_session_key(source.get(field)))
        _add(source.get("_chat_session_id"))
        for field in ("run_id", "runId"):
            _add(_format_run_session_key(source.get(field)))
        for field in ("chat_session_id", "chatSessionId", "task_id"):
            _add(source.get(field))
        extra = source.get("session_keys")
        if isinstance(extra, (list, tuple)):
            for item in extra:
                _add(item)

    if isinstance(chat_session_id, str) and chat_session_id.strip():
        _add(chat_session_id)

    return keys or ["default"]


def _session_prefix_dir():
    return ROOT / "session-prefix-grants"


def _session_prefix_file(session_key, root):
    sk = normalize_session_key(session_key)
    norm_root = os.path.normcase(os.path.normpath(str(Path(root).resolve())))
    key = signature({"session_key": sk, "root": norm_root})
    return _session_prefix_dir() / (key + ".json"), key, sk, norm_root


def grant_session_prefix(session_key, root, prefix):
    """Persist a workspace-bounded session-level command prefix grant (e.g. 'pytest', 'npm test', 'cargo test')."""
    if not can_use_grants():
        raise ValueError("只读模式下不能授予会话级命令前缀授权")
    if not root:
        raise ValueError("会话级命令前缀授权必须绑定有效工作区目录")
    root_resolved = canonical_root(str(root))
    from program_jobs import normalize_grantable_prefix
    norm_prefix = normalize_grantable_prefix(prefix)
    if not norm_prefix:
        raise ValueError(f"不支持将该命令前缀设为会话级自动放行：{prefix!r}")
    path, key, sk, norm_root = _session_prefix_file(session_key, root_resolved)
    with locked(_approval_lock_dir(_session_prefix_dir(), key), wait_seconds=3):
        existing = {}
        if path.is_file():
            try:
                existing = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                existing = {}
        prefixes = set(existing.get("prefixes") or [])
        prefixes.add(norm_prefix)
        record = {
            "session_key": sk,
            "root": str(root_resolved),
            "norm_root": norm_root,
            "prefixes": sorted(prefixes),
            "updated_at": time.time(),
        }
        save(path, record)
    return {"ok": True, "session_key": sk, "root": str(root_resolved), "prefix": norm_prefix, "prefixes": record["prefixes"]}


def revoke_session_prefix(session_key, root, prefix=None):
    """Revoke a specific session command prefix grant or clear all grants for (session_key, root)."""
    root_resolved = Path(root).resolve()
    path, key, sk, norm_root = _session_prefix_file(session_key, root_resolved)
    with locked(_approval_lock_dir(_session_prefix_dir(), key), wait_seconds=3):
        if not path.is_file():
            return {"ok": True, "session_key": sk, "root": str(root_resolved), "prefixes": []}
        if prefix is None:
            path.unlink(missing_ok=True)
            return {"ok": True, "session_key": sk, "root": str(root_resolved), "prefixes": []}
        from program_jobs import normalize_grantable_prefix
        norm_prefix = normalize_grantable_prefix(prefix) or str(prefix).strip().casefold()
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            existing = {}
        prefixes = [p for p in (existing.get("prefixes") or []) if p != norm_prefix]
        if prefixes:
            save(path, {**existing, "prefixes": prefixes, "updated_at": time.time()})
        else:
            path.unlink(missing_ok=True)
    return {"ok": True, "session_key": sk, "root": str(root_resolved), "prefixes": prefixes}


def list_session_prefix_grants(session_key=None, root=None):
    """List persisted session-level command prefix grants (optionally filtered by session_key and/or root)."""
    grant_dir = _session_prefix_dir()
    if not grant_dir.is_dir():
        return []
    wanted_sk = normalize_session_key(session_key) if session_key is not None else None
    wanted_root = os.path.normcase(os.path.normpath(str(Path(root).resolve()))) if root is not None else None
    rows = []
    for p in sorted(grant_dir.glob("*.json")):
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(rec, dict) or not rec.get("prefixes"):
            continue
        if wanted_sk is not None and rec.get("session_key") != wanted_sk:
            continue
        if wanted_root is not None and rec.get("norm_root") != wanted_root:
            continue
        rows.append({
            "session_key": rec.get("session_key"),
            "root": rec.get("root"),
            "prefixes": list(rec.get("prefixes") or []),
            "updated_at": rec.get("updated_at"),
        })
    return rows


def session_prefix_permits(session_key, root, cwd, *, command=None, argv=None, language=None, run_id=None, chat_session_id=None):
    """Check whether any candidate scope key (run:<run_id> or chat_session_id) has an approved prefix grant
    covering this workspace-safe command. NEVER permits credential access, destructive commands,
    finance commands, or out-of-workspace operations!"""
    if not can_use_grants() or root is None:
        return False
    try:
        root_resolved = Path(root).resolve()
        cwd_resolved = Path(cwd).resolve() if cwd is not None else root_resolved
        if not cwd_resolved.is_relative_to(root_resolved):
            return False
    except OSError:
        return False
    from program_jobs import evaluate_command_policy, prefix_grant_matches
    policy = evaluate_command_policy(text=command, argv=argv, language=language, cwd=cwd_resolved, root=root_resolved)
    allow_ws_script = bool(policy.get("workspace_script_safe")) and policy["risk_kind"] == "program"
    if (policy["credential_access"] or policy["outside_workspace"] or policy["catastrophic_destructive"]
            or policy["risk_kind"] in ("finance", "destructive")
            or (policy["risk_kind"] == "program" and not allow_ws_script)
            or not policy["workspace_scoped"]):
        return False
    cmd_prefix = policy.get("prefix_key")
    if not cmd_prefix:
        return False
    for candidate in candidate_session_keys(session_key, run_id=run_id, chat_session_id=chat_session_id):
        path, _, sk, norm_root = _session_prefix_file(candidate, root_resolved)
        if not path.is_file():
            continue
        try:
            rec = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if rec.get("session_key") != sk or rec.get("norm_root") != norm_root:
            continue
        if any(prefix_grant_matches(g, cmd_prefix) for g in (rec.get("prefixes") or [])):
            return True
    return False


def grantable_project(spec):
    if not spec.get("project"):
        return None
    root = canonical_root(spec["project"])
    key = folder_key(root)
    binding = binding_file(key[:20])
    if binding.is_file() and json.loads(binding.read_text(encoding="utf-8")).get("key") == key:
        return root


def project_permits(spec):
    if not can_use_grants() or spec.get("interactive") or spec.get("overwrite"):
        return False
    root = grantable_project(spec)
    if root is None:
        return False
    grant = ROOT / "trusted-projects" / (folder_key(root) + ".json")
    if not grant.is_file() or json.loads(grant.read_text(encoding="utf-8")).get("project") != str(root):
        return False
    paths = [spec["directory"], *spec.get("inputs", [])]
    if spec.get("output_path"):
        paths.append(str(root / spec["output_path"]))
    if not all(Path(path).resolve().is_relative_to(root) for path in paths):
        return False
    if "script" in spec:
        return True
    from program_jobs import trusted_command
    return trusted_command(spec["argv"], Path(spec["directory"]), root)


def review(spec, resume=None, *, exact=False, risk_kind=None, reason_summary=None, command_preview=None,
           dispatch_only=False, approved_key=None, refusal=None):
    key = signature(spec)
    if approved_key is not None and approved_key != key:
        raise ValueError("执行内容、任务或原审批已改变，请重新核对")
    if not exact and not (resume or {}).get("standalone") and project_permits(spec):
        return None
    template = repeatable(spec)
    if not exact and template and can_use_grants():
        grant = ROOT / "remembered" / (signature(template) + ".json")
        try:
            if json.loads(grant.read_text(encoding="utf-8")).get("spec") == template:
                return None
        except FileNotFoundError:
            pass
    kind = risk_kind or "program"
    summary = str(reason_summary or "后台模式下的程序或脚本执行需要确认")[:360]
    preview = str(command_preview if command_preview is not None else _command_preview(spec, (resume or {}).get("args")))[:200]
    suggested_prefix = None
    if not exact and not (resume or {}).get("standalone") and spec.get("project"):
        try:
            from program_jobs import suggest_session_prefix
            suggested_prefix = suggest_session_prefix(spec)
        except Exception:
            suggested_prefix = None
    path = ROOT / (key + ".json")
    if refusal is not None and not path.is_file():
        return refusal
    with locked(_approval_lock_dir(ROOT, key), wait_seconds=3):
        if not path.is_file():
            if refusal is not None:
                return refusal
            save(
                path,
                {
                    "id": key,
                    "spec": spec,
                    "approved": False,
                    "decision": None,
                    "risk_kind": kind,
                    "reason_summary": summary,
                    "command_preview": preview,
                    "created_at": time.time(),
                    "resume": resume,
                    **({"suggested_prefix": suggested_prefix} if suggested_prefix else {}),
                    **({"exact": True} if exact else {}),
                },
                create_only=True,
            )
        ticket = json.loads(path.read_text(encoding="utf-8"))
    if ticket.get("spec") == spec:
        decision = ticket.get("decision")
        if decision in ("denied", "cancelled"):
            return {"ok": False, "phase": "cancelled", "run_id": spec["run_id"],
                    **({"approval_id": key} if refusal is None else {}),
                    "decision": decision, "reason": "用户拒绝或取消了该程序执行"}
        if ticket.get("approved") is True:
            if dispatch_only:
                if approved_key == key and ticket.get("decision") == "approved":
                    return None
                cached = ticket.get("pty_result") or ticket.get("resume_result")
                if refusal is not None and cached is not None and not isinstance(cached, dict):
                    return _missing_program_receipt(spec["run_id"])
                return cached or _approved_program_state(ticket, spec["run_id"], refusal)
            if spec.get("tool") == "exec_pty":
                return ticket.get("pty_result") or {"ok": False, "phase": "working", "run_id": spec["run_id"],
                                                    "message": "原终端正在恢复已批准的操作"}
            return None
    if refusal is not None:
        return refusal
    out = {
        "ok": False,
        "phase": "needs_confirmation",
        "approval_id": key,
        "review_kind": "program_approval",
        "risk_kind": ticket.get("risk_kind") or kind,
        "reason_summary": ticket.get("reason_summary") or summary,
        "command_preview": ticket.get("command_preview") or preview,
        "run_id": spec["run_id"],
        "message": "请点 Gemini 页内的「核对本机程序」。批准后将按原 run_id 运行。",
    }
    if ticket.get("suggested_prefix") or suggested_prefix:
        out["suggested_prefix"] = ticket.get("suggested_prefix") or suggested_prefix
    return out


def resume_approved(ticket, *, in_repl_owner=False):
    from program_jobs import run
    from project_space import folder_scope
    from readback import attach_readback
    from worker import DESKTOP,wire_answer
    spec=ticket["spec"]
    if spec.get("repl_owner") and not in_repl_owner:
        return _await_repl_receipt(spec["repl_owner"], ROOT / (ticket["id"] + ".json"))
    saved=ticket.get("resume") or {}
    standalone=saved.get("standalone",Path(spec["project"])==DESKTOP/"Gemini办公成果")
    if saved.get("tool")=="exec_pty" or spec.get("tool") in ("exec_pty", "write_stdin"):
        return ticket.get("pty_result") or pty_resume_notice("approval_id", ticket["id"], spec.get("pty_owner"), spec["run_id"])
    args={k:v for k,v in spec.items() if k!="project"}
    original_request = "dispatch_signature" in spec or "stateful_request_signature" in spec
    if original_request:
        args=dict(saved["args"])
    elif "script" in spec:
        args["inputs"]=saved.get("inputs",spec["inputs"])
    if not original_request:
        args["wait_ms"]=0 if spec["interactive"] else 1800
    with folder_scope(None if standalone else spec["project"]) as root:
        if "office_script" in saved:
            is_office_script = bool(saved["office_script"])
        else:
            is_office_script = bool("script" in spec and spec.get("language") is None)
        tool = "python_script" if is_office_script else "code_exec"
        result = run(root, args, is_office_script, approved_key=ticket["id"])
        attach_readback(result)
        return {**wire_answer(tool, result), "run_id": spec["run_id"]}


def resume_pty_approval(args):
    from pty_sessions import exec_pty, owner_id, write_stdin
    from project_space import folder_scope
    from worker import DESKTOP, wire_answer
    if set(args) not in ({"review_id"}, {"approval_id"}):
        raise ValueError("终端恢复只接受一个已批准编号")
    key_name, key = next(iter(args.items()))
    if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key):
        raise ValueError("无效的终端审批编号")
    command_review = key_name == "review_id"
    lock_dir = _ticket_lock_dir(command_review, key)
    path = (command_review_dir() if command_review else ROOT) / (key + ".json")
    with locked(lock_dir, wait_seconds=3):
        ticket = json.loads(path.read_text(encoding="utf-8"))
        if command_review:
            valid = (ticket.get("origin") in ("office.exec_pty", "office.write_stdin") and ticket.get("review_id") == key and
                     signature({k: ticket[k] for k in ("kind", "origin", "run_id", "spec_sig")}) == key and
                     ticket.get("phase") in ("approved", "done"))
            owner, run_id = ticket.get("pty_owner"), ticket.get("run_id")
            saved, root = ticket.get("args") or {}, None if ticket.get("standalone") else ticket.get("root")
            previous = ticket.get("result") if ticket.get("phase") == "done" else None
        else:
            spec = ticket.get("spec") or {}
            valid = (ticket.get("approved") is True and ticket.get("id") == key and
                     spec.get("tool") in ("exec_pty", "write_stdin") and signature(spec) == key)
            owner, run_id = spec.get("pty_owner"), spec.get("run_id")
            resume = ticket.get("resume") or {}
            saved, root = resume.get("args") or {}, None if resume.get("standalone") else spec.get("project")
            previous = ticket.get("pty_result")
        if not valid or not owner or owner != owner_id() or saved.get("session_id") != run_id:
            raise ValueError("原终端进程或已批准请求不一致，请重新核对")
        if previous is not None:
            return previous
        if ticket.get("pty_dispatch") == "started":
            if _is_pty_dispatch_active(ticket):
                return {"ok": False, "phase": "needs_review", "run_id": run_id, "error": "原请求已交给终端，请先按 session_id 查询状态"}
            stale_meta = {
                "recovered_from_stale_pty_dispatch": True,
                "previous_pty_dispatch": "failed_stale",
                "pty_stale_recovered_at": time.time(),
            }
        else:
            stale_meta = {}
        # Claim before sending input with PID/creation-time/TTL tracking so a crashed worker never deadlocks the ticket.
        save(path, {**ticket, **stale_meta, **_pty_dispatch_claim_fields(ticket)})
    t_pty = time.monotonic()
    dispatch_saved = False
    try:
        try:
            with folder_scope(root) as scoped:
                if ticket.get("origin") == "office.write_stdin" or (ticket.get("spec") or {}).get("tool") == "write_stdin":
                    approval = {"approved_review_id":key} if command_review else {"approved_key":key}
                    result = {**wire_answer("write_stdin", write_stdin(dict(saved), **approval)), "run_id": run_id}
                else:
                    approval = {"approved_review_id": key} if command_review else {"approved_key": key}
                    pool_scope = (ticket if command_review else ticket["spec"]).get("pool_scope")
                    if pool_scope is not None:
                        approval["approved_pool_scope"] = pool_scope
                    result = {**wire_answer("exec_pty", exec_pty(scoped, dict(saved), DESKTOP, **approval)), "run_id": run_id}
        except Exception as error:
            result = {"ok": False, "phase": "needs_review", "run_id": run_id, "error": str(error)[:500]}
        with locked(lock_dir, wait_seconds=6):
            latest = json.loads(path.read_text(encoding="utf-8"))
            latest.update(pty_dispatch="done", pty_dispatch_finished_at=time.time())
            latest.update({"phase": "done", "result": result} if command_review else {"pty_result": result})
            save(path, latest)
            dispatch_saved = True
    finally:
        if not dispatch_saved:
            try:
                with locked(lock_dir, wait_seconds=3):
                    latest = json.loads(path.read_text(encoding="utf-8"))
                    if latest.get("pty_dispatch") == "started" and latest.get("pty_dispatch_pid") == os.getpid():
                        save(path, {**latest, "pty_dispatch": "failed_stale", "pty_dispatch_failed_at": time.time()})
            except Exception:
                pass
    _append_approval_audit(
        tool=ticket.get("origin") if command_review else "office." + ticket["spec"]["tool"],
        action="resume_pty_approval",
        approval_decision="approved",
        run_id=_extract_audit_run_id(ticket, run_id),
        elapsed_ms=(time.monotonic() - t_pty) * 1000.0,
        result=result,
        risk_kind=ticket.get("risk_kind") or ticket.get("kind"),
        policy_mode=result.get("policy_mode") if isinstance(result, dict) else None,
    )
    return result


def public_program_ticket(ticket):
    spec = ticket.get("spec") or {}
    if spec.get("tool") not in ("exec_pty", "write_stdin"):
        return ticket
    return {**ticket, "spec": {key: value for key, value in spec.items()
                               if key not in {"pty_owner", "session_instance", "session_directory", "command_seq", "stdin_seq"}}}


def _norm_root(value):
    if not isinstance(value, str) or not value.strip():
        return None
    return os.path.normcase(os.path.normpath(value.strip()))


def _add_repl_receipt_status(out, ticket):
    receipt = _repl_receipt_state(ticket)
    if isinstance(receipt, _ReplStillRunning):
        out["awaiting_approved_result"] = True
    elif receipt is not None:
        out["result"] = receipt


def _status_from_command_review(rec, req_id=None):
    phase = rec.get("phase") or "pending"
    result = rec.get("result")
    decision = rec.get("decision")
    if rec.get("expired"):
        status = "expired"
    elif phase == "done":
        if decision in ("denied", "cancelled") or (isinstance(result, dict) and result.get("phase") == "cancelled"):
            status = "denied" if decision == "denied" else "cancelled"
            decision = status
        else:
            status = "approved"
            decision = decision or "approved"
    elif phase == "approved":
        status = "approved"
        decision = decision or "approved"
    else:
        status = "pending"
        decision = None
    out = {
        "ok": True,
        "status": status,
        "request_id": req_id or rec.get("review_id"),
        "run_id": rec.get("run_id"),
        "decision": decision,
        "risk_kind": rec.get("risk_kind") or rec.get("kind") or "command",
        "reason_summary": rec.get("reason_summary") or rec.get("summary") or "",
        "command_preview": rec.get("command_preview") or _command_preview(rec.get("args")),
        "review_id": rec.get("review_id"),
    }
    if result is not None:
        out["result"] = result
    else:
        _add_repl_receipt_status(out, rec)
    return out


def _status_from_program_ticket(ticket, req_id=None):
    spec = ticket.get("spec") or {}
    decision = ticket.get("decision")
    if ticket.get("expired"):
        status = "expired"
    elif decision == "denied" or ticket.get("denied") is True:
        status = "denied"
        decision = "denied"
    elif decision == "cancelled" or ticket.get("cancelled") is True:
        status = "cancelled"
        decision = "cancelled"
    elif ticket.get("approved") is True:
        status = "approved"
        decision = "approved"
    else:
        status = "pending"
        decision = None
    out = {
        "ok": True,
        "status": status,
        "request_id": req_id or ticket.get("id"),
        "run_id": spec.get("run_id"),
        "decision": decision,
        "risk_kind": ticket.get("risk_kind") or "program",
        "reason_summary": ticket.get("reason_summary") or "本机程序执行需要确认",
        "command_preview": ticket.get("command_preview") or _command_preview(spec, (ticket.get("resume") or {}).get("args")),
        "approval_id": ticket.get("id"),
    }
    res = ticket.get("pty_result") if ticket.get("pty_result") is not None else ticket.get("resume_result")
    if res is not None:
        out["result"] = res
    elif spec.get("repl_owner"):
        _add_repl_receipt_status(out, ticket)
    elif ticket.get("dispatch_state") == "failed_stale" or (
        ticket.get("dispatch_state") == "started" and not _is_dispatch_active(ticket)
    ):
        out["dispatch_state"] = "failed_stale"
    return out


def handle_program_approval_status(msg):
    req_id = msg.get("request_id") or msg.get("approval_id") or msg.get("review_id") or msg.get("id")
    run_id = msg.get("run_id")
    wanted_root = _norm_root(msg.get("root"))
    hex_candidates = []
    for cand in (msg.get("approval_id"), msg.get("review_id"), msg.get("request_id"), msg.get("id")):
        if isinstance(cand, str) and re.fullmatch("[0-9a-f]{64}", cand) and cand not in hex_candidates:
            hex_candidates.append(cand)
    cmd_dir = command_review_dir()
    for cid in hex_candidates:
        prog_path = ROOT / (cid + ".json")
        if prog_path.is_file():
            try:
                ticket = json.loads(prog_path.read_text(encoding="utf-8"))
                if ticket.get("id") == cid:
                    return _status_from_program_ticket(ticket, req_id=req_id or cid)
            except (OSError, ValueError):
                pass
        cmd_path = cmd_dir / (cid + ".json")
        if cmd_path.is_file():
            try:
                rec = json.loads(cmd_path.read_text(encoding="utf-8"))
                if rec.get("review_id") == cid:
                    return _status_from_command_review(rec, req_id=req_id or cid)
            except (OSError, ValueError):
                pass

    target_run = run_id if isinstance(run_id, str) and run_id.strip() else (
        req_id if isinstance(req_id, str) and req_id.strip() and not re.fullmatch("[0-9a-f]{64}", req_id) else None
    )
    if target_run:
        matches = []
        for directory, is_cmd in ((cmd_dir, True), (ROOT, False)):
            if not directory.is_dir():
                continue
            try:
                files = sorted(directory.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:120]
            except OSError:
                continue
            for path in files:
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                rec_run = data.get("run_id") if is_cmd else (data.get("spec") or {}).get("run_id")
                if rec_run != target_run:
                    continue
                rec_root = _norm_root(data.get("root") if is_cmd else (data.get("spec") or {}).get("project"))
                root_score = 1 if (wanted_root is None or rec_root == wanted_root) else 0
                mtime = data.get("created_at") or path.stat().st_mtime
                matches.append((root_score, float(mtime), is_cmd, data))
        if matches:
            matches.sort(key=lambda item: (item[0], item[1]), reverse=True)
            _, _, is_cmd, best = matches[0]
            return _status_from_command_review(best, req_id=req_id) if is_cmd else _status_from_program_ticket(best, req_id=req_id)

    return {
        "ok": True,
        "status": "not_found",
        "request_id": req_id,
        "run_id": run_id,
        "decision": None,
        "risk_kind": None,
        "reason_summary": None,
        "command_preview": None,
    }


def handle(msg):
    op = msg.get("operation")
    if op == "program_approval_status":
        return handle_program_approval_status(msg)
    if op == "command_review":
        return handle_command_review(msg)
    if op == "grant_session_prefix":
        return grant_session_prefix(
            msg.get("session_key") or normalize_session_key(msg),
            msg.get("root") or msg.get("project_root"),
            msg.get("prefix"),
        )
    if op == "revoke_session_prefix":
        return revoke_session_prefix(
            msg.get("session_key") or normalize_session_key(msg),
            msg.get("root") or msg.get("project_root"),
            msg.get("prefix"),
        )
    if op == "list_session_prefix_grants":
        return {
            "ok": True,
            "session_prefix_grants": list_session_prefix_grants(
                session_key=msg.get("session_key"),
                root=msg.get("root") or msg.get("project_root"),
            ),
        }
    if op == "program_reviews":
        rows = []
        candidates = []
        if ROOT.is_dir():
            for path in ROOT.glob("*.json"):
                try:
                    candidates.append((path.stat().st_mtime, path))
                except OSError:
                    continue
        candidates.sort(key=lambda item: item[0], reverse=True)
        for _, path in candidates[:80]:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(data, dict):
                continue
            if not data.get("approved") and data.get("decision") not in ("denied", "cancelled"):
                rows.append(public_program_ticket(data))
            if len(rows) >= 8:
                break
        projects = []
        tp_dir = ROOT / "trusted-projects"
        if tp_dir.is_dir():
            for p in tp_dir.glob("*.json"):
                try:
                    info = json.loads(p.read_text(encoding="utf-8"))
                    if isinstance(info, dict) and info.get("project"):
                        projects.append({"id": p.stem, "path": info["project"]})
                except (OSError, ValueError):
                    continue
        remembered = []
        rem_dir = ROOT / "remembered"
        if rem_dir.is_dir():
            for p in sorted(rem_dir.glob("*.json")):
                try:
                    info = json.loads(p.read_text(encoding="utf-8"))
                    if isinstance(info, dict):
                        remembered.append({"id": p.stem, "name": info.get("name")})
                except (OSError, ValueError):
                    continue
        return {"ok": True, "requests": rows, "can_remember": can_use_grants(), "trusted_projects": projects,
                "remembered": remembered, "session_prefix_grants": list_session_prefix_grants()}
    key = msg.get("approval_id", "")
    if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key):
        raise ValueError("无效的程序确认编号")
    if op == "forget_program":
        (ROOT / "remembered" / (key + ".json")).unlink(missing_ok=True)
        return {"ok": True}
    if op == "untrust_project":
        (ROOT / "trusted-projects" / (key + ".json")).unlink(missing_ok=True)
        return {"ok": True}
    path = ROOT / (key + ".json")
    value = json.loads(path.read_text(encoding="utf-8"))
    if value["id"] != key or signature(value["spec"]) != key:
        raise ValueError("程序确认内容已改变")
    if op == "program_review":
        sug = value.get("suggested_prefix")
        return {
            "ok": True,
            "requests": [public_program_ticket(value)],
            "can_remember": can_use_grants() and not value.get("exact"),
            "can_trust_project": bool(not value.get("exact") and can_use_grants() and not (value.get("resume") or {}).get("standalone") and grantable_project(value["spec"])),
            "can_grant_prefix": bool(sug and not value.get("exact") and can_use_grants() and not (value.get("resume") or {}).get("standalone")),
            **({"suggested_prefix": sug} if sug else {}),
        }
    if op in ("deny_program", "cancel_program"):
        t_deny = time.monotonic()
        decision_val = "denied" if op == "deny_program" else "cancelled"
        lock_dir = _pty_claim_dir("approval_id", key) if value["spec"].get("tool") in ("exec_pty", "write_stdin") else _approval_lock_dir(ROOT, key)
        with locked(lock_dir, wait_seconds=3):
            value = json.loads(path.read_text(encoding="utf-8"))
            if value.get("approved") is True:
                return {"ok": False, "error": "该程序已批准，无法撤销", "status": "approved", "decision": "approved"}
            save(path, {**value, "approved": False, "decision": decision_val})
        saved_meta = value.get("resume") or {}
        tool_name = (
            "office."+value["spec"]["tool"] if value["spec"].get("tool") in ("exec_pty","write_stdin")
            else ("office.python_script" if saved_meta.get("office_script") else "office.code_exec")
        )
        _append_approval_audit(
            tool=tool_name,
            action=op,
            approval_decision=decision_val,
            run_id=_extract_audit_run_id(value, value["spec"].get("run_id")),
            elapsed_ms=(time.monotonic() - t_deny) * 1000.0,
            result={"ok": False, "phase": "cancelled"},
            risk_kind=value.get("risk_kind"),
        )
        return {"ok": True, "status": decision_val, "decision": decision_val, "approval_id": key, "run_id": value["spec"]["run_id"]}
    if op != "approve_program":
        raise ValueError("未知程序确认操作")
    t_approve = time.monotonic()
    if value.get("exact") and (msg.get("remember") or msg.get("trust_project") or msg.get("grant_session_prefix") or msg.get("session_prefix")):
        raise ValueError("该审批只适用于本次程序和目录")
    if msg.get("trust_project") is True:
        root = grantable_project(value["spec"])
        if not can_use_grants() or root is None or (value.get("resume") or {}).get("standalone"):
            raise ValueError("非只读模式下可信任已绑定的项目")
        save(ROOT / "trusted-projects" / (folder_key(root) + ".json"), {"project": str(root)})
    if msg.get("remember") is True:
        template = repeatable(value["spec"])
        if not template or not can_use_grants():
            raise ValueError("非只读模式下可记住当前非交互办公脚本")
        save(ROOT / "remembered" / (signature(template) + ".json"), {"spec": template, "name": value["spec"]["run_id"]})
    granted_prefix = None
    if msg.get("grant_session_prefix") is True or isinstance(msg.get("session_prefix"), str):
        resume_info = value.get("resume") or {}
        if resume_info.get("standalone") or not value["spec"].get("project"):
            raise ValueError("会话级命令前缀授权仅适用于已绑定的工作区")
        target_prefix = msg.get("session_prefix") if isinstance(msg.get("session_prefix"), str) else value.get("suggested_prefix")
        if msg.get("session_key"):
            grant_keys = [msg.get("session_key")]
        else:
            grant_keys = candidate_session_keys({
                "session_key": resume_info.get("session_key"),
                "session_keys": resume_info.get("session_keys"),
                **(resume_info.get("args") if isinstance(resume_info.get("args"), dict) else {}),
            })
        grant_res = None
        for sk in grant_keys:
            res = grant_session_prefix(sk, value["spec"]["project"], target_prefix)
            if grant_res is None:
                grant_res = res
        granted_prefix = grant_res["prefix"]
    if value["spec"].get("tool") in ("exec_pty","write_stdin"):
        with locked(_pty_claim_dir("approval_id", key), wait_seconds=3):
            value = json.loads(path.read_text(encoding="utf-8"))
            if value.get("decision") in ("denied", "cancelled"):
                return {"ok": False, "resume": {"ok": False, "phase": "cancelled", "run_id": value["spec"]["run_id"],
                                                "decision": value["decision"]}}
            newly_approved = not value.get("approved")
            if newly_approved:
                value = {**value, "approved": True, "decision": "approved"}
                save(path, value)
            resume_payload = resume_approved(value)
            if newly_approved:
                _append_approval_audit(
                    tool="office."+value["spec"]["tool"],
                    action="approve_program",
                    approval_decision="approved",
                    run_id=_extract_audit_run_id(value, value["spec"].get("run_id")),
                    elapsed_ms=(time.monotonic() - t_approve) * 1000.0,
                    result=resume_payload,
                    risk_kind=value.get("risk_kind"),
                )
            return {"ok": True, "resume": resume_payload, **({"session_prefix_granted": granted_prefix} if granted_prefix else {})}
    lock_dir = _approval_lock_dir(ROOT, key)
    with locked(lock_dir, wait_seconds=3):
        value = json.loads(path.read_text(encoding="utf-8"))
        if value.get("decision") in ("denied", "cancelled"):
            return {"ok": False, "resume": {"ok": False, "phase": "cancelled", "run_id": value["spec"]["run_id"],
                                            "decision": value["decision"]}}
        if value.get("resume_result") is not None:
            return {"ok": True, "resume": value["resume_result"]}
        repl_state = _repl_receipt_state(value)
        if repl_state is not None:
            return {"ok": isinstance(repl_state, _ReplStillRunning), "resume": repl_state}
        if value.get("dispatch_state") == "started":
            if _is_dispatch_active(value):
                return {"ok": True, "resume": {"ok": False, "phase": "working", "run_id": value["spec"]["run_id"], "message": "已批准的程序正在运行"}}
            # Dead dispatcher PID or exceeded stale TTL: auto-recover instead of permanent deadlock.
            value = {
                **value,
                "approved": True,
                "decision": "approved",
                "recovered_from_stale_dispatch": True,
                "previous_dispatch_state": "failed_stale",
                "stale_recovered_at": time.time(),
                **_dispatch_claim_fields(value),
            }
            save(path, value)
        else:
            value = {**value, "approved": True, "decision": "approved", **_dispatch_claim_fields(value)}
            save(path, value)
    dispatch_saved = False
    try:
        try:
            result = resume_approved(value)
            if isinstance(result, _ReplStillRunning):
                dispatch_saved = True
                _append_approval_audit(tool="office.python_script", action="approve_program", approval_decision="approved",
                                       run_id=value["spec"]["run_id"], elapsed_ms=(time.monotonic()-t_approve)*1000, result=result)
                return {"ok": True, "resume": result}
        except Exception as error:
            result = {"ok": False, "phase": "needs_review", "run_id": value["spec"]["run_id"], "error": str(error)[:500]}
        with locked(lock_dir, wait_seconds=6):
            latest = json.loads(path.read_text(encoding="utf-8"))
            if value["spec"].get("repl_owner") and latest.get("resume_result") is not None:
                result = latest["resume_result"]
            save(
                path,
                {
                    **latest,
                    "approved": True,
                    "decision": "approved",
                    "dispatch_state": "done",
                    "dispatch_finished_at": time.time(),
                    "resume_result": result,
                },
            )
            dispatch_saved = True
    finally:
        if not dispatch_saved:
            try:
                with locked(lock_dir, wait_seconds=3):
                    latest = json.loads(path.read_text(encoding="utf-8"))
                    if latest.get("dispatch_state") == "started" and latest.get("dispatch_pid") == os.getpid():
                        save(path, {**latest, "dispatch_state": "failed_stale", "dispatch_failed_at": time.time()})
            except Exception:
                pass
    saved_meta = value.get("resume") or {}
    is_office_script = bool(saved_meta.get("office_script")) if "office_script" in saved_meta else bool("script" in value["spec"] and value["spec"].get("language") is None)
    _append_approval_audit(
        tool="office.python_script" if is_office_script else "office.code_exec",
        action="approve_program",
        approval_decision="approved",
        run_id=_extract_audit_run_id(value, value["spec"].get("run_id")),
        elapsed_ms=(time.monotonic() - t_approve) * 1000.0,
        result=result,
        risk_kind=value.get("risk_kind"),
        policy_mode=result.get("policy_mode") if isinstance(result, dict) else None,
    )
    return {"ok": True, "resume": result, **({"session_prefix_granted": granted_prefix} if granted_prefix else {})}


def _main_isolated():
    proto_fd = os.dup(sys.stdout.fileno())
    try:
        os.set_inheritable(proto_fd, False)
    except OSError:
        pass
    try:
        if sys.stderr is not None:
            os.dup2(sys.stderr.fileno(), 1)
            sys.stdout = sys.stderr
    except (OSError, AttributeError, ValueError):
        pass
    with os.fdopen(proto_fd, "wb", buffering=0) as proto_out:
        payload = (json.dumps(handle(json.load(sys.stdin.buffer)), ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
        proto_out.write(payload)
        proto_out.flush()


if __name__ == "__main__":
    _main_isolated()
