"""Resolve visible Edge records, check a draft and publish a verified project recipe."""
import ctypes
import hashlib
import json
import os
import re
import struct
import tempfile
import time
from contextlib import contextmanager, ExitStack
from contextvars import ContextVar
from pathlib import Path
from urllib.parse import urlsplit

from project_space import is_credential_path, current_root, state_directory, within
from record_flow import resolve_record
from reports import bounded_output, checked, input_path
from web_form import field_value

_PRIVATE_ATTACHMENT_NAME = re.compile(
    r"身份证|护照|社保卡|个人资料|(?:^|[ ._-])(?:passport|social[ _-]security|personal[ _-]profile)(?:[ ._-]|$)|"
    r"\.(?:pem|key|pfx|p12|kdbx)$|^(?:credentials\.json|cookies|login data|web data|local state)$", re.I)

_BROWSER_INSTANCE_UUID_RE = re.compile(r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$", re.IGNORECASE)
_TAB_SESSION_INSTANCE_RE = re.compile(r"^tab:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):", re.IGNORECASE)
_SAFE_RUN_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{1,128}$")
current_browser_instance = ContextVar("current_browser_instance", default=None)


def _normalize_browser_instance(value):
    if isinstance(value, str):
        cleaned = value.strip().lower()
        if _BROWSER_INSTANCE_UUID_RE.fullmatch(cleaned):
            return cleaned
    return None


def _browser_instance_from_run_id(run_id):
    if not isinstance(run_id, str):
        return None
    rid = run_id.strip()
    if not rid or not _SAFE_RUN_ID_RE.fullmatch(rid) or rid.endswith("."):
        return None
    run_dir = state_directory() / ".runs" / rid
    for fname in ("owner.json", "manifest.json"):
        path = run_dir / fname
        if not path.is_file():
            continue
        try:
            doc = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        if isinstance(doc, dict):
            inst = _normalize_browser_instance(doc.get("browser_instance") or doc.get("browserInstance"))
            if inst:
                return inst
    return None


def resolve_browser_instance(source=None):
    """Resolve calling session's browser_instance UUID from explicit args, tab session key,
    RunJournal (.runs/<run_id>), active ContextVar scope, or GEMINI_OFFICE_BROWSER_INSTANCE."""
    if isinstance(source, str):
        direct = _normalize_browser_instance(source)
        if direct:
            return direct
        match = _TAB_SESSION_INSTANCE_RE.match(source.strip())
        if match:
            return match.group(1).lower()
    elif isinstance(source, dict):
        for key in ("_browser_instance", "browser_instance", "browserInstance"):
            inst = _normalize_browser_instance(source.get(key))
            if inst:
                return inst
        for key in ("_chat_session_id", "chat_session_id", "chatSessionId", "_verify_session"):
            raw_s = source.get(key)
            if isinstance(raw_s, str):
                match = _TAB_SESSION_INSTANCE_RE.match(raw_s.strip())
                if match:
                    return match.group(1).lower()
        for key in ("_run_id", "run_id", "runId"):
            inst = _browser_instance_from_run_id(source.get(key))
            if inst:
                return inst
    scoped = _normalize_browser_instance(current_browser_instance.get())
    if scoped:
        return scoped
    return _normalize_browser_instance(os.environ.get("GEMINI_OFFICE_BROWSER_INSTANCE"))


@contextmanager
def browser_instance_scope(source=None):
    inst = resolve_browser_instance(source)
    if not inst:
        yield None
        return
    token = current_browser_instance.set(inst)
    try:
        yield inst
    finally:
        current_browser_instance.reset(token)

PIPE_IO_TIMEOUT = 85.0
MAX_PIPE_REPLY_BYTES = 16 * 1024 * 1024
SOFT_PIPE_REPLY_BYTES = 4 * 1024 * 1024
READ_ONLY_WORK_PAGE_ACTIONS = frozenset({
    "tabs",
    "diagnostics",
    "snapshot",
    "screenshot",
    "extract",
    "network",
    "downloads",
    "status",
    "watch_download",
    "wait_until_settled",
})
READ_ONLY_BROWSE_ACTIONS = frozenset({"observe", "controls"})


def _is_readonly_browser_task(task):
    if not isinstance(task, dict):
        return False
    op = task.get("op")
    if op == "record":
        return True
    if op == "work_page" and task.get("action") in READ_ONLY_WORK_PAGE_ACTIONS:
        return True
    if op == "browse" and task.get("action") in READ_ONLY_BROWSE_ACTIONS:
        return True
    return False


def _truncate_large_reply(payload, soft_limit=SOFT_PIPE_REPLY_BYTES):
    """Compact oversized (>soft_limit) JSON replies so paging/gateway handles them cleanly instead of failing."""
    if not isinstance(payload, dict):
        return payload
    try:
        raw_len = len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    except Exception:
        return payload
    if raw_len <= soft_limit:
        return payload
    out = dict(payload)
    # Trim bulky text / table / control fields progressively while preserving structure and _image.
    def trim_obs(obj):
        if not isinstance(obj, dict):
            return
        if isinstance(obj.get("text"), str) and len(obj["text"]) > 120000:
            obj["text"] = obj["text"][:120000]
            obj["text_truncated"] = True
        if isinstance(obj.get("main_text"), str) and len(obj["main_text"]) > 120000:
            obj["main_text"] = obj["main_text"][:120000]
            obj["text_truncated"] = True
        if isinstance(obj.get("frames"), list):
            for fr in obj["frames"]:
                trim_obs(fr)
        if isinstance(obj.get("tables"), list) and len(obj["tables"]) > 6:
            obj["tables"] = obj["tables"][:6]
            obj["truncated"] = True
        if isinstance(obj.get("items"), list) and len(obj["items"]) > 200:
            obj["items"] = obj["items"][:200]
            obj["truncated"] = True
        if isinstance(obj.get("controls"), list) and len(obj["controls"]) > 220:
            obj["controls"] = obj["controls"][:220]
            obj["truncated"] = True
    trim_obs(out)
    if isinstance(out.get("observation"), dict):
        trim_obs(out["observation"])
    if isinstance(out.get("snapshot"), dict):
        trim_obs(out["snapshot"])
    out["response_truncated"] = True
    return out


def check_attachment_path(path, source_name):
    checked(not is_credential_path(path, include_dotenv=True) and
            not _PRIVATE_ATTACHMENT_NAME.search(path.name) and not _PRIVATE_ATTACHMENT_NAME.search(source_name),
            "禁止上传凭据、密钥或浏览器配置敏感文件")


@contextmanager
def verified_artifact(spec):
    import win32con
    import win32file
    from worker import job_root, read_json, DESKTOP
    from reports import digest, resolved
    from received_files import is_document
    checked(isinstance(spec,dict) and set(spec)=={"job_id","filename"} and
            isinstance(spec["filename"],str) and Path(spec["filename"]).name==spec["filename"], "上传成品需要原作业和文件名")
    record=read_json(job_root(spec["job_id"])/"report.json")
    item=next((v for v in record.get("outputs",[]) if v["filename"]==spec["filename"]),None)
    checked(record.get("phase")=="verified" and item and is_document(item["filename"]), "请选择已核验的办公成品")
    path=resolved(str(Path(record["folder"])/item["filename"]),DESKTOP)
    check_attachment_path(path, spec["filename"])
    checked(path.is_file(), "成品路径已变化")
    handle=win32file.CreateFile(str(path),win32con.GENERIC_READ,win32con.FILE_SHARE_READ,None,win32con.OPEN_EXISTING,0,None)
    try:
        checked(path.stat().st_size==item["bytes"] and digest(path)==item["sha256"], "成品已更改，请重新核验后上传")
        yield {k:item[k] for k in ("filename","bytes","sha256")}|{"path":str(path)}
    finally:
        handle.Close()


def work_page(args):
    with browser_instance_scope(args), ExitStack() as handles:
        steps=[]
        for step in args.get("steps", []):
            checked(isinstance(step, dict) and "_artifact" not in step, "工作页步骤无效")
            if "artifact" not in step:
                steps.append(step)
                continue
            spec=step["artifact"]
            checked(step.get("action")=="upload" and isinstance(spec,dict) and set(spec)=={"job_id","filename"},
                    "上传成品需要 job_id 和 filename")
            steps.append({**step,"_artifact":handles.enter_context(verified_artifact(spec))})
        task={**args,"op":"work_page"}
        if "steps" in args:
            task["steps"]=steps
        return edge(task)


def _pipe_write_overlapped(handle, payload, io_deadline, on_first_write=None):
    import pywintypes
    import win32event
    import win32file
    import winerror

    view = memoryview(payload)
    offset = 0
    while offset < len(view):
        rem = io_deadline - time.monotonic()
        if rem <= 0:
            raise TimeoutError("浏览器通道写入超时")
        ov = pywintypes.OVERLAPPED()
        ov.hEvent = win32event.CreateEvent(None, True, False, None)
        try:
            err, _ = win32file.WriteFile(handle, view[offset:], ov)
            if err == winerror.ERROR_IO_PENDING:
                wait_rc = win32event.WaitForSingleObject(ov.hEvent, max(1, int(rem * 1000)))
                if wait_rc == win32event.WAIT_TIMEOUT:
                    try:
                        win32file.CancelIo(handle)
                        win32file.GetOverlappedResult(handle, ov, True)
                    except pywintypes.error:
                        pass
                    raise TimeoutError("浏览器通道写入超时")
            written = win32file.GetOverlappedResult(handle, ov, False)
            if written <= 0:
                raise OSError("浏览器通道已断开")
            if offset == 0 and on_first_write is not None:
                on_first_write()
            offset += written
        finally:
            ov.hEvent.Close()


def _pipe_read_exact_overlapped(handle, size, io_deadline):
    import pywintypes
    import win32event
    import win32file
    import winerror

    chunks = bytearray()
    while len(chunks) < size:
        rem = io_deadline - time.monotonic()
        if rem <= 0:
            raise TimeoutError("浏览器通道读取超时")
        need = size - len(chunks)
        buf = win32file.AllocateReadBuffer(need)
        ov = pywintypes.OVERLAPPED()
        ov.hEvent = win32event.CreateEvent(None, True, False, None)
        try:
            try:
                err, _ = win32file.ReadFile(handle, buf, ov)
            except pywintypes.error as exc:
                if exc.winerror in (winerror.ERROR_BROKEN_PIPE, winerror.ERROR_PIPE_NOT_CONNECTED):
                    raise OSError("浏览器通道已断开") from exc
                raise
            if err == winerror.ERROR_IO_PENDING:
                wait_rc = win32event.WaitForSingleObject(ov.hEvent, max(1, int(rem * 1000)))
                if wait_rc == win32event.WAIT_TIMEOUT:
                    try:
                        win32file.CancelIo(handle)
                        win32file.GetOverlappedResult(handle, ov, True)
                    except pywintypes.error:
                        pass
                    raise TimeoutError("浏览器通道读取超时")
            try:
                got = win32file.GetOverlappedResult(handle, ov, False)
            except pywintypes.error as exc:
                if exc.winerror == winerror.ERROR_MORE_DATA:
                    got = len(buf)
                elif exc.winerror in (winerror.ERROR_BROKEN_PIPE, winerror.ERROR_PIPE_NOT_CONNECTED):
                    raise OSError("浏览器通道已断开") from exc
                else:
                    raise
            if got <= 0:
                raise OSError("浏览器通道已断开")
            chunks.extend(buf[:got])
        finally:
            ov.hEvent.Close()
    return chunks


def daily_pipe_name(browser_instance=None, *, context=None):
    base = str(Path(__file__).resolve().parent).upper().encode("utf-8")
    name = "GeminiOfficeBrowser-" + hashlib.sha256(base).hexdigest()[:20].upper()
    directory = "\\\\.\\pipe\\"
    if browser_instance is not None:
        norm = _normalize_browser_instance(browser_instance)
        checked(norm is not None, "浏览器配置标识无效")
        return directory + name + "-" + norm
    propagated = resolve_browser_instance(context)
    if propagated is not None:
        return directory + name + "-" + propagated
    try:
        live = [p for p in os.listdir(directory) if p.lower() == name.lower() or p.lower().startswith(name.lower() + "-")]
    except OSError:
        live = []
    checked(len(live) <= 1, "browser_instance_required：多个浏览器配置在线，请从原任务所在浏览器继续")
    return directory + (live[0] if live else name)


def edge(task, *, io_timeout=PIPE_IO_TIMEOUT, pipe_name=None):
    import pywintypes
    import win32con
    import win32file
    import winerror

    task = dict(task)
    raw_explicit = task.pop("_browser_instance", None)
    legacy_instance = task.pop("browser_instance", None)
    camel_instance = task.pop("browserInstance", None)
    explicit = raw_explicit if raw_explicit is not None else (
        legacy_instance if legacy_instance is not None else camel_instance
    )
    if explicit is not None and not (isinstance(explicit, str) and not explicit.strip()):
        instance = explicit
    else:
        instance = resolve_browser_instance(task)
    pipe = pipe_name if pipe_name is not None else daily_pipe_name(instance, context=task)
    data = json.dumps(task, ensure_ascii=False, allow_nan=False).encode("utf-8")
    checked(len(data) <= 230000, "网页请求过大，请缩小字段范围")
    dispatched = False
    handle = None
    retryable_winerrors = {
        winerror.ERROR_FILE_NOT_FOUND,
        winerror.ERROR_ACCESS_DENIED,
        winerror.ERROR_SHARING_VIOLATION,
        winerror.ERROR_PIPE_BUSY,
        winerror.ERROR_INVALID_PARAMETER,
    }
    try:
        wait_pipe = ctypes.WinDLL("kernel32", use_last_error=True).WaitNamedPipeW
        wait_pipe.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32]
        start = time.monotonic()
        connect_budget = min(14.0, max(0.5, float(io_timeout)))
        deadline = start + connect_budget
        attempt = 0
        while True:
            remaining_ms = max(1, min(12000, int((deadline - time.monotonic()) * 1000)))
            if not wait_pipe(pipe, remaining_ms):
                # Windows returns immediately until the first pipe instance exists.
                # A warm MCP request can now arrive before Edge finishes launching its host.
                if ctypes.get_last_error() == 2 and time.monotonic() - start < min(1.25, connect_budget):
                    time.sleep(0.04)
                    continue
                raise OSError("当前浏览器办公通道未就绪")
            try:
                handle = win32file.CreateFile(
                    pipe,
                    win32con.GENERIC_READ | win32con.GENERIC_WRITE,
                    0,
                    None,
                    win32con.OPEN_EXISTING,
                    win32con.FILE_FLAG_OVERLAPPED,
                    None,
                )
                break
            except pywintypes.error as error:
                # Another worker can win the pipe between WaitNamedPipe and CreateFile.
                if time.monotonic() >= deadline or error.winerror not in retryable_winerrors:
                    raise OSError(str(error)) from error
                attempt += 1
                time.sleep(min(0.08, 0.015 * attempt))
            except OSError as error:
                if time.monotonic() >= deadline or error.errno not in (2, 13, 16, 22):
                    raise
                attempt += 1
                time.sleep(min(0.08, 0.015 * attempt))
        try:
            io_deadline = time.monotonic() + max(0.1, float(io_timeout))
            # P2-27: Only mark dispatched=True AFTER the entire framed request write succeeds on the pipe.
            _pipe_write_overlapped(handle, struct.pack("<I", len(data)) + data, io_deadline)
            dispatched = True
            length, = struct.unpack("<I", _pipe_read_exact_overlapped(handle, 4, io_deadline))
            if length <= 0 or length > MAX_PIPE_REPLY_BYTES:
                return {"ok":False, "status":"response_too_large", "bytes":length,
                        "reason":"浏览器回执超过最大通道限制，请使用 scope、diff_only 或分页参数缩小范围"}
            parsed = json.loads(_pipe_read_exact_overlapped(handle, length, io_deadline))
            if length > 1024 * 1024 - 1024:
                return _truncate_large_reply(parsed)
            return parsed
        finally:
            if handle is not None:
                handle.Close()
    except (OSError, ValueError, struct.error, pywintypes.error):
        if _is_readonly_browser_task(task) or not dispatched:
            return {"ok":False, "status":"needs_browser", "reason":"浏览器办公通道暂未连接"}
        return {"ok":False, "status":"needs_review", "reason":"本次草稿操作已发出，回执未收到；请先按原单号核对已有草稿"}


