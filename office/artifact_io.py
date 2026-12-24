"""Verified local publication and retry handling shared by office and Windows tools."""
import datetime as dt
import os
import re
import tempfile
import time
import uuid
from pathlib import Path

from project_space import access_revision, is_revision_downgraded, local_path, ordinary_path, state_directory, workstation_mode
from reports import checked, digest, resolved


def work_path(value, desktop):
    checked(isinstance(value, str) and value.strip(), "需要本机文件或文件夹路径")
    low = value.lower()
    if low.startswith("desktop:"):
        rel = value[8:].lstrip("/\\") or "."
        local_path(rel)
        path = (desktop / rel).resolve()
        checked(path.is_relative_to(desktop), "desktop: 路径超出桌面")
        return ordinary_path(path)
    if low.startswith("downloads:"):
        from received_files import downloads_folder
        rel = value[10:].lstrip("/\\") or "."
        local_path(rel)
        dl = downloads_folder().resolve()
        path = (dl / rel).resolve()
        checked(path.is_relative_to(dl), "downloads: 路径超出下载目录")
        return ordinary_path(path)
    local_path(value.split(":", 1)[1].lstrip("/\\") or "."
               if low.startswith("project:") else value)
    return resolved(value, desktop)


def check_write(revision=None):
    checked(workstation_mode() != "readonly", "当前电脑权限为只读")
    stop_file = Path(__file__).resolve().parents[1] / "desktop-stop.txt"
    try:
        stop_file.stat()
        stopped = True
    except FileNotFoundError:
        stopped = False
    except OSError:
        stopped = True
    checked(not stopped, "桌面操作已急停")
    checked(revision is None or not is_revision_downgraded(revision, access_revision()), "执行期间桌面权限已改变")


def publish(target, produce, verify=None, *, precomputed_sha256=None, overwrite=True):
    """Produce beside the destination. Independently verify bytes before and after replacement."""
    from worker import locked
    from project_space import folder_key
    from code_project import file_version, replace_with_backup
    checked(type(overwrite) is bool, "overwrite 需要布尔值")
    revision = access_revision()
    check_write(revision)
    target = ordinary_path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    if precomputed_sha256 is not None:
        checked(
            isinstance(precomputed_sha256, str) and bool(re.fullmatch(r"[0-9a-fA-F]{64}", precomputed_sha256)),
            "预计算 SHA-256 格式无效",
        )
        precomputed_sha256 = precomputed_sha256.lower()
    with locked(state_directory() / ".publish-locks" / folder_key(target), wait_seconds=5):
        original = file_version(target)
        if not overwrite and original is not None:
            raise ValueError(f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
        with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".gemini-", suffix=target.suffix, delete=False) as stream:
            staging = Path(stream.name)
        backup = None
        replaced = False
        try:
            produce(staging)
            stamp = precomputed_sha256 if precomputed_sha256 is not None else digest(staging)
            staged_version = file_version(staging)
            if original is not None:
                checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
                checked(target.is_file(), "目标不是普通文件")
                suffix = dt.datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:8]
                backup = target.with_name(target.name + "." + suffix + ".bak")
            check_write(revision)
            for attempt in range(6):
                try:
                    checked(file_version(target) == original, "原文件在发布过程中发生变化")
                    if backup is not None:
                        replace_with_backup(target, staging, backup)
                    elif os.name == "nt":
                        os.rename(staging, target)
                    else:
                        os.link(staging, target)
                    replaced = True
                    break
                except FileExistsError:
                    raise ValueError(f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}") from None
                except PermissionError as exc:
                    if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                        raise
                    time.sleep(0.015 * (attempt + 1))
            if backup is not None:
                checked(file_version(backup) == original, "原文件在发布过程中发生变化")
            readback = {"path": str(target), "bytes": target.stat().st_size, "sha256": digest(target)}
            checked(file_version(target) == staged_version and readback["sha256"] == stamp, "落盘文件独立读取的 SHA-256 不一致")
            if verify:
                readback.update(verify(target))
                checked(file_version(target) == staged_version, "文件在核验过程中发生变化")
                return {"path": str(target), "verified_readback": readback,
                        **({k: readback[k] for k in ("width", "height") if k in readback}),
                        **({"backup": str(backup)} if backup else {})}
            return {**readback, **({"backup": str(backup)} if backup else {})}
        except Exception:
            if replaced and file_version(target) == staged_version:
                if backup is not None and backup.is_file():
                    os.replace(backup, target)
                elif backup is None:
                    target.unlink(missing_ok=True)
            raise
        finally:
            staging.unlink(missing_ok=True)


