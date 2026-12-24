"""Persistent task plan state (Codex update_plan equivalent) under <office-jobs>/.plans/."""
import datetime as dt
import hashlib
import json
import os
import re
import tempfile
import time
import uuid
from pathlib import Path

from job_lock import locked
from project_space import current_root, folder_key, state_directory, workstation_mode


VALID_STATUSES = ("pending", "in_progress", "completed", "waiting", "blocked", "skipped", "failed")
WORKING_MEMORY_LIST_KEYS = ("constraints", "decisions", "dead_ends", "key_findings")
SAFE_RUN_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{1,80}$")
STATUS_ALIASES = {
    "done": "completed",
    "complete": "completed",
    "finished": "completed",
    "todo": "pending",
    "queued": "pending",
    "running": "in_progress",
    "active": "in_progress",
    "working": "in_progress",
}
MAX_STEPS = 256


def _now_iso():
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def _plans_dir():
    return state_directory() / ".plans"


def _normalize_chat_key(raw):
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return "default"
    if not isinstance(raw, str) or len(raw) > 256 or "\0" in raw:
        raise ValueError("chat_key 需要 1–256 个字符的字符串")
    return raw.strip()


def _normalize_run_id(raw):
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None
    if not isinstance(raw, str) or len(raw) > 128 or "\0" in raw:
        raise ValueError("run_id 需要 1–128 个字符的字符串")
    return raw.strip()


def _normalize_fallback_keys(raw):
    if raw is None:
        return []
    if isinstance(raw, str):
        return [_normalize_chat_key(raw)] if raw.strip() else []
    if isinstance(raw, list):
        out = []
        for item in raw[:8]:
            if isinstance(item, str) and item.strip():
                out.append(_normalize_chat_key(item))
        return out
    raise ValueError("fallback_chat_key 需要字符串或字符串数组")


def _plan_folder():
    root = current_root.get()
    return _plans_dir() if root is None else _plans_dir() / "projects" / folder_key(root)


def _plan_path(chat_key):
    digest = hashlib.sha256(chat_key.encode("utf-8")).hexdigest()[:32]
    return _plan_folder() / f"{digest}.json"


def _run_plan_path(run_id):
    digest = hashlib.sha256(run_id.encode("utf-8")).hexdigest()[:32]
    return _plan_folder() / "runs" / f"{digest}.json"


def _is_safe_run_id(run_id):
    return isinstance(run_id, str) and bool(SAFE_RUN_ID_RE.fullmatch(run_id)) and not run_id.endswith(".")


def _run_dir_plan_path(run_id):
    if not _is_safe_run_id(run_id):
        return None
    return state_directory() / ".runs" / run_id / "plan.json"


def _run_dir_memory_path(run_id):
    if not _is_safe_run_id(run_id):
        return None
    return state_directory() / ".runs" / run_id / "working_memory.json"