def text(value, label, limit=256):
    checked(isinstance(value, str) and 0 < len(value) <= limit and value == value.strip()
            and not any(ord(c) < 32 for c in value), label + "需要有效文字")
    return value


def origin(url):
    text(url, "网页地址", 4096)
    parsed = urlsplit(url)
    checked(parsed.scheme in ("http", "https") and parsed.hostname and parsed.username is None
            and parsed.password is None and "\\" not in url, "需要准确的业务页面 HTTP(S) 地址")
    return parsed.scheme + "://" + parsed.netloc.lower()


def skill_path(root, name):
    checked(root is not None, "使用或学习技能需要 project_root")
    checked(isinstance(name, str) and re.fullmatch(r"[\w-]{1,48}", name) and not Path(name).is_reserved(),
            "技能名使用 1–48 个汉字、字母、数字、下划线或短横线")
    return within(root, ".gemini/skills/" + name + "/SKILL.md")


def read_skill(path):
    checked(path.is_file() and path.stat().st_size <= 32000, "找不到已验证的项目流程或文件过大")
    body = path.read_text(encoding="utf-8")
    match = re.search(r"\n<!-- gemini-office-browser-v1 -->\n~~~json\n([^\n]+)\n~~~\s*$", body)
    checked(match, "此名称已有其他技能，请使用已验证的网页流程技能名")
    return json.loads(match[1])