def action_ticket(tool, request_id, session=None):
    from worker import canonical_digest
    checked(isinstance(request_id, str) and re.fullmatch(r"[\w-]{1,80}", request_id), "请求编号无效")
    identity = [tool, request_id]
    if session and session != "default":
        identity.append(session)
    return state_directory() / ".local-actions" / canonical_digest(identity) / "receipt.json"


def dispatch_ticket(tool, args):
    request_id, session = args.get("request_id"), args.get("_action_session")
    ticket = action_ticket(tool, request_id, session)
    if session and session != "default" and not ticket.exists() and action_ticket(tool, request_id).is_file():
        return ticket, {"ok": False, "phase": "needs_review", "reason": "legacy_unscoped_receipt",
                        "request_id": request_id, "error": "旧回执缺少所属对话，需要先核对目标文件"}
    return ticket, None


def read_action_receipt(tool, args):
    """Look up an exact dispatch without creating state or acquiring the write lock."""
    from worker import canonical_digest, read_json
    request_id = args.get("request_id")
    ticket, conflict = dispatch_ticket(tool, args)
    if conflict:
        return conflict
    try:
        prior = read_json(ticket)
    except FileNotFoundError:
        return {"ok": False, "phase": "status_unknown", "request_id": request_id, "error": "未找到这个请求的派发回执"}
    if prior.get("signature") != canonical_digest(args):
        return {"ok": False, "phase": "request_mismatch", "request_id": request_id, "error": "请求编号与原参数不匹配"}
    if "result" not in prior:
        return {"ok": False, "phase": "needs_review", "dispatch_state": "possibly_dispatched",
                "request_id": request_id, "error": "原请求已登记，派发结果待核对"}
    return prior["result"]


def write_once(tool, args, action, *, receipt_fields=None):
    """A crash after dispatch leaves an in-doubt receipt; another call cannot repeat the action."""
    from worker import atomic_json, canonical_digest, locked, read_json
    check_write()
    raw_request_id = args.get("request_id")
    if raw_request_id is None or raw_request_id == "":
        # Without a caller-supplied request_id, replay cannot occur; skip .local-actions lock/ledger churn.
        return dict(action())
    request_id = raw_request_id
    ticket, conflict = dispatch_ticket(tool, args)
    if conflict:
        return conflict
    signature = canonical_digest(args)
    with locked(ticket.parent, wait_seconds=10):
        if ticket.exists():
            prior = read_json(ticket)
            checked(prior["signature"] == signature, "请求编号已绑定另一组参数")
            checked("result" in prior, "needs_review：原请求已派发，请先核对现场")
            return {**prior["result"], "replayed": True}
        atomic_json(ticket, {"signature": signature, "phase": "running"})
        try:
            record = {**action(), "request_id": request_id}
        except Exception as exc:
            atomic_json(ticket, {"signature": signature, "result": {"ok": False, "phase": "needs_review",
                        "request_id": request_id, "error": str(exc)[:400]}})
            raise
        # Avoid retaining clipboard text and image payloads in the persistent action ledger.
        durable = {k: v for k, v in record.items() if k not in ("_image", "text", "html", "rtf", "ocr_text", "files_clipboard")
                   and (receipt_fields is None or k == "request_id" or k in receipt_fields)}
        atomic_json(ticket, {"signature": signature, "result": durable})
        return record