def _normalize_working_memory(existing, incoming, *, replace=False):
    if incoming is None:
        return existing if isinstance(existing, dict) else None
    if isinstance(incoming, str):
        cleaned_note = incoming.strip()[:16000]
        if not cleaned_note:
            return None if replace else (existing if isinstance(existing, dict) else None)
        incoming = {"notes": cleaned_note}
    elif not isinstance(incoming, dict):
        raise ValueError("memory/working_memory 需要对象格式 {constraints, decisions, dead_ends, key_findings} 或摘要字符串")
    base = {} if (replace or not isinstance(existing, dict)) else dict(existing)
    out = {}
    for field in WORKING_MEMORY_LIST_KEYS:
        merged = []
        seen = set()
        sources = []
        if not replace and isinstance(base.get(field), list):
            sources.extend(base[field])
        raw_in = incoming.get(field)
        if raw_in is not None:
            if isinstance(raw_in, str):
                sources.append(raw_in)
            elif isinstance(raw_in, list):
                sources.extend(raw_in)
            else:
                raise ValueError(f"working_memory.{field} 需要字符串或字符串数组")
        for item in sources:
            if not isinstance(item, str):
                continue
            cleaned = item.strip()[:280]
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                merged.append(cleaned)
        if merged:
            out[field] = merged[-32:]
    raw_cursor = incoming.get("next_cursor") if "next_cursor" in incoming else (None if replace else base.get("next_cursor"))
    if isinstance(raw_cursor, str) and raw_cursor.strip():
        out["next_cursor"] = raw_cursor.strip()[:240]
    known = set(WORKING_MEMORY_LIST_KEYS) | {"next_cursor", "updated"}
    extra_keys = []
    if not replace:
        extra_keys.extend(k for k in base if k not in known)
    extra_keys.extend(k for k in incoming if k not in known and k not in extra_keys)
    for key in extra_keys[:24]:
        if not isinstance(key, str) or not key.strip() or len(key) > 64:
            continue
        val = incoming[key] if key in incoming else base.get(key)
        if val is None:
            continue
        if isinstance(val, str):
            trimmed = val.strip()[:16000]
            if trimmed:
                out[key] = trimmed
        elif isinstance(val, (int, float, bool)):
            out[key] = val
        elif isinstance(val, list):
            cleaned_list = [str(v).strip()[:280] for v in val if isinstance(v, (str, int, float, bool)) and str(v).strip()]
            if cleaned_list:
                out[key] = cleaned_list[-32:]
    if not out:
        return None
    out["updated"] = _now_iso()
    return out


def _read_run_memory_mirror(run_id):
    path = _run_dir_memory_path(run_id)
    if path is None or not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def _plan_freshness(data, path=None):
    if not isinstance(data, dict):
        return ("", 0)
    updated_str = str(data.get("updated") or "")
    ns = data.get("updated_ns")
    ns_val = int(ns) if isinstance(ns, int) and not isinstance(ns, bool) and ns > 0 else 0
    if ns_val:
        return (updated_str, ns_val)
    mtime_ns = 0
    if path is not None:
        try:
            mtime_ns = path.stat().st_mtime_ns
        except OSError:
            mtime_ns = 0
    return (updated_str, mtime_ns)


def _public_plan_dict(record):
    return {k: v for k, v in record.items() if k != "updated_ns"}


def _find_run_plan_across_buckets(run_id, *, exclude_path=None):
    """Fallback lookup for a run_id plan across unscoped, all project buckets, and .runs/<run_id>/plan.json."""
    if not run_id:
        return None
    digest = hashlib.sha256(run_id.encode("utf-8")).hexdigest()[:32]
    filename = f"{digest}.json"
    candidates = []
    plans_root = _plans_dir()
    exclude_norm = os.path.normcase(str(exclude_path.resolve())) if exclude_path is not None else None

    def _consider(path):
        if path is None or not path.is_file():
            return
        try:
            if exclude_norm is not None and os.path.normcase(str(path.resolve())) == exclude_norm:
                return
            data = _read_plan(path)
        except Exception:
            return
        if not isinstance(data, dict):
            return
        if data.get("run_id") and data.get("run_id") != run_id:
            return
        candidates.append((_plan_freshness(data, path), data))

    _consider(plans_root / "runs" / filename)
    _consider(_run_dir_plan_path(run_id))
    projects_dir = plans_root / "projects"
    if projects_dir.is_dir():
        try:
            for entry in projects_dir.iterdir():
                if entry.is_dir():
                    _consider(entry / "runs" / filename)
        except OSError:
            pass
    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