def save_skill(path, name, recipe):
    if path.exists():
        checked(read_skill(path) == recipe, "同名技能已有其他流程，请选新名称")
        return
    body = ("---\nname: " + name + "\ndescription: 按编号查网页记录，关联项目文件并核对草稿\n---\n"
            "调用 office.browser_workflow，传 project_root、skill、source_url 和 target_url。单号用 value，一组单号用 values。"
            "沿用当前任务的网页和单号。遇到表头变化、关联不唯一、单位或来源冲突时，先核实差异。\n"
            "<!-- gemini-office-browser-v1 -->\n~~~json\n"
            + json.dumps(recipe, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n~~~\n")
    checked(len(body.encode("utf-8")) <= 32000, "技能超出保存范围")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf-8") as stream:
        tmp = Path(stream.name)
        stream.write(body)
    try:
        # On Windows rename publishes atomically and refuses an existing destination.
        try:
            os.rename(tmp, path)
        except FileExistsError:
            checked(read_skill(path) == recipe, "同名技能已有其他流程")
    finally:
        tmp.unlink(missing_ok=True)


def validated_draft(draft):
    checked(isinstance(draft, dict) and {"fields", "review"} <= set(draft) <= {"fields", "review", "intent", "form_title"}, "draft 需要 fields 和 review")
    intent = draft.get("intent", "draft")
    checked(intent in ("draft", "submit_record"), "表单操作类型无效")
    title = draft.get("form_title")
    if title is not None:
        checked(intent == "submit_record" and len(text(title, "表单标题", 120)) >= 2,
                "请提供页面显示的完整业务表单名称")
    fields, review = draft["fields"], draft["review"]
    checked(isinstance(fields, list) and 1 <= len(fields) <= 24, "一次可填写 1–24 个字段")
    for field in fields:
        checked(isinstance(field, dict) and not set(field) - {"label", "selector", "column", "source", "unit", "unit_column"}
                and ("label" in field) != ("selector" in field), "字段需要唯一标签或选择器，以及来源列名")
        text(field.get("label", field.get("selector")), "目标控件", 512)
        text(field.get("column"), "来源列")
        checked(type(field.get("source", 0)) is int and 0 <= field.get("source", 0) <= 5, "来源编号应为 0–5")
        checked(("unit" in field) == ("unit_column" in field), "单位与单位列须同时指定")
        if "unit" in field:
            text(field["unit"], "单位", 64)
            text(field["unit_column"], "单位列")
    checked(isinstance(review, dict) and set(review) == {"button", "result_selector", "success_text"}, "需要草稿按钮、回执区域和成功文字前缀")
    label = text(review["button"], "草稿核对按钮", 64)
    if intent == "submit_record":
        named = re.fullmatch(r"(?:提交|保存|确认|发布)(?:报销单|工单|请假申请|采购申请|入库单|出库单|申请单)|(?:submit|confirm|apply) (?:expense report|work order|leave request|purchase request)", label, re.I)
        scoped = title and re.match(r"(?:提交|保存|暂存|确认|发布|送审|送财务复核|归档|登记|完成|签收|标记|submit\b|save\b|confirm\b|apply\b|publish\b|register\b|archive\b|complete\b|mark\b)", label, re.I)
        if scoped and re.search(r"删除|付款|支付|转账|永久|授权|\b(?:delete|pay|transfer|grant)\b", label, re.I):
            scoped = False
        checked(named or scoped, "请指定实际提交按钮。送审、保存并提交等按钮还需要 form_title")
    else:
        checked(re.fullmatch(r"保存草稿|暂存(?:草稿)?|save draft|(?:核对|校验|检查|验证|预览|确认)(?:草稿)?|(?:草稿)(?:核对|校验|检查|验证|预览|暂存)|(?:check|validate|review|preview|apply|confirm)(?: draft)?", label, re.I),
                "请选择页面上的草稿核对、预览或保存草稿按钮")
    text(review["result_selector"], "回执区域", 512)
    text(review["success_text"], "成功回执前缀")
    return fields, review


def validate_links(plan, root, desktop):
    joins = plan.get("joins", [])
    checked(isinstance(joins, list) and len(joins) <= 5, "最多关联五份本地表")
    for join in joins:
        checked(isinstance(join, dict) and "path" in join and not set(join) -
                {"path", "sheet", "header_row", "source", "from", "key", "fields"}, "关联规则需要文件与实际关联列")
        if root:
            path = input_path(join["path"], desktop)
            if path.is_relative_to(root):
                join["path"] = path.relative_to(root).as_posix()
    checks = plan.get("checks", [])
    checked(isinstance(checks, list) and len(checks) <= 16, "最多核对 16 对来源字段")
    for pair in checks:
        checked(isinstance(pair, dict) and set(pair) == {"left", "right"}, "比对需要两侧来源")
        for ref in pair.values():
            checked(isinstance(ref, dict) and "column" in ref and not set(ref) - {"source", "column"},
                    "比对规则须引用实际来源列")
            text(ref["column"], "比对列")


def linked_sources(record, key, value, plan, desktop):
    found = resolve_record({"source":{"browser_row":record["values"]}, "key":key, "value":value,
                            "joins":plan.get("joins", [])}, desktop)
    if not found["ok"]:
        return found
    sources = found["sources"]
    sources[0].update(url=record["url"], table=record["table"], scope="rendered_table")
    sources[0]["records"][0].update(status="unique", count=1, rows=[record["row"]])
    for pair in plan.get("checks", []):
        left, right = (field_value(ref, sources)[0] for ref in (pair["left"], pair["right"]))
        checked(left == right, f"来源字段不一致：{pair['left']['column']} / {pair['right']['column']}")
    return found


def draft_values(fields, sources):
    mapped = []
    for f in fields:
        if "unit" in f:
            unit, _ = field_value({"source":f.get("source", 0), "column":f["unit_column"]}, sources)
            checked(unit == f["unit"], "单位与规则不一致：" + f["unit_column"])
        val, _ = field_value(f, sources)
        mapped.append({**{k:f[k] for k in ("selector", "label") if k in f}, "value":val})
    return mapped


def batch_receipt(value, result):
    if "draft" not in result:
        return {"value":value, "sources":result["sources"]}
    draft = result["draft"]
    item = {"value":value, "status":draft["status"], "matched_fields":draft["matched_fields"],
            "rows":[source["records"][0]["rows"][0] for source in result["sources"]]}
    for field in ("receipt_sha256", "verified_at"):
        if field in draft:
            item[field] = draft[field]
    if "receipt" in draft:
        item["receipt"] = draft["receipt"][:512]
        if len(draft["receipt"]) > 512:
            item["receipt_truncated"] = True
    return item


def _is_cancelled_message(msg):
    text_msg = str(msg or "").strip()
    return text_msg.lower().startswith("cancelled") or "已取消" in text_msg


def _normalized_result_status(obj, default="needs_review"):
    if isinstance(obj, dict):
        st = obj.get("status")
        if st:
            return st
        if obj.get("phase") == "cancelled":
            return "cancelled"
        if _is_cancelled_message(obj.get("reason") or obj.get("error")):
            return "cancelled"
    return default


def run_batch(values, process, has_draft):
    completed = []
    result_bytes = 0
    # Leave the outer MCP deadline room for an in-flight browser operation and its reply.
    deadline = time.monotonic() + 45
    for i, value in enumerate(values):
        if i and time.monotonic() >= deadline:
            return {"ok":False, "status":"continue_batch", "completed":completed, "remaining":values[i:]}
        try:
            row = process(value)
        except (OSError, ValueError, KeyError, TypeError) as error:
            msg = str(error)[:600]
            status = "cancelled" if _is_cancelled_message(msg) else "needs_review"
            row = {"ok":False, "status":status, "error":msg}
        if not row["ok"]:
            detail = row.get("draft", row)
            row_status = _normalized_result_status(row, _normalized_result_status(detail, "needs_review"))
            return {"ok":False, "status":row_status, "completed":completed,
                    "failed":{"value":value, "reason":detail.get("reason") or detail.get("error") or "核对未完成"},
                    **({"next":detail["next"]} if detail.get("next") else {}),
                    "remaining":values[i+1:]}
        item = batch_receipt(value, row)
        if not has_draft:
            result_bytes += len(json.dumps(item, ensure_ascii=False).encode("utf-8"))
            if completed and result_bytes > 85000:
                return {"ok":False, "status":"continue_batch", "completed":completed, "remaining":values[i:],
                        "reason":"回执已达到一次返回上限，剩余单号可分批或单独读取"}
        completed.append(item)
    return {"ok":True, "status":"verified" if has_draft else "matched", "completed":completed}


def browser_workflow(args, desktop, browser=edge):
    args = dict(args)
    raw_explicit = args.pop("_browser_instance", None)
    legacy_instance = args.pop("browser_instance", None)
    camel_instance = args.pop("browserInstance", None)
    inferred_instance = resolve_browser_instance(args)
    args.pop("_chat_session_id", None)
    args.pop("_run_id", None)
    explicit = raw_explicit if raw_explicit is not None else (
        legacy_instance if legacy_instance is not None else camel_instance
    )
    if explicit is not None and not (isinstance(explicit, str) and not explicit.strip()):
        instance = explicit
    else:
        instance = inferred_instance
    if instance:
        base_browser = browser
        def browser(task):
            return base_browser({**task, "_browser_instance": instance})
    with browser_instance_scope(instance):
        return _run_browser_workflow(args, desktop, browser)


def _run_browser_workflow(args, desktop, browser):
    request = args.pop("_executor_request", None)
    if request is not None:
        checked(isinstance(request, str) and re.fullmatch(r"[0-9a-f-]{36}", request), "无效的执行编号")
        marker = state_directory() / ".rpc-cancellations" / request
        send = browser
        def browser(task):
            checked(not marker.exists(), "cancelled：此批次已取消")
            return send(task)
    if "browse" in args:
        checked(not (set(args)-{"source_url","source_tab","source_frame","browse"}), "网页查询操作请单独传 browse")
        address = args["source_url"]
        origin(address)
        spec = args["browse"]
        checked(isinstance(spec,dict) and not (set(spec)-{"action","button","region","scope","filters","request_id"}), "网页查询参数无效")
        action = spec.get("action")
        checked(action in ("observe","controls","search","filter","next","previous","export","tab","expand","details","refresh","reset","sort"), "不支持的业务按钮动作")
        for selector in ("region","scope"):
            if selector in spec: text(spec[selector],"区域选择器",350)
        if action in ("tab","expand","sort"): text(spec.get("button"),"控件的实际可见名称",160)
        if action not in ("observe","controls"):
            checked(isinstance(spec.get("request_id"),str) and re.fullmatch(r"[A-Za-z0-9_-]{1,80}",spec["request_id"]), "请给这一次操作一个固定 request_id")
        filters = spec.get("filters", [])
        checked(isinstance(filters,list) and len(filters)<=12 and (action in ("search","filter") or not filters),"只有查询和筛选可填写条件")
        for item in filters:
            checked(isinstance(item,dict) and set(item) in ({"label","value"},{"selector","value"}) and
                    isinstance(item["value"],str) and len(item["value"])<=300, "筛选条件需给 label 或 selector，以及文本 value")
            text(item.get("label") or item.get("selector"),"筛选控件",350)
        task={"op":"browse","url":address,"tabId":args.get("source_tab"),**spec}
        if args.get("source_frame"): task["frame_selector"]=text(args["source_frame"],"同源框架",350)
        try:
            result=browser(task)
        except ValueError as error:
            msg=str(error)[:600]
            if _is_cancelled_message(msg):
                return bounded_output({"ok":False, "status":"cancelled", "reason":msg})
            raise
        if isinstance(result, dict) and not result.get("ok") and not result.get("status") and result.get("phase") == "cancelled":
            result={**result, "status":"cancelled"}
        if result.get("status")=="needs_browser":
            result={**result,"next":"可用 office.browser({action:'snapshot'}) 读取业务页。要填写或点击，请在扩展面板启用本站或用 office.browser 打开后台工作页。"}
        return bounded_output(result)
    grouped = "values" in args
    checked(grouped != ("value" in args), "请选择一个 value 或一组 values")
    values = args["values"] if grouped else [args["value"]]
    checked(isinstance(values, list) and 1 <= len(values) <= 12, "一次处理 1–12 个单号")
    for value in values:
        text(value, "业务编号")
    checked(len(set(values)) == len(values), "本批含有重复单号，请每个编号只传一次")

    root = current_root.get()
    name, learn = args.get("skill"), args.get("learn_as")
    address, target = args["source_url"], args.get("target_url")
    site, target_site = origin(address), origin(target) if target is not None else None
    plan = {k: args[k] for k in ("key", "table", "joins", "checks", "draft") if k in args}
    path = skill_path(root, learn) if learn is not None else None
    saved = None
    if name is not None:
        checked(not plan and path is None, "复用已验证技能时只传本轮单号和页面位置")
        saved = read_skill(skill_path(root, name))
        checked(saved["source_site"] == site and saved["target_site"] == target_site, "当前站点与技能记录不符")
        plan = saved["plan"]
    key = text(plan.get("key"), "编号列")
    validate_links(plan, root, desktop)
    draft = plan.get("draft")
    checked((target is not None) == (draft is not None), "目标页与草稿规则须同时提供")
    checked(not path or draft, "成功核对草稿后才能学习流程")
    fields, review = validated_draft(draft) if draft is not None else (None, None)
    existing = read_skill(path) if path and path.exists() else None
    recipe = saved
    source = {"op":"record", "url":address, "tabId":args.get("source_tab"), "table":plan.get("table"), "key":key}
    if args.get("source_frame"): source["frame_selector"]=text(args["source_frame"],"来源同源框架",350)

    # Bulk reads see one DOM snapshot. Each draft reads its own current row and files before writing.
    snapshot = {}
    batch = {}
    if grouped and draft is None:
        try:
            page = browser({**source, "value":values[0], "values":values})
        except ValueError as error:
            msg = str(error)[:600]
            if _is_cancelled_message(msg):
                return bounded_output({"ok":False, "status":"cancelled", "completed":[], "remaining":values, "reason":msg})
            raise
        if "records" in page:
            snapshot = {r["key"]:{**r, "url":page["url"], "table":page["table"]} for r in page["records"]}
        elif page.get("status") != "split_read":
            snapshot[values[0]] = page  # A 1.5 browser can still read one number at a time.
    elif grouped:
        identity = [str(root), address, target, args.get("source_tab"), args.get("target_tab"), plan, values]
        raw = json.dumps(identity, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        batch["batch"] = hashlib.sha256(raw).hexdigest()

    def process(value):
        nonlocal recipe
        record = snapshot[value] if value in snapshot else browser({**source, "value":value})
        if not record.get("ok"):
            if not record.get("status") and record.get("phase") == "cancelled":
                record = {**record, "status": "cancelled"}
            if record.get("status") == "needs_browser":
                return {**record, "next":"如果当前会话已有权读取该业务标签页，直接使用 office.browser({action:'snapshot'}) 或 office.browser({action:'extract',table:true}) 核对实际表头与该编号。用 office.resolve_record 的 source.browser_row 和原 joins 继续联查。"}
            return record
        if recipe is None:
            recipe = {"plan":plan, "source_site":site, "target_site":target_site,
                      "headers":list(record["values"]), "table":record["table"]}
            checked(existing is None or existing == recipe, "同名技能已有其他流程，请选新名称")
        else:
            checked(set(record["values"]) == set(recipe["headers"]) and record["table"] == recipe["table"],
                    "网页表头或表名已变化，请复核项目技能")
        found = linked_sources(record, key, value, plan, desktop)
        if not found["ok"] or draft is None:
            return found
        mapped = draft_values(fields, found["sources"])
        submit = draft.get("intent") == "submit_record"
        if submit:
            checked(any(field.get("source",0)==0 and field["column"]==key for field in fields), "提交前须把来源单号映射到目标表单并回读")
        frame={"frame_selector":text(args["target_frame"],"草稿同源框架",350)} if args.get("target_frame") else {}
        result = browser({"op":"draft", "url":target, "tabId":args.get("target_tab"), "fields":mapped, **frame,
                          "review":review, "submit_record":submit, "form_title":draft.get("form_title"), "identity":[site,record["table"],key,value], **batch})
        if result.get("status") == "needs_browser":
            result = {**result, "next":"可用 office.browser({action:'snapshot'}) 核对已有回执。填写或点击请在扩展面板打开后台工作页或使用 office.browser，再用原单号续办。"}
        found.update(ok=result["ok"], status=_normalized_result_status(result, "needs_review"), draft=result)
        return found

    if grouped:
        result = run_batch(values, process, draft is not None)
    else:
        try:
            result = process(values[0])
        except ValueError as error:
            msg = str(error)[:600]
            if _is_cancelled_message(msg):
                return bounded_output({"ok":False, "status":"cancelled", "reason":msg})
            raise
    if result.get("ok") and result.get("status") == "verified" and path:
        try:
            save_skill(path, learn, recipe)
            result["skill_document"] = path.relative_to(root).as_posix()
        except (OSError, ValueError) as error:
            result["skill_error"] = str(error)
    return bounded_output(result)
