"""Read one previously observed field on an explicitly named second window."""
from concurrent.futures import Future, TimeoutError as FutureTimeout
import json
import re
import threading
import time

import uiautomation as ui
from uiautomation.uiautomation import _AutomationClient

from win_capture import client_bounds
from win_observe import check_surface, configure_uia_timeouts, identity, local_rect, require, within_root


_FINDALL_TIMEOUT_S = 2.5


def _wait_view_file(views_dir, token, *, soft_s=0.25, hard_s=1.50):
    """Wait briefly when an async save_cached_view .pending/.tmp write is still flushing to disk."""
    path = views_dir / (token + ".json")
    if path.is_file():
        return path
    pending_file = views_dir / f".{token}.pending"
    started = time.monotonic()
    soft_deadline = started + max(0.0, float(soft_s))
    hard_deadline = started + max(0.0, float(hard_s))
    while not path.is_file():
        now = time.monotonic()
        in_flight = False
        try:
            in_flight = pending_file.exists() or any(views_dir.glob(f".{token}.json-*.tmp"))
        except OSError:
            in_flight = False
        if now >= (hard_deadline if in_flight else soft_deadline):
            break
        time.sleep(0.015)
    return path


def _find_all_subtree_bounded(root, condition, *, timeout_s=_FINDALL_TIMEOUT_S):
    """Run raw UIA FindAll(TreeScope_Subtree=7) with COM timeout + hard wall-clock bound."""
    configure_uia_timeouts(int(min(max(500, timeout_s * 1000), 5000)))
    done = Future()

    def _worker():
        co_inited = False
        try:
            try:
                import comtypes
                comtypes.CoInitializeEx(0)  # COINIT_MULTITHREADED
                co_inited = True
            except Exception:
                pass
            done.set_result(root.Element.FindAll(7, condition))
        except Exception as exc:
            done.set_exception(exc)
        finally:
            if co_inited:
                try:
                    import comtypes
                    comtypes.CoUninitialize()
                except Exception:
                    pass

    threading.Thread(target=_worker, daemon=True, name="WindowReadbackFindAll").start()
    try:
        return done.result(timeout=max(0.1, float(timeout_s)))
    except FutureTimeout:
        raise ValueError("readback_timeout：核验字段 UIA 查找超时") from None


def bind_field(spec, source_hwnd, views_dir, session, read_value, matched_before=None):
    require(isinstance(spec, dict) and set(spec) == {"hwnd", "view", "ref", "value"}, "核验需要目标 hwnd、view、ref 和 value")
    hwnd, token, ref, wanted = (spec[k] for k in ("hwnd", "view", "ref", "value"))
    require(type(hwnd) is int and hwnd > 0 and hwnd != source_hwnd and type(ref) is int and ref > 0
            and isinstance(token, str) and re.fullmatch(r"[a-f0-9]{32}", token)
            and isinstance(wanted, str) and 0 < len(wanted) <= 2000, "需要此前观察过的另一窗口和具体字段值")
    view_path = _wait_view_file(views_dir, token)
    try:
        saved = json.loads(view_path.read_text("utf8"))
    except (OSError, ValueError):
        raise ValueError("核验窗口的原观察已失效，请先观察目标字段") from None
    require(saved.get("session") == session and saved["hwnd"] == hwnd and 0 <= time.time()-saved["at_wall"] <= 600,
            "核验字段需要本会话该窗口的有效原观察")
    stored = saved["nodes"].get(str(ref))
    require(stored and stored.get("id"), "原视图没有该字段")
    row = stored["row"]
    require(row["automation_id"] or row["name"], "核验字段缺少可验证的标识")
    require(list(identity(hwnd)) == saved["instance"], "核验目标窗口已变化")
    check_surface(hwnd, saved["instance"][1])
    configure_uia_timeouts()
    root = ui.ControlFromHandle(hwnd)
    require(root and not root.IsPassword, "核验窗口受保护")
    automation = _AutomationClient.instance().IUIAutomation
    prop, value = ((ui.PropertyId.AutomationIdProperty, row["automation_id"]) if row["automation_id"]
                   else (ui.PropertyId.NameProperty, row["name"]))
    elements = _find_all_subtree_bounded(root, automation.CreatePropertyCondition(prop, value))
    require(elements is not None and elements.Length <= 96, "核验字段不明确")
    controls = [ui.Control.CreateControlFromElement(elements.GetElement(i)) for i in range(elements.Length)]
    matches = [c for c in controls if list(c.GetRuntimeId() or ()) == stored["id"]]
    require(len(matches) == 1, "核验字段身份已变化")
    control = matches[0]

    def read():
        require(list(identity(hwnd)) == saved["instance"], "核验窗口已关闭或身份已变化")
        check_surface(hwnd, saved["instance"][1])
        require(within_root(control, root) and not control.IsOffscreen and not control.IsPassword
                and local_rect(control, client_bounds(hwnd)) and list(control.GetRuntimeId() or ()) == stored["id"]
                and control.ControlTypeName == row["role"] and (control.AutomationId or "")[:180] == row["automation_id"]
                and (control.Name or "")[:240] == row["name"], "核验字段已改变或不可见")
        value = read_value(control)
        require(value is not None, "该字段没有可读的文字值")
        return value

    initial_match = read() == wanted
    already = initial_match if matched_before is None else matched_before

    def verify(guard):
        result = {"hwnd": hwnd, "view": token, "ref": ref, "field": row["name"], "matched_before": already}
        until = time.monotonic() + 1.2
        while True:
            guard()
            try:
                value = read()
            except Exception as error:
                return {**result, "matched": False, "state": "unavailable", "detail": str(error)[:240]}
            if value == wanted:
                return {**result, "matched": True, "state": "already_matched" if already else "changed_to_value", "value": value}
            if time.monotonic() >= until:
                return {**result, "matched": False, "state": "not_observed"}
            time.sleep(.07)
    return verify, already