def _read_plan(target, *, allow_corrupt=False):
    for attempt in range(6):
        try:
            data = json.loads(target.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or not isinstance(data.get("steps"), list):
                if allow_corrupt:
                    return None, True
                raise ValueError("计划文件结构损坏，请执行 clear 重置")
            return (data, False) if allow_corrupt else data
        except FileNotFoundError:
            return (None, False) if allow_corrupt else None
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
            if allow_corrupt:
                return None, True
            raise
        except PermissionError as exc:
            if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                raise
            time.sleep(0.015 * (attempt + 1))


def _revision(data):
    if data is None:
        return "absent"
    if data.get("revision"):
        return data["revision"]
    # Existing unscoped plans used no revision field. A read produces a stable
    # compare-and-set token without rewriting the original record.
    raw = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


def _atomic_write_json(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False, suffix=".tmp") as out:
        tmp = Path(out.name)
        try:
            json.dump(payload, out, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            out.flush()
            os.fsync(out.fileno())
        except BaseException:
            out.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        for attempt in range(6):
            try:
                os.replace(tmp, path)
                break
            except PermissionError as exc:
                if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                    raise
                time.sleep(0.015 * (attempt + 1))
    finally:
        tmp.unlink(missing_ok=True)


def _unlink_retry(path):
    for attempt in range(6):
        try:
            path.unlink(missing_ok=True)
            return
        except PermissionError as exc:
            if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                raise
            time.sleep(0.015 * (attempt + 1))


def _summarize(steps):
    counts = {"total": len(steps), "pending": 0, "in_progress": 0, "completed": 0}
    for item in steps:
        st = item.get("status", "pending")
        counts[st] = counts.get(st, 0) + 1
    if any("depends_on" in item for item in steps):
        status_by_ref = {}
        for idx, item in enumerate(steps, 1):
            st = item.get("status", "pending")
            status_by_ref[idx] = st
            if "id" in item:
                status_by_ref[item["id"]] = st
        ready = []
        for idx, item in enumerate(steps, 1):
            if item.get("status") != "pending":
                continue
            deps = item.get("depends_on") or []
            if all(status_by_ref.get(dep) in ("completed", "skipped") for dep in deps):
                ready.append(item.get("id", idx))
        counts["parallel_active"] = counts["in_progress"]
        counts["ready_steps"] = ready
    return counts


def _validate_dag(normalized):
    """Validate depends_on references and detect dependency cycles using 3-color DFS."""
    id_to_idx = {}
    for idx, step in enumerate(normalized, 1):
        if "id" in step:
            id_to_idx[step["id"]] = idx

    edges = {}
    for idx, step in enumerate(normalized, 1):
        raw_deps = step.get("depends_on")
        if not raw_deps:
            edges[idx] = []
            continue
        resolved = []
        for dep in raw_deps:
            if type(dep) is int:
                if not 1 <= dep <= len(normalized):
                    raise ValueError(f"第 {idx} 个步骤的 depends_on 引用了不存在的步骤序号：{dep}")
                target_idx = dep
            else:
                if dep not in id_to_idx:
                    raise ValueError(f"第 {idx} 个步骤的 depends_on 引用了不存在的步骤 id：{dep}")
                target_idx = id_to_idx[dep]
            if target_idx == idx:
                raise ValueError(f"第 {idx} 个步骤不能依赖自身（DAG 环检测失败）")
            if target_idx not in resolved:
                resolved.append(target_idx)
        edges[idx] = resolved

    # 0 = unvisited, 1 = visiting, 2 = visited
    state = {i: 0 for i in range(1, len(normalized) + 1)}

    def dfs(node, trail):
        state[node] = 1
        for dep in edges[node]:
            if state[dep] == 1:
                cycle = trail[trail.index(dep):] + [dep] if dep in trail else [node, dep]
                labels = [str(normalized[n - 1].get("id", n)) for n in cycle]
                raise ValueError(f"计划步骤存在循环依赖（DAG 环检测失败）：{' -> '.join(labels)}")
            if state[dep] == 0:
                dfs(dep, trail + [dep])
        state[node] = 2

    for i in range(1, len(normalized) + 1):
        if state[i] == 0:
            dfs(i, [i])


def _validate_steps(raw_steps):
    if not isinstance(raw_steps, list):
        raise ValueError("steps 需要步骤数组，每项包含 step 和 status (pending/in_progress/completed/waiting/blocked/skipped/failed)")
    if len(raw_steps) > MAX_STEPS:
        raise ValueError(f"steps 最多包含 {MAX_STEPS} 项")
    normalized = []
    seen_ids = set()
    for idx, item in enumerate(raw_steps, 1):
        if not isinstance(item, dict):
            raise ValueError(f"第 {idx} 个步骤需要对象格式 {{step, status}}")
        step_text = item.get("step")
        raw_status = item.get("status")
        if not isinstance(step_text, str) or not step_text.strip() or len(step_text) > 500:
            raise ValueError(f"第 {idx} 个步骤的 step 需要 1–500 个非空字符")
        status_key = raw_status.strip().lower() if isinstance(raw_status, str) else ""
        status = STATUS_ALIASES.get(status_key, status_key)
        if status not in VALID_STATUSES:
            raise ValueError(f"第 {idx} 个步骤的 status 必须是 pending、in_progress、completed、waiting、blocked、skipped 或 failed")
        step = {"step": step_text.strip(), "status": status}
        if "optional" in item:
            if type(item["optional"]) is not bool:
                raise ValueError(f"第 {idx} 个步骤的 optional 需要布尔值")
            step["optional"] = item["optional"]
        if "id" in item and item["id"] is not None:
            raw_id = item["id"]
            if not isinstance(raw_id, str) or not raw_id.strip() or len(raw_id.strip()) > 64 or any(c.isspace() or c == "\0" for c in raw_id.strip()):
                raise ValueError(f"第 {idx} 个步骤的 id 需要 1–64 个不含空白的字符")
            clean_id = raw_id.strip()
            if clean_id in seen_ids:
                raise ValueError(f"步骤 id 重复：{clean_id}")
            seen_ids.add(clean_id)
            step["id"] = clean_id
        if "depends_on" in item and item["depends_on"] is not None:
            deps = item["depends_on"]
            if not isinstance(deps, list) or len(deps) > 32:
                raise ValueError(f"第 {idx} 个步骤的 depends_on 需要不超过 32 项的步骤 id 或序号数组")
            clean_deps = []
            for dep in deps:
                if type(dep) is int and dep >= 1:
                    clean_deps.append(dep)
                elif isinstance(dep, str) and 1 <= len(dep.strip()) <= 64:
                    clean_deps.append(dep.strip())
                else:
                    raise ValueError(f"第 {idx} 个步骤的 depends_on 项需要有效步骤 id 或正整数序号")
            step["depends_on"] = clean_deps
        if "outputs" in item:
            from output_checks import output_rule
            outputs = item["outputs"]
            if not isinstance(outputs, list) or len(outputs) > 64:
                raise ValueError(f"第 {idx} 个步骤需要有效的核验规则数组（最多 64 项）")
            step["outputs"] = [output_rule(output) for output in outputs]
        if "checks" in item:
            from output_checks import output_rule
            checks = item["checks"]
            if not isinstance(checks, list) or len(checks) > 64:
                raise ValueError(f"第 {idx} 个步骤需要有效的核验规则数组（最多 64 项）")
            step["checks"] = [output_rule(check) for check in checks]
        normalized.append(step)
    if any("depends_on" in s for s in normalized):
        _validate_dag(normalized)
    return normalized


def plan(args):
    """Manage per-chat (and optional cross-segment run_id) task plan state: action='set' | 'update' | 'get' | 'clear'."""
    has_memory_arg = ("memory" in args and args.get("memory") is not None) or (
        "working_memory" in args and args.get("working_memory") is not None
    )
    action = args.get("action")
    if action is None:
        action = "set" if ("steps" in args or has_memory_arg) else "get"
    if action not in ("set", "update", "get", "clear"):
        raise ValueError("action 请选择 set、update、get 或 clear")
    is_write = action in ("set", "update")

    raw_chat_key = args.get("chat_key")
    has_explicit_chat_key = isinstance(raw_chat_key, str) and bool(raw_chat_key.strip())
    raw_run_id = args.get("run_id")
    if raw_run_id is None or (isinstance(raw_run_id, str) and not raw_run_id.strip()):
        raw_run_id = args.get("_run_id")
    run_id = _normalize_run_id(raw_run_id)
    if run_id is not None and not has_explicit_chat_key:
        chat_key = f"run:{run_id}"
        target = _run_plan_path(run_id)
        run_target = None
    else:
        chat_key = _normalize_chat_key(raw_chat_key)
        target = _plan_path(chat_key)
        run_target = _run_plan_path(run_id) if run_id is not None else None
    run_mirror_path = _run_dir_plan_path(run_id) if run_id is not None else None

    if action == "get":
        data = _read_plan(target)
        chosen_path = target if data is not None else None
        cross_segment = False
        source_chat_key = None
        if run_target is not None:
            run_data = _read_plan(run_target)
            if run_data is not None and (
                data is None
                or (
                    run_data.get("revision") != data.get("revision")
                    and _plan_freshness(run_data, run_target) > _plan_freshness(data, chosen_path)
                )
            ):
                data = run_data
                chosen_path = run_target
                cross_segment = data.get("chat_key") != chat_key
                source_chat_key = data.get("chat_key")
        if run_mirror_path is not None and run_mirror_path != chosen_path:
            try:
                mirror_data = _read_plan(run_mirror_path)
            except Exception:
                mirror_data = None
            if mirror_data is not None and (
                data is None
                or (
                    mirror_data.get("revision") != data.get("revision")
                    and _plan_freshness(mirror_data, run_mirror_path) > _plan_freshness(data, chosen_path)
                )
            ):
                data = mirror_data
                chosen_path = run_mirror_path
                cross_segment = data.get("chat_key") != chat_key
                source_chat_key = data.get("chat_key")
        if data is None and run_id is not None:
            data = _find_run_plan_across_buckets(run_id, exclude_path=run_target or target)
            if data is not None:
                cross_segment = True
                source_chat_key = data.get("chat_key")
        if data is None:
            fallbacks = _normalize_fallback_keys(
                args.get("fallback_chat_key") if "fallback_chat_key" in args else args.get("parent_chat_key")
            )
            for fb_key in fallbacks:
                if fb_key == chat_key:
                    continue
                candidate = _read_plan(_plan_path(fb_key))
                if candidate is not None:
                    data = candidate
                    cross_segment = True
                    source_chat_key = candidate.get("chat_key", fb_key)
                    break
        if data is None:
            orphan_memory = _read_run_memory_mirror(run_id) if run_id else None
            return {
                "ok": True,
                "action": "get",
                "exists": False,
                "revision": "absent",
                "chat_key": chat_key,
                **({"run_id": run_id} if run_id else {}),
                "explanation": "",
                "steps": [],
                **({"working_memory": orphan_memory} if isinstance(orphan_memory, dict) else {}),
                "summary": _summarize([]),
            }
        steps = data.get("steps", [])
        resolved_run_id = data.get("run_id") or run_id
        working_memory = data.get("working_memory")
        if not isinstance(working_memory, dict) and resolved_run_id:
            working_memory = _read_run_memory_mirror(resolved_run_id)
        return {
            "ok": True,
            "action": "get",
            "exists": True,
            "revision": _revision(data),
            "chat_key": data.get("chat_key", chat_key),
            **({"run_id": resolved_run_id} if resolved_run_id else {}),
            **({"cross_segment": True, "source_chat_key": source_chat_key} if cross_segment else {}),
            "explanation": data.get("explanation", ""),
            "steps": steps,
            **({"working_memory": working_memory} if isinstance(working_memory, dict) else {}),
            "summary": _summarize(steps),
            "updated": data.get("updated"),
        }

    steps_provided = "steps" in args and args.get("steps") is not None
    incoming_memory = args.get("working_memory") if "working_memory" in args else args.get("memory")
    memory_replace = args.get("memory_replace") is True or args.get("working_memory_replace") is True
    if is_write:
        if steps_provided:
            steps = _validate_steps(args.get("steps"))
        elif has_memory_arg or action == "update":
            steps = None
        else:
            steps = _validate_steps(args.get("steps"))
    else:
        steps = []
    explanation_provided = "explanation" in args and args.get("explanation") is not None
    explanation = args.get("explanation", "")
    if explanation is None:
        explanation = ""
    if is_write and (not isinstance(explanation, str) or len(explanation) > 1000):
        raise ValueError("explanation 需要不超过 1000 个字符的字符串")
    expected = args.get("expected_revision")
    if expected is not None and (not isinstance(expected, str) or len(expected) > 40 or not expected):
        raise ValueError("expected_revision 需要传 get 回执中的 revision")
    # Always lock on target (<chat>.json or runs/<run>.json when chat_key is omitted) first so
    # chat_key-only and (chat_key, run_id) calls serialize cleanly on the same <chat>.json file.
    primary_lock = locked(target.parent / ".locks" / target.stem, wait_seconds=3, busy_message="同一对话的计划正在保存，请稍后核对")
    secondary_lock = (
        locked(run_target.parent / ".locks" / run_target.stem, wait_seconds=3, busy_message="同一任务的计划正在保存，请稍后核对")
        if run_target is not None and run_target != target
        else None
    )
    with primary_lock:
        if secondary_lock is not None:
            secondary_lock.__enter__()
        try:
            target_previous, corrupt = _read_plan(target, allow_corrupt=True)
            previous = target_previous
            previous_path = target if previous is not None else None
            run_previous = None
            run_corrupt = False
            if run_target is not None:
                run_previous, run_corrupt = _read_plan(run_target, allow_corrupt=True)
                if not corrupt and run_previous is not None and not run_corrupt:
                    if previous is None or (
                        run_previous.get("revision") != previous.get("revision")
                        and _plan_freshness(run_previous, run_target) > _plan_freshness(previous, previous_path)
                    ):
                        # Inherit newer or prior-segment run-scoped plan cleanly.
                        previous = run_previous
                        previous_path = run_target
                elif previous is None and not corrupt and run_corrupt:
                    corrupt = True
            if not corrupt and run_mirror_path is not None and run_mirror_path != previous_path:
                mirror_previous, mirror_corrupt = _read_plan(run_mirror_path, allow_corrupt=True)
                if mirror_previous is not None and not mirror_corrupt:
                    if previous is None or (
                        mirror_previous.get("revision") != previous.get("revision")
                        and _plan_freshness(mirror_previous, run_mirror_path) > _plan_freshness(previous, previous_path)
                    ):
                        previous = mirror_previous
                        previous_path = run_mirror_path
            if previous is None and not corrupt and run_id is not None:
                cross_bucket = _find_run_plan_across_buckets(run_id, exclude_path=run_target or target)
                if cross_bucket is not None:
                    previous = cross_bucket
                    previous_path = None
            revision = "corrupt" if corrupt else _revision(previous)
            if action == "clear" and corrupt:
                if expected is not None and expected != "corrupt":
                    return {"ok": False, "action": action, "phase": "conflict", "chat_key": chat_key, "revision": "corrupt",
                            **({"run_id": run_id} if run_id else {}),
                            "error": "计划文件已损坏，请省略 expected_revision 后重新 clear"}
                _unlink_retry(target)
                if run_target is not None:
                    _unlink_retry(run_target)
                if run_mirror_path is not None:
                    _unlink_retry(run_mirror_path)
                if run_id is not None:
                    mem_mirror = _run_dir_memory_path(run_id)
                    if mem_mirror is not None:
                        _unlink_retry(mem_mirror)
                return {"ok": True, "action": "clear", "cleared": True, "existed": True, "repaired_corrupt": True,
                        "chat_key": chat_key, **({"run_id": run_id} if run_id else {}), "revision": "absent"}
            effective_steps = steps if steps is not None else (list(previous.get("steps", [])) if isinstance(previous, dict) else [])
            effective_explanation = explanation.strip() if (explanation_provided or not isinstance(previous, dict)) else previous.get("explanation", "")
            prev_on_record = previous.get("working_memory") if isinstance(previous, dict) else None
            prev_memory = prev_on_record if isinstance(prev_on_record, dict) else (_read_run_memory_mirror(run_id) if run_id else None)
            merged_memory = _normalize_working_memory(prev_memory, incoming_memory, replace=memory_replace) if is_write else None
            same_memory = (not has_memory_arg and prev_on_record == merged_memory) or (
                isinstance(prev_on_record, dict) and isinstance(merged_memory, dict)
                and {k: v for k, v in prev_on_record.items() if k != "updated"} == {k: v for k, v in merged_memory.items() if k != "updated"}
            )
            if is_write and not corrupt and previous is not None and previous["steps"] == effective_steps and previous.get("explanation", "") == effective_explanation and same_memory:
                # Ensure both chat-scoped and run-scoped mirrors stay aligned if a rollover/run_id segment re-sets the same plan.
                if run_target is not None and (not target.exists() or target_previous != previous):
                    _atomic_write_json(target, {**previous, "chat_key": chat_key, "run_id": run_id})
                if run_target is not None and (not run_target.exists() or run_previous != previous):
                    _atomic_write_json(run_target, {**previous, "run_id": run_id})
                return {"ok": True, "action": action, **_public_plan_dict(previous), **({"run_id": run_id} if run_id else {}), "revision": revision, "reused": True, "summary": _summarize(effective_steps)}
            if action == "clear" and previous is None:
                if run_id is not None:
                    mem_mirror = _run_dir_memory_path(run_id)
                    if mem_mirror is not None:
                        _unlink_retry(mem_mirror)
                return {"ok": True, "action": "clear", "cleared": True, "existed": False, "chat_key": chat_key,
                        **({"run_id": run_id} if run_id else {}), "revision": "absent"}
            if expected is not None and expected != revision:
                return {"ok": False, "action": action, "phase": "conflict", "chat_key": chat_key, "revision": revision,
                        **({"run_id": run_id} if run_id else {}),
                        "error": "计划已更新，请重新 get 后合并改动"}
            if action == "clear":
                _unlink_retry(target)
                if run_target is not None:
                    _unlink_retry(run_target)
                if run_mirror_path is not None:
                    _unlink_retry(run_mirror_path)
                if run_id is not None:
                    mem_mirror = _run_dir_memory_path(run_id)
                    if mem_mirror is not None:
                        _unlink_retry(mem_mirror)
                return {"ok": True, "action": "clear", "cleared": True, "existed": previous is not None, "chat_key": chat_key,
                        **({"run_id": run_id} if run_id else {}), "revision": "absent"}
            prev_fresh_ns = _plan_freshness(previous, previous_path)[1] if isinstance(previous, dict) else 0
            now_ns = max(time.time_ns(), prev_fresh_ns + 1)
            record = {
                "chat_key": chat_key,
                **({"run_id": run_id} if run_id else {}),
                "explanation": effective_explanation,
                "steps": effective_steps,
                **({"working_memory": merged_memory} if isinstance(merged_memory, dict) else {}),
                "updated": _now_iso(),
                "updated_ns": now_ns,
                "revision": uuid.uuid4().hex,
            }
            _atomic_write_json(target, record)
            if run_target is not None:
                _atomic_write_json(run_target, record)
            if run_id is not None:
                if run_mirror_path is not None:
                    try:
                        _atomic_write_json(run_mirror_path, record)
                    except OSError:
                        pass
                mem_mirror = _run_dir_memory_path(run_id)
                if mem_mirror is not None:
                    if isinstance(merged_memory, dict):
                        try:
                            _atomic_write_json(mem_mirror, merged_memory)
                        except OSError:
                            pass
                    elif has_memory_arg and memory_replace:
                        try:
                            _unlink_retry(mem_mirror)
                        except OSError:
                            pass
            return {"ok": True, "action": action, **_public_plan_dict(record), "summary": _summarize(effective_steps),
                    **({"repaired_corrupt": True} if corrupt else {})}
        finally:
            if secondary_lock is not None:
                secondary_lock.__exit__(None, None, None)
