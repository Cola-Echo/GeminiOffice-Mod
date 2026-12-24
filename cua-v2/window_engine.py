"""Public window operations. Every possible write has a durable, target-bound receipt."""
import base64
import ctypes
import difflib
import hashlib
import io
import json
import os
import queue
import re
import tempfile
import threading
import time
import unicodedata
from contextlib import ExitStack, contextmanager, nullcontext
from pathlib import Path

import uiautomation as ui
import win32api
import win32con
import win32event
import win32gui as gui
import win32process
from comtypes import COMError
from PIL import Image

from win_capture import arm_wgc_fresh_frame, client_bounds, set_prefer_wgc_hint, wait_wgc_fresh_frame, wgc_session_seq
from win_grounding import (center, client_point, compute_dirty_roi, encoded_frame, fingerprint, grid_diff_ratio,
                           matches_view, nearby_label, normalized, overlap, pixel_region, relocated_label,
                           relocated_point, roi_temporal_motion, target_sig_box)
from win_input import (FOREGROUND_MODES, FocusLease, InputWatch, LazyInputWatch, PassiveWatch, SWP_ASYNCWINDOWPOS, ULONG_PTR,
                       _needs_paste_for_unicode, access_mode, active_input_held, belongs, check_integrity,
                       effective_policy_v2, effective_window_pid, ensure_dpi_awareness, foreground_allowed,
                       idle_ms, idle_threshold, ime_open_status, input_tick, is_foreground_mode, is_hung_window,
                       is_stop_event_signaled, is_stop_requested, load_policy_v2, map_vk_to_scan, mode,
                       post_message, resolve_child_target, revision, revision_cached, same_gesture, send_timeout,
                       shortcut, show_window_async, target_keyboard_layout, ticks_now)
import window_checkpoint
import window_history
import window_readback
from win_observe import (EDITABLE, Node, ROOT, View, _center_shift, check_surface, checked_frame, clear_secret_cache,
                         clear_watch_sig, collect, contains, find_text, fuzzy_name_score, identity,
                         list_windows, locate_control, node_for, ocr_allowed, owned_popup, local_rect, pattern, read_text, rebind_window, require, secret_rects, select,
                         snapshot, store_view, validate_node, view_diff_dict, view_diff_summary, view_for, window_anchor, window_watch_probe, within_root, VIEWS,
                         SECRET_RECTS_TTL)


ensure_dpi_awareness()


def control_root():
    return Path(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT", ROOT))


def smart_diff_enabled():
    """Wave 2 feature flag GEMINI_CUA_SMART_DIFF (default ON)."""
    raw = str(os.environ.get("GEMINI_CUA_SMART_DIFF", "1")).strip().lower()
    return raw not in ("0", "false", "off", "no")


def _ensure_visual_baseline(view):
    """Wave 2: Transparently capture a live visual baseline when a direct/UIA-only view needs visual grounding."""
    if view is None:
        return None
    if view.signature is not None or not smart_diff_enabled():
        return view.signature
    hwnd = getattr(view, "hwnd", 0)
    root = getattr(view, "root", None)
    bounds = getattr(view, "bounds", None)
    if not hwnd or root is None or not bounds or len(bounds) != 4:
        return None
    try:
        frame, _, masked = checked_frame(
            hwnd, bounds, root,
            mask_ttl=1.5, instance=view.instance, for_export=False,
        )
        with frame:
            view.signature = fingerprint(frame)
        if masked and not getattr(view, "masks", None):
            try:
                view.masks = tuple(masked)
            except Exception:
                pass
    except ValueError as exc:
        msg = str(exc)
        if msg.startswith(("capture_unverified", "capture_protected", "desktop_locked", "window_minimized")):
            raise
        return None
    except Exception:
        return None
    return view.signature


def _safe_focus_id(view):
    """Best-effort focus identity within view.root for focus-change auto-promotion."""
    if view is None or not getattr(view, "hwnd", None) or getattr(view, "root", None) is None:
        return None
    try:
        fg = gui.GetForegroundWindow()
        if not belongs(view.hwnd, fg):
            return None
        fc = ui.GetFocusedControl()
        if fc is None or getattr(fc, "IsPassword", False):
            return None
        if not within_root(fc, view.root):
            return None
        rid = tuple(fc.GetRuntimeId() or ())
        role = str(getattr(fc, "ControlTypeName", "") or "")
        name = str(getattr(fc, "Name", "") or "")[:80]
        if not rid and not role and not name:
            return None
        return (rid, role, name)
    except Exception:
        return None


def _extract_step_target_rois_1000(step, item, view):
    """Collect localized 0..1000 ROIs around a dispatched step's click/mark/ref target."""
    rois = []
    size = getattr(view, "size", None) if view is not None else None

    def _add_point_1000(pt1000, pad=120):
        if isinstance(pt1000, (list, tuple)) and len(pt1000) == 2:
            try:
                px, py = int(round(float(pt1000[0]))), int(round(float(pt1000[1])))
                x1, y1 = max(0, px - pad), max(0, py - pad)
                x2, y2 = min(1000, px + pad), min(1000, py + pad)
                if x2 > x1 and y2 > y1:
                    rois.append([x1, y1, x2, y2])
            except Exception:
                pass

    def _add_client_rect(rect, pad=80):
        if not size or not isinstance(rect, (list, tuple)) or len(rect) != 4:
            return
        w, h = max(1, int(size[0])), max(1, int(size[1]))
        try:
            x1 = max(0, min(1000, int(round(float(rect[0]) * 1000 / w)) - pad))
            y1 = max(0, min(1000, int(round(float(rect[1]) * 1000 / h)) - pad))
            x2 = max(0, min(1000, int(round(float(rect[2]) * 1000 / w)) + pad))
            y2 = max(0, min(1000, int(round(float(rect[3]) * 1000 / h)) + pad))
            if x2 > x1 and y2 > y1:
                rois.append([x1, y1, x2, y2])
        except Exception:
            pass

    if isinstance(item, dict):
        if "point_1000" in item:
            _add_point_1000(item["point_1000"])
        if "to_1000" in item:
            _add_point_1000(item["to_1000"])
    if isinstance(step, dict):
        if "point_1000" in step:
            _add_point_1000(step["point_1000"])
        if "to_point_1000" in step:
            _add_point_1000(step["to_point_1000"])
        if "point" in step and size and isinstance(step["point"], (list, tuple)) and len(step["point"]) == 2:
            try:
                _add_point_1000(normalized(tuple(step["point"]), size))
            except Exception:
                pass
        if view is not None:
            mark_id = step.get("mark")
            if mark_id is not None and isinstance(getattr(view, "marks", None), dict) and mark_id in view.marks:
                _add_client_rect(view.marks[mark_id].get("rect"))
            ref_id = step.get("ref")
            if ref_id is not None and isinstance(getattr(view, "nodes", None), dict) and ref_id in view.nodes:
                _add_client_rect(view.nodes[ref_id].row.get("rect"))
    return rois


def _compute_local_roi_diff(prior_sig, after_sig, rois_1000):
    """Measure max changed-pixel ratio strictly inside target local ROI(s) on fingerprint signatures."""
    if prior_sig is None or after_sig is None or not rois_1000:
        return None
    if getattr(prior_sig, "size", None) != getattr(after_sig, "size", None):
        return None
    from PIL import ImageChops
    max_ratio = 0.0
    evaluated = False
    for roi in rois_1000:
        try:
            box = pixel_region(roi, prior_sig.size)
            if box[2] <= box[0] or box[3] <= box[1]:
                continue
            with prior_sig.crop(box) as p_crop, after_sig.crop(box) as a_crop, \
                 p_crop.convert("L") as p_l, a_crop.convert("L") as a_l, \
                 ImageChops.difference(p_l, a_l) as delta:
                changed = sum(delta.histogram()[20:])
                total = max(1, p_l.width * p_l.height)
                ratio = changed / float(total)
                evaluated = True
                if ratio > max_ratio:
                    max_ratio = ratio
        except Exception:
            continue
    return round(max_ratio, 5) if evaluated else None


_DECORATIVE_OVERLAY_ROLES = frozenset({
    "ToolTipControl",
    "TextControl",
    "ImageControl",
    "SeparatorControl",
    "StatusBarControl",
    "ProgressBarControl",
    "ThumbControl",
})
_DECORATIVE_WRAPPER_ROLES = frozenset({
    "GroupControl",
    "PaneControl",
    "CustomControl",
    "DocumentControl",
    "ListItemControl",
    "DataItemControl",
})


def _target_point_clear(hit, target_ctrl, view, screen):
    """Check whether point hit matches target_ctrl, tolerating same-window tooltips & purely decorative overlays
    while strictly preserving foreign-window occlusion, password, and distinct interactive control blocking."""
    if within_root(hit, target_ctrl):
        return True
    if hit is None:
        return False
    try:
        if bool(getattr(hit, "IsPassword", False)):
            return False
    except Exception:
        return False
    hit_role = str(getattr(hit, "ControlTypeName", "") or "")
    hit_cls = str(getattr(hit, "ClassName", "") or "")
    is_tooltip = hit_role == "ToolTipControl" or "tooltip" in hit_cls.lower()
    hit_win = 0
    try:
        hit_win = gui.WindowFromPoint(screen) if screen is not None else 0
    except Exception:
        hit_win = 0
    view_hwnd = getattr(view, "hwnd", 0) if view is not None else 0
    view_root = getattr(view, "root", None) if view is not None else None
    inst = getattr(view, "instance", None) if view is not None else None
    view_pid = inst[1] if (isinstance(inst, (tuple, list)) and len(inst) >= 2 and inst[1]) else 0
    if is_tooltip:
        if not hit_win:
            return bool(view_root is not None and within_root(hit, view_root))
        if view_hwnd and belongs(view_hwnd, hit_win):
            return True
        if view_pid:
            try:
                if effective_window_pid(hit_win) == view_pid:
                    return True
            except Exception:
                pass
        return False
    # Foreign-window occlusion MUST always be blocked!
    if hit_win and view_hwnd and not belongs(view_hwnd, hit_win):
        return False
    in_same_window = bool(
        (view_root is not None and within_root(hit, view_root))
        or (hit_win and view_hwnd and belongs(view_hwnd, hit_win))
    )
    if not in_same_window:
        return False
    # Never tolerate a distinct high-risk/L2 or generic confirm control covering target_ctrl.
    hit_name = str(getattr(hit, "Name", "") or "").strip()
    target_name = str(getattr(target_ctrl, "Name", "") or "").strip()
    if hit_name and _label_is_high_risk(hit_name, include_generic_confirm=(hit_name != target_name)):
        if not target_name or fuzzy_name_score(target_name, hit_name) < 0.85:
            return False
    # Tolerate purely decorative non-focusable overlays (text badge, icon, tooltip, separator) inside same window.
    try:
        focusable = bool(getattr(hit, "IsKeyboardFocusable", False))
    except Exception:
        focusable = True
    if hit_role in _DECORATIVE_OVERLAY_ROLES and not focusable:
        return True
    # Tolerate transparent non-interactive wrapper parent containing target_ctrl (Electron/WPS/Qt).
    if hit_role in _DECORATIVE_WRAPPER_ROLES and not focusable and within_root(target_ctrl, hit):
        return True
    # Tolerate focusable Electron/Chromium logical card/wrapper containment (excluding DocumentControl/PaneControl
    # full-page backdrops!) while blocking unrelated named interactive cards and full-window modal overlays.
    target_role = str(getattr(target_ctrl, "ControlTypeName", "") or "")
    card_wrapper_roles = frozenset({"GroupControl", "CustomControl", "ListItemControl", "DataItemControl", "HyperlinkControl"})
    interactive_card_roles = frozenset({"HyperlinkControl", "ListItemControl", "DataItemControl"})
    if hit_role in interactive_card_roles and hit_name and target_name and fuzzy_name_score(target_name, hit_name) < 0.85:
        return False
    if hit_role in card_wrapper_roles and within_root(target_ctrl, hit):
        return True
    bounds = getattr(view, "bounds", None) if view is not None else None
    if bounds and hit_role in (_DECORATIVE_OVERLAY_ROLES | card_wrapper_roles) and target_role in (_DECORATIVE_OVERLAY_ROLES | card_wrapper_roles):
        try:
            hr = local_rect(hit, bounds)
            tr = local_rect(target_ctrl, bounds)
        except Exception:
            hr = tr = None
        if hr and tr:
            ix1, iy1 = max(hr[0], tr[0]), max(hr[1], tr[1])
            ix2, iy2 = min(hr[2], tr[2]), min(hr[3], tr[3])
            if ix2 > ix1 and iy2 > iy1:
                inter = float((ix2 - ix1) * (iy2 - iy1))
                h_area = max(1.0, float((hr[2] - hr[0]) * (hr[3] - hr[1])))
                t_area = max(1.0, float((tr[2] - tr[0]) * (tr[3] - tr[1])))
                # Decorative overlay (e.g. text/icon badge inside a clickable card): require containment and bounded area.
                if hit_role in _DECORATIVE_OVERLAY_ROLES and target_role in card_wrapper_roles:
                    if (inter / h_area) >= 0.80 and h_area <= 2.5 * t_area:
                        return True
                # Logical card sibling overlap: require symmetric IoU >= 0.50 (rejects full-window modal backdrops!).
                if _rect_iou(hr, tr) >= 0.50:
                    return True
    return False


def receipt_file(hwnd, request, session=None):
    require(type(hwnd) is int and hwnd > 0 and isinstance(request, str)
            and re.fullmatch(r"[\w-]{1,80}", request), "需要原 hwnd 和稳定的 request_id")
    base = Path(os.environ.get("GEMINI_OFFICE_STATE", ROOT / "office-jobs")) / ".window-actions"
    base.mkdir(parents=True, exist_ok=True)
    legacy = base / (window_history.ticket_for(hwnd, request) + ".json")
    if not session or session == "default":
        return legacy
    owner = hashlib.sha256(session.encode()).hexdigest()
    scoped = base / (window_history.ticket_for(hwnd, request, owner) + ".json")
    if scoped.exists():
        return scoped
    old = read_receipt(legacy) if legacy.exists() else window_history.archived(base, ticket=legacy.stem)
    if old:
        previous_owner = old.get("writer_session") or old.get("field_session")
        if not previous_owner:
            saved = read_receipt(legacy.with_suffix(".resume"))
            if saved.get("observation_session") == session:
                return legacy
            raise ValueError("needs_review：旧版同号窗口请求没有对话归属，请核对原操作后使用新的请求编号")
        if previous_owner == owner:
            return legacy
    return scoped


def read_receipt(file):
    try:
        return json.loads(file.read_text("utf8"))
    except (OSError, ValueError):
        return {"ok": False, "phase": "needs_review", "error": "原回执未写完，请核对该窗口"}


def focus_lease_file(base_dir, *, lease_id=None, chat_session_id=None):
    """Scope .focus-lease.json per chat session / desktop lease so tabs never overwrite each other."""
    if isinstance(chat_session_id, str) and chat_session_id.strip() and chat_session_id.strip() != "default":
        digest = hashlib.sha256(chat_session_id.strip().encode("utf8")).hexdigest()[:16]
        return base_dir / f".focus-lease-s-{digest}.json"
    if isinstance(lease_id, str) and lease_id.strip():
        digest = hashlib.sha256(lease_id.strip().encode("utf8")).hexdigest()[:16]
        return base_dir / f".focus-lease-l-{digest}.json"
    return base_dir / ".focus-lease.json"


def _prune_focus_leases(base_dir):
    cutoff = time.time() - 120
    try:
        for item in base_dir.glob(".focus-lease-*.json"):
            try:
                if item.stat().st_mtime < cutoff:
                    item.unlink(missing_ok=True)
            except OSError:
                pass
    except OSError:
        pass


def save_focus(file, lease, owner, initial, until, *, lease_id=None, chat_session_id=None):
    target=lease.restore_hwnd
    payload={"hwnd":owner,"instance":list(identity(owner)),"tick":input_tick(),"until":until,
             "revision":list(initial),"borrowed":lease.borrowed,"restore_hwnd":target,
             "restore_instance":list(identity(target)) if target and gui.IsWindow(target) else None}
    if lease_id:
        payload["lease_id"]=lease_id
    if chat_session_id:
        payload["chat_session_id"]=chat_session_id
    persist(file,payload,sync=False)
    _prune_focus_leases(file.parent)


def _views_dir():
    base = Path(os.environ.get("GEMINI_OFFICE_STATE", ROOT / "office-jobs")) / ".window-views"
    base.mkdir(parents=True, exist_ok=True)
    return base


WINDOW_VIEWS_MAX_ENTRIES = 128


def _prune_cached_views(folder):
    now = time.time()
    cutoff = now - 660
    pending_cutoff = now - 30
    try:
        entries = []
        for path in folder.glob("*.json"):
            try:
                mtime = path.stat().st_mtime
                if mtime < cutoff:
                    path.unlink(missing_ok=True)
                else:
                    entries.append((mtime, path))
            except OSError:
                pass
        if len(entries) > WINDOW_VIEWS_MAX_ENTRIES:
            entries.sort(key=lambda item: item[0])
            for _, old in entries[:-WINDOW_VIEWS_MAX_ENTRIES]:
                old.unlink(missing_ok=True)
        for pfile in folder.glob(".*.pending"):
            try:
                if pfile.stat().st_mtime < pending_cutoff:
                    pfile.unlink(missing_ok=True)
            except OSError:
                pass
    except OSError:
        pass


_VIEW_WRITE_QUEUE = queue.Queue(maxsize=32)
_VIEW_WRITER_LOCK = threading.Lock()
_VIEW_WRITER_THREAD = None
_VIEW_WRITES_COUNT = 0
_PENDING_VIEW_EVENTS = {}
_LAST_UPLOADED_FRAMES = {}
_LAST_UPLOADED_FRAME_TTL = 90.0


def _frame_cache_key(hwnd, session=None):
    sess = session.strip() if isinstance(session, str) and session.strip() else "default"
    return (sess, hwnd)


def _get_uploaded_frame(hwnd, session=None):
    key = _frame_cache_key(hwnd, session)
    rec = _LAST_UPLOADED_FRAMES.get(key)
    if rec is None:
        return None
    if (time.monotonic() - float(rec.get("at", 0.0))) > _LAST_UPLOADED_FRAME_TTL:
        _LAST_UPLOADED_FRAMES.pop(key, None)
        return None
    return rec


def _controls_fingerprint(controls):
    rows = []
    for c in (controls or ()):
        if not isinstance(c, dict):
            continue
        rows.append((
            c.get("ref"),
            c.get("role"),
            c.get("name") or "",
            c.get("value") if c.get("value") is not None else "",
            bool(c.get("enabled", True)),
            tuple(c.get("rect") or ()),
        ))
    return hashlib.sha256(json.dumps(rows, ensure_ascii=False).encode("utf8")).hexdigest()


def _safe_sig_copy(sig):
    """Return an independent copy of a live PIL signature image, or None if missing/closed (P1-29)."""
    if sig is None or getattr(sig, "im", None) is None:
        return None
    try:
        return sig.copy()
    except Exception:
        return None


def _invalidate_uploaded_frame(hwnd, session=None):
    """Clear the last-uploaded frame baseline (e.g. after a diff_only turn with no image upload)."""
    if not hwnd:
        return
    key = _frame_cache_key(hwnd, session)
    _LAST_UPLOADED_FRAMES.pop(key, None)


def _record_uploaded_frame(hwnd, image_key, controls, title="", *, session=None, sig=None):
    if not hwnd or not image_key:
        return
    now = time.monotonic()
    key = _frame_cache_key(hwnd, session)
    old_rec = _LAST_UPLOADED_FRAMES.pop(key, None)
    if old_rec and old_rec.get("sig") is not None:
        try:
            old_rec["sig"].close()
        except Exception:
            pass
    for other, rec in list(_LAST_UPLOADED_FRAMES.items()):
        if now - rec["at"] > _LAST_UPLOADED_FRAME_TTL:
            if rec.get("sig") is not None:
                try:
                    rec["sig"].close()
                except Exception:
                    pass
            del _LAST_UPLOADED_FRAMES[other]
    while len(_LAST_UPLOADED_FRAMES) >= 32:
        evicted = _LAST_UPLOADED_FRAMES.pop(next(iter(_LAST_UPLOADED_FRAMES)))
        if evicted.get("sig") is not None:
            try:
                evicted["sig"].close()
            except Exception:
                pass
    _LAST_UPLOADED_FRAMES[key] = {
        "image_key": image_key, "controls_fp": _controls_fingerprint(controls),
        "title": title or "", "at": now,
        "sig": _safe_sig_copy(sig),
    }


def _view_writer_loop():
    global _VIEW_WRITES_COUNT
    while True:
        token, folder, payload, sig_copy, done_ev, pending_file = _VIEW_WRITE_QUEUE.get()
        try:
            if sig_copy is not None:
                try:
                    with io.BytesIO() as buf:
                        sig_copy.save(buf, "PNG")
                        payload["sig_png"] = base64.b64encode(buf.getvalue()).decode("ascii")
                except Exception:
                    payload["sig_png"] = None
                finally:
                    try:
                        sig_copy.close()
                    except Exception:
                        pass
            try:
                folder.mkdir(parents=True, exist_ok=True)
                persist(folder / f"{token}.json", payload, sync=False)
                _VIEW_WRITES_COUNT += 1
                if _VIEW_WRITES_COUNT % 4 == 0:
                    _prune_cached_views(folder)
            except OSError:
                pass
        finally:
            if pending_file is not None:
                try:
                    pending_file.unlink(missing_ok=True)
                except OSError:
                    pass
            with _VIEW_WRITER_LOCK:
                if _PENDING_VIEW_EVENTS.get(token) is done_ev:
                    _PENDING_VIEW_EVENTS.pop(token, None)
            done_ev.set()
            _VIEW_WRITE_QUEUE.task_done()


def _ensure_view_writer():
    global _VIEW_WRITER_THREAD
    with _VIEW_WRITER_LOCK:
        if _VIEW_WRITER_THREAD is None or not _VIEW_WRITER_THREAD.is_alive():
            _VIEW_WRITER_THREAD = threading.Thread(
                target=_view_writer_loop, name="OfficeViewCacheWriter", daemon=True
            )
            _VIEW_WRITER_THREAD.start()


def flush_cached_views(timeout=2.0):
    """Wait for all queued background view-cache disk writes to finish."""
    with _VIEW_WRITER_LOCK:
        events = list(_PENDING_VIEW_EVENTS.values())
    deadline = time.monotonic() + max(0.0, float(timeout))
    for ev in events:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        ev.wait(remaining)


def save_cached_view(token, session=None):
    """Queue a snapshot view disk write asynchronously; local VIEWS stays updated synchronously."""
    if not isinstance(token, str) or token not in VIEWS:
        return
    view = VIEWS[token]
    sig_copy = None
    if view.signature is not None:
        try:
            sig_copy = view.signature.copy()
        except Exception:
            sig_copy = None
    serialized_nodes = {}
    if isinstance(getattr(view, "saved_nodes", None), dict):
        for ref_k, stored in view.saved_nodes.items():
            if isinstance(stored, dict) and isinstance(stored.get("row"), dict):
                serialized_nodes[str(ref_k)] = {
                    "id": list(stored.get("id") or ()),
                    "row": dict(stored["row"]),
                    "value_digest": stored.get("value_digest") or "",
                }
    for ref, node in view.nodes.items():
        serialized_nodes[str(ref)] = {
            "id": list(node.runtime_id),
            "row": dict(node.row),
            "value_digest": node.value_digest,
        }
    sess_val = session or getattr(view, "session", None) or "default"
    payload = {
        "token": token,
        "session": sess_val,
        "at_wall": time.time(),
        "hwnd": view.hwnd,
        "instance": list(view.instance),
        "bounds": list(view.bounds),
        "title": getattr(view, "title", "") or "",
        "popup_hwnd": getattr(view, "popup_hwnd", None),
        "foreground_sample": list(view.foreground_sample),
        "nodes": serialized_nodes,
        "marks": {str(k): (dict(v) if isinstance(v, dict) else v) for k, v in view.marks.items()},
        "sig_png": None,
        "image_uploaded": getattr(view, "image_uploaded", False) is True,
        "is_diff_only": getattr(view, "is_diff_only", False) is True,
        "image_key": view.image_key if isinstance(view.image_key, str) else None,
    }
    try:
        folder = _views_dir()
    except OSError:
        if sig_copy is not None:
            sig_copy.close()
        return
    pending_file = folder / f".{token}.pending"
    try:
        pending_file.touch(exist_ok=True)
    except OSError:
        pending_file = None
    done_ev = threading.Event()
    _ensure_view_writer()
    with _VIEW_WRITER_LOCK:
        _PENDING_VIEW_EVENTS[token] = done_ev
    entry = (token, folder, payload, sig_copy, done_ev, pending_file)
    try:
        _VIEW_WRITE_QUEUE.put_nowait(entry)
    except queue.Full:
        try:
            d_tok, _, _, d_sig, d_ev, d_pend = _VIEW_WRITE_QUEUE.get_nowait()
            if d_sig is not None:
                try:
                    d_sig.close()
                except Exception:
                    pass
            if d_pend is not None:
                try:
                    d_pend.unlink(missing_ok=True)
                except OSError:
                    pass
            with _VIEW_WRITER_LOCK:
                if _PENDING_VIEW_EVENTS.get(d_tok) is d_ev:
                    _PENDING_VIEW_EVENTS.pop(d_tok, None)
            d_ev.set()
            _VIEW_WRITE_QUEUE.task_done()
        except queue.Empty:
            pass
        try:
            _VIEW_WRITE_QUEUE.put_nowait(entry)
        except queue.Full:
            if sig_copy is not None:
                sig_copy.close()
            if pending_file is not None:
                try:
                    pending_file.unlink(missing_ok=True)
                except OSError:
                    pass
            with _VIEW_WRITER_LOCK:
                if _PENDING_VIEW_EVENTS.get(token) is done_ev:
                    _PENDING_VIEW_EVENTS.pop(token, None)
            done_ev.set()


def _select_by_runtime_id(view, selector, rid):
    """Resolve selector, falling back to exact runtime_id match when duplicate (role, name) is ambiguous."""
    if not selector:
        return None
    try:
        found = select(view, selector)
        if found and found.runtime_id == rid:
            return found
        return None
    except ValueError as exc:
        if not str(exc).startswith("selector_ambiguous") or not rid:
            raise
    except (OSError, COMError, RuntimeError):
        return None
    try:
        from uiautomation.uiautomation import _AutomationClient
        norm_sel = dict(selector)
        if "role" in norm_sel and not norm_sel["role"].endswith("Control"):
            norm_sel["role"] = norm_sel["role"] + "Control"
        automation = _AutomationClient.instance().IUIAutomation
        props = {
            "name": ui.PropertyId.NameProperty,
            "role": ui.PropertyId.ControlTypeProperty,
            "automation_id": ui.PropertyId.AutomationIdProperty,
        }
        condition = None
        for key, value in norm_sel.items():
            if key not in props:
                continue
            if key == "role":
                value = getattr(ui.ControlType, value, None)
                if type(value) is not int:
                    return None
            part = automation.CreatePropertyCondition(props[key], value)
            condition = part if condition is None else automation.CreateAndCondition(condition, part)
        if condition is None:
            return None
        matches = view.root.Element.FindAll(7, condition)
        for i in range(min(matches.Length, 192)):
            c = ui.Control.CreateControlFromElement(matches.GetElement(i))
            if tuple(c.GetRuntimeId() or ()) == rid and within_root(c, view.root):
                node = node_for(c, view.bounds, 0)
                if node and node.runtime_id == rid:
                    return node
    except (OSError, COMError, RuntimeError, ValueError):
        return None
    return None


def _extract_step_refs(steps, marks):
    needed = set()
    for step in (steps or ()):
        if not isinstance(step, dict):
            continue
        if isinstance(step.get("ref"), int):
            needed.add(step["ref"])
        mark = (marks or {}).get(step.get("mark"))
        if mark and isinstance(mark.get("ref"), int):
            needed.add(mark["ref"])
        exp = step.get("expect")
        if isinstance(exp, dict) and isinstance(exp.get("ref"), int):
            needed.add(exp["ref"])
    return needed


def _rebind_stored_node_fast(view, stored):
    rid = tuple(stored.get("id") or ())
    row = stored.get("row")
    if not isinstance(row, dict):
        return None
    selector = {k: row[k] for k in ("role", "automation_id", "name") if row.get(k)}
    if not selector:
        return None
    found = None
    try:
        if rid:
            found = _select_by_runtime_id(view, selector, rid)
        else:
            found = select(view, selector)
    except (ValueError, OSError, COMError, RuntimeError):
        found = None
    if found is None:
        return None
    if rid and found.runtime_id != rid:
        return None
    return Node(found.control, rid or found.runtime_id, row, stored.get("value_digest", ""))


def _hydrate_view_refs(view, needed_refs=None):
    """Lazily hydrate missing UIA nodes from view.saved_nodes without poisoning VIEWS[token]."""
    saved_nodes = getattr(view, "saved_nodes", None)
    if not isinstance(saved_nodes, dict) or not saved_nodes:
        return
    if needed_refs is not None:
        missing = [r for r in needed_refs if isinstance(r, int) and r not in view.nodes and str(r) in saved_nodes]
        if not missing:
            return
        if len(missing) <= 4:
            all_ok = True
            for ref in missing:
                node = _rebind_stored_node_fast(view, saved_nodes[str(ref)])
                if node is not None:
                    view.nodes[ref] = node
                else:
                    all_ok = False
                    break
            if all_ok:
                return
    else:
        missing = [int(k) for k in saved_nodes if k.isdigit() and int(k) not in view.nodes]
        if not missing:
            return
    live, _ = collect(view.root, view.bounds)
    by_id = {item.runtime_id: item for item in live.values() if item.runtime_id}
    by_sig = {}
    for item in live.values():
        r = item.row
        key = (r.get("role"), r.get("automation_id") or "", r.get("name") or "")
        by_sig.setdefault(key, []).append(item)
    for ref_str, stored in saved_nodes.items():
        if not str(ref_str).isdigit():
            continue
        ref_int = int(ref_str)
        if ref_int in view.nodes or not isinstance(stored, dict) or not isinstance(stored.get("row"), dict):
            continue
        rid = tuple(stored.get("id") or ())
        row = stored["row"]
        live_node = by_id.get(rid) if rid else None
        if live_node is None and not rid:
            key = (row.get("role"), row.get("automation_id") or "", row.get("name") or "")
            cands = by_sig.get(key) or []
            if len(cands) == 1:
                live_node = cands[0]
            elif cands and row.get("rect"):
                rx, ry = center(row["rect"])
                live_node = min(cands, key=lambda n: (center(n.row["rect"])[0] - rx) ** 2 + (center(n.row["rect"])[1] - ry) ** 2)
        if live_node is not None:
            view.nodes[ref_int] = Node(live_node.control, rid or live_node.runtime_id, row, stored.get("value_digest", ""))
    for ref in (missing or ()):
        if ref in view.nodes:
            continue
        stored = saved_nodes.get(str(ref))
        if stored:
            node = _rebind_stored_node_fast(view, stored)
            if node is not None:
                view.nodes[ref] = node


def ensure_view_node(view, ref):
    """Return live UIA Node for ref, lazily hydrating from view.saved_nodes if needed."""
    if not isinstance(ref, int) or ref <= 0:
        return None
    node = view.nodes.get(ref)
    if node is not None:
        return node
    if isinstance(getattr(view, "saved_nodes", None), dict) and str(ref) in view.saved_nodes:
        _hydrate_view_refs(view, {ref})
        return view.nodes.get(ref)
    return None


def resolve_view(hwnd, token, steps=None):
    """Resolve view from local VIEWS fast-path, falling back to cross-worker .window-views cache."""
    if isinstance(token, str) and token in VIEWS:
        view = view_for(hwnd, token)
        if getattr(view, "saved_nodes", None):
            needed = _extract_step_refs(steps, view.marks) if steps is not None else None
            if needed:
                _hydrate_view_refs(view, needed)
            elif steps is None:
                _hydrate_view_refs(view, None)
        return view
    require(isinstance(token, str) and re.fullmatch(r"[a-f0-9]{32}", token),
            "view_expired：观察已过期，请先取该窗口的新快照")
    with _VIEW_WRITER_LOCK:
        pending_ev = _PENDING_VIEW_EVENTS.get(token)
    if pending_ev is not None:
        pending_ev.wait(2.0)
    views_folder = _views_dir()
    path = views_folder / f"{token}.json"
    if not path.is_file():
        # Wait up to 1.5s while a cross-worker .pending sentinel or .tmp atomic write is in flight;
        # even without a visible sentinel, allow a bounded 250ms poll for async save_cached_view scheduling.
        pending_file = views_folder / f".{token}.pending"
        started_wait = time.monotonic()
        soft_deadline = started_wait + 0.25
        hard_deadline = started_wait + 1.50
        while not path.is_file():
            now_w = time.monotonic()
            in_flight = False
            try:
                in_flight = pending_file.exists() or any(views_folder.glob(f".{token}.json-*.tmp"))
            except OSError:
                in_flight = False
            limit_t = hard_deadline if in_flight else soft_deadline
            if now_w >= limit_t:
                break
            time.sleep(0.015)
    require(path.is_file(), "view_expired：观察已过期，请先取该窗口的新快照")
    try:
        saved = json.loads(path.read_text("utf8"))
    except (OSError, ValueError):
        raise ValueError("view_expired：观察已过期，请先取该窗口的新快照")
    require(saved.get("hwnd") == hwnd and (time.time() - float(saved.get("at_wall", 0))) < 600,
            "view_expired：观察已过期，请先取该窗口的新快照")
    instance = tuple(saved["instance"])
    bounds = tuple(saved["bounds"])
    saved_title = saved.get("title") or None
    saved_popup = saved.get("popup_hwnd")
    require(identity(hwnd) == instance, "view_changed：原窗口已经更换，请重新观察")
    check_surface(hwnd, instance[1])
    if client_bounds(hwnd) != bounds:
        suffix = view_diff_summary(hwnd, expected_bounds=bounds, expected_title=saved_title, expected_popup=saved_popup)
        raise ValueError("view_changed：窗口位置或尺寸已经变化，请重新观察" + suffix)
    root = ui.ControlFromHandle(hwnd)
    require(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
    marks = {int(k): v for k, v in saved.get("marks", {}).items()}
    sig = None
    if saved.get("sig_png"):
        with io.BytesIO(base64.b64decode(saved["sig_png"])) as buf:
            with Image.open(buf) as loaded:
                sig = loaded.convert("RGB")
                sig.load()
    saved_nodes = saved.get("nodes") or {}
    view = View(
        time.monotonic(), hwnd, instance, bounds, root, {}, marks, sig,
        tuple(saved.get("foreground_sample", ())),
        title=saved.get("title") or "",
        popup_hwnd=saved_popup,
        saved_nodes=dict(saved_nodes) if saved_nodes else None,
        session=saved.get("session") or "default",
        image_uploaded=bool(saved.get("image_uploaded", sig is not None and not saved.get("is_diff_only"))),
        is_diff_only=bool(saved.get("is_diff_only", False)),
        image_key=saved.get("image_key"),
    )
    view.saved_rows = [stored["row"] for stored in saved_nodes.values() if isinstance(stored.get("row"), dict)]
    if saved_nodes:
        needed_refs = _extract_step_refs(steps, marks) if steps is not None else None
        _hydrate_view_refs(view, needed_refs)
    view.check()
    store_view(token, view)
    return view


def _send_to_bottom(hwnd):
    """Place a restored window at HWND_BOTTOM without activating so it never covers the user's window."""
    if not gui.IsWindow(hwnd) or is_hung_window(hwnd):
        return False
    return bool(ctypes.windll.user32.SetWindowPos(
        ctypes.c_void_p(hwnd),
        ctypes.c_void_p(win32con.HWND_BOTTOM),
        0, 0, 0, 0,
        win32con.SWP_NOACTIVATE | win32con.SWP_NOMOVE | win32con.SWP_NOSIZE | SWP_ASYNCWINDOWPOS,
    ))


def persist(file, value, first=False, *, sync=True):
    fd, dest = tempfile.mkstemp(prefix="."+file.name+"-", suffix=".tmp", dir=file.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf8") as out:
            json.dump(value, out, ensure_ascii=False)
            out.flush()
            if sync:
                os.fsync(out.fileno())
        # Windows rename fails if another writer has claimed the first receipt.
        op = os.rename if first else os.replace
        for attempt in range(6):
            try:
                op(dest, file)
                break
            except PermissionError as exc:
                if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                    raise
                time.sleep(0.015 * (attempt + 1))
    finally:
        Path(dest).unlink(missing_ok=True)


def value_of(control):
    require(not control.IsPassword, "protected_field：受保护控件")
    value = pattern(control, "Value")
    if value:
        return str(value.Value or "")
    if control.ControlTypeName in EDITABLE | {"DocumentControl", "TextControl"}:
        value = pattern(control, "Text")
        if value:
            return value.DocumentRange.GetText(8193)
    return None


_NON_EDITING_SINGLE_KEYS = frozenset({
    "escape", "esc", "tab", "up", "down", "left", "right",
    "arrowup", "arrowdown", "arrowleft", "arrowright",
    "home", "end", "pageup", "pagedown",
    *(f"f{n}" for n in range(1, 25)),
    "volume_up", "volume_down", "volume_mute",
    "media_play_pause", "media_next", "media_next_track",
    "media_prev", "media_prev_track", "media_previous", "media_stop",
})
_MUTATING_KEY_COMBOS = frozenset({
    "ctrl+v", "ctrl+shift+v", "ctrl+x", "ctrl+z", "ctrl+y", "ctrl+shift+z",
    "shift+insert", "ctrl+backspace", "ctrl+delete", "ctrl+enter", "ctrl+return",
    "shift+enter", "shift+return", "alt+enter", "alt+return",
})


def _is_non_editing_key(key_name):
    """Return True for navigation / command hotkeys (e.g. ctrl+s, escape, f5) that do not overwrite editor text."""
    raw = str(key_name or "").strip().lower()
    if not raw:
        return False
    aliases = {
        "control": "ctrl", "esc": "escape", "return": "enter",
        "arrowup": "up", "arrowdown": "down", "arrowleft": "left", "arrowright": "right",
        "lwin": "win", "meta": "win", "super": "win",
    }
    parts = [aliases.get(p.strip(), p.strip()) for p in raw.split("+") if p.strip()]
    if not parts:
        return False
    normalized_combo = "+".join(parts)
    if normalized_combo in _MUTATING_KEY_COMBOS:
        return False
    main_key = parts[-1]
    mods = set(parts[:-1])
    if main_key in _NON_EDITING_SINGLE_KEYS:
        return True
    if mods & {"ctrl", "alt", "win"}:
        # Command hotkeys (ctrl+s, ctrl+c, ctrl+f, ctrl+shift+p, alt+f4, win+d, etc.) are non-editing.
        return main_key not in {"backspace", "delete", "enter"}
    return False


def check_edit(view, control, lease, verified_fields, *, non_editing_key=False):
    if not control or control.ControlTypeName not in EDITABLE | {"DocumentControl"}:
        return
    if non_editing_key:
        # P1-30: Non-editing hotkeys (ctrl+s, escape, navigation) on DocumentControl / direct_view
        # must not falsely raise target_in_use just because value_digest was empty.
        require(not lease.watch.activity.is_set(), "target_in_use：当前编辑框仍由用户使用")
        return
    rid=tuple(control.GetRuntimeId() or ())
    value=value_of(control)
    node=next((n for n in view.nodes.values() if n.runtime_id==rid),None)
    digest=(verified_fields or {}).get(rid) or getattr(node,"value_digest","")
    if digest:
        require(value is not None and hashlib.sha256(value.encode()).hexdigest()==digest,
                "target_edited：目标内容已变化，已保留用户编辑")
    require(lease.owned_edit==rid or lease.handed or
            (lease.borrowed or lease.idle_target()) and (value in (None,"") or bool(digest)),
            "target_in_use：当前编辑框仍由用户使用")


def classic_edit(window, control):
    handle = control.NativeWindowHandle
    if (control.ControlTypeName == "EditControl" and handle and
            (handle == window or gui.IsChild(window, handle))):
        cls = gui.GetClassName(handle).casefold()
        if cls != "edit" and not re.fullmatch(r"windowsforms\d+\.edit\.app\..+",cls):
            return None
        style = gui.GetWindowLong(handle, win32con.GWL_STYLE)
        require(not style & win32con.ES_PASSWORD and not control.IsPassword, "protected_field：受保护控件")
        require(win32process.GetWindowThreadProcessId(handle)[1] == win32process.GetWindowThreadProcessId(window)[1],
                "view_changed：文本框不属于目标进程")
        require(not style & win32con.ES_READONLY and gui.IsWindowEnabled(handle) and control.IsEnabled,
                "目标文本框不能编辑")
        return handle
    return None


def set_classic_text(window, handle, text):
    # The standard Edit UIA provider can activate its top-level window in SetValue.
    # WM_SETTEXT addresses this verified edit directly and sends no keyboard input.
    style = gui.GetWindowLong(handle, win32con.GWL_STYLE)
    if style & win32con.ES_MULTILINE:
        text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\r\n")
    buffer = ctypes.create_unicode_buffer(text)
    response = ULONG_PTR()
    sent = send_timeout(handle, win32con.WM_SETTEXT, 0, ctypes.addressof(buffer),
                        win32con.SMTO_ABORTIFHUNG | win32con.SMTO_BLOCK, 900, ctypes.byref(response))
    require(sent and response.value, "text_not_confirmed：文本框写入未获确认，请核对原步骤")
    if style & win32con.ES_MULTILINE:
        parent, ident = gui.GetParent(handle), gui.GetDlgCtrlID(handle)
        if (parent and (parent == window or gui.IsChild(window,parent)) and 0 < ident <= 65535
                and gui.GetDlgItem(parent,ident)==handle
                and win32process.GetWindowThreadProcessId(parent)[1]==win32process.GetWindowThreadProcessId(window)[1]):
            sent = send_timeout(parent,win32con.WM_COMMAND,ident | (win32con.EN_CHANGE << 16),handle,
                                win32con.SMTO_ABORTIFHUNG | win32con.SMTO_BLOCK,900,ctypes.byref(response))
            require(sent,"text_not_confirmed：文本已写入，应用尚未确认变更通知")


def push_button_command(window, control):
    handle = control.NativeWindowHandle
    if control.ControlTypeName != "ButtonControl" or not handle or not gui.IsChild(window, handle):
        return None
    cls=gui.GetClassName(handle).casefold()
    managed=bool(re.fullmatch(r"windowsforms\d+\.button\.app\..+",cls))
    if cls!="button" and not managed: return None
    style = gui.GetWindowLong(handle, win32con.GWL_STYLE)
    if style & 15 not in (win32con.BS_PUSHBUTTON, win32con.BS_DEFPUSHBUTTON) and not (managed and style & 15==win32con.BS_OWNERDRAW):
        return None
    parent, identifier = gui.GetParent(handle), gui.GetDlgCtrlID(handle)
    process = win32process.GetWindowThreadProcessId(window)[1]
    require(parent and (parent == window or gui.IsChild(window, parent)) and
            win32process.GetWindowThreadProcessId(handle)[1] == process and
            win32process.GetWindowThreadProcessId(parent)[1] == process,
            "view_changed：按钮或所属窗口已更换")
    if not 0 < identifier <= 65535 and not managed:
        return ()  # An anonymous standard button needs the guarded foreground route.
    try:
        mapped = gui.GetDlgItem(parent, identifier)
    except gui.error:
        mapped = None
    if mapped != handle:
        return ()
    if managed and not 0 < identifier <= 65535:
        # WinForms may assign the native HWND as a 32-bit child ID. WM_COMMAND
        # carries its low word plus the verified full child HWND in lParam.
        matches=[]
        def sibling(h,_):
            if gui.GetParent(h)==parent and gui.GetDlgCtrlID(h)&0xffff==identifier&0xffff: matches.append(h)
            return True
        gui.EnumChildWindows(parent,sibling,None)
        if matches!=[handle]: return ()
        identifier &= 0xffff
    require(control.IsEnabled and not control.IsOffscreen and gui.IsWindowVisible(handle),
            "target_disabled：按钮不可用")
    child = handle
    while child != window:
        require(gui.IsWindowEnabled(child), "target_disabled：按钮或其所属控件未启用")
        child = gui.GetParent(child)
        require(child, "target_changed：按钮已离开此窗口")
    require(gui.IsWindowEnabled(window), "target_disabled：所属窗口未启用")
    return parent, identifier, handle


def _allow_terminal_uia(root=None):
    """P1-27: Allow xterm/terminal UIA controls in full/autonomous modes; keep blocked in readonly/background."""
    return is_foreground_mode(root if root is not None else control_root())


def terminal_control(control):
    identifier = (control.AutomationId or "").casefold()
    kind = (control.ClassName or "").casefold()
    return ("xterm" in kind or identifier in {"terminal", "terminal.input", "terminal-input", "terminal-pane"}
            or "xterm" in identifier or (control.Name or "").strip().casefold() in {"terminal input","终端输入"})


def focused(view, *, root=None):
    item = ui.GetFocusedControl()
    require(item is not None and belongs(view.hwnd, gui.GetForegroundWindow()), "focus_changed：目标窗口当前没有输入焦点")
    allow_term = _allow_terminal_uia(root)
    node = item
    for _ in range(48):
        require(node is not None and not node.IsPassword, "protected_field：无法核实当前输入控件")
        if not allow_term and node.ControlTypeName in EDITABLE | {"DocumentControl", "PaneControl"}:
            require(not terminal_control(node), "protected_field：终端输入在只读/后台模式受限，请使用受控作业")
        native = node.NativeWindowHandle
        if native:
            require(belongs(view.hwnd, native), "focus_changed：输入焦点已移出目标窗口")
        if tuple(node.GetRuntimeId() or ()) == tuple(view.root.GetRuntimeId() or ()):
            return item
        node = node.GetParentControl()
    raise ValueError("focus_changed：无法证实输入焦点属于目标窗口")


def same_control(a, b):
    rid = tuple(a.GetRuntimeId() or ())
    return bool(rid) and rid == tuple(b.GetRuntimeId() or ())


_CHAT_APP_PROCS = {
    "wechat.exe", "weixin.exe", "wxwork.exe", "feishu.exe", "lark.exe",
    "dingtalk.exe", "slack.exe", "teams.exe", "ms-teams.exe", "qq.exe",
    "tim.exe", "claude.exe", "chatgpt.exe", "discord.exe", "telegram.exe",
}


def _is_qt_surface(hwnd):
    try:
        cls = (gui.GetClassName(hwnd) or "").casefold()
        return "qt" in cls and ("qwindow" in cls or cls.startswith("qt"))
    except Exception:
        return False


def _owned_popup_parent(hwnd):
    """Return top-level owner HWND if hwnd is an owned popup/menu window, else 0."""
    try:
        owner = gui.GetWindow(hwnd, win32con.GW_OWNER)
        if owner and owner != hwnd and gui.IsWindow(owner):
            return gui.GetAncestor(owner, 2) or owner
    except Exception:
        pass
    return 0


def _is_chat_surface(hwnd):
    try:
        cls = (gui.GetClassName(hwnd) or "").casefold()
        if any(k in cls for k in (
            "wechat", "weixin", "dingtalk", "feishu", "lark",
            "qt5qwindow", "qt6qwindow", "chrome_widgetwin",
        )):
            return True
        import psutil
        pid = effective_window_pid(hwnd)
        return psutil.Process(pid).name().casefold() in _CHAT_APP_PROCS
    except Exception:
        return False


def document_linebreaks(view, control):
    # Reserve raw VK_RETURN strictly for verified plain Win32 Edit/RichEdit controls
    # with ES_MULTILINE|ES_WANTRETURN on non-browser/non-chat surfaces.
    # NEVER return True for generic aria-multiline=true chat boxes (WeChat/Feishu/Slack/etc.),
    # which treat Enter as "send message"; default multiline text to clipboard paste instead.
    if _is_chromium_surface(view.hwnd) or _is_chat_surface(view.hwnd):
        return False
    native = getattr(control, "NativeWindowHandle", 0)
    if native and belongs(view.hwnd, native):
        cls = (gui.GetClassName(native) or "").casefold()
        if cls == "edit" or cls.startswith("richedit"):
            return (gui.GetWindowLong(native, win32con.GWL_STYLE) & 0x1004) == 0x1004
    return False


def shift_enter_linebreaks(view, control):
    """Return True when Shift+Enter is a safe soft-newline fallback if clipboard paste cannot run."""
    if _is_chromium_surface(view.hwnd) or _is_chat_surface(view.hwnd):
        return True
    if control is None:
        return True
    native = getattr(control, "NativeWindowHandle", 0)
    if native and belongs(view.hwnd, native):
        cls = (gui.GetClassName(native) or "").casefold()
        if cls == "edit" or cls.startswith("richedit"):
            style = gui.GetWindowLong(native, win32con.GWL_STYLE)
            if not (style & win32con.ES_MULTILINE):
                return False
            return not ((style & 0x1004) == 0x1004)
    return getattr(control, "ControlTypeName", "") in {"EditControl", "DocumentControl"}


def expected_pixels(view, condition, guard, probe_only=False):
    require(ocr_allowed(), "ocr_disallowed：非视觉工作进程禁止加载 OCR，请委派视觉进程")
    import numpy as np
    from document_ocr import ocr_lines
    rect = condition.get("region_1000", [0, 0, 1000, 1000])
    require(isinstance(rect, list) and len(rect)==4, "region_1000 需要左上、右下四个坐标")
    left, top = client_point(rect[:2], view.size)
    right, bottom = client_point(rect[2:], view.size)
    require(right>left and bottom>top, "OCR 区域无面积")
    wanted = condition.get("text_contains")
    abort = condition.get("abort_if_text")
    absent = condition.get("not_text")
    require((wanted or abort or absent) and all(v is None or isinstance(v, str) and 0<len(v)<=240 for v in (wanted, abort, absent)),
            "OCR 条件需要可匹配的文字")
    timeout = condition.get("timeout_ms", 2500)
    require(type(timeout) is int and 50<=timeout<=6000, "等待时间需为 50 至 6000 毫秒")
    start=time.monotonic()
    prev_gray = None
    ocr_runs = 0
    skipped_static = 0
    while True:
        guard()
        view.check()
        frame, backend, _ = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=0.5, instance=view.instance, for_export=False)
        run_ocr = False
        bgr = None
        with frame, frame.crop((left, top, right+1, bottom+1)) as crop:
            if max(crop.size) > 1920:
                crop.thumbnail((1920, 1920), Image.Resampling.LANCZOS)
            with crop.convert("L") as gray_img:
                cur_gray = np.asarray(gray_img, dtype=np.int16)
            if prev_gray is None or cur_gray.shape != prev_gray.shape:
                run_ocr = True
            else:
                changed_px = int(np.count_nonzero(np.abs(cur_gray - prev_gray) >= 12))
                if changed_px >= 8:
                    run_ocr = True
            if run_ocr:
                prev_gray = cur_gray
                bgr = np.ascontiguousarray(np.asarray(crop)[:,:,::-1])
        if run_ocr:
            ocr_runs += 1
            lines = ocr_lines(bgr)
            text = " ".join(line[-1] for line in lines)
            guard()
            if abort and abort in text:
                raise ValueError("observed_abort_text："+abort)
            ok_wanted = (wanted is None or wanted in text)
            ok_absent = (absent is None or absent not in text)
            if ok_wanted and ok_absent:
                return {"kind":"ocr_text","matched":wanted,
                        **({"absent": absent} if absent is not None else {}),
                        "region_1000":rect,"backend":backend,
                        "ocr_runs":ocr_runs,"skipped_static_frames":skipped_static,
                        "elapsed_ms":round((time.monotonic()-start)*1000)}
        else:
            skipped_static += 1
            guard()
        if probe_only:
            return None
        remaining = timeout / 1000.0 - (time.monotonic() - start)
        require(remaining > 0, "expectation_timeout：指定区域尚未满足预期文字条件")
        time.sleep(min(0.10, remaining))


def expected(view, condition, guard, baseline_sig=None, probe_only=False):
    if isinstance(condition, dict) and "title_contains" in condition:
        require(not (condition.keys() - {"title_contains", "timeout_ms"}), "title_contains 仅搭配 timeout_ms")
        wanted_title = condition.get("title_contains")
        require(isinstance(wanted_title, str) and 0 < len(wanted_title) <= 240, "title_contains 需要非空标题子串")
        limit = condition.get("timeout_ms", 2000)
        require(type(limit) is int and 50 <= limit <= 6000, "等待时间需为 50 至 6000 毫秒")
        start = time.monotonic()
        until = start + limit / 1000.0
        needle = wanted_title.casefold()
        while True:
            guard()
            require(identity(view.hwnd) == view.instance, "window_changed：目标窗口身份已变化")
            cur_title = gui.GetWindowText(view.hwnd) or ""
            if needle in cur_title.casefold():
                return {"kind": "title_contains", "matched": wanted_title, "title": cur_title[:240],
                        "elapsed_ms": round((time.monotonic() - start) * 1000)}
            if probe_only:
                return None
            if time.monotonic() >= until:
                raise ValueError("expectation_timeout：窗口标题尚未包含预期文字")
            time.sleep(0.06)
    if isinstance(condition,dict) and condition.get("visual_change") is True:
        from PIL import ImageChops
        require(not condition.keys()-{"visual_change","region_1000","timeout_ms"},"帧差等待需要独立的区域条件")
        ref_sig = baseline_sig if baseline_sig is not None else _ensure_visual_baseline(view)
        require(ref_sig is not None,"visual_view_required：请用带图快照建立帧差基准")
        rect=condition.get("region_1000",[0,0,1000,1000])
        box=pixel_region(rect,ref_sig.size)
        timeout=condition.get("timeout_ms",2500)
        require(type(timeout) is int and 50<=timeout<=6000,"等待时间需为 50 至 6000 毫秒")
        start=time.monotonic()
        with ref_sig.crop(box) as previous,previous.convert("L") as baseline:
            while True:
                guard()
                view.check()
                frame,backend,_=checked_frame(view.hwnd,view.bounds,view.root,mask_ttl=1.5,instance=view.instance,for_export=False)
                with frame,fingerprint(frame) as small,small.crop(box) as part,part.convert("L") as now:
                    with ImageChops.difference(baseline,now) as delta:
                        changed=sum(delta.histogram()[20:])
                guard()
                if changed>=max(1,round(baseline.width*baseline.height*.015)):
                    return {"kind":"visual_change","region_1000":rect,"changed_pixels":changed,"backend":backend,
                            "elapsed_ms":round((time.monotonic()-start)*1000)}
                remaining=timeout/1000-(time.monotonic()-start)
                require(remaining>0,"expectation_timeout：指定区域的画面尚未变化")
                time.sleep(min(.10,remaining))
    if isinstance(condition,dict) and ("text_contains" in condition or "abort_if_text" in condition or "not_text" in condition):
        require(not condition.keys()-{"text_contains","abort_if_text","not_text","region_1000","timeout_ms"}, "请分别指定 OCR 或控件条件")
        return expected_pixels(view,condition,guard,probe_only)
    if isinstance(condition, dict) and condition.get("not_exists") is True:
        require(condition.keys() <= {"selector", "not_exists", "timeout_ms"} and "selector" in condition,
                "not_exists 需要指定 selector")
        limit = condition.get("timeout_ms", 2000)
        require(type(limit) is int and 50 <= limit <= 6000, "等待时间需为 50 至 6000 毫秒")
        start = time.monotonic()
        until = start + limit / 1000.0
        while True:
            guard()
            view.check()
            exists = True
            try:
                node = select(view, condition["selector"])
                exists = node is not None
            except ValueError as exc:
                if str(exc).startswith("selector_ambiguous"):
                    exists = True
                else:
                    raise
            except COMError:
                exists = True
            if not exists:
                return {"kind": "uia_not_exists", "elapsed_ms": round((time.monotonic() - start) * 1000)}
            if probe_only:
                return None
            if time.monotonic() >= until:
                raise ValueError("expectation_timeout：目标控件仍存在")
            time.sleep(0.06)
    require(isinstance(condition, dict) and condition.keys() <= {"selector", "focused", "has_focus", "value", "timeout_ms"}
            and (("selector" in condition) != (condition.get("focused") is True)), "预期结果需要唯一控件或当前焦点")
    limit = condition.get("timeout_ms", 2000)
    require(type(limit) is int and 50 <= limit <= 6000, "等待时间需为 50 至 6000 毫秒")
    wanted = condition.get("value")
    require(wanted is None or isinstance(wanted, str) and len(wanted) <= 8000, "预期文字过长")
    until = time.monotonic() + limit/1000
    while True:
        guard()
        view.check()
        observed = False
        try:
            if "selector" in condition:
                node = select(view, condition["selector"])
                c = node.control if node else None
            else:
                c = focused(view)
            focus_matches = c is not None and (condition.get("has_focus") is not True or
                            belongs(view.hwnd, gui.GetForegroundWindow()) and within_root(ui.GetFocusedControl(), c))
            observed = focus_matches and (wanted is None or value_of(c) == wanted)
        except COMError:
            # The provider may replace an edit element when a menu closes. Re-read only.
            pass
        if observed:
            evidence = {"kind": "uia_exists" if wanted is None else "uia_value",
                        "hwnd": view.hwnd, "control_id": list(c.GetRuntimeId() or ())}
            if wanted is not None:
                evidence.update(characters=len(wanted), sha256=hashlib.sha256(wanted.encode()).hexdigest())
            return evidence
        if probe_only:
            return None
        if time.monotonic() >= until:
            raise ValueError("expectation_timeout：尚未读到预期结果")
        time.sleep(0.06)


def _resolve_text_target(view, text_query, after_input=False):
    """Resolve a text target via UIA first, then view OCR marks, then live OCR (when allowed)."""
    require(isinstance(text_query, str) and 0 < len(text_query.strip()) <= 240, "text 目标需要非空字符串")
    query = text_query.strip()
    needle = query.casefold()
    # 1. Try exact UIA name first, then case-insensitive substring (interactive preferred).
    node = select(view, {"name": query})
    if node is None:
        node = select(view, {"name_contains": query})
    if node is not None:
        control = validate_node(view, node, after_input)
        return control, center(local_rect(control, view.bounds)), False
    # 2. Check existing OCR marks on view.
    ocr_hits = [
        m for m in (view.marks or {}).values()
        if isinstance(m, dict) and m.get("source") == "OCR" and m.get("rect")
        and needle in (m.get("text") or "").casefold()
    ]
    if len(ocr_hits) == 1:
        _ensure_visual_baseline(view)
        require(view.signature is not None, "visual_view_required：请先获取带图像的快照")
        return None, center(ocr_hits[0]["rect"]), True
    if len(ocr_hits) > 1:
        exact_ocr = [m for m in ocr_hits if (m.get("text") or "").strip().casefold() == needle]
        if len(exact_ocr) == 1:
            _ensure_visual_baseline(view)
            require(view.signature is not None, "visual_view_required：请先获取带图像的快照")
            return None, center(exact_ocr[0]["rect"]), True
        raise ValueError("selector_ambiguous：多个 OCR 文字匹配，请使用 mark、point_1000 或更具体文字")
    # 3. Live OCR fallback when running on visionWorker.
    if ocr_allowed():
        from win_grounding import target_map
        frame, _, masked = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=1.5, instance=view.instance, for_export=False)
        with frame:
            marks, _ = target_map(
                frame, [], ocr=True, vision=False,
                model_dir=os.environ.get("GEMINI_OFFICE_MODEL_DIR", ROOT / "models"),
                protected=masked, limit=None,
            )
            live_hits = [m for m in marks if m.get("rect") and needle in (m.get("text") or "").casefold()]
            if len(live_hits) > 1:
                exact_live = [m for m in live_hits if (m.get("text") or "").strip().casefold() == needle]
                if len(exact_live) == 1:
                    live_hits = exact_live
            if len(live_hits) == 1:
                if view.signature is None:
                    view.signature = fingerprint(frame)
                return None, center(live_hits[0]["rect"]), True
            require(not live_hits, "selector_ambiguous：多个 OCR 文字匹配，请使用 mark、point_1000 或更具体文字")
    raise ValueError("target_not_found：未找到包含指定文字的目标控件")


def _element_unavailable(error):
    return isinstance(error, COMError) and (error.hresult & 0xFFFFFFFF) == 0x80040201


def resolve_target(view, step, after_input=False):
    action = step.get("action")
    target_keys = ("ref", "mark", "point", "point_1000", "selector", "focused")
    if action != "type":
        target_keys = (*target_keys, "text")
    kinds = [k for k in target_keys if k in step]
    if not kinds and (action in ("key", "key_down", "key_up", "mouse_up") or action == "type" and after_input):
        # A window-level shortcut, key_down/key_up, mouse_up, or post-click type reuses the current target/focus.
        return None, None, False
    require(len(kinds) == 1, "每一步需要一个清晰的控件、编号、坐标或焦点目标")
    kind = kinds[0]
    arg = step[kind]
    node = point = None
    visual = False
    if kind in ("ref", "mark"):
        require(type(arg) is int and arg > 0, "编号无效")
    if kind == "ref":
        node = ensure_view_node(view, arg)
        if node is None and str(arg) in (getattr(view, "saved_nodes", None) or {}):
            raise ValueError("stale_ref：原控件已刷新，请按新快照选择目标")
        require(node, "控件 ref 不属于本次观察")
    elif kind == "selector":
        node = select(view, arg)
        require(node, "目标控件未出现")
    elif kind == "text":
        return _resolve_text_target(view, arg, after_input)
    elif kind == "mark":
        mark = view.marks.get(arg)
        require(mark is not None, "mark 不属于本次观察")
        if mark["source"] == "UIA":
            node = ensure_view_node(view, mark.get("ref"))
            if node is None:
                if mark.get("rect") and _ensure_visual_baseline(view) is not None:
                    point, visual = center(mark["rect"]), True
                else:
                    raise ValueError("view_changed：标号对应的控件已不在当前视图，请重新观察")
        else:
            point, visual = center(mark["rect"]), True
    elif kind == "point_1000":
        point, visual = client_point(arg, view.size), True
    elif kind == "point":
        require(isinstance(arg, list) and len(arg) == 2 and
                all(type(v) is int and 0 <= v < s for v, s in zip(arg, view.size)), "像素坐标超出客户区")
        point, visual = tuple(arg), True
    else:
        require(arg is True and action in ("type", "key", "key_down", "key_up"), "focused 仅用于当前焦点的文字或按键")
        return focused(view), None, False
    if node:
        try:
            control = validate_node(view, node, after_input)
            return control, center(local_rect(control, view.bounds)), False
        except COMError as error:
            if not _element_unavailable(error):
                raise
        # A provider can drop a COM wrapper while the same UI element still exists.
        # Rebind before input, requiring the original runtime ID, role, name and position.
        view.check()
        rebound = _rebind_stored_node_fast(view, {"id":node.runtime_id, "row":node.row,
                                                  "value_digest":node.value_digest}) if node.runtime_id else None
        if rebound is None:
            raise ValueError("stale_ref：原控件已刷新，请按新快照选择目标")
        control = validate_node(view, rebound, after_input)
        if kind == "ref":
            view.nodes[arg] = rebound
        return control, center(local_rect(control, view.bounds)), False
    if step.get("action") == "move":
        return None, point, visual
    _ensure_visual_baseline(view)
    require(view.signature is not None, "visual_view_required：请先获取带图像的快照")
    return None, point, visual


def _store_recent_sig(view, sig):
    if view is None or sig is None:
        return
    old = getattr(view, "_recent_sig", None)
    if old is not None and old[1] is not None:
        try:
            old[1].close()
        except Exception:
            pass
    try:
        view._recent_sig = (time.monotonic(), sig.copy())
    except Exception:
        pass


def _peek_recent_sig(view, max_age=0.15):
    item = getattr(view, "_recent_sig", None)
    if not item or item[1] is None:
        return None
    ts, img = item
    if (time.monotonic() - ts) > max_age:
        return None
    try:
        return img.copy()
    except Exception:
        return None


def _clear_recent_sig(view):
    if view is None:
        return
    old = getattr(view, "_recent_sig", None)
    if old is not None:
        if old[1] is not None:
            try:
                old[1].close()
            except Exception:
                pass
        try:
            view._recent_sig = None
        except Exception:
            pass


_L0_VISUAL_ACTIONS = frozenset({"move", "scroll", "wheel", "scroll_until"})
_NON_CONTAINER_ROLES = frozenset({
    "ButtonControl", "CheckBoxControl", "RadioButtonControl", "MenuItemControl",
    "TabItemControl", "ListItemControl", "TreeItemControl", "DataItemControl",
    "HyperlinkControl", "ComboBoxControl", "EditControl", "SliderControl",
    "SplitButtonControl", "ToggleButtonControl",
})


def _call_checked_frame(view, *, mask_ttl=1.5, for_export=False, min_seq=None):
    """Invoke checked_frame with compatibility for legacy positional-only test shims."""
    kw = {"mask_ttl": mask_ttl, "instance": getattr(view, "instance", None), "for_export": for_export}
    if min_seq is not None:
        kw["min_seq"] = int(min_seq)
    try:
        return checked_frame(view.hwnd, view.bounds, view.root, **kw)
    except TypeError:
        return checked_frame(view.hwnd, view.bounds, view.root)


def _view_all_rows(view):
    saved = getattr(view, "saved_rows", None)
    if isinstance(saved, list) and saved:
        return saved
    nodes = getattr(view, "nodes", None)
    if isinstance(nodes, dict) and nodes:
        return [n.row for n in nodes.values() if getattr(n, "row", None)]
    return []


def _prior_uia_row_at_point(view, point):
    """Find the tightest interactive UIA row in the snapshot containing client point."""
    if view is None or point is None:
        return None
    hits = []
    for row in _view_all_rows(view):
        if not isinstance(row, dict) or not row.get("interactive"):
            continue
        rect = row.get("rect")
        if not rect or len(rect) != 4 or not contains(rect, point):
            continue
        w = max(1, rect[2] - rect[0])
        h = max(1, rect[3] - rect[1])
        role = row.get("role") or ""
        is_leaf = 0 if role in _NON_CONTAINER_ROLES else 1
        hits.append((is_leaf, w * h, row))
    if not hits:
        return None
    hits.sort(key=lambda item: (item[0], item[1]))
    return hits[0][2]


def _title_is_high_risk(title):
    cleaned = str(title or "").strip()
    if not cleaned:
        return False
    from window_review import DESTRUCTIVE, FINANCE, LOGIN, LOGIN_STATUS_IGNORE, MFA, READ_DETAILS, STRONG_FINANCE_TITLE
    if STRONG_FINANCE_TITLE.search(cleaned) or DESTRUCTIVE.search(cleaned):
        return True
    if FINANCE.search(cleaned) and not READ_DETAILS.fullmatch(cleaned):
        return True
    stripped = LOGIN_STATUS_IGNORE.sub(" ", cleaned)
    if LOGIN.search(stripped) or MFA.search(stripped):
        return True
    return False


def _label_is_high_risk(label, *, include_generic_confirm=False):
    cleaned = str(label or "").strip()
    if not cleaned:
        return False
    from window_review import DESTRUCTIVE, FINANCE, GENERIC_CONFIRM, READ_DETAILS
    if READ_DETAILS.fullmatch(cleaned):
        return False
    if FINANCE.search(cleaned) or DESTRUCTIVE.search(cleaned) or _DESKTOP_IRREVERSIBLE_RE.search(cleaned):
        return True
    if include_generic_confirm and GENERIC_CONFIRM.fullmatch(cleaned):
        return True
    return False


def _classify_visual_guard_tier(view, step=None, point=None, mark=None, *, approved=None, live_title=None):
    """Classify visual drift guard strictness into L0 (read-only/nav), L1 (reversible), or L2 (strict/high-risk).

    Independent of desktop-access.txt autonomous mode: even when autonomous skips human approval popups,
    L2 high-risk actions keep full strict dual visual verification and NEVER enter Stage 3 dynamic bypass.
    """
    if approved is not None or step is None or not isinstance(step, dict):
        return "L2"
    action = str(step.get("action") or "").strip().lower()
    if action in _L0_VISUAL_ACTIONS:
        return "L0"
    title = (live_title or "") if isinstance(live_title, str) else ""
    if not title:
        title = getattr(view, "title", "") or ""
    hwnd = getattr(view, "hwnd", 0)
    if not title and hwnd:
        try:
            if gui.IsWindow(hwnd):
                title = gui.GetWindowText(hwnd) or ""
        except Exception:
            title = ""
    risky_title = _title_is_high_risk(title)
    if action == "drag":
        if risky_title or _is_irreversible_desktop_step(step, None, view):
            return "L2"
        return "L0"
    if risky_title:
        return "L2"
    if _is_irreversible_desktop_step(step, None, view):
        return "L2"
    # Collect any labels associated with this step, mark, or target point.
    labels = []
    if isinstance(mark, dict) and mark.get("text"):
        labels.append(mark["text"])
    if point is not None and view is not None:
        prior_row = _prior_uia_row_at_point(view, point)
        if prior_row and prior_row.get("name"):
            labels.append(prior_row["name"])
        marks_map = getattr(view, "marks", None) or {}
        if isinstance(marks_map, dict) and marks_map:
            near = nearby_label(marks_map.values(), point, padding=24)
            if near and near.get("text"):
                labels.append(near["text"])
    for lbl in labels:
        if _label_is_high_risk(lbl, include_generic_confirm=False):
            return "L2"
    # Pure in-memory financial/destructive context check (independent of autonomous mode,
    # zero extra GetWindowText or UIA re-walk overhead).
    if view is not None:
        try:
            from window_review import DESTRUCTIVE, _context_is_financial
            view_rows = getattr(view, "saved_rows", None) or [
                n.row for n in (getattr(view, "nodes", None) or {}).values() if hasattr(n, "row")
            ]
            view_marks = list((getattr(view, "marks", None) or {}).values())
            if _context_is_financial(title, view_rows, view_marks):
                return "L2"
            if title and DESTRUCTIVE.search(title):
                return "L2"
            for lbl in labels:
                if DESTRUCTIVE.search(str(lbl)):
                    return "L2"
        except Exception:
            pass
    return "L1"


def _probe_live_uia_at_point(view, point):
    """Best-effort live UIA probe at client point; returns dict or None if unavailable."""
    if view is None or point is None:
        return None
    hwnd = getattr(view, "hwnd", 0)
    root = getattr(view, "root", None)
    bounds = getattr(view, "bounds", None)
    if not hwnd or root is None or not bounds or len(bounds) != 4:
        return None
    sx = int(bounds[0] + point[0])
    sy = int(bounds[1] + point[1])
    try:
        hit = ui.ControlFromPoint(sx, sy)
    except Exception:
        return None
    if hit is None:
        return None
    try:
        is_pw = bool(getattr(hit, "IsPassword", False))
    except Exception:
        is_pw = False
    try:
        in_root = bool(within_root(hit, root))
    except Exception:
        in_root = True
    if not in_root:
        # Ignore unrelated real desktop hits for synthetic/closed HWNDs, and ignore unrelated
        # user foreground windows when hwnd is an inactive background window (e.g. Tier-2 PostMessage).
        try:
            if not gui.IsWindow(hwnd):
                return None
        except Exception:
            return None
        try:
            fg = gui.GetForegroundWindow()
        except Exception:
            fg = 0
        popup_hwnd = getattr(view, "popup_hwnd", None)
        is_active = (fg == hwnd) or (popup_hwnd and fg == popup_hwnd)
        same_app_popup = False
        if not is_active:
            try:
                hit_hwnd = int(getattr(hit, "NativeWindowHandle", 0) or 0)
                if hit_hwnd:
                    top_hwnd = ctypes.windll.user32.GetAncestor(hit_hwnd, 2) or hit_hwnd  # GA_ROOT = 2
                    _, target_pid = win32process.GetWindowThreadProcessId(hwnd)
                    _, hit_pid = win32process.GetWindowThreadProcessId(top_hwnd)
                    same_app_popup = bool(top_hwnd != hwnd and hit_pid == target_pid)
            except Exception:
                same_app_popup = False
        if not is_active and not same_app_popup:
            return None
    try:
        role = str(getattr(hit, "ControlTypeName", "") or "")
    except Exception:
        role = ""
    try:
        name = str(getattr(hit, "Name", "") or "").strip()
    except Exception:
        name = ""
    try:
        aid = str(getattr(hit, "AutomationId", "") or "").strip()
    except Exception:
        aid = ""
    try:
        enabled = bool(getattr(hit, "IsEnabled", True))
    except Exception:
        enabled = True
    try:
        rect = local_rect(hit, bounds)
    except Exception:
        rect = None
    return {
        "control": hit,
        "foreign": not in_root,
        "is_password": is_pw,
        "role": role,
        "name": name,
        "automation_id": aid,
        "enabled": enabled,
        "rect": rect,
    }


def _rect_iou(a, b):
    if not a or not b or len(a) != 4 or len(b) != 4:
        return 0.0
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = float((ix2 - ix1) * (iy2 - iy1))
    area_a = max(0.0, float((a[2] - a[0]) * (a[3] - a[1])))
    area_b = max(0.0, float((b[2] - b[0]) * (b[3] - b[1])))
    union = area_a + area_b - inter
    return (inter / union) if union > 0.0 else 0.0


def _raise_view_changed(view, message="view_changed：画面或目标区域已经变化，请重新观察"):
    hwnd = getattr(view, "hwnd", 0)
    suffix = ""
    if hwnd:
        try:
            suffix = view_diff_summary(
                hwnd,
                expected_bounds=getattr(view, "bounds", None),
                expected_title=getattr(view, "title", "") or None,
                expected_popup=getattr(view, "popup_hwnd", None),
            )
        except Exception:
            suffix = ""
    raise ValueError(message + suffix)


def _check_secret_point(point, masks, view=None):
    all_masks = list(masks or ())
    v_masks = getattr(view, "masks", None)
    if v_masks:
        all_masks.extend(v_masks)
    require(not any(contains(box, point) for box in all_masks), "protected_field：该点位于受保护控件")


def _normalize_benign_title(title):
    s = str(title or "").strip()
    if not s:
        return ""
    s = re.sub(r"^\(\d+\+?\)\s*", "", s)
    s = re.sub(r"(和另外\s*)\d+(\s*个页面)", r"\1#\2", s)
    s = re.sub(r"(\band\s+)\d+(\s+more\s+pages?\b)", r"\1#\2", s, flags=re.I)
    return s


def validate_point(view, point, visual, after_input=False, mark=None, *, step=None, risk_tier=None, approved=None):
    if point is None:
        return
    hwnd = getattr(view, "hwnd", 0)
    instance = getattr(view, "instance", None)
    if not visual:
        masks = (
            secret_rects(view.root, view.bounds, ttl=0.0, hwnd=hwnd, instance=instance)
            if getattr(view, "root", None) is not None else ()
        )
        _check_secret_point(point, masks, view)
        return point

    # Determine visual guard tier (L0 / L1 / L2); approved or step=None ALWAYS stays strict L2.
    if approved is not None:
        tier = "L2"
    elif risk_tier in ("L0", "L1", "L2"):
        tier = risk_tier
    else:
        tier = _classify_visual_guard_tier(view, step=step, point=point, mark=mark, approved=approved)

    # All-tier Pre-check: unexpected owned_popup & high-risk title mutation ALWAYS block view_changed.
    old_title = getattr(view, "title", "") or ""
    expected_popup = getattr(view, "popup_hwnd", None)
    cur_title = old_title
    cur_popup = expected_popup
    title_changed = False
    popup_changed = False
    if hwnd:
        try:
            cur_popup = owned_popup(hwnd)
        except Exception:
            cur_popup = expected_popup
        if cur_popup and cur_popup != expected_popup:
            popup_changed = True
            _raise_view_changed(view, "view_changed：检测到新弹出窗口，请重新观察")
        if old_title:
            try:
                live_title = gui.GetWindowText(hwnd) or ""
                if live_title != old_title:
                    if _title_is_high_risk(live_title):
                        title_changed = True
                    elif _normalize_benign_title(live_title) != _normalize_benign_title(old_title):
                        title_changed = True
                cur_title = live_title
            except Exception:
                cur_title = old_title
            if title_changed and _title_is_high_risk(cur_title):
                _raise_view_changed(view, "view_changed：窗口标题已变为高危或敏感状态，请重新观察")

    # Live UIA probe (<3ms) for password guard, foreign popup guard, high-risk escalation, and L1 Stage 0 anchor.
    live_uia = _probe_live_uia_at_point(view, point)
    if live_uia is not None:
        if live_uia["is_password"]:
            raise ValueError("protected_field：该点位于受保护控件")
        if live_uia["foreign"] and tier != "L0":
            _raise_view_changed(view, "view_changed：落点已被新弹窗或其它窗口遮挡，请重新观察")

    # L0 (read-only / navigation: move, scroll, wheel, scroll_until, non-sensitive drag):
    # view.check() + secret_rects + popup guard; NO pixel frame-diff abort!
    if tier == "L0":
        masks = (
            secret_rects(view.root, view.bounds, ttl=1.5, hwnd=hwnd, instance=instance)
            if getattr(view, "root", None) is not None else ()
        )
        _check_secret_point(point, masks, view)
        try:
            view._last_visual_guard = "l0_navigation"
        except Exception:
            pass
        return point

    prior_row = _prior_uia_row_at_point(view, point)
    uia_name_mismatch = False
    if tier == "L1" and live_uia is not None:
        live_name = live_uia["name"]
        prior_name = (prior_row.get("name") or "").strip() if prior_row else ""
        # Real-time high-risk escalation: if a payment/delete/confirm control suddenly appears at point,
        # immediately promote to L2 and reject view_changed!
        if live_name and _label_is_high_risk(live_name, include_generic_confirm=(live_name != prior_name)):
            if not prior_name or fuzzy_name_score(prior_name, live_name) < 0.85:
                _raise_view_changed(view, "view_changed：目标位置出现高危或确认控件，请重新观察")
            tier = "L2"
        # Named button replaced by a different named button -> immediately reject view_changed!
        # Exempt non-password, non-L2 EditControl dynamic/rotating placeholder drift when role & rect match (IoU >= 0.85).
        is_benign_edit_placeholder = (
            tier == "L1"
            and prior_row is not None
            and live_uia["role"] == "EditControl"
            and prior_row.get("role") == "EditControl"
            and live_uia.get("rect")
            and prior_row.get("rect")
            and _rect_iou(prior_row["rect"], live_uia["rect"]) >= 0.85
        )
        if (
            prior_row is not None
            and prior_name
            and live_name
            and live_uia["role"] in _NON_CONTAINER_ROLES
            and not is_benign_edit_placeholder
            and fuzzy_name_score(prior_name, live_name) < 0.85
        ):
            uia_name_mismatch = True
            _raise_view_changed(view, "view_changed：目标位置的控件名称已变更，请重新观察")
        # Stage 0 (Live UIA anchor passthrough, ~3ms, 0 pixel capture needed):
        # Solves translucent/hover video player controls (e.g. ButtonControl '音量') during live video playback,
        # dynamic EditControl placeholders, and unchanged L1 UIA container bounds after scroll/lazy-thumbnail load!
        if (
            tier == "L1"
            and prior_row is not None
            and live_uia["enabled"]
            and live_uia["role"] == prior_row.get("role")
        ):
            same_aid = bool(prior_row.get("automation_id") and live_uia["automation_id"] == prior_row.get("automation_id"))
            name_ok = bool(prior_name and fuzzy_name_score(prior_name, live_name) >= 0.85)
            drift = _center_shift(prior_row.get("rect"), live_uia["rect"]) if live_uia["rect"] else 0.0
            iou = _rect_iou(prior_row.get("rect"), live_uia["rect"]) if (prior_row.get("rect") and live_uia["rect"]) else 0.0
            same_non_container = (
                live_uia["role"] in _NON_CONTAINER_ROLES
                and (same_aid or name_ok or is_benign_edit_placeholder)
                and drift <= 24.0
            )
            _bounded_card_roles = (
                "GroupControl", "ListItemControl", "DataItemControl", "CustomControl",
                "TabItemControl", "ImageControl", "PaneControl",
            )
            view_area = max(1.0, float(view.size[0] * view.size[1])) if getattr(view, "size", None) else 0.0
            live_rect = live_uia.get("rect")
            live_area = (
                max(0.0, float((live_rect[2] - live_rect[0]) * (live_rect[3] - live_rect[1])))
                if (live_rect and len(live_rect) == 4) else view_area
            )
            container_name_ok = (not prior_name and not live_name) or same_aid or name_ok
            same_container_rect = (
                live_uia["role"] in _bounded_card_roles
                and view_area > 0.0
                and live_area <= 0.45 * view_area
                and not title_changed
                and not popup_changed
                and container_name_ok
                and iou >= 0.90
                and drift <= 12.0
            )
            if same_non_container or same_container_rect:
                masks = (
                    secret_rects(view.root, view.bounds, ttl=1.5, hwnd=hwnd, instance=instance)
                    if getattr(view, "root", None) is not None else ()
                )
                if same_non_container and live_uia["rect"]:
                    live_pt = center(live_uia["rect"])
                elif same_container_rect and live_uia["rect"] and prior_row.get("rect"):
                    pcx, pcy = center(prior_row["rect"])
                    lcx, lcy = center(live_uia["rect"])
                    rx1, ry1, rx2, ry2 = live_uia["rect"]
                    adj_x = max(rx1, min(max(rx1, rx2 - 1), int(round(point[0] + (lcx - pcx)))))
                    adj_y = max(ry1, min(max(ry1, ry2 - 1), int(round(point[1] + (lcy - pcy)))))
                    live_pt = (adj_x, adj_y)
                else:
                    live_pt = point
                _check_secret_point(live_pt, masks, view)
                try:
                    view._last_visual_guard = "uia_anchor" if same_non_container else "uia_container_bounds"
                except Exception:
                    pass
                return live_pt

    # Capture frame 1 (single capture in Stage 1 / Stage 2 / L2 normal path, preserving _bg_message_step frame reuse).
    frame, _, masks = _call_checked_frame(view, mask_ttl=1.5, for_export=False)
    with frame, fingerprint(frame) as current:
        _check_secret_point(point, masks, view)
        grid = normalized(point, view.size)

        if tier == "L1":
            target_rect = None
            if isinstance(mark, dict) and mark.get("rect"):
                target_rect = mark["rect"]
            elif prior_row and prior_row.get("rect"):
                target_rect = prior_row["rect"]

            # Stage 1: Tight ROI pixel match (0ms extra overhead; ignores raging adjacent video frames!)
            if matches_view(view.signature, current, grid, target_rect=target_rect, view_size=view.size, tight=True):
                _store_recent_sig(view, current)
                try:
                    view._last_visual_guard = "tight_roi"
                except Exception:
                    pass
                return point

            # Stage 2: Tight core-edge relocation without background ring requirement (~3ms; survives hover color + micro-shift!)
            updated = relocated_point(
                view.signature, current, grid,
                target_rect=target_rect, view_size=view.size, allow_dynamic_bg=True,
            )
            if updated is not None:
                ux, uy = client_point(updated, view.size)
                if abs(ux - point[0]) <= 48 and abs(uy - point[1]) <= 48:
                    new_pt = (ux, uy)
                    _check_secret_point(new_pt, masks, view)
                    _store_recent_sig(view, current)
                    try:
                        view._last_visual_guard = "tight_edge_relocate"
                    except Exception:
                        pass
                    return new_pt
            ocr_mark_candidate = mark if (isinstance(mark, dict) and mark.get("source") == "OCR") else None
            if ocr_allowed() and (after_input or ocr_mark_candidate is not None):
                ocr_mark = ocr_mark_candidate or nearby_label(
                    (getattr(view, "marks", None) or {}).values(), point,
                )
                lbl_updated = relocated_label(frame, ocr_mark)
                if lbl_updated is not None:
                    new_pt = client_point(lbl_updated, view.size)
                    _check_secret_point(new_pt, masks, view)
                    _store_recent_sig(view, current)
                    try:
                        view._last_visual_guard = "ocr_label_relocate"
                    except Exception:
                        pass
                    return new_pt

            # C1-11 Stage 2c: Lightweight Canvas / non-UIA target re-anchoring when bounded target geometry
            # is intact and tight target ROI only experienced minor non-critical pixel jitter (<= 3.5%, no dim cover),
            # strictly restricted to L1 with unchanged title/popup and bounded target_rect (<= 35% window area).
            if (
                not title_changed
                and not popup_changed
                and not uia_name_mismatch
                and target_rect
                and len(target_rect) == 4
                and getattr(view, "size", None)
                and view.signature is not None
            ):
                vw_a = max(1.0, float(view.size[0] * view.size[1]))
                tr_a = max(0.0, float((target_rect[2] - target_rect[0]) * (target_rect[3] - target_rect[1])))
                if 0.0 < tr_a <= 0.35 * vw_a:
                    try:
                        t_box = target_sig_box(
                            current.size, grid, target_rect=target_rect, view_size=view.size, tight=True,
                        )
                        old_crop = view.signature.crop(t_box)
                        cur_crop = current.crop(t_box)
                        try:
                            roi_jitter = float(grid_diff_ratio(old_crop, cur_crop))
                        finally:
                            old_crop.close()
                            cur_crop.close()
                        dim_probe = roi_temporal_motion(view.signature, current, t_box)
                        if roi_jitter <= 0.035 and not dim_probe.get("uniform_dim_cover"):
                            _check_secret_point(point, masks, view)
                            _store_recent_sig(view, current)
                            try:
                                view._last_visual_guard = "canvas_bounds_stable"
                            except Exception:
                                pass
                            return point
                    except Exception:
                        pass

            # Stage 3: Live dual-frame temporal motion proof (~60ms, ONLY when Stages 0-2 didn't match).
            # Proves target ROI is actively animating video/canvas (not a static replacement button or static popup cover!).
            if not title_changed and not popup_changed and not uia_name_mismatch:
                seq_before = wgc_session_seq(hwnd) if hwnd else None
                if seq_before is not None:
                    if not wait_wgc_fresh_frame(hwnd, seq_before + 1, timeout=0.08):
                        time.sleep(0.06)
                else:
                    time.sleep(0.06)
                # Re-check popup & title after the 60ms interval before accepting live media motion.
                if hwnd:
                    try:
                        pop2 = owned_popup(hwnd)
                        if pop2 and pop2 != expected_popup:
                            _raise_view_changed(view, "view_changed：检测到新弹出窗口，请重新观察")
                        title2 = gui.GetWindowText(hwnd) or ""
                        if old_title and title2 != old_title and (
                            _title_is_high_risk(title2)
                            or _normalize_benign_title(title2) != _normalize_benign_title(old_title)
                        ):
                            _raise_view_changed(view, "view_changed：窗口标题已变化，请重新观察")
                    except ValueError:
                        raise
                    except Exception:
                        pass
                frame2, _, masks2 = _call_checked_frame(
                    view, mask_ttl=1.5, for_export=False,
                    min_seq=(seq_before + 1 if seq_before is not None else None),
                )
                with frame2, fingerprint(frame2) as current2:
                    _check_secret_point(point, masks2, view)
                    roi_box = target_sig_box(
                        current.size, grid, target_rect=target_rect, view_size=view.size, tight=True,
                    )
                    motion = roi_temporal_motion(current, current2, roi_box)
                    if motion["roi_moving"] and not motion["uniform_dim_cover"]:
                        _store_recent_sig(view, current2)
                        try:
                            view._last_visual_guard = "dynamic_media_roi"
                        except Exception:
                            pass
                        return point

            _raise_view_changed(view)

        # L2 (strict high-risk irreversible & step=None backward-compatible default):
        # Full dual check (target ROI + surrounding context ring); NEVER enters Stage 3 dynamic bypass!
        if not matches_view(view.signature, current, grid):
            updated = relocated_point(view.signature, current, grid, allow_dynamic_bg=False)
            if updated is not None:
                ux, uy = client_point(updated, view.size)
                if abs(ux - point[0]) > 48 or abs(uy - point[1]) > 48:
                    updated = None
            if updated is None and after_input and ocr_allowed():
                if not mark or mark.get("source") != "OCR":
                    mark = nearby_label((getattr(view, "marks", None) or {}).values(), point)
                updated = relocated_label(frame, mark)
            if updated is None:
                _raise_view_changed(view)
            point = client_point(updated, view.size)
        _store_recent_sig(view, current)
        try:
            view._last_visual_guard = "l2_strict"
        except Exception:
            pass
    _check_secret_point(point, masks, view)
    return point


def _is_chromium_surface(hwnd):
    try:
        cls = gui.GetClassName(hwnd)
        if cls.startswith(("Chrome_WidgetWin", "Chrome_RenderWidgetHost")):
            return True
        import psutil
        pid = effective_window_pid(hwnd)
        name = psutil.Process(pid).name().casefold()
        return name in {"chrome.exe", "msedge.exe", "brave.exe", "vivaldi.exe", "opera.exe", "chromium.exe", "electron.exe"}
    except Exception:
        return False


def _supports_reliable_bg_messages(hwnd, point, size):
    """Return True if the deepest child HWND at point is a classic Win32 control that reliably processes WM_CHAR/WM_KEYDOWN/WM_MOUSEWHEEL."""
    try:
        target_pt = point or (size[0] // 2, size[1] // 2)
        target_hwnd, _, _ = resolve_child_target(hwnd, target_pt)
        cls = (gui.GetClassName(target_hwnd) or "").casefold()
        if cls in {"edit", "scintilla", "listbox", "combobox", "scrollbar", "syslistview32", "systreeview32"}:
            return True
        if cls.startswith("richedit"):
            return True
    except Exception:
        pass
    return False


def _frame_changed(before_sig, hwnd, bounds, root, focus_point=None, view_size=None, instance=None):
    from PIL import ImageChops
    try:
        frame, _, _ = checked_frame(hwnd, bounds, root, mask_ttl=1.5, instance=instance, for_export=False)
    except Exception:
        return False
    with frame, fingerprint(frame) as now_sig:
        with before_sig.convert("L") as a, now_sig.convert("L") as b, ImageChops.difference(a, b) as diff:
            if focus_point and view_size:
                gx, gy = client_point(normalized(focus_point, view_size), now_sig.size)
                box = (max(0, gx - 24), max(0, gy - 16), min(now_sig.width, gx + 25), min(now_sig.height, gy + 17))
                with diff.crop(box) as local:
                    return sum(local.histogram()[12:]) >= 3
            return sum(diff.histogram()[18:]) >= 6
    return False


_BG_CLICK_UNSUPPORTED = {}
_BG_CLICK_CACHE_TTL = 120.0
_OCR_ESCALATE_HWNDS = {}
_INPUT_PROFILE_LOCK = threading.Lock()
_INPUT_PROFILE_MEM = {}
_INPUT_PROFILE_LOADED_PATH = None


def _input_profile_path():
    base = Path(os.environ.get("GEMINI_OFFICE_STATE", ROOT / "office-jobs"))
    return base / ".input-capability-profile.json"


def _load_input_capability_profiles():
    global _INPUT_PROFILE_LOADED_PATH
    path = _input_profile_path()
    with _INPUT_PROFILE_LOCK:
        if _INPUT_PROFILE_LOADED_PATH == str(path):
            return dict(_INPUT_PROFILE_MEM)
        loaded = {}
        try:
            if path.is_file():
                raw = json.loads(path.read_text("utf8"))
                if isinstance(raw, dict) and isinstance(raw.get("profiles"), dict):
                    loaded = dict(raw["profiles"])
        except (OSError, ValueError):
            loaded = {}
        _INPUT_PROFILE_MEM.clear()
        _INPUT_PROFILE_MEM.update(loaded)
        _INPUT_PROFILE_LOADED_PATH = str(path)
        return dict(_INPUT_PROFILE_MEM)


def _save_input_capability_profile(exe_norm, cls_lower, status):
    global _INPUT_PROFILE_LOADED_PATH
    if not exe_norm and not cls_lower:
        return
    key = f"{exe_norm}|{cls_lower}"
    path = _input_profile_path()
    with _INPUT_PROFILE_LOCK:
        if _INPUT_PROFILE_LOADED_PATH != str(path):
            try:
                if path.is_file():
                    raw = json.loads(path.read_text("utf8"))
                    if isinstance(raw, dict) and isinstance(raw.get("profiles"), dict):
                        _INPUT_PROFILE_MEM.clear()
                        _INPUT_PROFILE_MEM.update(raw["profiles"])
            except (OSError, ValueError):
                pass
            _INPUT_PROFILE_LOADED_PATH = str(path)
        prev = _INPUT_PROFILE_MEM.get(key) or {}
        _INPUT_PROFILE_MEM[key] = {
            "exe": exe_norm,
            "window_class": cls_lower,
            "bg_click": status,
            "hits": int(prev.get("hits", 0)) + 1,
            "updated_at": round(time.time(), 3),
        }
        while len(_INPUT_PROFILE_MEM) > 128:
            oldest = min(_INPUT_PROFILE_MEM, key=lambda k: float((_INPUT_PROFILE_MEM[k] or {}).get("updated_at", 0.0)))
            _INPUT_PROFILE_MEM.pop(oldest, None)
        snapshot_data = {"version": 1, "profiles": dict(_INPUT_PROFILE_MEM)}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".icp-", suffix=".tmp", dir=path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf8") as out:
                json.dump(snapshot_data, out, ensure_ascii=False)
                out.flush()
            os.replace(tmp, path)
        finally:
            Path(tmp).unlink(missing_ok=True)
    except OSError:
        pass


def _bg_click_cache_key(hwnd):
    try:
        cls = (gui.GetClassName(hwnd) or "").casefold()
    except Exception:
        cls = ""
    exe = ""
    try:
        import psutil
        pid = effective_window_pid(hwnd)
        exe = os.path.normcase(psutil.Process(pid).exe() or "")
    except Exception:
        exe = ""
    return (hwnd, cls, exe)


def _bg_click_is_cached_unsupported(hwnd):
    key = _bg_click_cache_key(hwnd)
    expires = _BG_CLICK_UNSUPPORTED.get(key)
    if expires is not None:
        if time.monotonic() < expires:
            return True
        _BG_CLICK_UNSUPPORTED.pop(key, None)
    _, cls, exe = key
    if exe or cls:
        profiles = _load_input_capability_profiles()
        rec = profiles.get(f"{exe}|{cls}")
        if isinstance(rec, dict) and rec.get("bg_click") == "unsupported":
            return True
    return False


def _mark_bg_click_unsupported(hwnd):
    key = _bg_click_cache_key(hwnd)
    now = time.monotonic()
    if len(_BG_CLICK_UNSUPPORTED) >= 64:
        for k, exp in list(_BG_CLICK_UNSUPPORTED.items()):
            if exp <= now:
                _BG_CLICK_UNSUPPORTED.pop(k, None)
        while len(_BG_CLICK_UNSUPPORTED) >= 64:
            _BG_CLICK_UNSUPPORTED.pop(next(iter(_BG_CLICK_UNSUPPORTED)))
    _BG_CLICK_UNSUPPORTED[key] = now + _BG_CLICK_CACHE_TTL
    _, cls, exe = key
    _save_input_capability_profile(exe, cls, "unsupported")


def _clear_bg_click_unsupported(hwnd):
    key = _bg_click_cache_key(hwnd)
    _BG_CLICK_UNSUPPORTED.pop(key, None)
    _, cls, exe = key
    if exe or cls:
        _save_input_capability_profile(exe, cls, "supported")


def _mark_ocr_escalation(hwnd, ttl=60.0):
    now = time.monotonic()
    if len(_OCR_ESCALATE_HWNDS) >= 32:
        for k, exp in list(_OCR_ESCALATE_HWNDS.items()):
            if exp <= now:
                _OCR_ESCALATE_HWNDS.pop(k, None)
    _OCR_ESCALATE_HWNDS[hwnd] = now + ttl


def _consume_ocr_escalation(hwnd):
    exp = _OCR_ESCALATE_HWNDS.pop(hwnd, None)
    return exp is not None and time.monotonic() < exp


def _resolve_scroll_axis(step):
    """Resolve (horizontal, signed_ticks) from step's direction / horizontal / ticks."""
    turns = step.get("ticks", 1)
    horizontal = bool(step.get("horizontal"))
    direction = step.get("direction")
    if direction is not None:
        d = str(direction).strip().lower()
        require(d in ("up", "down", "left", "right"), "滚动方向仅支持 up、down、left 或 right")
        if d == "left":
            return True, -abs(turns)
        if d == "right":
            return True, abs(turns)
        if d == "up":
            return False, abs(turns)
        return False, -abs(turns)
    return horizontal, turns


def _bg_message_step(view, step, point, visual, begin, guard, after_input, previous, *, approved=None):
    """Tier-2 Win32 background message input for custom-drawn/painted controls (zero foreground steal)."""
    kind = step["action"]
    if kind == "wheel":
        kind = "scroll"
    elif kind == "triple_click":
        kind = "click"
    if kind == "key" and step.get("_typed_enter"):
        require(previous and previous.get("point_1000"), "focus_changed：无法确认刚才输入文字的区域")
        point = client_point(previous["point_1000"], view.size)
    elif point is not None:
        point = validate_point(
            view, point, visual, after_input, view.marks.get(step.get("mark")),
            step=step, approved=approved,
        )
    elif previous and previous.get("point_1000"):
        point = client_point(previous["point_1000"], view.size)
    target_pt = point or (view.size[0] // 2, view.size[1] // 2)
    target_hwnd, (tx, ty), (sx, sy) = resolve_child_target(view.hwnd, target_pt)
    def current_target_allowed():
        is_edit = gui.GetClassName(target_hwnd).casefold() == "edit"
        if is_edit:
            require(not (gui.GetWindowLong(target_hwnd, win32con.GWL_STYLE) & win32con.ES_PASSWORD),
                    "protected_field：受保护控件")
        masks = secret_rects(view.root, view.bounds, ttl=0.0, hwnd=view.hwnd, instance=view.instance)
        _check_secret_point(target_pt, masks, view)
        if masks and kind in ("key", "type") and not is_edit:
            owner = focused(view)
            rect = local_rect(owner, view.bounds)
            require(owner.ControlTypeName in EDITABLE and rect and contains(rect, target_pt),
                    "protected_field：无法核实后台输入目标")

    pre_sig = _peek_recent_sig(view, max_age=0.15)
    pre_title = gui.GetWindowText(view.hwnd) or ""
    pre_popup = owned_popup(view.hwnd)
    if pre_sig is None:
        try:
            pre_frame, _, _ = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=1.5, instance=view.instance, for_export=False)
            with pre_frame:
                pre_sig = fingerprint(pre_frame)
                _store_recent_sig(view, pre_sig)
        except Exception:
            pre_sig = None

    def post_checked(msg, wp, lp):
        require(bool(post_message(target_hwnd, msg, wp, lp)), "input_not_confirmed：后台窗口未接收消息")

    def post_click_at(button="left", clicks=1):
        lp = ((ty & 0xFFFF) << 16) | (tx & 0xFFFF)
        down_up = {
            "left": (win32con.WM_LBUTTONDOWN, win32con.WM_LBUTTONUP, win32con.WM_LBUTTONDBLCLK, win32con.MK_LBUTTON),
            "right": (win32con.WM_RBUTTONDOWN, win32con.WM_RBUTTONUP, win32con.WM_RBUTTONDBLCLK, win32con.MK_RBUTTON),
            "middle": (win32con.WM_MBUTTONDOWN, win32con.WM_MBUTTONUP, win32con.WM_MBUTTONDBLCLK, win32con.MK_MBUTTON),
        }[button]
        post_checked(win32con.WM_MOUSEMOVE, 0, lp)
        for idx in range(clicks):
            down_msg = down_up[2] if idx == 1 else down_up[0]
            post_checked(down_msg, down_up[3], lp)
            post_checked(down_up[1], 0, lp)

    def post_single_key(key_name):
        hkl = target_keyboard_layout(view.hwnd)
        vks = shortcut(key_name, hwnd=view.hwnd, hkl=hkl)
        require(len(vks) == 1, "background_pattern_unavailable：组合快捷键需要前台焦点")
        vk = vks[0]
        scan = map_vk_to_scan(vk, hkl) & 0xFF
        ext = 1 if vk in {33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 0x6F} else 0
        lp_down = 1 | (scan << 16) | (ext << 24)
        lp_up = lp_down | 0xC0000000
        # PostMessageW queues WM_KEYDOWN so the target message loop's TranslateMessage
        # generates exactly one WM_CHAR for character keys; never post a second synthetic WM_CHAR.
        post_checked(win32con.WM_KEYDOWN, vk, lp_down)
        post_checked(win32con.WM_KEYUP, vk, lp_up)

    def _target_allows_bg_newlines():
        if _is_chat_surface(view.hwnd) or _is_chromium_surface(view.hwnd):
            return False
        try:
            cls = (gui.GetClassName(target_hwnd) or "").casefold()
            if cls == "edit" or cls.startswith("richedit"):
                return (gui.GetWindowLong(target_hwnd, win32con.GWL_STYLE) & 0x1004) == 0x1004
        except Exception:
            pass
        return False

    try:
        if kind == "type" and ("\r" in step["text"] or "\n" in step["text"]):
            require(_target_allows_bg_newlines(),
                    "background_pattern_unavailable：聊天或自绘窗口的多行输入禁止通过后台 WM_CHAR 0x0D 发送")
        begin("Win32.BackgroundMessage", current_target_allowed)
        if kind == "click":
            clicks = 3 if step["action"] == "triple_click" else step.get("clicks", 1)
            post_click_at(step.get("button", "left"), clicks)
        elif kind == "scroll":
            horizontal, turns = _resolve_scroll_axis(step)
            msg = 0x020E if horizontal else win32con.WM_MOUSEWHEEL
            wp = ((turns * 120) & 0xFFFF) << 16
            lp = ((sy & 0xFFFF) << 16) | (sx & 0xFFFF)
            post_checked(msg, wp, lp)
        elif kind == "key":
            post_single_key(step["key"])
        elif kind == "type":
            has_explicit_target = any(k in step for k in ("point", "point_1000", "mark", "ref", "selector"))
            if point is not None and has_explicit_target and step.get("click_before_type", True):
                post_click_at("left", 1)
                time.sleep(0.025)
                current_target_allowed()
            text = step["text"].replace("\r\n", "\r").replace("\n", "\r")
            checked_at = time.monotonic()
            for idx, ch in enumerate(text):
                if idx and idx % 32 == 0:
                    guard()
                    if time.monotonic() - checked_at >= .5:
                        current_target_allowed()
                        checked_at = time.monotonic()
                    time.sleep(0.005)
                raw = ch.encode("utf-16-le")
                for pos in range(0, len(raw), 2):
                    code_unit = int.from_bytes(raw[pos:pos+2], "little")
                    post_checked(win32con.WM_CHAR, code_unit, 1)
        else:
            raise ValueError("background_pattern_unavailable：此目标没有可确认的后台操作模式。")
        changed = False
        for delay_s in (0.04, 0.04, 0.05):
            guard()
            time.sleep(delay_s)
            if (gui.GetWindowText(view.hwnd) or "") != pre_title or owned_popup(view.hwnd) != pre_popup:
                changed = True
                break
            if pre_sig is not None and _frame_changed(
                pre_sig, view.hwnd, view.bounds, view.root, target_pt, view.size, instance=view.instance
            ):
                changed = True
                break
        out = {
            "action": kind,
            "status": "dispatched",
            "via": "Win32.BackgroundMessage",
            "visual_changed": changed,
        }
        if point is not None:
            out["point_1000"] = normalized(point, view.size)
        if kind == "type":
            out["characters"] = len(step["text"])
        return out, changed
    finally:
        if pre_sig is not None:
            pre_sig.close()


def visual_input_guard(view, lease):
    lease.guard()
    item = ui.GetFocusedControl()
    if item is not None:
        require(not item.IsPassword, "protected_field：受保护控件")
        native = item.NativeWindowHandle
        if native:
            require(belongs(view.hwnd,native), "focus_changed：焦点已离开指定窗口")
        if not _allow_terminal_uia(lease.root):
            require(not terminal_control(item), "terminal_read_only：只读/后台模式下终端输入受限，请使用办公作业入口")
    return item


def enter_text(view, lease, owner, text, check_focus):
    # SendInput returning means queued, not consumed. In Chromium a renderer
    # can lose the rest of its Unicode events if we immediately restore focus.
    expected = text.replace("\r\n", "\n").replace("\r", "\n")
    before = value_of(owner) if owner is not None else None
    if before is not None:
        before = before.replace("\r\n", "\n").replace("\r", "\n")
    observed = False

    def settle():
        nonlocal observed
        if before is None or not expected:
            lease.pause(min(.45, .08 + len(text) * .0003))
            return False
        deadline = time.monotonic() + (3.5 if len(text) > 120 else .65)
        while True:
            lease.guard()
            actual = value_of(owner)
            if actual is not None:
                actual = actual.replace("\r\n", "\n").replace("\r", "\n")
            if actual is not None and actual != before and expected in actual:
                observed = True
                return True
            if time.monotonic() >= deadline:
                return False
            lease.pause(.04)

    lines = owner is not None and document_linebreaks(view, owner)
    shift_enter = (not lines) and shift_enter_linebreaks(view, owner)
    via = lease.insert(text, check_focus, lines, settle, shift_enter_fallback=shift_enter,
                       readback_available=before is not None)
    if via != "SendInput.Paste" and not observed:
        settle()
    return via, ({"observed_text_tail": observed} if before is not None else {})


def _try_scroll_item_into_view(view, selector, begin, guard):
    """Fast-path: locate a matching UIA element (even if offscreen) and call ScrollItemPattern.ScrollIntoView()."""
    if not isinstance(selector, dict):
        return None
    str_criteria = {k: v for k, v in selector.items() if k in ("role", "name", "automation_id") and isinstance(v, str) and v}
    name_contains = selector.get("name_contains") if isinstance(selector.get("name_contains"), str) else None
    if not str_criteria and not name_contains:
        return None
    try:
        from uiautomation.uiautomation import _AutomationClient
        automation = _AutomationClient.instance().IUIAutomation
        props = {
            "name": ui.PropertyId.NameProperty,
            "role": ui.PropertyId.ControlTypeProperty,
            "automation_id": ui.PropertyId.AutomationIdProperty,
        }
        condition = None
        for key, value in str_criteria.items():
            if key == "role":
                norm_role = value if value.endswith("Control") else value + "Control"
                value = getattr(ui.ControlType, norm_role, None)
                if type(value) is not int:
                    return None
            part = automation.CreatePropertyCondition(props[key], value)
            condition = part if condition is None else automation.CreateAndCondition(condition, part)
        if condition is None:
            return None
        matches = view.root.Element.FindAll(7, condition)
        if not matches or matches.Length == 0 or matches.Length > 256:
            return None
        needle = name_contains.casefold() if name_contains else None
        nth = selector.get("nth") if type(selector.get("nth")) is int else None
        candidates = []
        for i in range(matches.Length):
            ctrl = ui.Control.CreateControlFromElement(matches.GetElement(i))
            if not ctrl or ctrl.IsPassword or not within_root(ctrl, view.root):
                continue
            cname = ctrl.Name or ""
            if needle is not None and needle not in cname.casefold():
                continue
            si = pattern(ctrl, "ScrollItem")
            if si is not None:
                candidates.append((ctrl, si))
        if not candidates:
            return None
        chosen = candidates[nth] if (nth is not None and 0 <= nth < len(candidates)) else (candidates[0] if len(candidates) == 1 else None)
        if chosen is None:
            return None
        ctrl, si = chosen
        begin("ScrollItemPattern")
        si.ScrollIntoView(waitTime=0)
        guard()
        time.sleep(0.08)
        guard()
        node = node_for(ctrl, view.bounds, 0)
        if node is not None:
            return node
        return select(view, selector)
    except (OSError, COMError, RuntimeError, ValueError):
        return None


def _apply_scroll_until(view, step, lease, guard, begin, after_input=False, previous=None):
    """Scroll until a target selector or text_contains appears (ScrollItemPattern fast-path + bounded wheel loop)."""
    target_sel = step.get("selector")
    target_text = step.get("text_contains")
    require(isinstance(target_sel, dict) or (isinstance(target_text, str) and 0 < len(target_text.strip()) <= 240),
            "scroll_until 需要 selector 或 text_contains")
    max_scrolls = step.get("max_scrolls", 10)
    require(type(max_scrolls) is int and 1 <= max_scrolls <= 30, "max_scrolls 需要 1 至 30 的整数")
    direction = str(step.get("direction") or "down").lower()
    require(direction in ("down", "up", "left", "right"), "direction 支持 down/up/left/right")
    route = step.get("route", "auto")
    require(route in ("auto", "background", "foreground"), "未知输入路径")
    horizontal = bool(step["horizontal"]) if "horizontal" in step else direction in ("left", "right")
    if "ticks" in step:
        turns = step["ticks"]
        require(type(turns) is int and 0 < abs(turns) <= 10, "滚动应为 1 至 10 个刻度")
    else:
        turns = 3 if direction in ("up", "right") else -3

    # Optional explicit scroll container (ref / mark / point / point_1000); default to client center.
    scroll_c = None
    scroll_pt = (view.size[0] // 2, view.size[1] // 2)
    scroll_visual = False
    container_keys = [k for k in ("ref", "mark", "point", "point_1000") if k in step]
    if container_keys:
        container_step = {"action": "scroll", container_keys[0]: step[container_keys[0]]}
        scroll_c, scroll_pt, scroll_visual = resolve_target(view, container_step, after_input)
        if scroll_pt is None:
            scroll_pt = (view.size[0] // 2, view.size[1] // 2)

    needle_text = target_text.strip().casefold() if isinstance(target_text, str) and target_text.strip() else None

    def _probe_target(shared_frame=None):
        if isinstance(target_sel, dict):
            try:
                node = select(view, target_sel)
                if node is not None:
                    pt = normalized(center(node.row["rect"]), view.size)
                    return {"source": "UIA", "role": (node.row.get("role") or "").removesuffix("Control"),
                            "name": (node.row.get("name") or "")[:120], "point_1000": pt}
            except ValueError as exc:
                if not str(exc).startswith("selector_ambiguous"):
                    raise
        if needle_text is not None:
            try:
                node = select(view, {"name_contains": target_text.strip()})
                if node is not None:
                    pt = normalized(center(node.row["rect"]), view.size)
                    return {"source": "UIA", "role": (node.row.get("role") or "").removesuffix("Control"),
                            "name": (node.row.get("name") or "")[:120], "point_1000": pt}
            except ValueError:
                pass
            from win_observe import _collect_text_and_signals
            uia_txt, _, _, _, _ = _collect_text_and_signals(view.root, view.bounds, limit_nodes=400, budget_s=0.4)
            if needle_text in uia_txt.casefold():
                return {"source": "UIA_TEXT", "matched": target_text.strip()}
            if ocr_allowed():
                from win_grounding import target_map
                if shared_frame is not None:
                    # Wave 1: reuse this iteration's single captured frame (shared with grid_diff_ratio).
                    frame, masked = shared_frame()
                    from contextlib import nullcontext
                    ctx = nullcontext()
                else:
                    frame, _, masked = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=1.0, instance=view.instance, for_export=False)
                    ctx = frame
                with ctx:
                    marks, _ = target_map(
                        frame, [], ocr=True, vision=False,
                        model_dir=os.environ.get("GEMINI_OFFICE_MODEL_DIR", ROOT / "models"),
                        protected=masked, limit=None,
                    )
                for m in marks:
                    if needle_text in (m.get("text") or "").casefold():
                        return {"source": "OCR", "text": (m.get("text") or "")[:120], "point_1000": m["point_1000"]}
        return None

    # 1. Already visible before scrolling.
    hit = _probe_target()
    if hit is not None:
        return {"action": "scroll_until", "status": "verified", "via": "AlreadyVisible", "scrolls": 0, "found": hit}

    # 2. Fast-path: UIA ScrollItemPattern.ScrollIntoView() on offscreen matching control.
    if route != "foreground":
        fast_sel = target_sel if isinstance(target_sel, dict) else None
        if fast_sel is not None:
            scrolled_node = _try_scroll_item_into_view(view, fast_sel, begin, guard)
            if scrolled_node is not None:
                pt = normalized(center(scrolled_node.row["rect"]), view.size)
                return {
                    "action": "scroll_until", "status": "verified", "via": "ScrollItemPattern", "scrolls": 0,
                    "found": {"source": "UIA", "role": (scrolled_node.row.get("role") or "").removesuffix("Control"),
                              "name": (scrolled_node.row.get("name") or "")[:120], "point_1000": pt},
                }

    # 3. Bounded scroll wheel loop with stale-boundary detection.
    scroll_pat = pattern(scroll_c, "Scroll") if (scroll_c is not None and route != "foreground") else None
    can_uia_scroll = bool(scroll_pat and (scroll_pat.HorizontallyScrollable if horizontal else scroll_pat.VerticallyScrollable))
    can_bg_scroll = (
        not can_uia_scroll
        and route != "foreground"
        and (route == "background" or (not _is_chromium_surface(view.hwnd) and _supports_reliable_bg_messages(view.hwnd, scroll_pt, view.size)))
    )
    via_used = "ScrollPattern" if can_uia_scroll else ("Win32.BackgroundMessage" if can_bg_scroll else "SendInput")
    if via_used == "SendInput":
        require(route != "background", "background_pattern_unavailable：此目标没有可确认的后台滚动模式。")
        _require_node_leases(lease, ["foreground_input"])
        lease.acquire()
        view.check()
        scroll_pt = validate_point(
            view, scroll_pt, scroll_visual, after_input, view.marks.get(step.get("mark")),
            step=step, risk_tier="L0",
        )

    prev_sig = None
    unchanged_streak = 0
    try:
        try:
            f0, _, _ = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=1.5, instance=view.instance, for_export=False)
            with f0:
                prev_sig = fingerprint(f0)
        except Exception:
            prev_sig = None

        for scroll_i in range(1, max_scrolls + 1):
            guard()
            view.check()
            if can_uia_scroll:
                increase = (turns > 0) == horizontal
                amount = ui.ScrollAmount.SmallIncrement if increase else ui.ScrollAmount.SmallDecrement
                axes = (amount, ui.ScrollAmount.NoAmount) if horizontal else (ui.ScrollAmount.NoAmount, amount)
                begin("ScrollPattern")
                for _ in range(abs(turns)):
                    guard()
                    require(scroll_pat.Scroll(*axes, waitTime=0), "uia_not_confirmed：滚动已请求，请核对位置")
            elif can_bg_scroll:
                if hasattr(lease.watch, "ensure_active"):
                    lease.watch.ensure_active()
                bg_step = {"action": "scroll", "ticks": turns, "horizontal": horizontal}
                _bg_message_step(view, bg_step, scroll_pt, False, begin, guard, after_input, previous)
            else:
                lease.guard()
                begin("SendInput")
                lease.pointer(scroll_pt, "scroll", "left", 1, turns, horizontal, ())
            time.sleep(0.12)
            guard()
            # Wave 1: capture at most ONE frame per iteration, shared by OCR probing and boundary diff.
            frame_box = []

            def _iteration_frame():
                if not frame_box:
                    fr, _, msk = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=1.0, instance=view.instance, for_export=False)
                    frame_box.append((fr, msk))
                return frame_box[0]
            try:
                hit = _probe_target(_iteration_frame)
                if hit is not None:
                    return {"action": "scroll_until", "status": "verified", "via": via_used, "scrolls": scroll_i, "found": hit}
                # Early stop if 2 consecutive scroll increments produce zero visual change (hit list boundary).
                if prev_sig is not None:
                    try:
                        fn, _ = _iteration_frame()
                        cur_sig = fingerprint(fn)
                        try:
                            ratio = grid_diff_ratio(prev_sig, cur_sig)
                        finally:
                            prev_sig.close()
                            prev_sig = cur_sig
                        if ratio < 0.001:
                            unchanged_streak += 1
                            if unchanged_streak >= 2:
                                break
                        else:
                            unchanged_streak = 0
                    except Exception:
                        pass
            finally:
                for fr, _ in frame_box:
                    try:
                        fr.close()
                    except Exception:
                        pass
    finally:
        if prev_sig is not None:
            try:
                prev_sig.close()
            except Exception:
                pass
    raise ValueError(f"scroll_until_not_found：滚动 {max_scrolls} 次内未找到目标控件或文字")


_OPTIONAL_FATAL_REASONS = {
    "desktop_stopped", "cancelled", "mode_changed", "deadline",
    "desktop_locked", "user_takeover", "user_busy",
    "protected_field", "protected_window", "terminal_read_only",
    "elevated_target_requires_admin", "window_closed", "window_changed",
    "foreground_wait", "foreground_required", "target_edited", "target_in_use",
    "focus_changed",
}


def _is_elevated_uac_error(exc):
    return str(exc).split("：", 1)[0].strip() == "elevated_target_requires_admin"


def _uac_needs_review_fields(exc, *, completed_count=0, total_steps=0, resume_ticket=None, plan=False):
    remaining = max(0, int(total_steps) - int(completed_count)) if total_steps else 0
    prefix = f"已完成 {completed_count}/{total_steps} 步。" if total_steps and completed_count else ""
    target_label = "微计划" if plan else "桌面操作"
    out = {
        "ok": False,
        "phase": "needs_review",
        "reason": "elevated_target_requires_admin",
        "error_code": "elevated_target_requires_admin",
        "error": str(exc)[:300],
        "requires_manual_click": True,
        "uac_elevation": True,
        "resumable": bool(resume_ticket),
        "next": (
            f"{prefix}检测到 UAC/管理员提权窗口（UIPI 隔离），助手已暂停{target_label}。"
            "请手动点击提权/管理员窗口完成操作，完成后继续即可无缝续接剩余步骤。"
        ),
    }
    if resume_ticket:
        out["resume_ticket"] = resume_ticket
    if total_steps:
        out["remaining"] = remaining
    return out


def _probe_if_exists(view, cond, step, after_input=False):
    """Evaluate a step's if_exists guard without mutating the window."""
    if cond is False:
        return False
    if cond is True:
        try:
            resolve_target(view, step, after_input)
            return True
        except (ValueError, COMError, OSError, RuntimeError):
            return False
    if type(cond) is int and cond > 0:
        node = ensure_view_node(view, cond)
        if node is None:
            return False
        try:
            validate_node(view, node, after_input)
            return True
        except (ValueError, COMError, OSError, RuntimeError):
            return False
    if isinstance(cond, dict) and cond:
        try:
            return select(view, cond) is not None
        except ValueError as exc:
            if str(exc).startswith("selector_ambiguous"):
                return True
            return False
        except (COMError, OSError, RuntimeError):
            return False
    if isinstance(cond, str) and cond.strip():
        q = cond.strip()[:240]
        for sel in ({"name": q}, {"name_contains": q}):
            try:
                if select(view, sel) is not None:
                    return True
            except ValueError as exc:
                if str(exc).startswith("selector_ambiguous"):
                    return True
            except (COMError, OSError, RuntimeError):
                pass
        return False
    raise ValueError("if_exists 需为 selector 对象、控件 ref、控件名称或布尔值")


def _probe_if_text(view, needle_raw, *, use_ocr=False, after_input=False):
    """Evaluate a step's if_text guard against live window title, UIA text, and optional OCR."""
    require(isinstance(needle_raw, str) and 0 < len(needle_raw.strip()) <= 240, "if_text 需要非空文字条件")
    needle = needle_raw.strip().casefold()
    try:
        if needle in (gui.GetWindowText(view.hwnd) or "").casefold():
            return True
    except Exception:
        pass
    try:
        from win_observe import _collect_text_and_signals
        uia_txt, _, _, _, _ = _collect_text_and_signals(
            view.root, view.bounds, limit_nodes=300, budget_s=0.35, collect_signals=False,
        )
        if needle in (uia_txt or "").casefold():
            return True
    except (OSError, COMError, RuntimeError, ValueError):
        pass
    if not after_input and isinstance(getattr(view, "marks", None), dict):
        for m in view.marks.values():
            if isinstance(m, dict) and m.get("source") == "OCR" and needle in (m.get("text") or "").casefold():
                return True
    if use_ocr and ocr_allowed():
        try:
            from win_grounding import target_map
            frame, _, masked = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=1.0, instance=view.instance, for_export=False)
            with frame:
                marks, _ = target_map(
                    frame, [], ocr=True, vision=False,
                    model_dir=os.environ.get("GEMINI_OFFICE_MODEL_DIR", ROOT / "models"),
                    protected=masked, limit=None,
                )
            if any(needle in (m.get("text") or "").casefold() for m in marks if isinstance(m, dict)):
                return True
        except (OSError, COMError, RuntimeError, ValueError):
            pass
    return False


def _apply_read_step(view, step, guard, after_input=False):
    """In-batch read-only extraction step (read / extract): zero focus steal, zero pending mutation."""
    kind = step.get("action")
    guard()
    view.check()
    limit = step.get("limit", 4000)
    require(type(limit) is int and 1 <= limit <= 32000, "read/extract 的 limit 需为 1 至 32000 的整数")
    cur_title = (gui.GetWindowText(view.hwnd) or "")[:240]
    target_keys = [k for k in ("ref", "selector", "focused") if k in step]
    require(len(target_keys) <= 1, "read/extract 最多指定一个控件目标（ref、selector 或 focused）")
    if target_keys:
        tk = target_keys[0]
        if tk == "ref":
            require(type(step["ref"]) is int and step["ref"] > 0, "编号无效")
            node = ensure_view_node(view, step["ref"])
            require(node, "控件 ref 不属于本次观察")
            ctrl = validate_node(view, node, after_input)
        elif tk == "selector":
            node = select(view, step["selector"])
            require(node, "目标控件未出现")
            ctrl = validate_node(view, node, after_input)
        else:
            require(step["focused"] is True, "focused 需为 true")
            ctrl = focused(view)
        require(ctrl is not None and not ctrl.IsPassword, "protected_field：受保护控件")
        text = ""
        src = "UIA"
        try:
            from win_observe import _control_full_text
            text, found_src = _control_full_text(ctrl, max_chars=limit + 1)
            if found_src:
                src = found_src
        except (ImportError, OSError, COMError, RuntimeError, ValueError):
            text = ""
        if not text:
            val = value_of(ctrl)
            if val is not None:
                text = val
                src = "uia_value"
            else:
                text = getattr(ctrl, "Name", "") or ""
                src = "uia_name"
        return {
            "action": kind,
            "status": "verified",
            "via": src,
            "role": (getattr(ctrl, "ControlTypeName", "") or "").removesuffix("Control"),
            "name": (getattr(ctrl, "Name", "") or "")[:240],
            "title": cur_title,
            "text": text[:limit],
            "total_chars": len(text),
            "truncated": len(text) > limit,
        }

    region = pixel_region(step["region_1000"], view.size) if "region_1000" in step else None
    from win_observe import _collect_text_and_signals
    full_text, source, partial, _, _ = _collect_text_and_signals(
        view.root, view.bounds, region=region, limit_nodes=400, budget_s=0.45, collect_signals=False,
    )
    use_ocr = step.get("use_ocr")
    if (use_ocr is True or (not full_text.strip() and use_ocr is not False)) and ocr_allowed():
        try:
            from win_grounding import target_map
            from document_ocr import reading_order
            frame, backend, masked = checked_frame(view.hwnd, view.bounds, view.root, instance=view.instance, for_export=False)
            with frame:
                marks, _ = target_map(
                    frame, [], ocr=True, vision=False,
                    model_dir=os.environ.get("GEMINI_OFFICE_MODEL_DIR", ROOT / "models"),
                    protected=masked, region=region, limit=None,
                )
            raw_lines = [
                (m["rect"][0], m["rect"][1], m["rect"][2], m["rect"][3], m["text"])
                for m in marks if m.get("text") and m.get("rect")
            ]
            if raw_lines:
                full_text = reading_order(raw_lines)
                source = f"ocr:{backend}"
        except (OSError, COMError, RuntimeError, ValueError) as exc:
            if str(exc).startswith("desktop_locked"):
                raise
    return {
        "action": kind,
        "status": "verified",
        "via": source or "uia_text_tree",
        "title": cur_title,
        "text": full_text[:limit],
        "total_chars": len(full_text),
        "truncated": len(full_text) > limit,
        **({"partial": True} if partial else {}),
        **({"region_1000": step["region_1000"]} if "region_1000" in step else {}),
    }


def _apply_window_mgmt_step(view, step, lease, guard, begin):
    """In-batch window management primitives: focus / move_window / resize."""
    kind = step.get("action")
    guard()
    if kind == "focus":
        _require_node_leases(lease, ["foreground_input"])
        lease.acquire()
        begin("FocusWindow")
        if gui.IsIconic(view.hwnd):
            show_window_async(view.hwnd, win32con.SW_RESTORE)
            time.sleep(0.05)
        verified = belongs(view.hwnd, gui.GetForegroundWindow())
        return {
            "action": "focus",
            "status": "verified" if verified else "dispatched",
            "via": "FocusLease",
            "hwnd": view.hwnd,
            "focused": verified,
        }
    require(not lease.background_only and foreground_allowed(lease.root),
            "foreground_required：调整窗口位置或大小需要前台权限或交接")
    require(not is_hung_window(view.hwnd), "window_hung：目标窗口当前无响应，已跳过调整窗口")
    before = gui.GetWindowRect(view.hwnd)
    cur_pos = [before[0], before[1]]
    cur_size = [before[2] - before[0], before[3] - before[1]]
    has_xy = "x" in step or "y" in step
    has_loc = "window_loc" in step
    has_wh = "width" in step or "height" in step
    has_size = "window_size" in step
    if kind == "move_window":
        require(has_xy or has_loc, "move_window 需要 x/y 或 window_loc 坐标")
    else:
        require(has_wh or has_size, "resize 需要 width/height 或 window_size 尺寸")
    if has_loc:
        loc = step["window_loc"]
        require(isinstance(loc, list) and len(loc) == 2 and all(type(v) is int for v in loc), "window_loc 需要两个像素整数")
        pos = [loc[0], loc[1]]
    else:
        px = step.get("x", cur_pos[0])
        py = step.get("y", cur_pos[1])
        require(type(px) is int and type(py) is int, "x 和 y 需要像素整数")
        pos = [px, py]
    if has_size:
        sz = step["window_size"]
        require(isinstance(sz, list) and len(sz) == 2 and all(type(v) is int and 1 <= v <= 32767 for v in sz),
                "window_size 需要两个 1 至 32767 的像素整数")
        size = [sz[0], sz[1]]
    else:
        pw = step.get("width", cur_size[0])
        ph = step.get("height", cur_size[1])
        require(type(pw) is int and type(ph) is int and 1 <= pw <= 32767 and 1 <= ph <= 32767,
                "width 和 height 需要 1 至 32767 的像素整数")
        size = [pw, ph]
    try:
        import system_state
        mons = system_state.monitors().get("monitors") or []
    except Exception:
        mons = []
    if mons:
        require(
            any(
                max(pos[0], m["bounds"][0]) < min(pos[0] + size[0], m["bounds"][2])
                and max(pos[1], m["bounds"][1]) < min(pos[1] + size[1], m["bounds"][3])
                for m in mons
            ),
            "目标位置须与已连接显示器相交",
        )
    if hasattr(lease.watch, "ensure_active"):
        lease.watch.ensure_active()
    begin("SetWindowPos")
    try:
        placement = gui.GetWindowPlacement(view.hwnd)[1]
    except Exception:
        placement = None
    if gui.IsIconic(view.hwnd) or placement == win32con.SW_SHOWMAXIMIZED:
        show_window_async(view.hwnd, win32con.SW_SHOWNOACTIVATE)
        restore_end = time.monotonic() + 0.35
        while time.monotonic() < restore_end:
            guard()
            try:
                if not gui.IsIconic(view.hwnd) and gui.GetWindowPlacement(view.hwnd)[1] != win32con.SW_SHOWMAXIMIZED:
                    break
            except Exception:
                break
            time.sleep(0.025)
    old_size = view.size
    gui.SetWindowPos(
        view.hwnd, 0, pos[0], pos[1], size[0], size[1],
        win32con.SWP_NOACTIVATE | win32con.SWP_NOZORDER | SWP_ASYNCWINDOWPOS,
    )
    wanted = [pos[0], pos[1], pos[0] + size[0], pos[1] + size[1]]
    after = list(gui.GetWindowRect(view.hwnd))
    deadline = time.monotonic() + 0.16
    while after != wanted and time.monotonic() < deadline:
        guard()
        time.sleep(0.02)
        after = list(gui.GetWindowRect(view.hwnd))
    # Keep live view.bounds synchronized so subsequent steps in the same batch do not hit false view_changed!
    try:
        new_bounds = client_bounds(view.hwnd)
        view.bounds = new_bounds
        if (new_bounds[2] - new_bounds[0], new_bounds[3] - new_bounds[1]) != old_size:
            view.marks = {}
    except Exception:
        pass
    return {
        "action": kind,
        "status": "verified" if after == wanted else "dispatched",
        "via": "SetWindowPos",
        "hwnd": view.hwnd,
        "rect": after,
        "verified": after == wanted,
    }


def _input_options(step):
    orig_kind = kind = step.get("action")
    require(kind in {
        "type", "key", "key_down", "key_up", "click", "triple_click",
        "mouse_down", "mouse_up", "move", "scroll", "wheel", "drag",
        "toggle", "expand", "select_item",
    }, "未知窗口动作")
    if kind == "triple_click":
        kind = "click"
    elif kind == "wheel":
        kind = "scroll"
    route = step.get("route", "auto")
    require(route in ("auto", "background", "foreground"), "未知输入路径")
    button = step.get("button", "left")
    count = 3 if orig_kind == "triple_click" else step.get("clicks", 1)
    turns = step.get("ticks", 1)
    modifiers = step.get("modifiers", [])
    allowed_mod_keys = ("ctrl", "shift", "alt", "space") if kind in ("drag", "mouse_down") else ("ctrl", "shift", "alt")
    max_mod_len = 4 if kind in ("drag", "mouse_down") else 3
    require(isinstance(modifiers, list) and len(modifiers) <= max_mod_len and
            all(k in allowed_mod_keys for k in modifiers) and len(set(modifiers)) == len(modifiers) and
            (kind in ("click", "scroll", "drag", "mouse_down") or not modifiers),
            "修饰键仅用于 click/scroll/wheel/drag/mouse_down，支持 ctrl、shift、alt（拖拽额外支持 space）")
    if kind == "click":
        require(button in ("left", "right", "middle") and type(count) is int and count in (1, 2, 3), "无效的点击参数")
    if kind in ("mouse_down", "mouse_up"):
        require(button in ("left", "right", "middle"), "无效的鼠标按键")
    if kind == "scroll":
        require(type(turns) is int and 0 < abs(turns) <= 10, "滚动应为 1 至 10 个刻度")
    if kind == "type":
        text = step.get("text")
        require(isinstance(text, str) and len(text) <= 32000 and "\0" not in text, "单次可输入 32000 个字符")

    if "hold_ms" in step:
        require(kind in ("key", "key_down", "mouse_down") and type(step["hold_ms"]) is int and 20 <= step["hold_ms"] <= 5000,
                "key/key_down/mouse_down 的 hold_ms 需为 20 至 5000 毫秒")
    return kind, route, button, count, turns, modifiers


def _normalize_act_wait(step):
    """Normalize timing before hashing, reviewing or saving a Window.act batch."""
    if step.get("action") != "wait" and step.get("op") != "wait":
        return step
    require(step.get("action", "wait") == step.get("op", "wait") == "wait", "wait 动作冲突")
    item = {**step, "action": "wait"}
    item.pop("op", None)
    if "observed_field" in item:
        return item  # act() enforces the separate, final-step field verification contract.
    timing = {"duration_ms", "ms", "wait_ms", "delay_ms"} & item.keys()
    conditions = {"selector", "focused", "has_focus", "value", "not_exists",
                  "text_contains", "not_text", "abort_if_text", "title_contains", "visual_change", "region_1000"} & item.keys()
    if conditions:
        require("expect" not in item, "wait 请把核验条件统一放入 expect")
        item["expect"] = {k: item.pop(k) for k in conditions}
    if "expect" in item:
        require(not timing, "条件等待请用 expect.timeout_ms 指定上限")
        if "timeout_ms" in item:
            condition, limit = item["expect"], item.pop("timeout_ms")
            require(isinstance(condition, dict) and condition and
                    ("timeout_ms" not in condition or condition["timeout_ms"] == limit), "wait 核验条件或超时冲突")
            item["expect"] = {**condition, "timeout_ms": limit}
    else:
        # A timeout on its own is a bounded delay. Never drop an unknown
        # target or condition to turn an observation into a timer.
        if "timeout_ms" in item:
            timing.add("timeout_ms")
        require(not (item.keys() - timing - {"action", "optional", "if_exists", "if_text", "route"}),
                "wait 请用 duration_ms 等待，或用 expect 指定核验条件")
        require(len(timing) <= 1, "wait 请只指定一个毫秒时长")
        ms = item.pop(next(iter(timing))) if timing else 100
        require(type(ms) is int and 40 <= ms <= 2500, "短时等待为 40 至 2500 毫秒")
        item["duration_ms"] = ms
    return item


def _act_batch_phase(completed):
    if not all(s.get("status") in ("verified", "skipped") or
               s.get("status") == "waited" and (s.get("action") or s.get("op")) in ("wait", "wait_until")
               for s in completed):
        return "dispatched"
    # "completed" counts as evidence in the native protocol. Time alone
    # cannot confirm a previous click, submission or any requested result.
    if any(s.get("status") == "waited" for s in completed) and not any(
            s.get("status") == "verified" for s in completed):
        return "waited"
    return "completed"


def _plan_batch_phase(completed):
    # Apply the same evidence rule to a plan containing a timer, ignoring branch markers.
    if any(s.get("status") == "waited" for s in completed):
        return _act_batch_phase([s for s in completed if not (
            s.get("op") == "assert_context" and s.get("status") == "else_branch")])
    return "completed"


def validate_window_step(step, hwnd, allow_system):
    """Validate constant parts of a batch before its first side effect."""
    kind = step.get("action")
    from win_observe import validate_selector
    if "selector" in step:
        validate_selector(step["selector"])
    if "if_exists" in step:
        guard = step["if_exists"]
        if isinstance(guard, dict):
            validate_selector(guard)
        else:
            require(type(guard) is bool or type(guard) is int and guard > 0 or
                    isinstance(guard, str) and 0 < len(guard.strip()) <= 240, "if_exists 需要有效的控件条件")
    if "if_text" in step:
        require(isinstance(step["if_text"], str) and 0 < len(step["if_text"].strip()) <= 240, "if_text 需要非空文字条件")
    for key in ("ref", "mark", "to_hwnd"):
        if key in step:
            require(type(step[key]) is int and step[key] > 0, f"{key} 需要正整数")
    if "optional" in step:
        require(type(step["optional"]) is bool, "optional 需为布尔值")
    if "expect" in step:
        condition = step["expect"]
        require(isinstance(condition, dict) and condition, "expect 需要非空的核验条件")
        if "timeout_ms" in condition:
            timeout = condition["timeout_ms"]
            require(type(timeout) is int and 50 <= timeout <= 6000, "等待时间需为 50 至 6000 毫秒")
        if "selector" in condition:
            validate_selector(condition["selector"])
        if "region_1000" in condition:
            rect = condition["region_1000"]
            require(isinstance(rect, list) and len(rect) == 4 and all(type(n) is int and 0 <= n <= 1000 for n in rect)
                    and rect[0] < rect[2] and rect[1] < rect[3], "核验区域无效")
        if "title_contains" in condition:
            require(set(condition) <= {"title_contains","timeout_ms"} and isinstance(condition["title_contains"],str)
                    and 0 < len(condition["title_contains"]) <= 240, "title_contains 仅搭配 timeout_ms 并需要有效标题")
        elif condition.get("visual_change") is True:
            require(set(condition) <= {"visual_change", "region_1000", "timeout_ms"}, "画面变化需使用独立的区域条件")
        elif any(key in condition for key in ("text_contains", "not_text", "abort_if_text")):
            require(set(condition) <= {"text_contains", "not_text", "abort_if_text", "region_1000", "timeout_ms"} and
                    all(isinstance(condition[k], str) and 0 < len(condition[k]) <= 240
                        for k in ("text_contains", "not_text", "abort_if_text") if k in condition), "OCR 需要有效的文字和区域条件")
        elif condition.get("not_exists") is True:
            require(set(condition) <= {"selector","not_exists","timeout_ms"} and "selector" in condition,
                    "not_exists 需要指定 selector")
        else:
            require(set(condition) <= {"selector", "focused", "has_focus", "value", "timeout_ms"} and
                    (("selector" in condition) != (condition.get("focused") is True)), "预期结果需要唯一控件或当前焦点")
            if "value" in condition:
                require(isinstance(condition["value"], str) and len(condition["value"]) <= 8000, "预期文字无效")
    if "duration_ms" in step:
        ms = step["duration_ms"]
        require(type(ms) is int and 40 <= ms <= 2500, "动作时长需为 40 至 2500 毫秒")
    for name, maximum in (("point",None),("point_1000",1000),("to_point_1000",1000)):
        if name in step:
            pair = step[name]
            require(isinstance(pair, list) and len(pair) == 2 and all(type(n) is int and n >= 0 and
                    (maximum is None or n <= maximum) for n in pair), "无效的窗口坐标")
    if kind in ("read","extract"):
        limit = step.get("limit", 32000)
        require(type(limit) is int and 1 <= limit <= 32000 and sum(k in step for k in ("ref","selector","focused")) <= 1,
                "read/extract 需要有效的字数限制且最多一个控件目标")
    elif kind in ("minimize","maximize","close"):
        require(not set(step) - {"action","optional","if_exists","if_text","expect"}, "无效的窗口管理参数")
    elif kind == "wait":
        require(any(k in step for k in ("expect","duration_ms","observed_field")), "wait 需要指定时长或核验条件")
    elif kind in ("resize","move_window"):
        fields = ("width","height","window_size") if kind == "resize" else ("x","y","window_loc")
        require(any(k in step for k in fields), "窗口调整需要目标坐标或尺寸")
        for key in ("window_loc","window_size"):
            if key in step:
                pair = step[key]
                require(isinstance(pair,list) and len(pair)==2 and all(type(n) is int and
                        (key != "window_size" or 1 <= n <= 32767) for n in pair), "无效的窗口坐标或尺寸")
        for key in ("width","height","x","y"):
            if key in step:
                require(type(step[key]) is int and (key in ("x","y") or 1 <= step[key] <= 32767), "无效的窗口坐标或尺寸")
    elif kind == "scroll_until":
        require(isinstance(step.get("selector"),dict) or isinstance(step.get("text_contains"),str) and
                0 < len(step["text_contains"].strip()) <= 240, "scroll_until 需要 selector 或 text_contains")
        count = step.get("max_scrolls",10)
        require(type(count) is int and 1 <= count <= 30, "max_scrolls 需要 1 至 30 的整数")
        _input_options({**step,"action":"scroll"})
        _resolve_scroll_axis(step)
    elif kind != "focus":
        canonical, _, _, _, _, _ = _input_options(step)
        if canonical == "scroll":
            _resolve_scroll_axis(step)
        if canonical in ("key","key_down","key_up"):
            shortcut(step.get("key",""),allow_system=allow_system,allow_modifier=canonical!="key",hwnd=hwnd)
        if canonical == "drag":
            require("to_point_1000" in step, "拖拽需要终点 to_point_1000")
    if step.get("modifiers") and kind not in ("click","triple_click","scroll","wheel","scroll_until","drag","mouse_down"):
        raise ValueError("修饰键与当前动作不匹配")


def _apply_pattern_state(provider, via, method, prop, begin, desired=None):
    def read_state():
        try:
            return int(getattr(provider, prop))
        except (COMError, AttributeError, TypeError, ValueError):
            return None

    before = read_state()
    begin(via)
    require(getattr(provider, method)(waitTime=0), "uia_not_confirmed：操作已请求，请核对控件状态")
    after = read_state()
    changed = before is not None and after is not None and before != after
    verified = changed and (desired is None or after == desired)
    action = {"Toggle": "toggle", "Expand": "expand", "Collapse": "expand", "Select": "select_item"}[method]
    return {"action": action, "via": via, "status": "verified" if verified else "dispatched",
            "evidence": {"property": prop, "before": before, "after": after},
            **({"toggle_state": after} if method == "Toggle" and after is not None else {})}


def apply_step(view, step, lease, guard, begin, after_input=False, verified_fields=None, previous=None, on_target=None, *, approved=None):
    kind = step.get("action")
    if kind in {"read", "extract"}:
        return _apply_read_step(view, step, guard, after_input)
    if kind in {"focus", "move_window", "resize"}:
        return _apply_window_mgmt_step(view, step, lease, guard, begin)
    if kind in {"minimize","maximize","close"}:
        require(not set(step)-{"action","optional","if_exists","if_text","expect"},"窗口管理步骤只接受 action 及条件参数")
        _require_node_leases(lease, ["foreground_input"])
        lease.acquire()
        begin("WM_SYSCOMMAND")
        command={"minimize":win32con.SC_MINIMIZE,"maximize":win32con.SC_MAXIMIZE,"close":win32con.SC_CLOSE}[kind]
        gui.PostMessage(view.hwnd,win32con.WM_SYSCOMMAND,command,0)
        deadline=time.monotonic()+1
        while time.monotonic()<deadline:
            if not gui.IsWindow(view.hwnd):
                return {"action":kind,"status":"verified" if kind=="close" else "dispatched","closed":True}
            if kind=="minimize" and gui.IsIconic(view.hwnd) or kind=="maximize" and gui.GetWindowPlacement(view.hwnd)[1]==win32con.SW_SHOWMAXIMIZED:
                return {"action":kind,"status":"verified"}
            if kind=="close" and owned_popup(view.hwnd):break
            lease.check();time.sleep(.04)
        return {"action":kind,"status":"dispatched","via":"WM_SYSCOMMAND"}
    if kind == "wait":
        if "expect" not in step and "duration_ms" in step:
            duration=step["duration_ms"]
            require(type(duration) is int and 40<=duration<=2500, "短时等待为 40 至 2500 毫秒")
            until=time.monotonic()+duration/1000
            while True:
                guard()
                remaining=until-time.monotonic()
                if remaining<=0: break
                time.sleep(min(remaining,.04))
            return {"action":kind,"status":"waited","duration_ms":duration}
        return {"action": kind, "status": "verified", "evidence": expected(view, step.get("expect"), guard)}
    if kind == "scroll_until":
        return _apply_scroll_until(view, step, lease, guard, begin, after_input, previous)
    orig_kind = kind
    kind, route, button, count, turns, modifiers = _input_options(step)
    text = step["text"] if kind == "type" else ""
    scroll_horizontal, scroll_turns = _resolve_scroll_axis(step) if kind == "scroll" else (False, turns)
    if kind == "key":
        shortcut(step.get("key", ""), allow_system=is_foreground_mode(lease.root), hwnd=view.hwnd)
    if kind in ("key_down", "key_up"):
        shortcut(step.get("key", ""), allow_system=is_foreground_mode(lease.root), allow_modifier=True, hwnd=view.hwnd)
    to_hwnd = None
    to_bounds = None
    to_instance = None
    to_root = None
    if kind == "drag":
        require(button in ("left", "right", "middle"), "无效的拖拽按键")
        raw_to_hwnd = step.get("to_hwnd")
        if raw_to_hwnd is not None:
            require(type(raw_to_hwnd) is int and raw_to_hwnd > 0 and gui.IsWindow(raw_to_hwnd),
                    "window_closed：跨窗拖拽目标 to_hwnd 无效或已关闭")
            if raw_to_hwnd != view.hwnd:
                to_hwnd = raw_to_hwnd
                to_instance = identity(to_hwnd)
                check_surface(to_hwnd, to_instance[1], write=True)
                check_integrity(to_hwnd)
                to_bounds = client_bounds(to_hwnd)
                to_size = (to_bounds[2] - to_bounds[0], to_bounds[3] - to_bounds[1])
                to_root = ui.ControlFromHandle(to_hwnd)
                require(to_root is not None and not to_root.IsPassword, "protected_window：无法核实跨窗拖拽目标窗口")
                end_point = client_point(step.get("to_point_1000"), to_size)
            else:
                end_point = client_point(step.get("to_point_1000"), view.size)
        else:
            end_point = client_point(step.get("to_point_1000"), view.size)
        duration = step.get("duration_ms", 280)
        require(type(duration) is int and 40 <= duration <= 2500, "拖拽时长为 40 至 2500 毫秒")
    guard()
    if step.get("focused") is True and kind in ("type", "key", "key_down", "key_up"):
        # A request addressed to the caret uses the application's active selection.
        # ValuePattern.SetValue would replace a provider value outside its editing model.
        if route == "auto" and not lease.background_only and (
                foreground_allowed(lease.root) or lease.continued_tick is not None or lease.handoff and lease.handoff.is_file()):
            route = "foreground"
        if route == "foreground":
            needed_focused = ["foreground_input"]
            if kind == "type" and _step_may_paste(view.hwnd, text):
                needed_focused.append("clipboard_write")
            _require_node_leases(lease, needed_focused)
            lease.acquire()
            view.check()
    c, point, visual = resolve_target(view, step, after_input)
    if on_target is not None:
        if c is not None:
            on_target({"control_id": list(c.GetRuntimeId() or ()), "role": c.ControlTypeName})
        elif point is not None:
            on_target({"point_1000": normalized(point, view.size)})
    if route != "foreground" and c is not None:
        if kind == "type":
            value = pattern(c, "Value")
            if value is not None:
                require(not value.IsReadOnly, "目标控件为只读")
                current_val = str(value.Value or "")
                # Gate Tier-1 WM_SETTEXT/ValuePattern (which replaces the entire field) on replace=True or empty field.
                if step.get("replace") is True or current_val == "":
                    edit = classic_edit(view.hwnd,c)
                    via = "WM_SETTEXT" if edit else "ValuePattern"
                    rid = tuple(c.GetRuntimeId() or ())
                    observed = next((n for n in view.nodes.values() if n.runtime_id == rid), None)
                    original = (verified_fields or {}).get(rid) or getattr(observed,"value_digest","")
                    def still_owns_field():
                        if edit:
                            require(classic_edit(view.hwnd,c)==edit, "target_changed：文本框已经更换")
                        source=gui.GetForegroundWindow()
                        if belongs(view.hwnd, source) and not lease.current_handoff(source):
                            require((not c.HasKeyboardFocus or lease.owned_edit==rid or lease.idle_target() and (not value.Value or original))
                                    and not lease.watch.activity.is_set(),
                                    "target_in_use：当前编辑框仍由用户使用，保留插入点和已有文字")
                        if original:
                            require(hashlib.sha256(str(value.Value or "").encode()).hexdigest()==original,
                                    "target_edited：目标内容已变化，已保留用户编辑")
                    begin(via, still_owns_field)
                    if edit:
                        set_classic_text(view.hwnd,edit,text)
                    else:
                        require(value.SetValue(text, waitTime=0), "uia_not_confirmed：文字写入已请求，请核对")
                    until = time.monotonic()+1.2
                    normalize=lambda v: str(v or "").replace("\r\n","\n").replace("\r","\n")
                    while normalize(value.Value) != normalize(text):
                        guard()
                        require(time.monotonic() < until, "expectation_timeout：文字写入已请求，尚未读回")
                        time.sleep(0.05)
                    lease.owned_edit=rid
                    return {"action": kind, "status": "verified", "via": via, "characters": len(text),
                            "field": list(rid), "sha256": hashlib.sha256(str(value.Value or "").encode()).hexdigest()}
        if kind == "scroll" and not modifiers:
            scroll = pattern(c, "Scroll")
            horizontal = scroll_horizontal
            if scroll and (scroll.HorizontallyScrollable if horizontal else scroll.VerticallyScrollable):
                # Positive wheel ticks move right on the horizontal axis and up on the vertical axis.
                increase = (scroll_turns > 0) == horizontal
                amount = ui.ScrollAmount.SmallIncrement if increase else ui.ScrollAmount.SmallDecrement
                axes = (amount, ui.ScrollAmount.NoAmount) if horizontal else (ui.ScrollAmount.NoAmount, amount)
                begin("ScrollPattern")
                for _ in range(abs(scroll_turns)):
                    guard()
                    require(scroll.Scroll(*axes, waitTime=0), "uia_not_confirmed：滚动已请求，请核对位置")
                return {"action": orig_kind, "status": "dispatched", "via": "ScrollPattern"}
        if kind == "toggle":
            p = pattern(c, "Toggle")
            if p:
                return _apply_pattern_state(p, "TogglePattern", "Toggle", "ToggleState", begin)
        if kind == "expand":
            p = pattern(c, "ExpandCollapse")
            if p:
                collapse = step.get("collapse") is True
                item = _apply_pattern_state(p, "ExpandCollapsePattern", "Collapse" if collapse else "Expand",
                                            "ExpandCollapseState", begin, desired=0 if collapse else 1)
                return {**item, "collapsed": collapse}
        if kind == "select_item":
            p = pattern(c, "SelectionItem")
            if p:
                return _apply_pattern_state(p, "SelectionItemPattern", "Select", "IsSelected", begin, desired=1)
        if kind == "click" and button == "left" and not modifiers and count in (1, 2):
            item = c.ControlTypeName in {"ListItemControl", "DataItemControl", "TreeItemControl"}
            invoke, select_item = ("Invoke", "Invoke"), ("SelectionItem", "Select")
            toggle, expand = ("Toggle", "Toggle"), ("ExpandCollapse", "Expand")
            if count == 2:
                shell_list = gui.GetClassName(view.hwnd) in {"Progman","WorkerW","CabinetWClass","ExploreWClass"}
                actions = (invoke,) if item and (not shell_list or route=="background") else ()
            else:
                # A row can expose both selection and its default open action.
                actions = (select_item, invoke, toggle, expand) if item else (invoke, toggle, select_item, expand)
            for name, method in actions:
                p = pattern(c, name)
                if p:
                    command = push_button_command(view.hwnd,c) if name=="Invoke" and count==1 else None
                    if command == ():
                        break
                    if command:
                        def still_enabled():
                            require(push_button_command(view.hwnd,c)==command, "target_changed：按钮已经更换")
                        begin("WM_COMMAND.BN_CLICKED",still_enabled)
                        parent, identifier, handle = command
                        result = ULONG_PTR()
                        # Dispatch the standard push button's documented parent command.
                        # Its own application performs the action. A timeout is never replayed.
                        sent = send_timeout(parent,win32con.WM_COMMAND,identifier,handle,
                                            win32con.SMTO_ABORTIFHUNG | win32con.SMTO_BLOCK,900,ctypes.byref(result))
                        require(sent, "command_not_confirmed：按钮命令未获确认，请核对原步骤")
                        return {"action":kind,"status":"dispatched","via":"WM_COMMAND.BN_CLICKED"}
                    chromium_fg_invoke = (
                        name in ("Invoke", "SelectionItem")
                        and _is_chromium_surface(view.hwnd)
                        and route != "background"
                        and not lease.background_only
                        and is_foreground_mode(lease.root)
                        and point is not None
                    )
                    pre_title = pre_popup = pre_sig = pre_ctrl_snap = None
                    if chromium_fg_invoke:
                        try:
                            pre_title = gui.GetWindowText(view.hwnd) or ""
                        except Exception:
                            pre_title = ""
                        try:
                            pre_popup = owned_popup(view.hwnd)
                        except Exception:
                            pre_popup = None
                        try:
                            pre_ctrl_snap = (
                                getattr(c, "Name", None),
                                getattr(c, "IsEnabled", None),
                                local_rect(c, view.bounds),
                            )
                        except Exception:
                            pre_ctrl_snap = None
                        pre_sig = _safe_sig_copy(view.signature)
                        if pre_sig is None:
                            try:
                                pf, _, _ = checked_frame(
                                    view.hwnd, view.bounds, view.root,
                                    mask_ttl=1.5, instance=view.instance, for_export=False,
                                )
                                with pf:
                                    pre_sig = fingerprint(pf)
                            except Exception:
                                pre_sig = None
                    try:
                        begin(name+"Pattern")
                        require(getattr(p, method)(waitTime=0), "uia_not_confirmed：操作已请求，请核对")
                        if not chromium_fg_invoke:
                            return {"action": kind, "status": "dispatched", "via": name+"Pattern"}
                        def _probe_invoke_effect():
                            if not gui.IsWindow(view.hwnd) or not gui.IsWindowVisible(view.hwnd):
                                return True, None
                            try:
                                if (gui.GetWindowText(view.hwnd) or "") != pre_title:
                                    return True, None
                            except Exception:
                                return True, None
                            try:
                                if owned_popup(view.hwnd) != pre_popup:
                                    return True, None
                            except Exception:
                                pass
                            if pre_ctrl_snap is not None:
                                try:
                                    cur_snap = (
                                        getattr(c, "Name", None),
                                        getattr(c, "IsEnabled", None),
                                        local_rect(c, view.bounds),
                                    )
                                    if cur_snap != pre_ctrl_snap:
                                        return True, None
                                except Exception:
                                    return True, None
                            if pre_sig is not None:
                                try:
                                    post_f, _, _ = checked_frame(
                                        view.hwnd, view.bounds, view.root,
                                        mask_ttl=1.5, instance=view.instance, for_export=False,
                                    )
                                    with post_f:
                                        post_s = fingerprint(post_f)
                                    try:
                                        diff_r = round(float(grid_diff_ratio(pre_sig, post_s)), 5)
                                    finally:
                                        post_s.close()
                                    return (diff_r >= 0.002), diff_r
                                except Exception:
                                    return None, None
                            return None, None

                        wait_ev = getattr(getattr(lease, "watch", None), "activity", None)
                        if wait_ev is not None and hasattr(wait_ev, "wait"):
                            wait_ev.wait(0.12)
                        else:
                            time.sleep(0.12)
                        eff, diff_r = _probe_invoke_effect()
                        if eff is False:
                            # Attempt ONE real SendInput pointer click fallback on Chromium/Electron in foreground mode
                            # before concluding the button is CSS-disabled / zero-effect.
                            fallback_sent = False
                            can_sendinput_fb = (
                                getattr(lease, "node_leased", False) is not True
                                or "foreground_input" in (getattr(lease, "held_leases", ()) or ())
                            )
                            if can_sendinput_fb:
                                try:
                                    lease.acquire()
                                    view.check()
                                    lease.guard()
                                    screen = lease.visible_point(point)
                                    if not c.NativeWindowHandle or gui.WindowFromPoint(screen) != c.NativeWindowHandle:
                                        hit = ui.ControlFromPoint(*screen)
                                        require(_target_point_clear(hit, c, view, screen), "target_obscured：当前点位上的控件与观察不符")
                                    lease.pointer(point, "click", button, count, 0, False, modifiers)
                                    fallback_sent = True
                                except Exception:
                                    fallback_sent = False
                            if fallback_sent:
                                if wait_ev is not None and hasattr(wait_ev, "wait"):
                                    wait_ev.wait(0.12)
                                else:
                                    time.sleep(0.12)
                                fb_eff, fb_diff = _probe_invoke_effect()
                                step_out = {
                                    "action": kind,
                                    "status": "dispatched",
                                    "via": "SendInput.InvokeFallback" if name == "Invoke" else "SendInput.SelectFallback",
                                    "fallback_from": name + "Pattern",
                                    "point_1000": normalized(point, view.size),
                                }
                                if fb_eff is False:
                                    step_out["effect_detected"] = False
                                    step_out["warning"] = "no_visual_or_uia_change"
                                    if fb_diff is not None:
                                        step_out["pixel_diff_ratio"] = fb_diff
                                elif fb_eff is True:
                                    step_out["effect_detected"] = True
                                    if fb_diff is not None:
                                        step_out["pixel_diff_ratio"] = fb_diff
                                return step_out
                            return {
                                "action": kind,
                                "status": "dispatched",
                                "via": name+"Pattern",
                                "effect_detected": False,
                                "warning": "no_visual_or_uia_change",
                                **({"pixel_diff_ratio": diff_r} if diff_r is not None else {}),
                            }
                        return {
                            "action": kind,
                            "status": "dispatched",
                            "via": name+"Pattern",
                            **({"effect_detected": True} if eff is True else {}),
                            **({"pixel_diff_ratio": diff_r} if diff_r is not None else {}),
                        }
                    finally:
                        if pre_sig is not None:
                            try:
                                pre_sig.close()
                            except Exception:
                                pass
    # Semantic UIA actions fall back to click when UIA pattern isn't exposed and foreground is allowed.
    if kind in ("toggle", "expand", "select_item"):
        require(route != "background", "background_pattern_unavailable：此目标未暴露对应的后台 UIA 模式。")
        kind = "click"
    # Tier-2: Win32 message-based background input for custom-drawn/painted controls (no foreground steal).
    bg_key_ok = False
    if kind == "key":
        try:
            bg_key_ok = len(shortcut(step["key"], allow_system=False)) == 1
        except ValueError:
            bg_key_ok = False
    bg_multiline_unsafe = (
        route == "auto"
        and kind == "type"
        and ("\r" in text or "\n" in text)
        and (_is_chat_surface(view.hwnd) or _is_chromium_surface(view.hwnd))
    )
    bg_eligible = (
        route != "foreground"
        and not modifiers
        and not bg_multiline_unsafe
        and not (kind == "type" and step.get("replace") is True)
        and not (kind == "click" and count >= 3 and route != "background")
        and (kind in ("click", "type", "scroll") or bg_key_ok)
        and (point is not None or (previous and previous.get("via") == "Win32.BackgroundMessage") or kind in ("key", "scroll"))
    )
    if bg_eligible:
        bg_kw = {"approved": approved} if approved is not None else {}
        chromium = _is_chromium_surface(view.hwnd)
        if route == "background":
            if hasattr(lease.watch, "ensure_active"):
                lease.watch.ensure_active()
            item, _ = _bg_message_step(view, step, point, visual, begin, guard, after_input, previous, **bg_kw)
            return item
        can_escalate = (not lease.background_only) and is_foreground_mode(lease.root)
        # In route="auto", try Tier-2 on native non-Chromium custom-drawn windows before stealing foreground.
        if not lease.activated and not chromium:
            if kind == "click":
                skip_bg_probe = can_escalate and _bg_click_is_cached_unsupported(view.hwnd)
                if not skip_bg_probe and (c is None or not can_escalate
                        or (previous and previous.get("via") == "Win32.BackgroundMessage")):
                    if hasattr(lease.watch, "ensure_active"):
                        lease.watch.ensure_active()
                    item, changed = _bg_message_step(view, step, point, visual, begin, guard, after_input, previous, **bg_kw)
                    if changed:
                        _clear_bg_click_unsupported(view.hwnd)
                        return item
                    if not can_escalate:
                        return item
                    # Non-Win32 window ignored background PostMessage (visual_changed=False):
                    # persist (exe, window_class) capability profile and escalate immediately to SendInput
                    # instead of returning ok:true and burning an entire cloud round-trip!
                    _mark_bg_click_unsupported(view.hwnd)
                    if _supports_reliable_bg_messages(view.hwnd, point, view.size):
                        return item
                    # Fall through immediately to Tier-3 foreground SendInput below.
            else:
                # For mutating type/key/scroll, NEVER fall through from a dispatched Tier-2 message into Tier-3 SendInput
                # (which would double-type / double-Enter / leak stale pending_step).
                # Only use Tier-2 in background-only mode or on verified classic Win32 message-capable controls.
                if not can_escalate or _supports_reliable_bg_messages(view.hwnd, point, view.size):
                    if hasattr(lease.watch, "ensure_active"):
                        lease.watch.ensure_active()
                    item, _ = _bg_message_step(view, step, point, visual, begin, guard, after_input, previous, **bg_kw)
                    return item
    require(route != "background", "background_pattern_unavailable：此目标没有可确认的后台操作模式。")
    needed_tier3 = ["foreground_input"]
    if kind == "type" and _step_may_paste(view.hwnd, text):
        needed_tier3.append("clipboard_write")
    _require_node_leases(lease, needed_tier3)
    lease.acquire()
    view.check()
    typed_enter=kind=="key" and visual and step.get("_typed_enter")
    if typed_enter:
        require(previous and previous.get("action")=="type" and previous.get("point_1000"),
                "focus_changed：无法确认刚才输入文字的区域")
        point=client_point(previous["point_1000"],view.size)
        same_edit=getattr(lease,"typed_point",None) is not None or (
            previous.get("input_tick") is not None and previous["input_tick"]==input_tick())
        require(same_edit or previous.get("focus_id"),"focus_changed：自绘输入区需要重新核对焦点")
        lease.visible_point(point)
    elif point is not None:
        point = validate_point(
            view, point, visual, after_input, view.marks.get(step.get("mark")),
            step=step, approved=approved,
        )
    lease.guard()
    if kind == "drag":
        masks = secret_rects(view.root, view.bounds, ttl=SECRET_RECTS_TTL, hwnd=view.hwnd, instance=view.instance)
        lease.visible_point(point)
        if to_hwnd is not None:
            to_masks = secret_rects(to_root, to_bounds, ttl=SECRET_RECTS_TTL, hwnd=to_hwnd, instance=to_instance)
            lease.visible_point(end_point, target_hwnd=to_hwnd)
            require(not any(contains(box, end_point) for box in to_masks), "protected_field：跨窗拖拽终点位于受保护控件")
            to_size = (to_bounds[2] - to_bounds[0], to_bounds[3] - to_bounds[1])
        else:
            to_masks = ()
            lease.visible_point(end_point)
            require(not any(contains(box, end_point) for box in masks), "protected_field：拖拽终点位于受保护控件")
            to_size = view.size
        begin("SendInput")
        lease.drag(point, end_point, duration, masks, button, modifiers=modifiers, to_hwnd=to_hwnd, to_masks=to_masks)
        return {
            "action": orig_kind, "status": "dispatched", "via": "SendInput",
            "from_1000": normalized(point, view.size),
            "to_1000": normalized(end_point, to_size),
            **({"to_hwnd": to_hwnd} if to_hwnd is not None else {}),
            **({"modifiers": list(modifiers)} if modifiers else {}),
        }
    if kind == "mouse_down":
        screen = lease.visible_point(point)
        if c is not None:
            if not c.NativeWindowHandle or gui.WindowFromPoint(screen) != c.NativeWindowHandle:
                hit = ui.ControlFromPoint(*screen)
                require(_target_point_clear(hit, c, view, screen), "target_obscured：当前点位上的控件与观察不符，请重新观察")
        begin("SendInput")
        lease.mouse_down(point, button=button, modifiers=modifiers, hold_ms=step.get("hold_ms"))
        return {
            "action": orig_kind, "status": "dispatched", "via": "SendInput",
            "button": button, "point_1000": normalized(point, view.size),
            **({"modifiers": list(modifiers)} if modifiers else {}),
            **({"hold_ms": step["hold_ms"]} if "hold_ms" in step else {}),
        }
    if kind == "mouse_up":
        if point is not None:
            lease.visible_point(point, allow_drag_ghost=True)
        begin("SendInput")
        lease.mouse_up(point=point, button=button)
        return {
            "action": orig_kind, "status": "dispatched", "via": "SendInput",
            "button": button,
            **({"point_1000": normalized(point, view.size)} if point is not None else {}),
        }
    if kind in ("click", "move", "scroll"):
        screen = lease.visible_point(point, allow_drag_ghost=(kind == "move" and bool(lease._held_buttons)))
        if c is not None:
            if not c.NativeWindowHandle or gui.WindowFromPoint(screen)!=c.NativeWindowHandle:
                hit = ui.ControlFromPoint(*screen)
                require(_target_point_clear(hit, c, view, screen), "target_obscured：当前点位上的控件与观察不符，请重新观察")
        begin("SendInput")
        lease.pointer(
            point, kind, button, count,
            scroll_turns if kind == "scroll" else turns,
            scroll_horizontal if kind == "scroll" else bool(step.get("horizontal")),
            modifiers,
        )
        return {
            "action": orig_kind, "status": "verified" if kind == "move" else "dispatched", "via": "SendInput",
            "point_1000": normalized(point, view.size),
            **({"clicks": count} if kind == "click" and count > 1 else {}),
            **({"horizontal": scroll_horizontal, "ticks": scroll_turns} if kind == "scroll" and (scroll_horizontal or modifiers or "direction" in step) else {}),
            **({"modifiers": list(modifiers)} if modifiers else {}),
        }
    if kind=="type" and visual:
        active = visual_input_guard(view,lease)
        check_edit(view,active,lease,verified_fields)
        lease.visible_point(point)
        if step.get("click_before_type",True):
            begin("SendInput.Focus")
            lease.pointer(point,"click")
        verify=lambda: visual_input_guard(view,lease)
        owner=verify()
        check_edit(view,owner,lease,verified_fields)
        if owner:
            lease.owned_edit=tuple(owner.GetRuntimeId() or ())
        if step.get("replace"):
            begin("SendInput")
            lease.keys("ctrl+a")
            verify()
        begin("SendInput")
        via, evidence = enter_text(view, lease, owner, text, verify)
        lease.typed_point=point
        out = {"action":kind,"status":"dispatched","via":via,"point_1000":normalized(point,view.size),"characters":len(text),"input_tick":input_tick(),
               **({"focus_id":list(owner.GetRuntimeId() or ())} if owner else {}),**evidence}
        if owner is not None and not getattr(owner, "IsPassword", False):
            owner_rid = tuple(owner.GetRuntimeId() or ())
            if owner_rid:
                live_val = value_of(owner)
                if live_val is not None:
                    live_sha = hashlib.sha256(live_val.encode()).hexdigest()
                    out["field"] = list(owner_rid)
                    out["sha256"] = live_sha
                    node = next((n for n in view.nodes.values() if n.runtime_id == owner_rid), None)
                    if node is not None:
                        node.value_digest = live_sha
        return out
    if visual and kind=="key" and step.get("_typed_enter"):
        owner=visual_input_guard(view,lease)
        if previous.get("focus_id"):
            require(owner and list(owner.GetRuntimeId() or ())==previous["focus_id"],"focus_changed：原输入区域已失焦")
        begin("SendInput");lease.keys("enter")
        return {"action":"key","status":"dispatched","via":"SendInput","point_1000":previous["point_1000"]}
    non_editing_key = (kind in ("key", "key_down", "key_up") and _is_non_editing_key(step.get("key", "")))
    if kind in ("type", "key", "key_down", "key_up") and c is not None:
        check_edit(view, c, lease, verified_fields, non_editing_key=non_editing_key)
    if c is not None and not step.get("focused") and not within_root(ui.GetFocusedControl(), c):
        begin("SetFocus")
        require(c.SetFocus(), "focus_not_confirmed：输入焦点未获确认")
        lease.owned_edit=tuple(c.GetRuntimeId() or ())
    if c is not None:
        until = time.monotonic()+0.8
        while True:
            lease.guard()
            try:
                owner=focused(view, root=lease.root)
            except ValueError as error:
                if not str(error).startswith("focus_changed"): raise
                owner=None
            if owner is not None and within_root(owner,c): break
            require(time.monotonic() < until, "focus_changed：焦点不在指定控件")
            time.sleep(0.035)
    elif kind in ("key", "key_down", "key_up") and not point and not step.get("focused") and ui.GetFocusedControl() is None:
        require(belongs(view.hwnd,gui.GetForegroundWindow()),"focus_changed：目标已离开前台")
        visual_input_guard(view,lease)
        require(not secret_rects(view.root, view.bounds, ttl=SECRET_RECTS_TTL, hwnd=view.hwnd, instance=view.instance),"protected_field：自绘窗口含受保护输入区")
        begin("SendInput")
        if kind == "key_down":
            lease.key_down(step["key"], step.get("hold_ms"))
        elif kind == "key_up":
            lease.key_up(step["key"])
        else:
            lease.keys(step["key"], step.get("hold_ms", 30))
        return {"action": orig_kind, "status": "dispatched", "via": "SendInput"}
    else:
        owner=focused(view, root=lease.root)
    if c is None and point is not None:
        rect = local_rect(owner, view.bounds)
        require(rect and contains(rect, point), "focus_changed：请先点击目标编辑区再输入")
    require(not owner.IsPassword, "protected_field：受保护控件")
    if kind in ("key", "key_down", "key_up"):
        check_edit(view, owner, lease, verified_fields, non_editing_key=non_editing_key)
        begin("SendInput")
        if kind == "key_down":
            lease.key_down(step["key"], step.get("hold_ms"))
        elif kind == "key_up":
            lease.key_up(step["key"])
        else:
            lease.keys(step["key"], step.get("hold_ms", 30))
        return {"action": orig_kind, "status": "dispatched", "via": "SendInput"}
    if step.get("replace") is True:
        custom_input_surface = (
            owner.ControlTypeName in {"WindowControl", "GroupControl", "PaneControl", "CustomControl"}
            and (_is_chat_surface(view.hwnd) or _is_chromium_surface(view.hwnd) or _is_qt_surface(view.hwnd))
            and (
                step.get("focused") is True
                or after_input
                or (previous is not None and previous.get("action") == "click")
                or c is not None
            )
        )
        require(
            owner.ControlTypeName in EDITABLE | {"DocumentControl"} or custom_input_surface,
            "replace_requires_editor：无法核实当前编辑区",
        )
        begin("SendInput")
        lease.keys("ctrl+a")
        require(same_control(owner, focused(view, root=lease.root)), "focus_changed：已停止替换文字")
    begin("SendInput")
    expected_id = tuple(owner.GetRuntimeId() or ())
    def input_focus():
        current = ui.GetFocusedControl()
        require(current is not None and expected_id and tuple(current.GetRuntimeId() or ()) == expected_id and
                not current.IsPassword, "focus_changed：编辑控件已经更换，已停止输入")
    via, evidence = enter_text(view, lease, owner, text, input_focus)
    out = {"action": kind, "status": "dispatched", "via": via, "characters": len(text), **evidence}
    if owner is not None and not getattr(owner, "IsPassword", False) and expected_id:
        live_val = value_of(owner)
        if live_val is not None:
            live_sha = hashlib.sha256(live_val.encode()).hexdigest()
            out["field"] = list(expected_id)
            out["sha256"] = live_sha
            node = next((n for n in view.nodes.values() if n.runtime_id == expected_id), None)
            if node is not None:
                node.value_digest = live_sha
        lease.owned_edit = expected_id
    return out


def check_receipt_session(record, session):
    if record.get("writer_session"):
        require(hashlib.sha256((session or "default").encode()).hexdigest() == record["writer_session"],
                "该窗口操作回执属于原会话")
    if record.get("field_session"):
        actual = hashlib.sha256((session or "").encode()).hexdigest()
        require(actual == record["field_session"], "该字段核验回执属于原会话")
    return record


def replay(file, signature, session=None):
    original = query_wait(file)
    check_receipt_session(original, session)
    require(not original.get("signature") or original["signature"] == signature, "原 request_id 的目标或步骤已改变")
    return {**original, "replayed_receipt": True}


def opening_steps(steps):
    first = steps[0] if steps else {}
    target = {"ref","mark","selector","point","point_1000"}.intersection(first)
    return (first.get("action")=="click" and first.get("clicks")==2 and first.get("button","left")=="left"
            and not first.get("modifiers") and first.get("route","auto")=="auto" and len(target)==1
            and not first.keys()-target-{"action","clicks","button","modifiers","route"}
            and all(set(s)=={"action","duration_ms"} and s["action"]=="wait" and type(s["duration_ms"]) is int
                    and 40<=s["duration_ms"]<=2500 for s in steps[1:]))


def desktop_entry(view, steps):
    if gui.GetClassName(view.hwnd) not in ("Progman","WorkerW") or not opening_steps(steps):
        return None
    import psutil
    if Path(psutil.Process(view.instance[1]).exe())!=Path(os.environ["WINDIR"])/"explorer.exe":
        return None
    control, point, visual = resolve_target(view,steps[0])
    if visual:
        validate_point(view, point, True, mark=view.marks.get(steps[0].get("mark")), step=steps[0])
        hit = [n for n in view.nodes.values() if n.row["role"]=="ListItemControl" and contains(n.row["rect"],point)]
        if len(hit)!=1: return None
        control=validate_node(view,hit[0])
    if control is None or control.ControlTypeName!="ListItemControl": return None
    from office.app_entries import desktop_application
    return desktop_application(control.Name)


def condition_for(step, pending):
    if step.get("_flow_stage"):
        return {"flow_stage":step["_flow_stage"]}
    if pending.get("expect_already_satisfied") is True:
        return None
    if "expect" in step: return step["expect"]
    if step["action"]=="type" and pending["via"] in ("ValuePattern","WM_SETTEXT") and "selector" in step:
        return {"selector":step["selector"],"value":step["text"]}


def observation_needed(result, reason, message=None):
    result.update(ok=False,phase="needs_observation",reason=reason,
                  next=message or "用 snapshot 观察目标窗口，并依据实际结果继续原任务。已派发的点击、输入或提交不可重复。")
    for key in ("resume_ticket","resumable","idle_retry","idle_ready","background_possible","handed_until","handed_tick"):
        result.pop(key,None)
    return result


_FULL_IMAGE_ARGS = ("force_image", "use_vision", "high_res", "use_ocr", "use_icons")
_VISUAL_STEP_KEYS = ("point", "point_1000", "mark", "to_point_1000")


def _effective_include_snapshot(args, steps):
    """Wave 1: an omitted include_snapshot on a multi-step, purely semantic (ref/selector/key/text) act defaults
    to "diff_only". Single-step acts, explicit values, visual/coordinate steps and image-forcing flags keep the
    historical full post-act snapshot. Wave 2 (Slice 2C): explicit ``detail: true`` always forces a full frame."""
    if args.get("detail") is True:
        return True
    if "include_snapshot" in args:
        return args["include_snapshot"]
    if args.get("diff_only") is True:
        return "diff_only"
    if args.get("input_flow") and not any(args.get(k) is True for k in _FULL_IMAGE_ARGS) and not any(k in args for k in ("region_1000","resolution")):
        return "on_error"
    if (isinstance(steps, list) and steps
            and not any(args.get(k) is True for k in _FULL_IMAGE_ARGS)
            and "region_1000" not in args and "resolution" not in args
            and any(isinstance(s, dict) and s.get("action") in ("move", "scroll") for s in steps)
            and all(isinstance(s, dict) and s.get("action") in ("move", "scroll", "wait") for s in steps)):
        return "diff_only"
    if (isinstance(steps, list) and len(steps) > 1
            and not any(args.get(k) is True for k in _FULL_IMAGE_ARGS)
            and "region_1000" not in args and "resolution" not in args
            and all(isinstance(s, dict) and not any(k in s for k in _VISUAL_STEP_KEYS)
                    and not (isinstance(s.get("expect"), dict) and s["expect"].get("visual_change") is True)
                    for s in steps)):
        return "diff_only"
    return True


def _make_unchanged_probe(target_hwnd, view, view_rows, chat_session_id):
    """Return zero for an identical rendered observation of this window in this chat."""
    if getattr(view, "is_diff_only", False) is True and not getattr(view, "image_uploaded", False):
        return None
    previous = _get_uploaded_frame(target_hwnd, chat_session_id)
    if previous:
        key, controls, title = previous["image_key"], previous["controls_fp"], previous["title"]
    else:
        session = _frame_cache_key(target_hwnd, chat_session_id)[0]
        if (target_hwnd != view.hwnd or time.monotonic() - view.at > _LAST_UPLOADED_FRAME_TTL
                or view.session not in (None, session) or not view.image_uploaded):
            return None
        key, controls, title = view.image_key, _controls_fingerprint(view_rows), view.title or ""
    if not key:
        return None

    def probe(frame_key, rows, current_title):
        if key == frame_key and title == (current_title or "") and controls == _controls_fingerprint(rows):
            return 0.0
        return None
    return probe


def _snapshot_or_delegate(target_hwnd, options, *, owner_hwnd=None, chat_session_id=None, record_fg_sample=False):
    """Run snapshot locally when OCR/icons aren't needed or allowed; otherwise return a visionWorker delegation spec."""
    opts = dict(options or {})
    # In-process only (callable); never forwarded to a delegated worker.
    unchanged_probe = opts.pop("_unchanged_probe", None)
    needs_vision_worker = (
        opts.get("use_ocr") is True
        or opts.get("use_icons") is True
        or opts.get("_auto_escalate_ocr") is True
    )
    if needs_vision_worker and not ocr_allowed():
        return None, {
            "hwnd": target_hwnd,
            "owner_hwnd": owner_hwnd,
            "options": opts,
            "_chat_session_id": chat_session_id,
        }
    snap = snapshot(target_hwnd, {**opts, "_unchanged_probe": unchanged_probe} if callable(unchanged_probe) else opts)
    if snap.get("_delegate_vision") is True:
        delegated_opts = dict(opts)
        if snap.get("need_ocr"):
            delegated_opts.setdefault("use_ocr", True)
        if snap.get("use_icons"):
            delegated_opts.setdefault("use_icons", True)
        if snap.get("use_vision"):
            delegated_opts.setdefault("use_vision", True)
        if isinstance(snap.get("_prefetched_rows"), list):
            delegated_opts["_prefetched_rows"] = snap["_prefetched_rows"]
            delegated_opts["_prefetched_partial"] = bool(snap.get("_prefetched_partial", False))
        if isinstance(snap.get("_prefetched_nodes"), dict):
            delegated_opts["_prefetched_nodes"] = snap["_prefetched_nodes"]
        if isinstance(snap.get("_prefetched_masks"), list):
            delegated_opts["_prefetched_masks"] = snap["_prefetched_masks"]
        return None, {
            "hwnd": snap.get("hwnd", target_hwnd),
            "owner_hwnd": owner_hwnd,
            "options": delegated_opts,
            "_chat_session_id": chat_session_id,
        }
    if snap.get("ok") and snap.get("view"):
        if record_fg_sample and snap["view"] in VIEWS:
            VIEWS[snap["view"]].foreground_sample = (gui.GetForegroundWindow(), input_tick())
        save_cached_view(snap["view"], chat_session_id)
    if owner_hwnd is not None and isinstance(snap, dict):
        snap["owner_hwnd"] = owner_hwnd
    return snap, None


def _steps_allow_direct_view(steps):
    """Return True if all steps are deterministic without a prior snapshot view (selector, text, scroll_until, read/extract, hotkey, window-mgmt, or focused text)."""
    if not isinstance(steps, list) or not steps:
        return False
    for s in steps:
        if not isinstance(s, dict):
            return False
        if any(k in s for k in ("ref", "mark", "point", "point_1000", "to_point_1000", "observed_field")):
            return False
        if type(s.get("if_exists")) is int:
            return False
        exp = s.get("expect")
        if isinstance(exp, dict) and (exp.get("visual_change") is True or "ref" in exp):
            return False
        act_name = s.get("action")
        if act_name in ("minimize", "maximize", "close", "move_window", "resize", "focus", "wait", "key", "key_down", "key_up", "read", "extract"):
            continue
        if act_name == "scroll_until":
            if "selector" in s or "text_contains" in s:
                continue
            return False
        if act_name in ("click", "triple_click", "type", "scroll", "wheel", "toggle", "expand", "select_item"):
            if "selector" in s:
                continue
            if act_name != "type" and isinstance(s.get("text"), str) and s["text"].strip():
                continue
            if act_name == "type" and (s.get("focused") is True or not any(k in s for k in ("selector",))):
                continue
            return False
        return False
    return True


def _steps_allow_direct_visual_view(steps):
    """Wave 2: Allow direct_view + transparent visual baseline capture for coordinate steps when GEMINI_CUA_SMART_DIFF is ON."""
    if not smart_diff_enabled() or not isinstance(steps, list) or not steps:
        return False
    has_coord = False
    for s in steps:
        if not isinstance(s, dict):
            return False
        if any(k in s for k in ("ref", "mark", "observed_field")) or type(s.get("if_exists")) is int:
            return False
        exp = s.get("expect")
        if isinstance(exp, dict) and "ref" in exp:
            return False
        if any(k in s for k in ("point", "point_1000", "to_point_1000")):
            has_coord = True
    return has_coord


def direct_view(hwnd, *, capture_visual_baseline=False):
    """Construct a lightweight live View on demand for view-optional deterministic act calls."""
    foreground_sample = (gui.GetForegroundWindow(), input_tick())
    instance = identity(hwnd)
    check_surface(hwnd, instance[1], write=True)
    bounds = client_bounds(hwnd)
    root = ui.ControlFromHandle(hwnd)
    require(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
    pre_masks = secret_rects(root, bounds, ttl=1.5, hwnd=hwnd, instance=instance)
    cur_title = gui.GetWindowText(hwnd)[:240]
    cur_popup = owned_popup(hwnd)
    view = View(
        time.monotonic(), hwnd, instance, bounds, root, {}, {}, None,
        foreground_sample, tuple(pre_masks), cur_title, cur_popup,
    )
    if capture_visual_baseline:
        _ensure_visual_baseline(view)
    return view


DIRTY_ROI_IMAGE_MAX_AREA = 0.6
DIRTY_ROI_IMAGE_MIN_PX = 8


def _encode_dirty_roi_image(frame, dirty_roi_1000, *, mask_rects=(), resolution="fast", max_area=DIRTY_ROI_IMAGE_MAX_AREA):
    """Wave 2 (Slice 2C) diff-first: crop ONLY the changed region of an (already secret-masked) frame.

    Returns (image_obj | None, meta). The crop is padded slightly, extra ``mask_rects`` are painted before encoding,
    and regions covering more than ``max_area`` of the window are not sent (the caller should ask for ``detail``).
    """
    meta = {"roi_1000": list(dirty_roi_1000) if dirty_roi_1000 else None}
    if frame is None or not dirty_roi_1000 or len(dirty_roi_1000) != 4:
        meta["image_omitted"] = "no_dirty_roi"
        return None, meta
    w, h = frame.size
    x1, y1, x2, y2 = [max(0, min(1000, int(v))) for v in dirty_roi_1000]
    l = int(round(x1 * (w - 1) / 1000))
    t = int(round(y1 * (h - 1) / 1000))
    r = int(round(x2 * (w - 1) / 1000)) + 1
    b = int(round(y2 * (h - 1) / 1000)) + 1
    pad = max(6, int(round(0.02 * max(w, h))))
    box = (max(0, l - pad), max(0, t - pad), min(w, r + pad), min(h, b + pad))
    bw, bh = box[2] - box[0], box[3] - box[1]
    area_ratio = (bw * bh) / float(max(1, w * h))
    meta.update(pixel_box=list(box), area_ratio=round(area_ratio, 4))
    if bw < DIRTY_ROI_IMAGE_MIN_PX or bh < DIRTY_ROI_IMAGE_MIN_PX:
        meta["image_omitted"] = "roi_too_small"
        return None, meta
    if area_ratio > max_area:
        meta["image_omitted"] = "roi_too_large"
        meta["next"] = "变化区域过大：如需全窗口画面请以 detail:true 重新观察"
        return None, meta
    if mask_rects:
        from PIL import ImageDraw as _ImageDraw
        paint = _ImageDraw.Draw(frame)
        for ml, mt, mr, mb in mask_rects:
            paint.rectangle((ml, mt, mr - 1, mb - 1), fill="#31343b")
    img_size, img_obj = encoded_frame(frame, [], region=box, resolution=resolution)
    meta["image_size"] = list(img_size) if isinstance(img_size, (list, tuple)) else img_size
    return img_obj, meta


def _diff_only_snapshot(target_hwnd, prior_view, *, owner_hwnd=None, chat_session_id=None, record_fg_sample=False, wgc_min_seq=None,
                        roi_image=True):
    """Build a compact UIA/text diff + pixel-change hash with stable prior refs.

    Wave 2 (Slice 2C): when pixels changed inside a bounded region, a cropped (secret-masked) dirty-ROI image is
    attached instead of a full frame, so follow-up multi-step acts cost a fraction of a full screenshot."""
    import uuid
    fg_sample = (gui.GetForegroundWindow(), input_tick())
    instance = identity(target_hwnd)
    check_surface(target_hwnd, instance[1], write=False)
    bounds = client_bounds(target_hwnd)
    root = ui.ControlFromHandle(target_hwnd)
    require(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
    cur_title = gui.GetWindowText(target_hwnd)[:240]
    cur_popup = owned_popup(target_hwnd)
    cf_kwargs = {"mask_ttl": 1.5, "instance": instance, "for_export": False}
    if wgc_min_seq is not None:
        cf_kwargs["min_seq"] = int(wgc_min_seq)
    backend = None
    masked = []
    capture_error = None
    pixel_diff = None
    pixel_changed = None
    dirty_roi_1000 = None
    frame_sha = None
    new_sig = None
    roi_image_obj = None
    roi_image_meta = None
    # P1-28: A transient capture failure (e.g. capture_timeout/unavailable) MUST NOT abort UIA Diff;
    # still re-raise security/lock/geometry errors.
    try:
        frame, backend, masked = checked_frame(target_hwnd, bounds, root, **cf_kwargs)
        try:
            with frame:
                new_sig = fingerprint(frame)
                frame_sha = hashlib.sha256(new_sig.tobytes()).hexdigest()[:24]
                if prior_view is not None and prior_view.hwnd == target_hwnd:
                    prior_sig = _safe_sig_copy(prior_view.signature)
                    if prior_sig is not None:
                        try:
                            pixel_diff = round(grid_diff_ratio(prior_sig, new_sig), 4)
                            pixel_changed = pixel_diff >= 0.005
                            if pixel_changed:
                                dirty_roi_1000, _ = compute_dirty_roi(prior_sig, new_sig)
                        finally:
                            prior_sig.close()
                if roi_image and pixel_changed and dirty_roi_1000:
                    try:
                        # Export-grade masking: re-scan secret fields right now (ttl=0) before any pixels leave.
                        fresh_masks = secret_rects(root, bounds, ttl=0.0, hwnd=target_hwnd, instance=instance)
                        roi_image_obj, roi_image_meta = _encode_dirty_roi_image(frame, dirty_roi_1000, mask_rects=fresh_masks)
                    except (OSError, COMError, RuntimeError, ValueError) as roi_exc:
                        roi_image_obj, roi_image_meta = None, {"roi_1000": dirty_roi_1000, "image_omitted": "encode_failed:" + str(roi_exc)[:80]}
        except Exception:
            if new_sig is not None:
                new_sig.close()
                new_sig = None
            raise
    except (OSError, COMError, RuntimeError, ValueError) as exc:
        if str(exc).startswith(("desktop_locked", "protected_window", "view_changed")):
            raise
        capture_error = str(exc)[:240]
        try:
            masked = list(secret_rects(root, bounds, ttl=SECRET_RECTS_TTL, hwnd=target_hwnd, instance=instance))
        except Exception:
            masked = []
    focused_info = None
    if belongs(target_hwnd, gui.GetForegroundWindow()):
        try:
            fc = ui.GetFocusedControl()
            if within_root(fc, root) and not fc.IsPassword:
                focused_info = {"role": fc.ControlTypeName, "name": (fc.Name or "")[:120]}
                val = value_of(fc)
                if val is not None:
                    focused_info["value"] = val[:240]
        except Exception:
            pass
    same_window = prior_view is not None and prior_view.hwnd == target_hwnd and prior_view.bounds == bounds
    size = (bounds[2] - bounds[0], bounds[3] - bounds[1])
    fresh_nodes = None
    fresh_partial = False
    try:
        fresh_nodes, fresh_partial = collect(root, bounds, limit=180, budget_s=0.15)
    except (OSError, COMError, RuntimeError):
        fresh_nodes = None
    added_controls = []
    changed_controls = []
    removed_refs = []
    if fresh_nodes is not None:
        for node in fresh_nodes.values():
            node.row["point_1000"] = normalized(center(node.row["rect"]), size)
        if same_window:
            # Build unified prior ref catalog (live nodes + saved_nodes + saved_rows) so matched controls
            # preserve their exact prior ref IDs and genuinely added controls receive refs > max(prior_refs).
            prior_entries = {}  # prior_ref -> (rid_tuple, row_dict)
            for ref_id, pnode in prior_view.nodes.items():
                prior_entries[ref_id] = (tuple(pnode.runtime_id or ()), pnode.row)
            if isinstance(getattr(prior_view, "saved_nodes", None), dict):
                for rk, stored in prior_view.saved_nodes.items():
                    if str(rk).isdigit() and int(rk) not in prior_entries and isinstance(stored, dict) and isinstance(stored.get("row"), dict):
                        prior_entries[int(rk)] = (tuple(stored.get("id") or ()), stored["row"])
            if getattr(prior_view, "saved_rows", None):
                for srow in prior_view.saved_rows:
                    sref = srow.get("ref")
                    if isinstance(sref, int) and sref not in prior_entries:
                        prior_entries[sref] = ((), srow)

            prior_by_rid = {}
            prior_by_key = {}
            for pref, (prid, prow) in prior_entries.items():
                if prid and prid not in prior_by_rid:
                    prior_by_rid[prid] = pref
                pkey = (prow.get("role"), prow.get("automation_id") or "", prow.get("name") or "")
                prior_by_key.setdefault(pkey, []).append(pref)

            max_prior_ref = max(prior_entries.keys(), default=0)
            claimed_prior = set()
            assigned_map = {}  # orig_fresh_ref -> assigned_ref
            unmatched_fresh = []

            # Pass 1: exact runtime_id match preserves exact prior ref.
            for orig_ref, node in fresh_nodes.items():
                rid = tuple(node.runtime_id or ())
                if rid and rid in prior_by_rid and prior_by_rid[rid] not in claimed_prior:
                    pref = prior_by_rid[rid]
                    claimed_prior.add(pref)
                    assigned_map[orig_ref] = pref
                else:
                    unmatched_fresh.append((orig_ref, node))

            # Pass 2: match re-rendered runtime_id or empty-rid controls by (role, automation_id, name) + nearest rect.
            still_new = []
            for orig_ref, node in unmatched_fresh:
                row = node.row
                fkey = (row.get("role"), row.get("automation_id") or "", row.get("name") or "")
                avail = [pref for pref in prior_by_key.get(fkey, ()) if pref not in claimed_prior]
                if avail:
                    if len(avail) == 1 or not row.get("rect"):
                        pref = avail[0]
                    else:
                        fx, fy = center(row["rect"])
                        def _dist_sq(p_ref):
                            pr = prior_entries[p_ref][1].get("rect")
                            if not pr:
                                return 10**12
                            px, py = center(pr)
                            return (px - fx) ** 2 + (py - fy) ** 2
                        pref = min(avail, key=_dist_sq)
                    claimed_prior.add(pref)
                    assigned_map[orig_ref] = pref
                else:
                    still_new.append((orig_ref, node))

            # Pass 3: genuinely added controls receive strictly monotonic refs > max(prior_refs).
            next_ref = max_prior_ref
            added_orig_refs = set()
            for orig_ref, node in still_new:
                next_ref += 1
                assigned_map[orig_ref] = next_ref
                added_orig_refs.add(orig_ref)

            # Rebuild remapped nodes with preserved refs & updated parent_ref links.
            remapped_nodes = {}
            for orig_ref, node in fresh_nodes.items():
                new_ref = assigned_map[orig_ref]
                new_row = dict(node.row)
                new_row["ref"] = new_ref
                old_parent = new_row.get("parent_ref")
                if old_parent is not None:
                    if old_parent in assigned_map:
                        new_row["parent_ref"] = assigned_map[old_parent]
                    else:
                        new_row.pop("parent_ref", None)
                remapped_nodes[new_ref] = Node(node.control, node.runtime_id, new_row, node.value_digest)

                if orig_ref in added_orig_refs:
                    meaningful = (
                        new_row.get("interactive")
                        or new_row.get("value")
                        or (new_row.get("name") and new_row.get("role") in {
                            "TextControl", "HeaderItemControl", "DataItemControl", "ListItemControl", "MenuItemControl"
                        })
                    )
                    if meaningful and len(added_controls) < 60:
                        entry = {
                            "ref": new_ref,
                            "role": (new_row.get("role") or "").removesuffix("Control"),
                            "point_1000": new_row["point_1000"],
                        }
                        if new_row.get("name"):
                            entry["name"] = new_row["name"][:96]
                        if new_row.get("value"):
                            entry["value"] = new_row["value"][:220]
                        if new_row.get("enabled") is False:
                            entry["enabled"] = False
                        if new_row.get("automation_id"):
                            entry["automation_id"] = new_row["automation_id"]
                        added_controls.append(entry)
                else:
                    prow = prior_entries[new_ref][1]
                    if (new_row.get("value") != prow.get("value")
                            or bool(new_row.get("enabled", True)) != bool(prow.get("enabled", True))
                            or (new_row.get("name") or "") != (prow.get("name") or "")):
                        if len(changed_controls) < 40:
                            centry = {
                                "ref": new_ref,
                                "role": (new_row.get("role") or "").removesuffix("Control"),
                            }
                            if new_row.get("name"):
                                centry["name"] = new_row["name"][:96]
                            if new_row.get("value") is not None:
                                centry["value"] = str(new_row["value"])[:220]
                            if new_row.get("enabled") is False:
                                centry["enabled"] = False
                            changed_controls.append(centry)

            preserved_saved_nodes = {}
            preserved_prior_refs = 0
            if fresh_partial:
                # P1-28: When the 180-node / 150ms scan truncates on medium/large windows, NEVER drop
                # unvisited prior refs from the new view; merge live prior nodes & saved_nodes so next-turn
                # ref lookups continue to resolve instead of failing with "控件 ref 不属于本次观察".
                for pref, pnode in prior_view.nodes.items():
                    if pref not in remapped_nodes:
                        remapped_nodes[pref] = pnode
                        preserved_prior_refs += 1
                if isinstance(getattr(prior_view, "saved_nodes", None), dict):
                    for rk, stored in prior_view.saved_nodes.items():
                        if str(rk).isdigit() and int(rk) not in remapped_nodes and isinstance(stored, dict) and isinstance(stored.get("row"), dict):
                            preserved_saved_nodes[str(rk)] = {
                                "id": list(stored.get("id") or ()),
                                "row": dict(stored["row"]),
                                "value_digest": stored.get("value_digest") or "",
                            }
                            preserved_prior_refs += 1
            else:
                for pref in sorted(prior_entries):
                    if pref not in claimed_prior and len(removed_refs) < 80:
                        removed_refs.append(pref)

            new_nodes = remapped_nodes
        else:
            new_nodes = fresh_nodes
            preserved_saved_nodes = {}
            preserved_prior_refs = 0
        known_refs = set(new_nodes.keys()) | {int(k) for k in preserved_saved_nodes}
        new_marks = {}
        if same_window and getattr(prior_view, "marks", None):
            dirty_px = None
            if pixel_changed is True and dirty_roi_1000:
                try:
                    dirty_px = pixel_region(dirty_roi_1000, size)
                except ValueError:
                    dirty_px = None
            for k, v in prior_view.marks.items():
                if not isinstance(v, dict):
                    continue
                if v.get("source") == "UIA":
                    mref = v.get("ref")
                    if mref not in known_refs:
                        continue
                    updated_m = dict(v)
                    if mref in new_nodes and new_nodes[mref].row.get("rect"):
                        updated_m["rect"] = list(new_nodes[mref].row["rect"])
                        updated_m["point_1000"] = new_nodes[mref].row.get("point_1000") or normalized(
                            center(updated_m["rect"]), size,
                        )
                    new_marks[k] = updated_m
                else:
                    if pixel_changed is False:
                        new_marks[k] = dict(v)
                    elif pixel_changed is True and dirty_px is not None and v.get("rect"):
                        if overlap(v["rect"], dirty_px) <= 0.0:
                            new_marks[k] = dict(v)
    else:
        new_nodes = dict(prior_view.nodes) if same_window else {}
        preserved_saved_nodes = (
            dict(prior_view.saved_nodes)
            if (same_window and isinstance(getattr(prior_view, "saved_nodes", None), dict))
            else {}
        )
        preserved_prior_refs = 0
        new_marks = dict(prior_view.marks) if same_window else {}
    sess_key = chat_session_id.strip() if isinstance(chat_session_id, str) and chat_session_id.strip() else "default"
    unchanged_frame = (capture_error is None and pixel_changed is False)
    prior_had_anchor = bool(
        same_window
        and (
            getattr(prior_view, "image_uploaded", False)
            or _get_uploaded_frame(target_hwnd, chat_session_id) is not None
        )
    )
    keep_uploaded_anchor = unchanged_frame and prior_had_anchor
    new_view = View(
        time.monotonic(), target_hwnd, instance, bounds, root, new_nodes, new_marks, new_sig,
        fg_sample if record_fg_sample else (), tuple(masked), cur_title, cur_popup,
        saved_nodes=preserved_saved_nodes or None,
        session=sess_key,
        image_uploaded=bool(keep_uploaded_anchor or roi_image_obj is not None),
        is_diff_only=True,
        image_key=(getattr(prior_view, "image_key", None) if keep_uploaded_anchor else None),
    )
    diff_rows = [n.row for n in new_nodes.values()]
    if preserved_saved_nodes:
        diff_rows.extend(stored["row"] for stored in preserved_saved_nodes.values() if isinstance(stored.get("row"), dict))
    if fresh_nodes is not None:
        new_view.saved_rows = list(diff_rows)
    elif prior_view is not None and getattr(prior_view, "saved_rows", None):
        new_view.saved_rows = list(prior_view.saved_rows)
        diff_rows = list(prior_view.saved_rows)
    # P1-28: Run detect_login on diff_only snapshots so newly opened login/MFA dialogs surface advisory_login.
    advisory_login = False
    try:
        from window_review import detect_login
        advisory_login = bool(detect_login(target_hwnd, root, bounds, diff_rows, masked))
    except Exception:
        advisory_login = False
    token = uuid.uuid4().hex
    store_view(token, new_view)
    # Wave 1 state-chain fix: preserve _LAST_UPLOADED_FRAMES when frame is visually unchanged
    # (so next-turn unchanged probe stays live!) or refresh its baseline sig when a dirty-ROI image is sent.
    # Still invalidate whenever capture failed or a real visual change had no image attached (P1-29).
    if keep_uploaded_anchor:
        pass
    elif capture_error is None and roi_image_obj is not None and frame_sha is not None:
        _record_uploaded_frame(target_hwnd, frame_sha, diff_rows, cur_title, session=chat_session_id, sig=new_sig)
    else:
        _invalidate_uploaded_frame(target_hwnd, chat_session_id)
    save_cached_view(token, chat_session_id)
    diff = {
        "ok": True,
        "mode": "diff_only",
        "no_image": roi_image_obj is None,
        **({"image_unchanged": True} if unchanged_frame else {}),
        "hwnd": target_hwnd,
        "view": token,
        "title": cur_title,
        "title_changed": bool(prior_view is not None and cur_title != (getattr(prior_view, "title", "") or "")),
        "popup_hwnd": cur_popup,
        "size": list(new_view.size),
        **({"capture_backend": backend} if backend is not None else {}),
        **({"capture_error": capture_error} if capture_error is not None else {}),
        **({"frame_sha256": frame_sha} if frame_sha is not None else {}),
        **({"advisory_login": True} if advisory_login else {}),
        **({"pixel_diff_ratio": pixel_diff, "pixel_changed": pixel_changed} if pixel_diff is not None else {}),
        **({"dirty_roi_1000": dirty_roi_1000} if dirty_roi_1000 is not None else {}),
        **({"_image": roi_image_obj, "image_scope": "dirty_roi"} if roi_image_obj is not None else {}),
        **({"dirty_roi_image": roi_image_meta} if roi_image_meta is not None else {}),
        **({"focused": focused_info} if focused_info else {}),
        **({"owner_hwnd": owner_hwnd} if owner_hwnd is not None else {}),
        **({"control_count": len(new_nodes) + len(preserved_saved_nodes), "added_controls": added_controls,
            **({"changed_controls": changed_controls} if changed_controls else {}),
            "removed_refs": removed_refs,
            **({"uia_partial": True} if fresh_partial else {}),
            **({"preserved_prior_refs": preserved_prior_refs} if preserved_prior_refs else {})} if fresh_nodes is not None else {}),
    }
    return diff


def finish_record(file,result):
    persist(file,result)
    if not result.get("resume_ticket"): file.with_suffix(".resume").unlink(missing_ok=True)
    return result


def open_desktop_entry(file, result, args, entry, check, *, reconcile):
    from office.app_entries import resolve_entry, version
    from office.app_launch import open_entry
    path=Path(entry["path"])
    exe,_,_=resolve_entry(path)
    require(version(path)==entry["version"] and str(exe)==entry["executable"] and version(exe)==entry["exe_version"],
            "shortcut_changed：应用快捷方式已改变，请重新观察")
    check()
    result.update(phase="running",pending_step={"index":0,"action":"click","via":"App.open"},application_entry=entry)
    persist(file,result)
    app=open_entry({"target":str(path),"operation":"reconcile" if reconcile else "open","window_request":True},check)
    check()
    result["application"]=app
    window=app.get("window") or {}
    reason=app.get("wake",{}).get("reason")
    if not app["verified"]:
        if reason=="tray_input_busy" and is_foreground_mode(control_root()):
            result.update(phase="waiting_for_foreground",reason=reason,idle_retry=True,resumable=True,
                          next="托盘唤起需要短暂使用键鼠，空闲后会自动继续。")
        else:
            observation_needed(result,reason or window.get("reason") or "no_matching_window",app.get("next"))
        return finish_record(file,result)
    target=window["hwnd"]
    result["target_window"]=window
    result["target_instance"]=list(identity(target))
    result["completed"]=[{"action":"click","status":"verified","via":"App.open","evidence":{"hwnd":target}}]
    for step in args["steps"][1:]:
        until=time.monotonic()+step["duration_ms"]/1000
        while time.monotonic()<until:
            check()
            time.sleep(min(.04,max(0,until-time.monotonic())))
        result["completed"].append({**step,"status":"waited"})
    require(list(identity(target))==result["target_instance"],"window_changed：已唤起的窗口已变化")
    result.pop("pending_step",None)
    result.pop("resume_ticket",None)
    result.pop("error",None)
    result.update(ok=True,phase="completed",next=f"目标窗口已核实。用 target_window.hwnd（{target}）继续原任务。")
    finish_record(file,result)
    if args.get("include_snapshot",True):
        try:
            snap_opts = {k:args[k] for k in ("use_vision","use_ocr","use_icons","resolution","_prefer_wgc") if k in args}
            snap, delegate_post = _snapshot_or_delegate(target, snap_opts, chat_session_id=args.get("_chat_session_id"))
            if delegate_post is not None:
                return {**result, "_delegate_post_snapshot": delegate_post}
            return {**result,"snapshot":snap}
        except Exception as exc:
            return {**result,"snapshot_error":str(exc)[:240]}
    return result


class _NeedLeaseUpgrade(Exception):
    """Raised before side effects when a Node-leased per_hwnd action unexpectedly needs foreground/clipboard."""
    def __init__(self, buckets):
        self.buckets = sorted(set(b for b in (buckets or ()) if isinstance(b, str) and b))
        super().__init__("lease_upgrade_required：" + ",".join(self.buckets))


def _step_may_paste(hwnd, text):
    if not isinstance(text, str) or not text:
        return False
    if "\r" in text or "\n" in text or _needs_paste_for_unicode(text):
        return True
    try:
        return bool(hwnd and ime_open_status(hwnd))
    except Exception:
        return False


def _require_node_leases(lease, needed_buckets):
    """If running under Node's unified FIFO scheduler, request two-phase upgrade for any missing lease bucket."""
    if getattr(lease, "node_leased", False) is not True:
        return
    held = set(getattr(lease, "held_leases", ()) or ())
    missing = [b for b in needed_buckets if b not in held]
    if missing:
        raise _NeedLeaseUpgrade(missing)


def _normalize_owner_hwnd(hwnd, owner_hwnd=None):
    """Conflict #12: Normalize per_hwnd lock bucket by visible owner_hwnd without collapsing
    independent top-level windows of the same process onto a shared hidden 0x0 app owner."""
    if isinstance(owner_hwnd, int) and not isinstance(owner_hwnd, bool) and owner_hwnd > 0:
        if not hwnd or not gui.IsWindow(hwnd) or gui.IsWindow(owner_hwnd):
            return owner_hwnd
    if not hwnd:
        return hwnd
    try:
        if not gui.IsWindow(hwnd):
            return hwnd
        top = gui.GetAncestor(hwnd, 2) or hwnd  # GA_ROOT
        cur = top
        seen = {cur}
        for _ in range(8):
            parent_owner = gui.GetWindow(cur, 4)  # GW_OWNER
            if not parent_owner or parent_owner in seen or not gui.IsWindow(parent_owner):
                break
            seen.add(parent_owner)
            if not gui.IsWindowVisible(parent_owner):
                break
            try:
                l, t, r, b = gui.GetWindowRect(parent_owner)
                if (r - l) <= 0 or (b - t) <= 0:
                    break
            except Exception:
                break
            cur = gui.GetAncestor(parent_owner, 2) or parent_owner
        return cur or top or hwnd
    except Exception:
        return hwnd


@contextmanager
def window_writer(hwnd, *, background=False, timeout=1500, node_leased=False, owner_hwnd=None):
    # Owners and their visible popups/menus share one normalized owner_hwnd bucket, while
    # independent top-level windows sharing a hidden 0x0 process owner never collide.
    # When dispatched under Node's unified FIFO lease scheduler (node_leased=True), Node already
    # coordinates per_hwnd / foreground_input / clipboard_write across windows, so we skip the
    # global CuaWindowWriter 1.5s fail-fast mutex and retain only per-owner safety with generous wait.
    # Standalone Python invocations (node_leased=False) preserve the full legacy fallback.
    owner = _normalize_owner_hwnd(hwnd, owner_hwnd=owner_hwnd)
    names = [rf"Local\GeminiOffice.CuaWindowWriter.{owner or hwnd}"]
    if not background and not node_leased:
        names.append(r"Local\GeminiOffice.CuaWindowWriter")
    wait_ms = max(timeout, 15000) if (node_leased and timeout > 0) else timeout
    with ExitStack() as held:
        for name in names:
            gate = win32event.CreateMutex(None, False, name)
            held.callback(gate.Close)
            if win32event.WaitForSingleObject(gate, wait_ms) not in (0, 128):
                yield False
                return
            held.callback(win32event.ReleaseMutex, gate)
        yield True


def query_wait(file):
    record = read_receipt(file)
    if not record.get("resume_ticket"):
        return record
    root = control_root()
    if file.with_suffix(".cancel").exists() or is_stop_requested(root):
        return {**record,"ok":False,"phase":"stopped","next":"原请求已停止。"}
    try:
        saved=json.loads(file.with_suffix(".resume").read_text("utf8"))
    except (FileNotFoundError,ValueError):
        return observation_needed(record,"checkpoint_unavailable","原步骤的续作记录已不可用。请只读核对目标后继续。")
    if list(revision(root))!=saved["revision"]:
        return {**record,"ok":False,"phase":"stopped","next":"原请求的桌面授权已改变。"}
    interrupted = record.get("phase")=="running"
    if interrupted:
        with window_writer(record["hwnd"], background=True, timeout=0) as available:
            if not available:
                return record
        record={**record,"phase":"needs_review","next":"执行器已退出，先核对原操作的目标结果。"}
    steps=saved["args"]["steps"][len(record["completed"]):]
    first=steps[0] if steps else {}
    if record.get("phase")=="needs_review":
        if record.get("reason") == "elevated_target_requires_admin":
            return {**record, "resumable": True, "requires_manual_click": True, "uac_elevation": True}
        pending=record.get("pending_step")
        if interrupted and not pending and first.get("_flow_stage")=="submit" and len(record["completed"])==1 and record["completed"][0].get("status")=="verified":
            record.update(phase="waiting_for_foreground", idle_retry=True)
        else:
            desktop_open=bool(pending and first and opening_steps(saved["args"]["steps"]) and gui.IsWindow(record["hwnd"])
                              and gui.GetClassName(record["hwnd"]) in ("Progman","WorkerW"))
            if not pending or not first or not (condition_for(first,pending) or desktop_open):
                return observation_needed(record,"effect_unconfirmed")
            record.update(resumable=True,background_possible=True,verification_only=not desktop_open,
                          next="正在核对已派发操作的结果。")
            return record
    current=gui.GetForegroundWindow()
    threshold=idle_threshold(current,saved["view"].get("foreground_sample"),record["hwnd"],root=root)
    if record.get("idle_retry") and is_foreground_mode(root) and threshold is not None:
        record["retry_after_ms"]=0 if threshold == 0 else max(0,threshold-idle_ms(input_tick()))
    record["idle_ready"]=record.get("retry_after_ms")==0
    if record.get("application_entry") and record.get("phase")=="waiting_for_foreground":
        record["background_possible"]=record["idle_ready"]
        return record
    mark=saved["view"].get("marks",{}).get(str(first.get("mark")), {})
    action=first.get("action")
    nonphysical=action in ("type","scroll") or action=="click" and first.get("button","left")=="left" and not first.get("modifiers")
    background=nonphysical and first.get("route")!="foreground" and ("selector" in first or "ref" in first or mark.get("source")=="UIA")
    record["background_possible"]=bool(record["idle_ready"] or record.get("pending_step") or record.get("handed_until") or
                                       not steps or first.get("action")=="wait" or background)
    return record


def bind_request(file, hwnd, request, owner=None):
    # Bind an ID to one window in its originating chat, including after archive.
    folder = file.parent/"ids"
    scoped = owner and window_history.ticket_for(hwnd, request, owner) == file.stem
    key = window_history.request_key(request, owner if scoped else None)
    if scoped:
        legacy_id = folder/(hashlib.sha256(request.encode()).hexdigest()+".json")
        target = read_receipt(legacy_id).get("hwnd") if legacy_id.exists() else window_history.archived(file.parent,request=request)
        if target and target != hwnd:
            ticket = window_history.ticket_for(target, request)
            path = file.parent/(ticket+".json")
            old = read_receipt(path) if path.exists() else window_history.archived(file.parent,ticket=ticket) or {}
            previous_owner = old.get("writer_session") or old.get("field_session")
            require(previous_owner and previous_owner != owner,"request_target_changed：旧版原请求已绑定另一窗口")
    old=window_history.archived(file.parent,request=key)
    require(old is None or old==hwnd,"request_target_changed：原请求已绑定另一窗口")
    folder.mkdir(exist_ok=True)
    record = folder/(hashlib.sha256(key.encode()).hexdigest()+".json")
    try:
        persist(record, {"hwnd":hwnd}, first=True)
    except FileExistsError:
        require(read_receipt(record).get("hwnd") == hwnd, "request_target_changed：原请求已绑定另一窗口")


_CJK_PUNCT_MAP = str.maketrans({
    "。": ".", "、": ",", "，": ",", "；": ";", "：": ":", "！": "!", "？": "?",
    "“": '"', "”": '"', "「": '"', "」": '"', "『": '"', "』": '"',
    "‘": "'", "’": "'", "（": "(", "）": ")", "【": "[", "】": "]",
    "—": "-", "–": "-", "－": "-", "…": "...", "·": ".", "￥": "¥",
})
_TIER_S_CURRENCY_RE = re.compile(
    r"(?:[¥￥$€£]\s*\d[\d,]*(?:\.\d+)?)"
    r"|(?:\d[\d,]*(?:\.\d+)?\s*(?:元|万元|美元|欧元|港币|英镑|日元|RMB|CNY|USD|EUR|GBP)\b)"
    r"|(?:(?:金额|实付|应付|收款|付款|转账|汇款|合计|总价|单价|余额)\s*[:：]?\s*[¥￥$€£]?\s*\d[\d,]*(?:\.\d+)?)",
    re.I,
)
_TIER_S_ACCOUNT_RE = re.compile(
    r"(?<!\d)\d{12,24}(?!\d)"
    r"|(?<!\d)\d{4}(?:[\s\-]\d{4}){2,4}(?!\d)"
    r"|(?:(?:账号|卡号|账户|银行卡|收款账号|户号|iban|account(?:\s*no\.?|\s*number)?)\s*[:：#]?\s*[A-Za-z0-9\-]{6,})",
    re.I,
)
_TIER_S_OTP_RE = re.compile(
    r"(?:(?:验证码|动态码|动态口令|安全码|校验码|口令|otp|passcode|verification\s*code|auth\s*code)\s*[:：]?\s*[A-Za-z0-9]{4,8})"
    r"|(?:\A\s*\d{4,8}\s*\Z)",
    re.I,
)


def normalize_ocr_text(text):
    """Tier-A OCR canonicalization: NFKC + CJK/ASCII punctuation mapping + whitespace collapse + casefold."""
    s = unicodedata.normalize("NFKC", str(text or "")).translate(_CJK_PUNCT_MAP)
    return re.sub(r"\s+", "", s).casefold()


def requires_strict_match(text, *, exact=False):
    """Return True for Tier-S strict exact verification (explicit exact=True or financial amounts/accounts/OTPs)."""
    if exact is True:
        return True
    s = unicodedata.normalize("NFKC", str(text or "")).strip()
    if not s:
        return False
    return bool(
        _TIER_S_CURRENCY_RE.search(s)
        or _TIER_S_ACCOUNT_RE.search(s)
        or _TIER_S_OTP_RE.search(s)
    )


def _tier_s_canonical(text):
    """Canonicalize Tier-S text without EVER allowing digit/symbol edits or merging adjacent numbers."""
    s = unicodedata.normalize("NFKC", str(text or "")).strip()
    # Collapse spaces around CJK/currency boundaries (e.g. "差额 42 元" -> "差额42元")
    # while STRICTLY preserving spaces between two digits so "1 23元" NEVER matches "12 3元"!
    return re.sub(r"(?<!\d)\s+|\s+(?!\d)", "", s)


def ocr_match_detail(actual, expected, *, exact=False, min_similarity=0.92, allow_substring=False):
    """Dual-Track Tier-A / Tier-S text verification returning (matched, similarity, tier)."""
    if exact is True:
        norm_a = str(actual or "").replace("\r\n", "\n").replace("\r", "\n").strip()
        norm_b = str(expected or "").replace("\r\n", "\n").replace("\r", "\n").strip()
        if allow_substring:
            ok = bool(norm_b) and (norm_b in norm_a)
            return ok, (1.0 if ok else 0.0), "tier_s"
        ok = flow_lines(norm_a) == flow_lines(norm_b)
        return ok, (1.0 if ok else 0.0), "tier_s"
    if requires_strict_match(expected, exact=False):
        # Auto Tier-S (financial amounts / accounts / OTPs): ZERO fuzzy edit tolerance!
        # Every digit, decimal, punctuation and character must match 100% verbatim.
        ca = _tier_s_canonical(actual)
        cb = _tier_s_canonical(expected)
        if allow_substring:
            ok = bool(cb) and (cb in ca)
        else:
            ok = (ca == cb)
        return ok, (1.0 if ok else 0.0), "tier_s"
    a = normalize_ocr_text(actual)
    b = normalize_ocr_text(expected)
    if not b:
        ok = (a == "")
        return ok, (1.0 if ok else 0.0), "tier_a"
    if not a:
        return False, 0.0, "tier_a"
    if a == b:
        return True, 1.0, "tier_a"
    if allow_substring and b in a:
        return True, 1.0, "tier_a"
    best = difflib.SequenceMatcher(None, a, b).ratio()
    if allow_substring and len(a) > len(b) and best < min_similarity:
        # Slide window over normalized haystack to tolerate surrounding chrome/timestamps/badges.
        win = len(b)
        step = max(1, win // 8)
        for pos in range(0, len(a) - win + 1, step):
            cand = a[pos:pos + win]
            ratio = difflib.SequenceMatcher(None, cand, b).ratio()
            if ratio > best:
                best = ratio
                if best >= min_similarity:
                    break
        # Refine around ends and individual lines.
        if best < min_similarity:
            for line in flow_lines(actual):
                ln = normalize_ocr_text(line)
                if not ln:
                    continue
                ratio = difflib.SequenceMatcher(None, ln, b).ratio()
                if ratio > best:
                    best = ratio
    return best >= float(min_similarity), round(best, 4), "tier_a"


def match_ocr_text(actual, expected, *, exact=False, min_similarity=0.92, allow_substring=False):
    ok, _, _ = ocr_match_detail(actual, expected, exact=exact, min_similarity=min_similarity, allow_substring=allow_substring)
    return ok


def count_ocr_matches(haystack, needle, *, exact=False, min_similarity=0.92):
    """Count occurrences of needle inside haystack using Tier-S exact lines or Tier-A normalized matching."""
    wanted_lines = flow_lines(needle)
    hay_lines = flow_lines(haystack)
    if not wanted_lines:
        return 0
    if exact is True:
        return sum(hay_lines[i:i + len(wanted_lines)] == wanted_lines for i in range(len(hay_lines)))
    if requires_strict_match(needle, exact=False):
        cb = _tier_s_canonical(needle)
        return _tier_s_canonical(haystack).count(cb) if cb else 0
    norm_needle = normalize_ocr_text(needle)
    if not norm_needle:
        return 0
    # First count non-overlapping exact normalized occurrences inside the joined normalized text
    # (naturally tolerates OCR bubble line-wrapping AND space-drop like "Record 42" -> "Record42").
    norm_hay = normalize_ocr_text(haystack)
    exact_norm_count = norm_hay.count(norm_needle)
    if exact_norm_count > 0:
        return exact_norm_count
    # Fuzzy window count over line chunks when OCR introduced a minor 1-char glitch (sim >= 0.92).
    k = len(wanted_lines)
    count = 0
    i = 0
    while i <= len(hay_lines) - k:
        chunk = "\n".join(hay_lines[i:i + k])
        if match_ocr_text(chunk, needle, exact=False, min_similarity=min_similarity, allow_substring=False):
            count += 1
            i += k
        else:
            i += 1
    return count


def input_flow_steps(flow):
    from win_observe import validate_selector
    require(isinstance(flow, dict) and {"context","field","value"} <= flow.keys() <=
            {"context","field","value","read_region_1000","replace","route","submit","result","timeout_ms","exact"},
            "input_flow 需要 context、field 和 value")
    value = flow["value"]
    require(isinstance(value, str) and len(value) <= 8000 and type(flow.get("replace", False)) is bool,
            "input_flow 输入值或 replace 无效")
    if "exact" in flow:
        require(type(flow["exact"]) is bool, "input_flow.exact 需为布尔值")
    route = flow.get("route", "auto")
    timeout = flow.get("timeout_ms", 3000)
    require(route in ("auto","background","foreground") and type(timeout) is int and 100 <= timeout <= 6000,
            "input_flow 的 route 或 timeout_ms 无效")
    def check_region(rect):
        require(isinstance(rect, list) and len(rect)==4 and all(type(v) is int and 0<=v<=1000 for v in rect)
                and rect[0]<rect[2] and rect[1]<rect[3], "input_flow 需要有效的窗口局部区域")
    def check_target(target):
        require(isinstance(target, dict) and len(target)==1 and next(iter(target)) in ("ref","selector","point_1000"),
                "input_flow 需要唯一的字段或提交目标")
        if "selector" in target: validate_selector(target["selector"])
        if "ref" in target: require(type(target["ref"]) is int and target["ref"]>0, "input_flow.ref 无效")
        if "point_1000" in target: client_point(target["point_1000"], (1001,1001))
    for name in ("context","result"):
        if name not in flow: continue
        spec = flow[name]
        spec_keys = set(spec) - {"exact"}
        require(isinstance(spec, dict) and spec_keys in ({"selector","text"},{"region_1000","text"}) and
                isinstance(spec["text"], str) and 0<len(spec["text"].strip())<=8000, "上下文及结果需指定局部范围和精确文字")
        if "exact" in spec:
            require(type(spec["exact"]) is bool, "exact 需为布尔值")
        if "selector" in spec: validate_selector(spec["selector"])
        else: check_region(spec["region_1000"])
    field = flow["field"]
    check_target(field)
    if "read_region_1000" in flow: check_region(flow["read_region_1000"])
    if "read_region_1000" in flow:
        require(value != "", "readback_unavailable：清空输入区需要可读的控件值")
    if "point_1000" in field:
        require("read_region_1000" in flow and contains(flow["read_region_1000"],field["point_1000"]),
                "坐标字段需在指定的 read_region_1000 内读回")
    require(("submit" in flow)==("result" in flow), "提交动作及结果区需要成对提供")
    steps = [{"action":"type", **field, "text":value, "replace":flow.get("replace", False),
              "route":route, "_flow_stage":"draft", "_flow_spec":flow}]
    if "submit" in flow:
        submit = flow["submit"]
        require(isinstance(submit, dict) and value.strip(), "提交需要非空输入及明确动作")
        if set(submit)=={"key"}:
            require(isinstance(submit["key"], str) and 0<len(submit["key"])<=48, "提交需要有效的按键")
            if "point_1000" in field:
                require(submit["key"].casefold()=="enter","坐标输入区只支持已绑定的回车提交，也可指定提交按钮")
            step = {"action":"key", **field, **submit}
            if "point_1000" in field: step["_typed_enter"]=True
        else:
            check_target(submit)
            step = {"action":"click", **submit}
        steps.append({**step,"route":route,"_flow_stage":"submit"})
    return steps


def flow_control(view, spec):
    key=json.dumps(spec.get("selector",spec.get("ref")),sort_keys=True)
    cache=view.__dict__.setdefault("_flow_controls",{})
    node=cache.get(key)
    if node is None:
        node=select(view,spec["selector"]) if "selector" in spec else ensure_view_node(view,spec["ref"])
    require(node is not None, "target_changed：所绑定的文字控件不可用")
    control = validate_node(view,node,after_input=True)
    require(within_root(control,view.root), "target_changed：文字控件已离开原窗口")
    cache[key]=node
    return control


def flow_text_read(view, spec, *, editor=False, results=False, target_text=None, exact=False):
    """Read a scoped text source without collecting other parts of the application."""
    if "region_1000" in spec:
        require(ocr_allowed(), "ocr_disallowed：需要视觉工作进程读取指定区域")
        from document_ocr import ocr_lines, reading_order
        import numpy as np
        box = pixel_region(spec["region_1000"], view.size)
        frame, _, masks = checked_frame(view.hwnd, view.bounds, view.root, instance=view.instance)
        with frame:
            require(not any(box[0]<r and l<box[2] and box[1]<b and t<box[3] for l,t,r,b in masks),
                    "protected_field：指定的核对区域含受保护字段")
            with frame.crop(box) as crop:
                with crop.convert("RGB") as rgb:
                    digest = hashlib.sha256(rgb.tobytes()).digest()
                    cache = view.__dict__.setdefault("_flow_ocr", {})
                    if box not in cache or cache[box][0]!=digest:
                        if len(cache)>=8: cache.clear()
                        arr = np.asarray(rgb)
                        text = reading_order(ocr_lines(np.ascontiguousarray(arr[:,:,::-1])))
                        is_all_black = bool(arr.size == 0 or int(arr.max()) == 0)
                        std_val = float(arr.std()) if arr.size else 999.0
                        mean_val = float(arr.mean()) if arr.size else 0.0
                        blank_surface = bool((not text.strip()) and (not is_all_black) and std_val <= 18.0 and mean_val >= 10.0)
                        cache[box] = (digest, text, blank_surface, is_all_black, round(std_val, 2), round(mean_val, 2))
                    _, text, blank_surface, is_all_black, std_val, mean_val = cache[box]
                    view.__dict__["_last_flow_ocr_meta"] = {
                        "region_1000": spec["region_1000"],
                        "ocr_ok": True,
                        "blank_surface": blank_surface,
                        "is_all_black": is_all_black,
                        "std": std_val,
                        "mean": mean_val,
                    }
        return text, {"region_1000":spec["region_1000"]}
    control = flow_control(view,spec)
    data = value_of(control)
    if editor:
        require(data is not None, "readback_unavailable：原输入控件没有可读值，可指定输入区域")
    if results and data is None and control.ControlTypeName in {"GroupControl","PaneControl","ListControl","TableControl","DataGridControl"}:
        nodes, partial = collect(control,view.bounds,limit=256,budget_s=.6)
        parents = {n.row.get("parent_ref") for n in nodes.values()}
        data = "\n".join(str(value_of(n.control) or n.control.Name or "") for ref,n in nodes.items()
                         if ref not in parents and ref!=1)
        # Lift rigid 192-node readback_partial abort when target text is already matched in the region!
        if partial and not (target_text and count_ocr_matches(data, target_text, exact=exact) > 0):
            require(False, "readback_partial：结果区过大，请缩小核验范围")
    if data is None or not data and not editor and control.ControlTypeName=="TextControl":
        data = control.Name or ""
    if len(data) >= 8193 and not (results and target_text and count_ocr_matches(data, target_text, exact=exact) > 0):
        require(False, "readback_partial：指定的文字区过大，请缩小核验范围")
    control_id=list(control.GetRuntimeId() or ())
    require(control_id, "target_changed：控件没有稳定身份")
    return data, {"control_id":control_id}


def flow_lines(text):
    return [line.strip() for line in text.replace("\r\n","\n").splitlines() if line.strip()]


def check_flow_context(view, flow, record):
    view.check()
    ctx = flow["context"]
    text, locator = flow_text_read(view, ctx)
    exact_flag = bool(ctx.get("exact") or flow.get("exact"))
    is_ocr = "region_1000" in ctx
    require(
        match_ocr_text(text, ctx["text"], exact=exact_flag, allow_substring=is_ocr),
        "target_changed：当前业务对象与绑定的名称不符",
    )
    prior = record.get("flow_context")
    require(not prior or prior==locator, "target_changed：业务对象控件已更换")
    record["flow_context"] = locator
    record.setdefault("flow_timing",{}).setdefault("context_bound_at",int(time.time()*1000))


def flow_field_control(view, field):
    if "point_1000" not in field:
        return flow_control(view,field)
    point = client_point(field["point_1000"],view.size)
    child, _, _ = resolve_child_target(view.hwnd,point)
    native = ui.ControlFromHandle(child)
    if native is not None and native.ControlTypeName in EDITABLE and within_root(native,view.root):
        return native
    # A single HWND can expose virtual edit controls in its accessibility tree.
    matches = [node for node in view.nodes.values() if node.row.get("role") in EDITABLE
               and node.row.get("rect") and contains(node.row["rect"],point)]
    require(len(matches)<2,"target_changed：该点对应多个输入控件")
    if matches:
        control = validate_node(view,matches[0],after_input=True)
        require(within_root(control,view.root),"target_changed：输入控件已离开原窗口")
        return control
    return None


def flow_draft(view, flow, record):
    normalize = lambda txt: txt.replace("\r\n","\n").replace("\r","\n")
    exact_flag = bool(flow.get("exact"))
    is_ocr = "read_region_1000" in flow
    if is_ocr:
        src = {"region_1000":flow["read_region_1000"]}
    else:
        src = flow["field"]
    text, locator = flow_text_read(view,src,editor=True)
    if is_ocr:
        field = flow_field_control(view,flow["field"])
        full_value = None
        if field is not None:
            rect = local_rect(field,view.bounds)
            box = pixel_region(flow["read_region_1000"],view.size)
            require(rect and all(contains(rect,p) for p in ((box[0],box[1]),(box[2]-1,box[3]-1))),
                    "target_changed：读回区域已离开原输入控件")
            control_id = list(field.GetRuntimeId() or ())
            require(control_id,"target_changed：输入控件没有稳定身份")
            locator = {**locator,"control_id":control_id}
            full_value = value_of(field)
            if full_value is not None:
                require(len(full_value)<8193 and match_ocr_text(full_value, text, exact=exact_flag),
                        "readback_conflict：局部图像与完整控件值不符，已保留原草稿")
                record["flow_field_digest"]=hashlib.sha256(full_value.encode()).hexdigest()
        ocr_meta = (view.__dict__.get("_last_flow_ocr_meta") or {})
        confirmed_empty_crop = bool(
            not text
            and ocr_meta.get("ocr_ok") is True
            and ocr_meta.get("blank_surface") is True
            and ocr_meta.get("region_1000") == flow["read_region_1000"]
        )
        # A blank OCR result can mean a cropped or unreadable existing draft, unless OCR ran cleanly
        # on a non-black, low-variance uniform input surface confirming the box is genuinely empty.
        require(full_value is not None or text or flow.get("replace") is True or confirmed_empty_crop,
                "readback_unavailable：局部图像未读到文字，无法确认原输入区为空")
    prior = record.get("flow_field")
    require(not prior or prior==locator, "target_changed：原输入区已更换")
    record["flow_field"] = locator
    if not is_ocr:
        record["flow_field_digest"]=hashlib.sha256(text.encode()).hexdigest()
    actual, wanted = normalize(text), normalize(flow["value"])
    matched = match_ocr_text(actual, wanted, exact=exact_flag) if is_ocr else (actual == wanted or match_ocr_text(actual, wanted, exact=exact_flag))
    return actual, matched


def flow_result_count(view, flow, record):
    spec = flow["result"]
    exact_flag = bool(spec.get("exact") or flow.get("exact"))
    field_box = pixel_region(flow["read_region_1000"],view.size) if "read_region_1000" in flow else None
    field_control = flow_field_control(view,flow["field"])
    if field_control is not None:
        field_box = local_rect(field_control,view.bounds)
    if "region_1000" in spec:
        result_box = pixel_region(spec["region_1000"],view.size)
    else:
        target = flow_control(view,spec)
        result_box = local_rect(target,view.bounds)
        if field_control is not None:
            require(not within_root(field_control,target) and not within_root(target,field_control),
                    "ambiguous_result：结果区包含原草稿")
    require(field_box and result_box and
            (field_box[2]<=result_box[0] or result_box[2]<=field_box[0] or
             field_box[3]<=result_box[1] or result_box[3]<=field_box[1]),
            "ambiguous_result：结果区须与原草稿输入区分开")
    value, locator = flow_text_read(view, spec, results=True, target_text=spec["text"], exact=exact_flag)
    prior = record.get("flow_result_target")
    require(not prior or prior==locator, "target_changed：原结果区已更换")
    record["flow_result_target"] = locator
    return count_ocr_matches(value, spec["text"], exact=exact_flag)


def verify_flow(view, flow, stage, record, guard):
    until = time.monotonic()+flow.get("timeout_ms",3000)/1000
    while True:
        guard()
        check_flow_context(view,flow,record)
        if stage=="draft":
            if flow_draft(view,flow,record)[1]:
                check_flow_context(view,flow,record)
                record["flow_timing"].setdefault("draft_verified_at",int(time.time()*1000))
                return {"kind":"field_value","target":record["flow_field"],"characters":len(flow["value"]),
                        "sha256":hashlib.sha256(flow["value"].encode()).hexdigest()}
        else:
            baseline = record.get("flow_result_before")
            require(type(baseline) is int, "effect_unconfirmed：缺少本次提交前的结果基线")
            current = flow_result_count(view,flow,record)
            if current==baseline+1:
                check_flow_context(view,flow,record)
                record["flow_timing"].setdefault("result_verified_at",int(time.time()*1000))
                return {"kind":"new_scoped_result","target":record["flow_result_target"],"before":baseline,"after":current}
        require(time.monotonic()<until, "expectation_timeout：绑定区域尚未读到本次预期变化")
        time.sleep(.08)


def act(hwnd, args, file, *, approved=None, view_override=None):
    if args.get("action") == "run_plan":
        return run_plan(hwnd, args, file, view_override=view_override, approved=approved)
    steps = args.get("steps")
    if "input_flow" in args:
        require(steps is None,"input_flow 与 steps 只能选择一个")
        steps = input_flow_steps(args["input_flow"])
    elif isinstance(steps,list):
        require(not any(isinstance(s,dict) and any(k in s for k in ("_flow_spec","_flow_stage","_typed_enter","_depends_prev"))
                        for s in steps or []),"无效的窗口步骤")
    require(isinstance(steps,list) and 1<=len(steps)<=32 and all(isinstance(s,dict) for s in steps),
            "每批需要 1 至 32 个窗口动作")
    if "input_flow" not in args and any(s.get("action") == "wait" or s.get("op") == "wait" for s in steps):
        steps = [_normalize_act_wait(s) for s in steps]
        args = {**args, "steps": steps}
    require(not any(s.get("action") in {"minimize","maximize","close"} for s in steps[:-1]),"窗口状态变化应当放在本批最后一步")
    for index, step in enumerate(steps):
        if "observed_field" in step:
            require(index == len(steps)-1 and index > 0 and step.get("action") == "wait"
                    and set(step) == {"action","observed_field"}, "只读字段核验需作为操作后的最后一个 wait")
    if any("press_enter" in step for step in steps):
        expanded=[]
        for step in steps:
            item=dict(step)
            submit=item.pop("press_enter",False)
            require(type(submit) is bool and (not submit or item.get("action")=="type"),"press_enter 仅用于输入文字")
            expanded.append(item)
            if submit:
                focus={k:item[k] for k in ("selector","ref","mark","point_1000","point") if k in item} or {"focused":True}
                key={"action":"key","key":"enter",**focus,"route":item.get("route","auto")}
                if any(k in focus for k in ("point","point_1000","mark")): key["_typed_enter"]=True
                if item.get("optional") is True or "if_exists" in item or "if_text" in item: key["_depends_prev"]=True
                if "expect" in item: key["expect"]=item.pop("expect")
                if "follow_popup" in item: key["follow_popup"]=item.pop("follow_popup")
                expanded.append(key)
        require(len(expanded)<=32,"计入回车后每批最多 32 步")
        steps=expanded
        args={**args,"steps":steps}
    signature = hashlib.sha256(json.dumps([args.get("view"), steps], ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    session = args.get("_chat_session_id")
    if file.exists():
        if any(s.get("_typed_enter") for s in steps) and read_receipt(file).get("signature")!=signature:
            # Releases before 1.28.6 addressed this generated Enter to the caret.
            # Recognize their recorded intent without executing the changed steps.
            legacy=[{**{k:v for k,v in s.items() if k not in ("_typed_enter","point","point_1000","mark")},"focused":True}
                    if s.get("_typed_enter") else s for s in steps]
            old=hashlib.sha256(json.dumps([args.get("view"),legacy],ensure_ascii=False,sort_keys=True).encode()).hexdigest()
            if read_receipt(file).get("signature")==old: return replay(file,old,session)
        return replay(file, signature,session)
    background = all(s.get("action") in ("wait", "read", "extract") or s.get("route") == "background" for s in steps)
    node_leased = bool(args.get("_node_leased"))
    try:
        with ExitStack() as lock_stack:
            acquired = lock_stack.enter_context(
                window_writer(hwnd, background=background, node_leased=node_leased, owner_hwnd=args.get("owner_hwnd"))
            )
            if not acquired and file.exists():
                return replay(file, signature,session)
            require(acquired, "desktop_busy：另一窗口写入正在进行，本请求尚未发出")
            archived=window_history.archived(file.parent,ticket=file.stem)
            if archived:
                check_receipt_session(archived,session)
                require(archived.get("signature")==signature,"原 request_id 的目标或步骤已改变")
                return {**archived,"replayed_receipt":True}
            if file.exists():
                return replay(file, signature,session)
            lock_released = [False]
            def _release_writer_lock():
                if not lock_released[0]:
                    lock_released[0] = True
                    lock_stack.close()
            return perform(hwnd,args,file,steps,signature,view=view_override,approved=approved,release_lock=_release_writer_lock)
    finally:
        # Run bounded history expiry OUTSIDE the hot CuaWindowWriter mutex so it never causes desktop_busy spikes.
        try:
            window_history.expire(file.parent, max_items=16)
        except Exception:
            pass


def _plan_spec_needs_ocr(spec):
    if not isinstance(spec, dict):
        return False
    if any(spec.get(k) is not None for k in ("region_1000", "chat_region_1000", "input_region_1000", "ocr_near")):
        return True
    if any(spec.get(k) for k in ("new_text_fuzzy", "new_text_exact", "new_text")) and not spec.get("selector") and "ref" not in spec:
        return True
    return False


def _plan_steps_need_ocr(step_list, depth=0):
    if depth > 3 or not isinstance(step_list, list):
        return False
    for step in step_list:
        if not isinstance(step, dict):
            continue
        op = str(step.get("op") or step.get("action") or "").strip().lower()
        if step.get("ocr_near") is not None:
            return True
        if op == "assert_context" and _plan_spec_needs_ocr(step):
            return True
        for k in ("assert_context", "pre_commit_assert", "expect_delta", "verify_draft"):
            if _plan_spec_needs_ocr(step.get(k)):
                return True
        for key in ("try_targets",):
            for t in step.get(key) or []:
                if isinstance(t, dict) and (t.get("ocr_near") is not None or t.get("region_1000") is not None):
                    return True
        sub = step.get("submit")
        if isinstance(sub, dict):
            if sub.get("ocr_near") is not None or sub.get("region_1000") is not None:
                return True
            for t in sub.get("try_targets") or []:
                if isinstance(t, dict) and (t.get("ocr_near") is not None or t.get("region_1000") is not None):
                    return True
        if _plan_steps_need_ocr(step.get("else_branch"), depth + 1):
            return True
    return False


def _collect_plan_raw_targets(step_list, out, depth=0):
    if depth > 3 or not isinstance(step_list, list):
        return
    for step in step_list:
        if not isinstance(step, dict):
            continue
        out.append(step)
        for t in step.get("try_targets") or []:
            if isinstance(t, dict):
                out.append(t)
        sub = step.get("submit")
        if isinstance(sub, dict):
            out.append(sub)
            for t in sub.get("try_targets") or []:
                if isinstance(t, dict):
                    out.append(t)
        for ctx_k in ("assert_context", "pre_commit_assert", "verify_draft"):
            if isinstance(step.get(ctx_k), dict):
                out.append(step[ctx_k])
        _collect_plan_raw_targets(step.get("else_branch"), out, depth + 1)


def _build_dispatch_meta(view, clean_args, initial, steps):
    target_step = steps[0] if steps else {}
    target_node = view.nodes.get(target_step.get("ref"))
    ref_rids = {}
    marks_meta = {}
    flow = clean_args.get("input_flow") or {}
    needs_ocr = bool(flow.get("read_region_1000") or any(flow.get(k,{}).get("region_1000") for k in ("context","result")))
    needs_vision = False
    inspect_items = list(steps)
    if clean_args.get("action") == "run_plan":
        for ctx_key in ("assert_context", "context_invariant"):
            if _plan_spec_needs_ocr(clean_args.get(ctx_key)):
                needs_ocr = True
        if _plan_steps_need_ocr(clean_args.get("steps")):
            needs_ocr = True
        _collect_plan_raw_targets(clean_args.get("steps"), inspect_items)
    for s in inspect_items:
        if not isinstance(s, dict):
            continue
        if isinstance(s.get("ref"), int) and s["ref"] in view.nodes:
            ref_rids[str(s["ref"])] = list(view.nodes[s["ref"]].runtime_id)
        if isinstance(s.get("mark"), int) and s["mark"] in view.marks:
            m = view.marks[s["mark"]]
            marks_meta[str(s["mark"])] = dict(m)
            if m.get("source") == "UIA" and isinstance(m.get("ref"), int) and m["ref"] in view.nodes:
                ref_rids[str(m["ref"])] = list(view.nodes[m["ref"]].runtime_id)
            elif m.get("source") == "OCR":
                needs_ocr = True
            elif m.get("source") == "icon":
                needs_vision = True
        if any(k in s for k in ("point", "point_1000", "mark")):
            needs_vision = True
    return {
        "args": clean_args,
        "initial_revision": list(initial),
        "target_rid": list(target_node.runtime_id) if target_node else None,
        "ref_rids": ref_rids,
        "marks": marks_meta,
        "needs_ocr": needs_ocr,
        "needs_vision": needs_vision,
    }


def _switch_to_followed_popup(owner_view, before_popup, lease, guard, chat_session_id=None, timeout=1.5):
    """Poll for a newly opened owned popup dialog and construct a live View for seamless in-batch takeover."""
    import uuid
    deadline = time.monotonic() + max(0.1, float(timeout))
    new_pop = None
    while time.monotonic() < deadline:
        guard()
        pop = owned_popup(owner_view.hwnd)
        if pop and pop != before_popup and gui.IsWindow(pop) and gui.IsWindowVisible(pop):
            new_pop = pop
            break
        time.sleep(0.04)
    if not new_pop:
        return None, None
    pop_inst = identity(new_pop)
    check_surface(new_pop, pop_inst[1], write=True)
    check_integrity(new_pop)
    pop_bounds = client_bounds(new_pop)
    pop_root = ui.ControlFromHandle(new_pop)
    require(pop_root is not None and not pop_root.IsPassword, "protected_window：无法核实弹窗根控件")
    pop_nodes, _ = collect(pop_root, pop_bounds, limit=180, budget_s=0.45)
    pop_size = (pop_bounds[2] - pop_bounds[0], pop_bounds[3] - pop_bounds[1])
    for n in pop_nodes.values():
        n.row["point_1000"] = normalized(center(n.row["rect"]), pop_size)
    pop_masks = secret_rects(pop_root, pop_bounds, hwnd=new_pop, instance=pop_inst)
    pop_title = gui.GetWindowText(new_pop)[:240]
    # P1-34: Capture a popup frame signature so follow-up visual/coordinate/visual_change steps
    # inside the followed popup do not crash on signature=None.
    pop_sig = None
    try:
        pop_frame, _, pop_masked = checked_frame(
            new_pop, pop_bounds, pop_root, pop_masks, mask_ttl=1.5, instance=pop_inst, for_export=False,
        )
        with pop_frame:
            pop_sig = fingerprint(pop_frame)
        if pop_masked:
            pop_masks = list(set(pop_masks).union(pop_masked))
    except Exception:
        pop_sig = None
    sess_key = chat_session_id.strip() if isinstance(chat_session_id, str) and chat_session_id.strip() else "default"
    pop_view = View(
        time.monotonic(), new_pop, pop_inst, pop_bounds, pop_root, pop_nodes, {}, pop_sig,
        (gui.GetForegroundWindow(), input_tick()), tuple(pop_masks), pop_title, None,
        session=sess_key,
    )
    pop_view.saved_rows = [n.row for n in pop_nodes.values()]
    pop_token = uuid.uuid4().hex
    store_view(pop_token, pop_view)
    save_cached_view(pop_token, chat_session_id)
    lease.hwnd = new_pop
    return pop_view, {"hwnd": new_pop, "title": pop_title, "view": pop_token, "owner_hwnd": owner_view.hwnd}


def _smart_post_act_settle(target_hwnd, watch, *, wgc_seq_before=None, min_wait=0.08, max_wait=0.35, has_scroll=False):
    """Bounded 80-350ms post-act settle probe waiting for fresh WGC frame + animation/focus stability.
    When has_scroll=True, extends max_wait up to 0.60s ONLY while consecutive frames are still actively decaying."""
    start = time.monotonic()
    effective_max = max(max_wait, 0.60) if has_scroll else max_wait
    hard_end = start + effective_max
    if watch.activity.wait(min(0.05, min_wait)):
        return
    if wgc_seq_before is not None:
        fresh_deadline = start + min(0.22, max_wait - 0.06)
        got_fresh = False
        while not watch.activity.is_set() and time.monotonic() < fresh_deadline:
            step_t = min(0.05, max(0.01, fresh_deadline - time.monotonic()))
            if wait_wgc_fresh_frame(target_hwnd, wgc_seq_before + 1, timeout=step_t):
                got_fresh = True
                break
        if got_fresh and not watch.activity.is_set():
            # Wait short 60ms quiet slices (up to effective_max) so transitions/scroll animations settle,
            # returning immediately as soon as a quiet slice sees no new frame.
            while not watch.activity.is_set() and time.monotonic() < hard_end:
                seq_now = wgc_session_seq(target_hwnd)
                if seq_now is None:
                    break
                quiet_slice = min(0.06, max(0.01, hard_end - time.monotonic()))
                if watch.activity.wait(quiet_slice):
                    return
                if wgc_session_seq(target_hwnd) == seq_now:
                    return
        return
    rem = min_wait - (time.monotonic() - start)
    if rem > 0:
        watch.activity.wait(rem)


_DESKTOP_IRREVERSIBLE_RE = re.compile(
    r"发送|提交|确认提交|确认发送|确认付款|立即支付|付款|支付|转账|汇款|打款|充值|提现|下单|立即购买|确认下单|确认结算|立即结算|"
    r"保存|另存为|发布|推送|删除|移除|清空|格式化|卸载|销毁|批准|审批通过|通过审批|同意并提交"
    r"|\b(?:send|submit|confirm|pay(?:\s+now)?|checkout|place\s+order|wire\s+transfer|transfer|remit|withdraw|"
    r"save(?:\s+as)?|publish|push|delete|remove|erase|wipe|format|uninstall|destroy|approve)\b",
    re.I,
)
_DESKTOP_IRREVERSIBLE_KEYS = frozenset({
    "enter", "return", "ctrl+enter", "ctrl+return", "alt+s", "ctrl+s", "delete", "del", "shift+delete", "shift+del",
})
_DESKTOP_ALWAYS_IRREVERSIBLE_KEYS = frozenset({
    "alt+s", "ctrl+s", "delete", "del", "shift+delete", "shift+del",
})
_DESKTOP_ENTER_KEYS = frozenset({"enter", "return", "ctrl+enter", "ctrl+return"})
_SAFE_ENTER_FIELD_RE = re.compile(
    r"搜索|查找|筛选|过滤|地址栏|网址|search|find|filter|address\s*bar|location\s*bar|\burl\b|omnibox",
    re.I,
)
_CHAT_SEND_FOCUS_RE = re.compile(
    r"发送|消息|聊天|回复|评论|发给|输入消息|message|chat|reply|comment|send",
    re.I,
)


def _normalize_desktop_key(raw_key):
    if not isinstance(raw_key, str):
        return ""
    parts = [p.strip().lower() for p in re.split(r"[+\s]+", raw_key.strip()) if p.strip()]
    return "+".join(parts)


def _enter_key_is_irreversible(view, step, completed_item, labels):
    """Wave 2: Under GEMINI_CUA_SMART_DIFF, Enter/Ctrl+Enter is irreversible ONLY on chat surfaces
    (non-search box) or financial/destructive/outbound focus/title contexts; search/address/ordinary dialogs pass."""
    if not smart_diff_enabled():
        return True
    hwnd = getattr(view, "hwnd", 0) if view is not None else 0
    title = (getattr(view, "title", "") or "") if view is not None else ""
    if not title and hwnd:
        try:
            if gui.IsWindow(hwnd):
                title = gui.GetWindowText(hwnd) or ""
        except Exception:
            title = ""
    focus_texts = list(labels)
    if view is not None and getattr(view, "root", None) is not None:
        try:
            if not hwnd or belongs(hwnd, gui.GetForegroundWindow()):
                fc = ui.GetFocusedControl()
                if fc is not None and not getattr(fc, "IsPassword", False) and within_root(fc, view.root):
                    for attr in ("Name", "AutomationId"):
                        val = str(getattr(fc, attr, "") or "").strip()
                        if val:
                            focus_texts.append(val)
        except Exception:
            pass
    from window_review import DESTRUCTIVE, FINANCE, READ_DETAILS, STRONG_FINANCE_TITLE
    # 1. Financial / destructive / irreversible title or focused control is ALWAYS irreversible.
    if title and (STRONG_FINANCE_TITLE.search(title) or DESTRUCTIVE.search(title) or _title_is_high_risk(title)):
        return True
    for txt in focus_texts:
        if not txt or READ_DETAILS.search(txt):
            continue
        if FINANCE.search(txt) or DESTRUCTIVE.search(txt) or _DESKTOP_IRREVERSIBLE_RE.search(txt):
            return True
    # 2. Chat surfaces (WeChat/QQ/DingTalk/Feishu/Slack/Teams): Enter sends messages UNLESS focus is a search box!
    if hwnd and _is_chat_surface(hwnd):
        is_search_field = any(_SAFE_ENTER_FIELD_RE.search(t) for t in focus_texts if t)
        if not is_search_field:
            return True
    # 3. Non-chat surfaces where focus explicitly names a chat/message composer also stay irreversible.
    if any(_CHAT_SEND_FOCUS_RE.search(t) for t in focus_texts if t) and not any(
        _SAFE_ENTER_FIELD_RE.search(t) for t in focus_texts if t
    ):
        return True
    return False


def _is_irreversible_desktop_step(step, completed_item, view):
    if not isinstance(step, dict):
        return False
    if isinstance(completed_item, dict):
        ev = completed_item.get("evidence")
        if isinstance(ev, dict) and ev.get("already_satisfied") is True:
            return True
    if step.get("_flow_stage") == "submit" or step.get("commit") is True or step.get("is_send") is True:
        return True
    labels = []
    if isinstance(completed_item, dict):
        tgt = completed_item.get("target")
        if isinstance(tgt, dict):
            for k in ("name", "text", "label"):
                if isinstance(tgt.get(k), str) and tgt[k].strip():
                    labels.append(tgt[k].strip())
        for k in ("name", "text", "label"):
            if isinstance(completed_item.get(k), str) and completed_item[k].strip():
                labels.append(completed_item[k].strip())
    sel = step.get("selector")
    if isinstance(sel, dict):
        for k in ("name", "name_contains", "text"):
            if isinstance(sel.get(k), str) and sel[k].strip():
                labels.append(sel[k].strip())
    if view is not None:
        ref = step.get("ref")
        if ref is not None and isinstance(getattr(view, "nodes", None), dict) and ref in view.nodes:
            rname = (view.nodes[ref].row.get("name") or "").strip()
            if rname:
                labels.append(rname)
        mark = step.get("mark")
        if mark is not None and isinstance(getattr(view, "marks", None), dict) and mark in view.marks:
            mtxt = (view.marks[mark].get("text") or "").strip()
            if mtxt:
                labels.append(mtxt)
    action = str(step.get("action") or "").strip().lower()
    if action == "key":
        nk = _normalize_desktop_key(step.get("key"))
        if nk in _DESKTOP_ALWAYS_IRREVERSIBLE_KEYS:
            return True
        if nk in _DESKTOP_ENTER_KEYS or step.get("_typed_enter") is True:
            return _enter_key_is_irreversible(view, step, completed_item, labels)
    if labels:
        from window_review import DESTRUCTIVE, FINANCE, READ_DETAILS
        for lbl in labels:
            if READ_DETAILS.search(lbl):
                continue
            if FINANCE.search(lbl) or DESTRUCTIVE.search(lbl) or _DESKTOP_IRREVERSIBLE_RE.search(lbl):
                return True
    return False


def _flatten_plan_steps_for_review(step_list, view, depth=0):
    if depth > 2 or not isinstance(step_list, list):
        return []
    out = []
    view_rows = (getattr(view, "saved_rows", None) or [n.row for n in getattr(view, "nodes", {}).values()]) if view is not None else []
    raw_root = getattr(view, "root", None)
    has_live_root = raw_root is not None and not type(raw_root).__module__.startswith("unittest.mock")

    def _convert_target(target, action_name, step_cfg):
        if not isinstance(target, dict):
            return None
        if "key" in target:
            return {"action": "key", "key": target["key"]}
        built = {"action": action_name}
        if "ref" in target:
            built["ref"] = target["ref"]
        elif "mark" in target:
            built["mark"] = target["mark"]
        elif "selector" in target:
            if has_live_root:
                built["selector"] = target["selector"]
            elif isinstance(target["selector"], dict):
                sel_name = str(target["selector"].get("name") or target["selector"].get("name_contains") or "").strip()
                if sel_name:
                    matched_row = next(
                        (r for r in view_rows if isinstance(r, dict) and sel_name.casefold() in str(r.get("name") or "").casefold()),
                        None,
                    )
                    if matched_row is not None and matched_row.get("ref") is not None:
                        built["ref"] = matched_row["ref"]
        elif "point_1000" in target:
            built["point_1000"] = target["point_1000"]
        elif "point" in target:
            built["point"] = target["point"]
        elif "region_1000" in target and isinstance(target["region_1000"], (list, tuple)) and len(target["region_1000"]) == 4:
            l, t, r, b = target["region_1000"]
            built["point_1000"] = [(l + r) // 2, (t + b) // 2]
        if action_name == "type" and "text" in step_cfg:
            built["text"] = step_cfg["text"]
        return built if len(built) > 1 else None

    for step in step_list:
        if not isinstance(step, dict):
            continue
        op = str(step.get("op") or step.get("action") or "").strip().lower()
        if op == "assert_context":
            branch = step.get("else_branch")
            if isinstance(branch, list) and branch:
                out.extend(_flatten_plan_steps_for_review(branch, view, depth + 1))
            continue
        if op in ("wait", "wait_until"):
            continue
        if op in ("hotkey", "key"):
            if isinstance(step.get("key"), str) and step["key"].strip():
                built = {"action": "key", "key": step["key"]}
                for k in ("ref", "mark", "point_1000", "focused"):
                    if k in step:
                        built[k] = step[k]
                if "selector" in step and has_live_root:
                    built["selector"] = step["selector"]
                out.append(built)
            continue
        if op in ("submit_and_verify", "submit", "send") or (
            op in ("click", "key", "hotkey") and (step.get("commit") is True or step.get("is_send") is True)
        ):
            submit_cfg = step.get("submit") if isinstance(step.get("submit"), dict) else step
            targets = (
                submit_cfg.get("try_targets")
                if isinstance(submit_cfg.get("try_targets"), list) and submit_cfg["try_targets"]
                else [{k: submit_cfg[k] for k in ("selector", "ref", "mark", "point_1000", "point", "region_1000", "key") if k in submit_cfg}]
            )
            default_act = "key" if op in ("key", "hotkey") else "click"
            for cand in targets:
                converted = _convert_target(cand, default_act, submit_cfg)
                if converted:
                    out.append(converted)
            continue
        if op in ("focus_and_type", "type", "click"):
            act_name = "type" if op in ("focus_and_type", "type") else "click"
            targets = (
                step.get("try_targets")
                if isinstance(step.get("try_targets"), list) and step["try_targets"]
                else [{k: step[k] for k in ("selector", "ref", "mark", "point_1000", "point", "region_1000") if k in step}]
            )
            for cand in targets:
                converted = _convert_target(cand, act_name, step)
                if converted:
                    out.append(converted)
    return out


def perform(hwnd, args, file, steps, signature, *, prior=None, view=None, background_only=False, continued_tick=None, approved=None, release_lock=None):
    lease_id = args.get("_lease_id") if isinstance(args.get("_lease_id"), str) else None
    node_leased = bool(args.get("_node_leased"))
    held_leases = tuple(b for b in (args.get("_held_leases") or ()) if isinstance(b, str) and b)
    chat_session_id = args.get("_chat_session_id") if isinstance(args.get("_chat_session_id"), str) else None
    clean_args = {k: v for k, v in args.items() if not k.startswith("_")}
    flow = steps[0].get("_flow_spec")
    if chat_session_id:
        clean_args["_chat_session_id"] = chat_session_id
    if args.get("_prefer_wgc") is True:
        set_prefer_wgc_hint(hwnd)
    root = control_root()
    first_unconfirmed = len((prior or {}).get("completed", []))
    allow_system = is_foreground_mode(root)
    for index, step in enumerate(steps[first_unconfirmed:], first_unconfirmed):
        try:
            validate_window_step(step, hwnd, allow_system)
        except ValueError as error:
            raise ValueError(f"第 {index+1} 步参数无效：{error}") from error
    if view is None:
        if not args.get("view") and _steps_allow_direct_view(steps):
            view = direct_view(hwnd)
        elif not args.get("view") and _steps_allow_direct_visual_view(steps):
            view = direct_view(hwnd, capture_visual_baseline=True)
        else:
            try:
                view = resolve_view(hwnd, args.get("view"), steps)
            except ValueError as exc:
                reason = str(exc).split("：", 1)[0]
                if prior or reason not in {"view_expired", "view_changed"}:
                    raise
                return {"ok": False, "phase": "rejected", "error_code": reason, "error": str(exc),
                        "hwnd": hwnd, "request_id": args["request_id"], "completed": [], "total_steps": len(steps),
                        "next": "本批尚未派发。按目标身份重新 snapshot，用新视图的控件继续。"}
    initial = revision(root)
    owner_hash = hashlib.sha256(chat_session_id.encode()).hexdigest() if chat_session_id and chat_session_id != "default" else None
    def _pause_pre_exec_uac(exc):
        bind_request(file, hwnd, args["request_id"], owner_hash)
        completed_list = list(prior["completed"]) if prior else []
        uac_res = {
            "hwnd": hwnd,
            "request_id": args["request_id"],
            "window_instance": list(view.instance),
            "signature": signature,
            "completed": completed_list,
            "total_steps": len(steps),
            **_uac_needs_review_fields(exc, completed_count=len(completed_list), total_steps=len(steps), resume_ticket=file.stem),
        }
        if owner_hash:
            uac_res["writer_session"] = owner_hash
        recovery_path = file.with_suffix(".resume")
        if not prior:
            saved_cp = {
                "args": {**clean_args, "steps": steps},
                "view": window_checkpoint.capture(view, steps),
                "revision": list(initial),
                "uac_pause": True,
            }
            if chat_session_id:
                saved_cp["observation_session"] = chat_session_id
            persist(recovery_path, saved_cp)
        persist(file, uac_res)
        return uac_res
    try:
        check_surface(hwnd,view.instance[1],write=True)
    except ValueError as exc:
        if _is_elevated_uac_error(exc):
            return _pause_pre_exec_uac(exc)
        raise
    if flow:
        view.__dict__.pop("_flow_controls",None)
        view.__dict__.pop("_flow_ocr",None)
    until = time.monotonic()+24
    def guard():
        require(not is_stop_requested(root), "desktop_stopped：用户已急停")
        require(initial == revision_cached(root, 0.04) and mode(root) != "readonly", "mode_changed：当前权限不允许继续写入")
        require(not file.with_suffix(".cancel").exists(), "cancelled：此请求已取消")
        require(time.monotonic() < until, "deadline：已到本批操作的时限")
    guard()
    try:
        check_integrity(hwnd)
    except ValueError as exc:
        if _is_elevated_uac_error(exc):
            return _pause_pre_exec_uac(exc)
        raise
    from window_review import destructive_context, financial_context, hold, login, review_required
    view_rows = getattr(view, "saved_rows", None) or [n.row for n in view.nodes.values()]
    # Reuse view.masks to skip redundant secret_rects() COM walks.
    auth = login(hwnd, view.instance, view.root, view.bounds, view_rows, masks=view.masks, ctrl_root=root)
    if auth:
        return auth
    approved_kind = None
    approved_summary = None
    payment = financial_context(view, steps, root=root, check_mode=(approved is None)) if (approved is not None or review_required('finance', root)) else None
    destructive = None
    if approved is not None:
        if payment and payment[2] and payment[0] == approved:
            approved_kind = 'finance'
            approved_summary = payment[1]
        else:
            destructive = destructive_context(view, steps, root=root, check_mode=False)
            if destructive and destructive[2] and destructive[0] == approved:
                approved_kind = 'destructive'
                approved_summary = destructive[1]
        require(approved_kind is not None, '操作对象、金额或上下文信息已经变化')
    elif payment:
        proof, summary, supported = payment
        def dispatch(confirmed):
            require(initial==revision(root), '本机权限已经变化，请重新观察')
            return act(hwnd,{**args,'include_snapshot':False},file,approved=confirmed)
        dispatch_meta = _build_dispatch_meta(view, clean_args, initial, steps) if (supported and prior is None) else None
        return hold('finance',hwnd,view.instance,summary,request=args['request_id'],proof=proof,
                    dispatch=dispatch if supported and prior is None else None,
                    dispatch_meta=dispatch_meta)
    elif review_required('destructive', root):
        destructive = destructive_context(view, steps, root=root, check_mode=True)
        if destructive:
            proof, summary, supported = destructive
            def dispatch_destructive(confirmed):
                require(initial==revision(root), '本机权限已经变化，请重新观察')
                return act(hwnd,{**args,'include_snapshot':False},file,approved=confirmed)
            dispatch_meta = _build_dispatch_meta(view, clean_args, initial, steps) if (supported and prior is None) else None
            return hold('destructive',hwnd,view.instance,summary,request=args['request_id'],proof=proof,
                        dispatch=dispatch_destructive if supported and prior is None else None,
                        dispatch_meta=dispatch_meta)
    verify_field = None
    if "observed_field" in steps[-1]:
        require(chat_session_id and chat_session_id != "default", "核验另一窗口需要已绑定的会话")
        try:
            verify_field, matched_before = window_readback.bind_field(steps[-1]["observed_field"], hwnd,
                _views_dir(), chat_session_id, value_of, prior.get("field_matched_before") if prior else None)
        except ValueError as exc:
            if prior:
                raise
            return {"ok": False, "phase": "rejected", "input_dispatched": False, "completed": [],
                    "hwnd": hwnd, "request_id": args["request_id"], "error_code": "readback_target_unavailable",
                    "error": str(exc), "next": "先取核验窗口的新快照，填写有效的 view 和 ref 后再提交。"}
    owner_hash = hashlib.sha256(chat_session_id.encode()).hexdigest() if chat_session_id and chat_session_id != "default" else None
    bind_request(file,hwnd,args["request_id"],owner_hash)
    result = {"ok": False, "phase": "running", "hwnd": hwnd, "request_id": args["request_id"],"window_instance":list(view.instance),
              "signature": signature, "completed": list(prior["completed"]) if prior else [], "total_steps": len(steps),
              "resume_ticket": file.stem}
    if flow and prior:
        for key in ("flow_context","flow_field","flow_result_target","flow_result_before","flow_timing"):
            if key in prior: result[key]=prior[key]
    if owner_hash:
        result["writer_session"] = owner_hash
    if verify_field:
        result["field_matched_before"] = matched_before
        result["field_session"] = hashlib.sha256(chat_session_id.encode()).hexdigest()
    recovery = file.with_suffix(".resume")
    freshly_claimed_receipt = False
    if prior:
        persist(file, result, sync=False)
    else:
        # The writer mutex covers this pair. No native action can precede both files.
        # A crash between writes leaves only a harmless, replaceable checkpoint.
        saved = {"args":{**clean_args,"steps":steps},"view":window_checkpoint.capture(view,steps),"revision":list(initial)}
        if chat_session_id:
            saved["observation_session"] = chat_session_id
        persist(recovery, saved)
        try:
            # Wave 1: recovery checkpoint above is already fsync'd; claiming the receipt via atomic os.rename
            # skips a redundant back-to-back fsync while preserving idempotent first-claim and crash recovery.
            persist(file, result, first=True, sync=False)
            freshly_claimed_receipt = True
        except FileExistsError:
            return replay(file, signature,chat_session_id)
    after = snapshot_error = popup = lease = delegate_post_snapshot = None
    owner_view = view
    observed_root = hwnd
    initial_popup_owner = _owned_popup_parent(hwnd)
    popup_self_closed = False
    was_interrupted = False
    escalated_hwnd = None
    wgc_seq_before = None
    followed_popup_info = None
    focus_file=focus_lease_file(file.parent, lease_id=lease_id, chat_session_id=chat_session_id)
    focus_until=None
    carry=None
    if continued_tick is None and focus_file.is_file():
        try:
            remembered=json.loads(focus_file.read_text("utf8"))
            scope_ok = (
                (not chat_session_id or chat_session_id == "default" or remembered.get("chat_session_id") == chat_session_id)
                and (chat_session_id and chat_session_id != "default" or not lease_id or remembered.get("lease_id") == lease_id)
            )
            if (scope_ok and remembered["until"]>time.time() and remembered["revision"]==list(initial)
                    and (hwnd==remembered["hwnd"] or belongs(remembered["hwnd"],hwnd))
                    and list(identity(remembered["hwnd"]))==remembered["instance"]
                    and belongs(hwnd,gui.GetForegroundWindow()) and remembered["tick"]==input_tick()):
                continued_tick=remembered["tick"]
                focus_until=remembered["until"]
                carry=remembered
        except (ValueError,KeyError,OSError,RuntimeError,gui.error):
            pass
    try:
        if prior is None:
            entry=desktop_entry(view,steps)
            if entry:
                return open_desktop_entry(file,result,args,entry,guard,reconcile=False)
        remaining_steps = steps[len(result["completed"]):]
        pure_wait = all(s.get("action") in ("wait", "read", "extract") for s in remaining_steps)
        bg_steps_only = background_only or (bool(remaining_steps) and all(
            s.get("action") in ("wait", "read", "extract") or s.get("route") == "background" for s in remaining_steps
        ))
        watch_ctx = PassiveWatch(root) if pure_wait else LazyInputWatch(root, require_hotkey=not bg_steps_only)
        with watch_ctx as watch:
            lease = FocusLease(hwnd, root, watch, guard, file.with_suffix(".handoff"),
                               background_only=background_only, continued_tick=continued_tick, observed=view.foreground_sample,
                               lease_id=lease_id, skip_focus_restore=bool(args.get("_skip_focus_restore")))
            lease.node_leased = node_leased
            lease.held_leases = held_leases
            if carry and carry.get("borrowed") and continued_tick==input_tick():
                lease.borrowed=True
                lease.lease_owner=carry["hwnd"]
                restore=carry.get("restore_hwnd")
                if restore and gui.IsWindow(restore) and list(identity(restore))==carry.get("restore_instance"):
                    lease.restore_hwnd=restore
            try:
                def during():
                    if lease.activated:
                        lease.guard()
                    else:
                        guard()
                        # A recovered batch can already have every step confirmed.
                        if remaining_steps and step.get("action") not in ("wait", "read", "extract"):
                            lease.guard_background_target()
                wgc_seq_before = arm_wgc_fresh_frame(hwnd, duration=4.0)
                pre_focus_id = _safe_focus_id(view) if smart_diff_enabled() else None
                def _remaining_are_plain_waits(start_idx):
                    return all(
                        isinstance(s, dict) and s.get("action") == "wait"
                        and "expect" not in s and "observed_field" not in s
                        for s in steps[start_idx:]
                    )
                def _finish_popup_self_close(from_index):
                    nonlocal popup_self_closed, observed_root
                    popup_self_closed = True
                    for prev_item in reversed(result["completed"]):
                        if prev_item.get("action") == "click" and prev_item.get("dispatched"):
                            prev_item["status"] = "verified"
                            prev_item["evidence"] = {
                                "kind": "popup_closed",
                                "closed_hwnd": hwnd,
                                "owner_hwnd": initial_popup_owner,
                            }
                            break
                    for rem_idx in range(from_index, len(steps)):
                        rem_step = steps[rem_idx]
                        result["completed"].append({
                            "action": rem_step.get("action", "wait"),
                            "status": "waited",
                            "reason": "popup_closed",
                            "duration_ms": 0,
                            "target": {"surface": "windows", "hwnd": hwnd, "window_instance": list(view.instance)},
                            "dispatched": False,
                        })
                    if initial_popup_owner and gui.IsWindow(initial_popup_owner):
                        observed_root = initial_popup_owner
                        lease.lease_owner = initial_popup_owner
                    result["popup_closed"] = True
                    persist(file, result, sync=False)
                for index in range(len(result["completed"]), len(steps)):
                    step = steps[index]
                    # P1-34: If a followed popup closed mid-batch, automatically switch view & lease
                    # back to the main owner window before running during()/view.check() on the next step.
                    if (
                        view.hwnd != owner_view.hwnd
                        and (not gui.IsWindow(view.hwnd) or not gui.IsWindowVisible(view.hwnd))
                        and gui.IsWindow(owner_view.hwnd)
                    ):
                        view = owner_view
                        lease.hwnd = owner_view.hwnd
                        observed_root = owner_view.hwnd
                    # Owned popup self-close: if a dispatched click on an owned popup HWND closed it cleanly
                    # before trailing plain wait step(s), treat the click+close as completed instead of failing.
                    if (
                        initial_popup_owner
                        and view.hwnd == hwnd
                        and (not gui.IsWindow(view.hwnd) or not gui.IsWindowVisible(view.hwnd))
                        and any(c.get("action") == "click" and c.get("dispatched") for c in result["completed"])
                        and _remaining_are_plain_waits(index)
                    ):
                        guard()
                        _finish_popup_self_close(index)
                        break
                    if (
                        getattr(lease, "followed_window", None)
                        and step.get("action") != "wait"
                        and not belongs(view.hwnd, gui.GetForegroundWindow())
                    ):
                        result["followed_window"] = lease.followed_window
                        raise ValueError("focus_changed：前一步已打开同进程新窗口，请重新观察后再继续")
                    during()
                    view.check()
                    after_input = any(
                        s["action"] not in ("wait", "move", "read", "extract") and s.get("status") != "skipped"
                        for s in result["completed"]
                    )
                    verified_fields = {tuple(s["field"]):s["sha256"] for s in result["completed"]
                                       if "field" in s and "sha256" in s}
                    if "optional" in step:
                        require(type(step["optional"]) is bool, "optional 需为布尔值")
                    step_optional = step.get("optional") is True
                    # If an auto-expanded press_enter step depends on a skipped conditional type step, skip it too.
                    if step.get("_depends_prev") and result["completed"] and result["completed"][-1].get("status") == "skipped":
                        item = {"action": step.get("action"), "status": "skipped", "reason": "previous_step_skipped"}
                        result["completed"].append(item)
                        if index == len(steps) - 1:
                            persist(file, result, sync=False)
                        continue
                    if "if_exists" in step:
                        if not _probe_if_exists(view, step["if_exists"], step, after_input):
                            item = {"action": step.get("action"), "status": "skipped", "reason": "if_exists_unmet"}
                            result["completed"].append(item)
                            if index == len(steps) - 1:
                                persist(file, result, sync=False)
                            continue
                    if "if_text" in step:
                        if not _probe_if_text(view, step["if_text"], use_ocr=step.get("use_ocr") is True, after_input=after_input):
                            item = {"action": step.get("action"), "status": "skipped", "reason": "if_text_unmet",
                                    "if_text": str(step["if_text"])[:120]}
                            result["completed"].append(item)
                            if index == len(steps) - 1:
                                persist(file, result, sync=False)
                            continue
                    step_target = {"surface": "windows", "hwnd": view.hwnd, "window_instance": list(view.instance)}
                    if args.get("view") and view is owner_view:
                        step_target["observation_version"] = args["view"]
                    for key in ("ref", "mark"):
                        if key in step:
                            step_target[key] = step[key]
                    need_step_baseline = (
                        after_input and isinstance(step.get("expect"), dict)
                        and step["expect"].get("visual_change") is True and step.get("action") != "wait"
                    )
                    prior_match = False
                    stage = step.get("_flow_stage")
                    draft_ready = False
                    if stage:
                        check_flow_context(view,flow,result)
                        current_draft,draft_ready = flow_draft(view,flow,result)
                        if stage=="draft":
                            require(draft_ready or not current_draft or flow.get("replace") is True,
                                    "target_edited：输入区有其他草稿，保留原文")
                        else:
                            require(draft_ready, "target_edited：提交前的字段读回与预期不符")
                    result_condition = step.get("expect")
                    if step.get("action") in ("click","key") and isinstance(result_condition, dict) and not result_condition.get("visual_change"):
                        # A condition already true before dispatch is not evidence that this click caused it.
                        prior_match = expected(view, result_condition, during, probe_only=True) is not None
                    step_baseline_box = [None]
                    before_step_popup = owned_popup(view.hwnd) if step.get("follow_popup") is True else None
                    _clear_recent_sig(view)
                    def begin(via, ready=None):
                        require(initial == revision(root) and mode(root) != "readonly", "mode_changed：当前权限不允许继续写入")
                        during()
                        view.check()
                        if approved is not None:
                            ctx_fn = destructive_context if approved_kind == 'destructive' else financial_context
                            current = ctx_fn(view, [step], root=root, check_mode=False)
                            if len(steps) == 1:
                                require(current and current[2] and current[0]==approved, '操作上下文已变化，请重新观察')
                            elif current is not None:
                                require(current[2] and (current[0]==approved or current[1]==approved_summary),
                                        '操作上下文已变化，请重新观察')
                        if ready:
                            ready()
                        if stage:
                            check_flow_context(view,flow,result)
                            actual,matched = flow_draft(view,flow,result)
                            if (stage=="draft" or step.get("action")=="key") and "control_id" in step_target:
                                require(step_target["control_id"]==result["flow_field"].get("control_id"),
                                        "target_changed：派发对象与原输入控件不符")
                            if stage=="submit":
                                require(matched,"target_edited：提交前输入内容已改变")
                                if via=="SetFocus":
                                    return
                                result["flow_result_before"]=flow_result_count(view,flow,result)
                                result["flow_timing"].setdefault("submit_dispatch_started_at",int(time.time()*1000))
                            else:
                                draft_same = (
                                    actual == current_draft
                                    or ("read_region_1000" in flow and match_ocr_text(actual, current_draft, exact=bool(flow.get("exact"))))
                                )
                                require(draft_same, "target_edited：用户已改变输入区")
                        if need_step_baseline and step_baseline_box[0] is None:
                            reused = _peek_recent_sig(view, max_age=0.15)
                            if reused is not None:
                                step_baseline_box[0] = reused
                            else:
                                try:
                                    pre_f, _, _ = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=1.5, instance=view.instance, for_export=False)
                                    with pre_f:
                                        step_baseline_box[0] = fingerprint(pre_f)
                                except Exception:
                                    step_baseline_box[0] = None
                        _clear_recent_sig(view)
                        previous = result.get("pending_step")
                        result["pending_step"] = {"index": index, "action": step["action"], "via": via, "target": dict(step_target)}
                        if prior_match:
                            result["pending_step"]["expect_already_satisfied"] = True
                        # Intermediate in-batch updates skip fsync; keep sync=True on batch start, external commits, and final completion.
                        sync_step = bool(stage) or approved is not None or step.get("action") == "close"
                        persist(file, result, sync=sync_step)
                        try:
                            during()
                            if ready:
                                ready()
                            if stage:
                                actual,matched=flow_draft(view,flow,result)
                                if stage=="submit":
                                    require(matched,"target_edited：提交前输入内容已改变")
                                    require(flow_result_count(view,flow,result)==result["flow_result_before"],
                                            "target_changed：提交前结果区已改变")
                                else:
                                    draft_same = (
                                        actual == current_draft
                                        or ("read_region_1000" in flow and match_ocr_text(actual, current_draft, exact=bool(flow.get("exact"))))
                                    )
                                    require(draft_same, "target_edited：用户已改变输入区")
                                check_flow_context(view,flow,result)
                        except Exception:
                            if previous is None:
                                result.pop("pending_step")
                            else:
                                result["pending_step"] = previous
                            persist(file, result, sync=False)
                            raise
                    try:
                        try:
                            if "observed_field" in step:
                                observation = verify_field(during)
                                item = {"action":"wait", "via":"observed_field", "observation":observation,
                                        "status":"verified" if observation["matched"] else "unconfirmed"}
                                if not observation["matched"]:
                                    result["next"] = "目标字段尚未核实。按已确认的目标窗口继续只读核对；此前已派发的操作不可重复提交。"
                            else:
                                if stage=="draft" and draft_ready:
                                    item={"action":"type","via":"readback","status":"verified"}
                                else:
                                    apply_kw = {"on_target": step_target.update}
                                    if approved is not None:
                                        apply_kw["approved"] = approved
                                    item = apply_step(view, step, lease, during, begin, after_input, verified_fields,
                                                      result["completed"][-1] if result["completed"] else None, **apply_kw)
                                if stage:
                                    item["evidence"]=verify_flow(view,flow,stage,result,during)
                                    item.update(status="verified",flow_stage=stage)
                                    if stage=="draft" and "flow_field_digest" in result:
                                        item.update(field=result["flow_field"]["control_id"],sha256=result["flow_field_digest"],
                                                    characters=len(flow["value"]))
                                if step.get("action") not in ("wait", "read", "extract"):
                                    clear_secret_cache(view.hwnd)
                            if "expect" in step and step.get("action") != "wait":
                                outcome = expected(view, step["expect"], during, baseline_sig=step_baseline_box[0])
                                if prior_match:
                                    outcome["already_satisfied"] = True
                                if item.get("evidence") and item.get("status") == "verified":
                                    item["evidence"]["expected_result"] = outcome
                                else:
                                    item["evidence"] = outcome
                                    weak_visual = (
                                        step["expect"].get("visual_change")
                                        and "region_1000" not in step["expect"]
                                        and step.get("action") not in ("move", "scroll")
                                    )
                                    item["status"] = "dispatched" if prior_match or weak_visual else "verified"
                            if step.get("follow_popup") is True:
                                pop_view, pop_meta = _switch_to_followed_popup(
                                    view, before_step_popup, lease, during, chat_session_id=chat_session_id
                                )
                                item["followed_popup"] = pop_meta
                                if pop_view is not None:
                                    view = pop_view
                                    observed_root = pop_view.hwnd
                                    followed_popup_info = pop_meta
                                    result["followed_popup"] = pop_meta
                        except (ValueError, COMError) as step_exc:
                            if (
                                initial_popup_owner
                                and view.hwnd == hwnd
                                and _remaining_are_plain_waits(index)
                                and not watch.activity.is_set()
                                and (not gui.IsWindow(view.hwnd) or not gui.IsWindowVisible(view.hwnd))
                                and any(c.get("action") == "click" and c.get("dispatched") for c in result["completed"])
                            ):
                                guard()
                                _finish_popup_self_close(index)
                                break
                            step_reason = str(step_exc).split("：", 1)[0]
                            can_skip = (
                                step_optional
                                and step_reason not in _OPTIONAL_FATAL_REASONS
                                and not result.get("pending_step")
                            )
                            if not can_skip:
                                raise
                            item = {
                                "action": step.get("action"),
                                "status": "skipped",
                                "optional": True,
                                "reason": step_reason,
                                "error": str(step_exc)[:180],
                            }
                    finally:
                        _clear_recent_sig(view)
                        if step_baseline_box[0] is not None:
                            step_baseline_box[0].close()
                            step_baseline_box[0] = None
                    had_pending = result.pop("pending_step", None) is not None
                    if "observed_field" in step:
                        destination = step["observed_field"]
                        step_target = {"surface": "windows", "hwnd": destination["hwnd"],
                                       "ref": destination["ref"], "observation_version": destination["view"]}
                    item.update(target=step_target, dispatched=had_pending)
                    if item.get("sha256") and item.get("field") and "evidence" not in item:
                        item["evidence"] = {"kind": "uia_value", "control_id": item["field"], "sha256": item["sha256"],
                                            "characters": item["characters"]}
                    result["completed"].append(item)
                    # Wave 1: skip redundant intermediate rewrite for pure non-mutating wait/read/skipped steps mid-batch.
                    if had_pending or index == len(steps) - 1 or (step.get("action") not in ("wait", "read", "extract") and item.get("status") != "skipped"):
                        persist(file, result, sync=False)
                active_hwnd = view.hwnd
                if (
                    not popup_self_closed
                    and initial_popup_owner
                    and active_hwnd == hwnd
                    and (not gui.IsWindow(active_hwnd) or not gui.IsWindowVisible(active_hwnd))
                    and any(c.get("action") == "click" and c.get("dispatched") for c in result["completed"])
                ):
                    guard()
                    _finish_popup_self_close(len(steps))
                returned_to_owner = (
                    (lease.lease_owner != active_hwnd or active_hwnd != hwnd)
                    and not gui.IsWindow(active_hwnd)
                    and gui.IsWindow(lease.lease_owner)
                    and (belongs(lease.lease_owner, gui.GetForegroundWindow()) or active_hwnd != hwnd)
                )
                if returned_to_owner or popup_self_closed or steps[-1].get("action") in {"minimize","maximize","close"}: guard()
                else: during()
                finished = result["completed"]
                observed = finished[-1].get("observation", {}) if verify_field else {}
                effect_verified = (observed.get("state") == "changed_to_value" and observed.get("matched") is True
                                   and observed.get("matched_before") is False)
                if effect_verified and sum(s.get("status")=="dispatched" for s in finished)==1 and len(finished)>=2:
                    linked=finished[-2]
                    if linked.get("status")=="dispatched" and linked.get("dispatched") and linked.get("action") in ("click","key","type"):
                        linked.update(status="verified",evidence={"kind":"observed_field","observation":observed})
                if getattr(lease, "followed_window", None):
                    result["followed_window"] = lease.followed_window
                result.update(ok=True, phase=_act_batch_phase(finished))
                observed_root = (
                    initial_popup_owner if (popup_self_closed and initial_popup_owner and gui.IsWindow(initial_popup_owner))
                    else (lease.lease_owner if returned_to_owner else active_hwnd)
                )
                used_physical_or_bg = lease.activated or any(s.get("via") == "Win32.BackgroundMessage" for s in result["completed"])
                include_snap_cfg = _effective_include_snapshot(args, steps)
                has_scroll_step = any(isinstance(s, dict) and s.get("action") == "scroll" for s in steps)
                if gui.IsWindow(observed_root) and not gui.IsIconic(observed_root):
                    try:
                        if used_physical_or_bg and include_snap_cfg is not False:
                            _smart_post_act_settle(
                                observed_root, watch,
                                wgc_seq_before=(wgc_seq_before if observed_root == hwnd else None),
                                has_scroll=has_scroll_step,
                            )
                        popup=owned_popup(observed_root)
                    except Exception:
                        popup = None
            finally:
                try:
                    was_interrupted = watch.activity.is_set()
                    restore=result["ok"] and not popup and not was_interrupted
                    try:
                        lease.close(restore)
                    except Exception:
                        pass
                    if (result["ok"] and (lease.handed or lease.borrowed) and not was_interrupted
                            and belongs(lease.lease_owner,gui.GetForegroundWindow())):
                        try:
                            save_focus(focus_file,lease,lease.lease_owner,initial,focus_until or time.time()+90,
                                       lease_id=lease_id,chat_session_id=chat_session_id)
                        except Exception:
                            pass
                finally:
                    if watch.activity.is_set() and watch.activity_at:
                        result["takeover"] = {"source":watch.source, "owned_events":watch.own_events,
                            "stage":"editing" if lease.activated else "activation",
                            "physical_events":watch.physical_events, "external_events":watch.external_events,
                            "observed_to_release_ms":round((time.perf_counter()-watch.activity_at)*1000,1),
                            "last_owned_event_after_activity_ms":(round((watch.last_owned_at-watch.activity_at)*1000,1)
                                                                 if watch.last_owned_at else None),
                            "held_inputs_remaining":len(lease.held)}
        # InputWatch LL-hooks are now completely torn down AND exclusive writer mutex is released
        # BEFORE running post-action snapshot so sibling windows are never blocked during capture/UIA diff!
        if callable(release_lock):
            try:
                release_lock()
            except Exception:
                pass
        include_snap_cfg = _effective_include_snapshot(args, steps)
        had_visual_click = any(
            isinstance(s, dict) and s.get("action") == "click" and any(k in s for k in ("point", "point_1000", "mark"))
            for s in steps
        )
        click_items = [
            c for c in result["completed"]
            if isinstance(c, dict) and c.get("action") == "click" and c.get("status") != "skipped"
        ]
        had_any_click = bool(click_items)
        click_already_verified = had_any_click and all(c.get("status") == "verified" for c in click_items)
        effect_evaluated = False
        post_title_or_popup_changed = False
        live_delegated_title = None
        post_uia_changed = None
        post_focus_changed = False
        post_local_roi_diff = None
        post_dirty_roi = None
        post_dirty_ratio = None
        dispatched_target_rois = []
        if smart_diff_enabled():
            for idx, item in enumerate(result["completed"]):
                if isinstance(item, dict) and item.get("status") == "dispatched":
                    st_i = steps[idx] if idx < len(steps) else {}
                    dispatched_target_rois.extend(_extract_step_target_rois_1000(st_i, item, view))
        if result["ok"] and include_snap_cfg == "diff_only" and gui.IsWindow(observed_root) and not gui.IsIconic(observed_root):
            diff_prior_sig = _safe_sig_copy(view.signature) if smart_diff_enabled() else None
            if diff_prior_sig is None and smart_diff_enabled():
                cached_rec = _get_uploaded_frame(view.hwnd, chat_session_id)
                if cached_rec:
                    diff_prior_sig = _safe_sig_copy(cached_rec.get("sig"))
            try:
                target_diff_hwnd = popup or observed_root
                after = _diff_only_snapshot(
                    target_diff_hwnd,
                    view,
                    owner_hwnd=observed_root if popup else None,
                    chat_session_id=chat_session_id,
                    record_fg_sample=not was_interrupted,
                    wgc_min_seq=(wgc_seq_before + 1 if wgc_seq_before is not None and target_diff_hwnd == hwnd else None),
                    roi_image=args.get("diff_image") is not False,
                )
                post_title_or_popup_changed = bool(
                    after.get("title_changed")
                    or popup
                    or target_diff_hwnd != view.hwnd
                    or result.get("followed_popup")
                    or popup_self_closed
                    or returned_to_owner
                    or (after.get("popup_hwnd") or None) != (getattr(view, "popup_hwnd", None) or None)
                )
                post_uia_changed = (
                    None if "control_count" not in after else bool(
                        after.get("added_controls")
                        or after.get("changed_controls")
                        or after.get("removed_refs")
                    )
                )
                if smart_diff_enabled() and target_diff_hwnd == view.hwnd and diff_prior_sig is not None:
                    diff_after_sig = _safe_sig_copy(VIEWS[after["view"]].signature) if after.get("view") in VIEWS else None
                    try:
                        if diff_after_sig is not None:
                            if dispatched_target_rois:
                                post_local_roi_diff = _compute_local_roi_diff(diff_prior_sig, diff_after_sig, dispatched_target_rois)
                            d_roi, d_ratio = compute_dirty_roi(diff_prior_sig, diff_after_sig)
                            post_dirty_roi = after.get("dirty_roi_1000") or d_roi
                            post_dirty_ratio = d_ratio
                    finally:
                        if diff_after_sig is not None:
                            diff_after_sig.close()
                if had_any_click and not click_already_verified and not popup_self_closed and not returned_to_owner:
                    title_or_popup_changed = bool(
                        after.get("title_changed")
                        or popup
                        or target_diff_hwnd != view.hwnd
                        or result.get("followed_popup")
                        or (after.get("popup_hwnd") or None) != (getattr(view, "popup_hwnd", None) or None)
                    )
                    uia_changed = post_uia_changed
                    pdiff = after.get("pixel_diff_ratio")
                    if not title_or_popup_changed and uia_changed is False and pdiff is not None and float(pdiff) < 0.002:
                        effect_evaluated = True
                        result["effect_detected"] = False
                        result["warning"] = "no_visual_or_uia_change"
                        result["effect_check"] = {
                            "uia_changed": False,
                            "pixel_diff_ratio": round(float(pdiff), 5),
                            "title_or_popup_changed": False,
                        }
                    elif title_or_popup_changed or uia_changed is True or (pdiff is not None and float(pdiff) >= 0.002):
                        effect_evaluated = True
                        result["effect_detected"] = True
                if had_visual_click and after.get("pixel_changed") is False and not after.get("title_changed"):
                    _mark_ocr_escalation(target_diff_hwnd)
                    escalated_hwnd = target_diff_hwnd
            except Exception as exc:
                snapshot_error = str(exc)[:240]
            finally:
                if diff_prior_sig is not None:
                    diff_prior_sig.close()
        elif result["ok"] and include_snap_cfg in (True, "always") and gui.IsWindow(observed_root) and not gui.IsIconic(observed_root):
            prior_sig_copy = _safe_sig_copy(view.signature)
            if prior_sig_copy is None:
                cached_rec = _get_uploaded_frame(view.hwnd, chat_session_id)
                if cached_rec:
                    prior_sig_copy = _safe_sig_copy(cached_rec.get("sig"))
            try:
                options = {
                    k: args[k]
                    for k in ("use_vision", "use_ocr", "use_icons", "region_1000", "high_res", "resolution", "_prefer_wgc")
                    if k in args
                }
                # Native-Vision-First: do NOT force CPU RapidOCR/YOLO on painted windows unless requested
                # or auto-escalated after an unchanged visual click retry.
                target_snap_hwnd = popup or observed_root
                if wgc_seq_before is not None and target_snap_hwnd == hwnd:
                    options["_wgc_min_seq"] = wgc_seq_before + 1
                escalate = _consume_ocr_escalation(target_snap_hwnd)
                if not escalate and had_visual_click and any(c.get("visual_changed") is False for c in result["completed"]):
                    escalate = True
                if escalate:
                    options["_auto_escalate_ocr"] = True
                force_image = (
                    args.get("force_image") is True
                    or args.get("use_vision") is True
                    or args.get("high_res") is True
                    or include_snap_cfg == "always"
                    or args.get("use_ocr") is True
                    or args.get("use_icons") is True
                    or options.get("_auto_escalate_ocr") is True
                    or "region_1000" in args
                    or "resolution" in args
                )
                probe = None if force_image else _make_unchanged_probe(target_snap_hwnd, view, view_rows, chat_session_id)
                if probe is not None:
                    options["_unchanged_probe"] = probe
                after, delegate_post_snapshot = _snapshot_or_delegate(
                    target_snap_hwnd,
                    options,
                    owner_hwnd=observed_root if popup else None,
                    chat_session_id=chat_session_id,
                    record_fg_sample=not was_interrupted,
                )
                live_delegated_title = None
                if after is None and delegate_post_snapshot is not None:
                    # Wave 2 fix: When full post-act OCR/icon snapshot delegates to visionWorker,
                    # still evaluate lightweight title/popup/frame delta locally so L0/L1 auto-promotion
                    # is never bypassed (strictly preserving the L2 hard safety gate below!).
                    try:
                        live_delegated_title = gui.GetWindowText(target_snap_hwnd) or ""
                    except Exception:
                        live_delegated_title = getattr(view, "title", "") or ""
                    post_title_or_popup_changed = bool(
                        popup
                        or target_snap_hwnd != view.hwnd
                        or result.get("followed_popup")
                        or result.get("followed_window")
                        or popup_self_closed
                        or returned_to_owner
                        or (live_delegated_title or "") != (getattr(view, "title", "") or "")
                    )
                    if smart_diff_enabled() and prior_sig_copy is not None and target_snap_hwnd == view.hwnd and gui.IsWindow(target_snap_hwnd):
                        deleg_after_sig = None
                        try:
                            post_f, _, _ = checked_frame(
                                target_snap_hwnd, view.bounds, view.root,
                                mask_ttl=1.5, instance=view.instance, for_export=False,
                            )
                            with post_f:
                                deleg_after_sig = fingerprint(post_f)
                            pdiff_d = round(float(grid_diff_ratio(prior_sig_copy, deleg_after_sig)), 5)
                            if dispatched_target_rois:
                                post_local_roi_diff = _compute_local_roi_diff(prior_sig_copy, deleg_after_sig, dispatched_target_rois)
                            d_roi, d_ratio = compute_dirty_roi(prior_sig_copy, deleg_after_sig)
                            post_dirty_roi = d_roi
                            post_dirty_ratio = d_ratio
                            if had_any_click and not click_already_verified and not popup_self_closed and not returned_to_owner:
                                if post_title_or_popup_changed or pdiff_d >= 0.002:
                                    effect_evaluated = True
                                    result["effect_detected"] = True
                        except Exception:
                            pass
                        finally:
                            if deleg_after_sig is not None:
                                deleg_after_sig.close()
                if after is not None and after.get("ok"):
                    after_sig = _safe_sig_copy(VIEWS[after["view"]].signature) if after.get("view") in VIEWS else None
                    try:
                        if (had_any_click and after_sig is None and prior_sig_copy is not None
                                and target_snap_hwnd == view.hwnd and gui.IsWindow(target_snap_hwnd)):
                            try:
                                post_f, _, _ = checked_frame(
                                    target_snap_hwnd, view.bounds, view.root,
                                    mask_ttl=1.5, instance=view.instance, for_export=False,
                                )
                                with post_f:
                                    after_sig = fingerprint(post_f)
                            except Exception:
                                after_sig = None
                        pdiff = None
                        if after.get("pixel_diff_ratio") is not None:
                            pdiff = round(float(after["pixel_diff_ratio"]), 5)
                        elif prior_sig_copy is not None and after_sig is not None and target_snap_hwnd == view.hwnd:
                            pdiff = round(float(grid_diff_ratio(prior_sig_copy, after_sig)), 5)
                        elif after.get("image_unchanged") is True:
                            pdiff = 0.0
                        if had_visual_click and pdiff is not None and pdiff < 0.002 and target_snap_hwnd == view.hwnd:
                            _mark_ocr_escalation(observed_root)
                            escalated_hwnd = observed_root
                        if "_image" in after and after.get("view") in VIEWS:
                            image_key = VIEWS[after["view"]].image_key
                            controls, title = after.get("controls"), after.get("title") or ""
                            if probe and probe(image_key, controls, title) is not None:
                                after.pop("_image")
                                after.update(marks_drawn=False, image_unchanged=True, pixel_diff_ratio=0.0)
                                pdiff = 0.0
                            else:
                                if prior_sig_copy is not None and after_sig is not None and target_snap_hwnd == view.hwnd:
                                    d_roi, d_ratio = compute_dirty_roi(prior_sig_copy, after_sig)
                                    if d_roi is not None:
                                        after["dirty_roi_1000"] = d_roi
                                        after["dirty_ratio"] = d_ratio
                                _record_uploaded_frame(target_snap_hwnd, image_key, controls, title, session=chat_session_id, sig=after_sig)
                        if smart_diff_enabled() and prior_sig_copy is not None and after_sig is not None and target_snap_hwnd == view.hwnd:
                            if dispatched_target_rois:
                                post_local_roi_diff = _compute_local_roi_diff(prior_sig_copy, after_sig, dispatched_target_rois)
                            post_dirty_roi = after.get("dirty_roi_1000")
                            post_dirty_ratio = after.get("dirty_ratio")
                            if post_dirty_roi is None:
                                d_roi, d_ratio = compute_dirty_roi(prior_sig_copy, after_sig)
                                post_dirty_roi = d_roi
                                post_dirty_ratio = d_ratio
                        post_title_or_popup_changed = bool(
                            popup
                            or target_snap_hwnd != view.hwnd
                            or result.get("followed_popup")
                            or popup_self_closed
                            or returned_to_owner
                            or (after.get("title") or "") != (getattr(view, "title", "") or "")
                            or (after.get("popup_hwnd") or None) != (getattr(view, "popup_hwnd", None) or None)
                        )
                        post_uia_changed = (
                            (_controls_fingerprint(view_rows) != _controls_fingerprint(after.get("controls")))
                            if "controls" in after else None
                        )
                        if had_any_click and not click_already_verified and not popup_self_closed and not returned_to_owner:
                            title_or_popup_changed = bool(
                                popup
                                or target_snap_hwnd != view.hwnd
                                or result.get("followed_popup")
                                or (after.get("title") or "") != (getattr(view, "title", "") or "")
                                or (after.get("popup_hwnd") or None) != (getattr(view, "popup_hwnd", None) or None)
                            )
                            uia_changed = post_uia_changed
                            if not title_or_popup_changed and uia_changed is False and pdiff is not None and pdiff < 0.002:
                                effect_evaluated = True
                                result["effect_detected"] = False
                                result["warning"] = "no_visual_or_uia_change"
                                result["effect_check"] = {
                                    "uia_changed": False,
                                    "pixel_diff_ratio": pdiff,
                                    "title_or_popup_changed": False,
                                }
                                after.setdefault("pixel_diff_ratio", pdiff)
                            elif title_or_popup_changed or uia_changed is True or (pdiff is not None and pdiff >= 0.002):
                                effect_evaluated = True
                                result["effect_detected"] = True
                    finally:
                        if after_sig is not None:
                            after_sig.close()
            except Exception as exc:
                snapshot_error = str(exc)[:240]
            finally:
                if prior_sig_copy is not None:
                    prior_sig_copy.close()
        if smart_diff_enabled() and result["ok"] and result.get("phase") == "dispatched" and pre_focus_id is not None:
            post_focus_id = _safe_focus_id(view)
            if post_focus_id is not None and post_focus_id != pre_focus_id:
                post_focus_changed = True
        can_auto_promote = (
            result["ok"]
            and result.get("phase") == "dispatched"
            and ((after is not None and after.get("ok")) or delegate_post_snapshot is not None)
        )
        if can_auto_promote:
            scoped_reasons = []
            smart_reasons = []
            if post_title_or_popup_changed or result.get("followed_window"):
                scoped_reasons.append("title_or_popup_changed")
            if post_uia_changed is True:
                scoped_reasons.append("uia_changed")
            dispatched_pairs = [
                (idx, item, steps[idx] if idx < len(steps) else {})
                for idx, item in enumerate(result["completed"])
                if isinstance(item, dict) and item.get("status") == "dispatched"
            ]
            all_dispatched_scroll_or_move = bool(dispatched_pairs) and all(
                item.get("action") in ("scroll", "move") for _, item, _ in dispatched_pairs
            )
            if smart_diff_enabled() and result.get("effect_detected") is not False:
                if post_focus_changed:
                    smart_reasons.append("focus_changed")
                if post_local_roi_diff is not None and post_local_roi_diff >= 0.008:
                    smart_reasons.append("local_roi_changed")
                elif (
                    all_dispatched_scroll_or_move
                    and (
                        (post_dirty_ratio is not None and float(post_dirty_ratio) >= 0.005)
                        or any(
                            isinstance(item.get("evidence"), dict) and int(item["evidence"].get("changed_pixels") or 0) > 0
                            for _, item, _ in dispatched_pairs
                        )
                    )
                ):
                    smart_reasons.append("scroll_viewport_changed")
                elif (
                    not dispatched_target_rois
                    and post_dirty_roi is not None
                    and post_dirty_ratio is not None
                    and 0.005 <= float(post_dirty_ratio) < 0.65
                ):
                    smart_reasons.append("localized_dirty_roi_changed")
            all_reasons = scoped_reasons + smart_reasons

            def _step_is_l2_or_irreversible(st, item, *, force_visual_tier=False):
                if _is_irreversible_desktop_step(st, item, view):
                    return True
                if not force_visual_tier and (not smart_reasons or scoped_reasons):
                    # Structural UIA/title/popup still respects _is_irreversible_desktop_step;
                    # when promoting via smart_reasons (local ROI / focus) or delegating post-snapshot,
                    # enforce strict L2 visual tier check too!
                    if not smart_reasons:
                        return False
                pt = None
                if isinstance(item, dict) and isinstance(item.get("point_1000"), (list, tuple)) and len(item["point_1000"]) == 2:
                    try:
                        pt = client_point(item["point_1000"], view.size)
                    except Exception:
                        pt = None
                elif isinstance(st, dict) and isinstance(st.get("point_1000"), (list, tuple)) and len(st["point_1000"]) == 2:
                    try:
                        pt = client_point(st["point_1000"], view.size)
                    except Exception:
                        pt = None
                mk = view.marks.get(st.get("mark")) if (isinstance(st, dict) and isinstance(getattr(view, "marks", None), dict)) else None
                live_t = (
                    (after.get("title") if isinstance(after, dict) else None)
                    or live_delegated_title
                    or getattr(view, "title", "")
                    or ""
                )
                tier = _classify_visual_guard_tier(view, step=st, point=pt, mark=mk, live_title=live_t)
                return tier == "L2"

            has_l2_dispatched = any(
                _step_is_l2_or_irreversible(st, item, force_visual_tier=(delegate_post_snapshot is not None))
                for _, item, st in dispatched_pairs
            )
            # Wave 2: Auto-promote non-irreversible L0/L1 actions via UIA/title/popup OR target local-ROI/focus delta.
            # HARD SAFETY GATE: L2 irreversible/outbound/financial/destructive steps are NEVER blind-promoted!
            if all_reasons and dispatched_pairs and not has_l2_dispatched:
                ev_kind = "post_act_structural_delta" if scoped_reasons else "post_act_smart_diff"
                for _, item, _ in dispatched_pairs:
                    item["status"] = "verified"
                    ev = dict(item.get("evidence") or {})
                    ev.update(kind=ev_kind, auto_promoted=True, scoped_delta=list(all_reasons))
                    if post_local_roi_diff is not None:
                        ev["local_roi_diff"] = post_local_roi_diff
                    item["evidence"] = ev
                result["phase"] = _act_batch_phase(result["completed"])
            elif delegate_post_snapshot is not None and result.get("phase") == "dispatched":
                # Pass L2 gate metadata to window-rpc.mjs so delegated visionWorker snapshot can
                # finalize L0/L1 auto-promotion while strictly keeping ALL L2 steps (including visual-tier L2!) blocked.
                has_l2_strict = any(
                    _step_is_l2_or_irreversible(st, item, force_visual_tier=True)
                    for _, item, st in dispatched_pairs
                )
                delegate_post_snapshot["_post_promote_meta"] = {
                    "has_l2_or_irreversible": bool(has_l2_strict),
                    "pre_title": getattr(view, "title", "") or "",
                    "pre_control_count": len(view_rows) if isinstance(view_rows, list) else None,
                    "all_dispatched_scroll_or_move": bool(all_dispatched_scroll_or_move),
                }
        if (result["ok"] and had_any_click and not click_already_verified and not effect_evaluated
                and not popup_self_closed and not returned_to_owner):
            if any(c.get("effect_detected") is False for c in click_items) and not any(c.get("effect_detected") is True for c in click_items):
                result["effect_detected"] = False
                result["warning"] = "no_visual_or_uia_change"
    except _NeedLeaseUpgrade as upg:
        if callable(release_lock):
            try:
                release_lock()
            except Exception:
                pass
        if not result.get("completed") and not result.get("pending_step"):
            if freshly_claimed_receipt:
                try:
                    file.unlink(missing_ok=True)
                except OSError:
                    pass
                try:
                    file.with_suffix(".resume").unlink(missing_ok=True)
                except OSError:
                    pass
            return {
                "ok": False,
                "phase": "lease_upgrade_required",
                "hwnd": hwnd,
                "request_id": args.get("request_id"),
                "_need_lease": list(upg.buckets),
            }
        result.update(
            ok=False,
            phase="waiting_for_foreground",
            reason="lease_upgrade_required",
            remaining=len(steps) - len(result["completed"]),
        )
        persist(file, result, sync=False)
        return {
            "ok": False,
            "phase": "lease_upgrade_required",
            "hwnd": hwnd,
            "request_id": args.get("request_id"),
            "_need_lease": list(upg.buckets),
            "_resume_ticket": file.stem,
        }
    except Exception as exc:
        err_hwnd = view.hwnd if view is not None else hwnd
        err_reason_pre = str(exc).split("：", 1)[0]
        if (err_reason_pre not in {"view_changed", "target_obscured", "target_occluded", "focus_changed", "window_minimized"}
                and any(isinstance(s, dict) and s.get("action") == "click" and any(k in s for k in ("point", "point_1000", "mark")) for s in steps)):
            _mark_ocr_escalation(err_hwnd)
            escalated_hwnd = err_hwnd
        _non_mutating_actions = {"focus", "move", "wait", "read", "extract"}
        has_mutating_completed = any(
            isinstance(c, dict) and str(c.get("action") or "").strip().lower() not in _non_mutating_actions
            for c in result["completed"]
        )
        result.update(ok=False, phase="needs_review" if result.get("pending_step") or has_mutating_completed else "rejected",
                      error=str(exc)[:300])
        reason = str(exc).split("：",1)[0]
        if _element_unavailable(exc):
            reason = "stale_ref"
            result.update(error_code=reason, error="stale_ref：界面刷新了此控件，请按新快照选择目标")
        if isinstance(exc, (NameError, AssertionError)):
            uncertain = bool(result.get("pending_step"))
            result.update(phase="needs_observation" if uncertain else "rejected", reason="window_engine_error",
                          error_code="window_engine_error", remaining=len(steps)-len(result["completed"]),
                          next=("执行器内部出错。本步骤可能已派发，核对目标一次后再决定下一步，勿重复提交。"
                                if uncertain else "执行器内部出错。核对已完成步骤并报告错误原因。"))
            result.pop("resume_ticket", None)
        elif reason == "desktop_locked":
            result.update(
                phase="needs_intervention",
                reason="desktop_locked",
                intervention="desktop_locked",
                needs_intervention=True,
                remaining=len(steps)-len(result["completed"]),
                next="检测到 Windows 已锁屏或处于非交互桌面，已暂停桌面操作。请解锁桌面后重新观察并继续。",
            )
            result.pop("resume_ticket", None)
        elif reason == "background_pattern_unavailable" and not result.get("pending_step"):
            # A foreground grant cannot change a step that explicitly requested background input.
            result.update(phase="needs_observation", reason=reason, remaining=len(steps)-len(result["completed"]),
                          next="保留已完成的步骤。请观察原窗口，优先用剩余目标的控件 ref 或名称 selector 继续；仅有画面时说明需要前台。")
            result.pop("resume_ticket", None)
        elif (flow and reason in {"target_occluded","target_obscured"} and not result.get("pending_step")
                and len(result["completed"])==1 and result["completed"][0].get("flow_stage")=="draft"):
            result.update(phase="waiting_for_foreground",reason=reason,idle_retry=True,resumable=True,
                          next="草稿已核对。遮挡消失后用原请求重新核对目标和草稿，再执行剩余提交。")
        elif reason in {"foreground_wait","foreground_required","user_busy","user_takeover","focus_changed","target_in_use","target_edited"} and not file.with_suffix(".cancel").exists():
            idle_retry=(is_foreground_mode(root) and reason in {"foreground_wait","user_busy","foreground_required","focus_changed","user_takeover","target_in_use"}
                        and not result.get("pending_step") and (prior is None or prior.get("idle_retry") is True))
            result.update(phase="needs_review" if result.get("pending_step") else "waiting_for_foreground",idle_retry=idle_retry,
                          remaining=len(steps)-len(result["completed"]), reason=reason,
                          next=f"已完成 {len(result['completed'])}/{len(steps)} 步。"+(
                              "目标内容已被修改，正在保留你的编辑。" if reason=="target_edited" else
                              "正在保留你使用的窗口，桌面空闲后会自动继续。" if idle_retry else
                              "操作效果待核对，保留现有进度。" if result.get("pending_step") else
                              "可在原会话交还此窗口，剩余按键和点击由助手执行。"))
            if lease and lease.handed and belongs(err_hwnd,gui.GetForegroundWindow()) and reason in {"user_busy","user_takeover","target_in_use"}:
                result["handed_until"]=time.time()+90
                result["handed_tick"]=input_tick()
        elif reason == "elevated_target_requires_admin":
            result.update(
                **_uac_needs_review_fields(
                    exc,
                    completed_count=len(result["completed"]),
                    total_steps=len(steps),
                    resume_ticket=result.get("resume_ticket") or file.stem,
                )
            )
        elif reason in {"desktop_stopped","cancelled","mode_changed"}:
            result.update(phase="stopped",next="原请求已停止，保留已完成步骤。")
        elif reason == "view_changed":
            # P1-34: Always match view.hwnd with view.bounds/title/popup_hwnd (never mix main hwnd with popup bounds!).
            diff = view_diff_dict(
                err_hwnd,
                expected_bounds=view.bounds,
                expected_title=getattr(view, "title", "") or None,
                expected_popup=getattr(view, "popup_hwnd", None),
            )
            if diff:
                result["view_diff"] = diff
        if result["phase"]=="needs_review" and result.get("reason") != "elevated_target_requires_admin":
            pending=result.get("pending_step")
            if pending and pending["index"]<len(steps) and condition_for(steps[pending["index"]],pending):
                result.update(resumable=True,verification_only=True,next="正在只读核对已派发步骤的结果。")
            else:
                observation_needed(result,"effect_unconfirmed")
        if reason=="target_edited":
            observation_needed(result,reason,"目标内容已变化，已保留现有编辑。请重新观察窗口后继续。")
    if result["ok"] or result["phase"] in {"rejected","stopped","needs_intervention"}:
        result.pop("resume_ticket",None)
    stale_target = (result.get("phase") == "rejected" and not result.get("pending_step") and
                    str(result.get("error", "")).split("：", 1)[0] in {"target_obscured", "view_changed", "stale_ref"})
    refresh_target = stale_target and args.get("include_snapshot", True) is not False
    if (not result["ok"] and (args.get("include_snapshot") == "on_error" or refresh_target)
            and after is None and delegate_post_snapshot is None
            and gui.IsWindow(observed_root) and not gui.IsIconic(observed_root)):
        try:
            err_opts = {
                k: args[k]
                for k in ("use_vision", "use_ocr", "use_icons", "region_1000", "high_res", "resolution", "_prefer_wgc")
                if k in args
            }
            if refresh_target:
                require(view.hwnd == observed_root and identity(observed_root) == view.instance,
                        "window_changed：原窗口身份已变化")
                err_opts.setdefault("use_vision", False)
                err_opts.setdefault("use_ocr", False)
                result["next"] = "目标位置已变，本批尚未派发。按本次快照重新选择控件继续。"
            if err_opts.get("use_ocr") is not False and _consume_ocr_escalation(observed_root):
                err_opts["_auto_escalate_ocr"] = True
            after, delegate_post_snapshot = _snapshot_or_delegate(
                observed_root,
                err_opts,
                chat_session_id=chat_session_id,
            )
        except Exception as exc:
            snapshot_error = str(exc)[:240]
    persist(file, result)
    if "resume_ticket" not in result:
        file.with_suffix(".resume").unlink(missing_ok=True)
    extra = {"_ocr_escalate_hwnd": escalated_hwnd} if escalated_hwnd is not None else {}
    if delegate_post_snapshot is not None:
        return {**result, **extra, "_delegate_post_snapshot": delegate_post_snapshot}
    if after is not None:
        return {**result, **extra, "snapshot": after}
    if snapshot_error:
        return {**result, **extra, "snapshot_error": snapshot_error}
    return {**result, **extra} if extra else result


def continue_request(ticket, gesture=None, *, automatic=False, manual_step_completed=False, node_leased=False, held_leases=(), lease_id=None, skip_focus_restore=False):
    """Only the extension's native handoff control may grant cross-window foreground."""
    require(isinstance(ticket,str) and re.fullmatch(r"[a-f0-9]{64}",ticket), "无效的窗口续作编号")
    base = Path(os.environ.get("GEMINI_OFFICE_STATE", ROOT / "office-jobs")) / ".window-actions"
    file = base / (ticket+".json")
    require(file.is_file(), "原窗口请求不存在")
    view = None
    try:
        with window_writer(read_receipt(file).get("hwnd"), node_leased=bool(node_leased)) as acquired:
            require(acquired,"desktop_busy：正在核对另一项桌面动作")
            result = read_receipt(file)
            if result.get("resume_ticket") != ticket:
                return result
            root = control_root()
            handoff = file.with_suffix(".handoff")
            def stop_original():
                result.update(ok=False,phase="stopped",next="此请求已停止，已完成的动作保留。")
                result.pop("resume_ticket",None)
                persist(file,result)
                file.with_suffix(".resume").unlink(missing_ok=True)
                return result
            if file.with_suffix(".cancel").exists() or is_stop_requested(root):
                return stop_original()
            try:
                saved=json.loads(file.with_suffix(".resume").read_text("utf8"))
            except (FileNotFoundError,ValueError):
                return finish_record(file,observation_needed(result,"checkpoint_unavailable"))
            if list(revision(root))!=saved["revision"] or mode(root)=="readonly":
                return stop_original()
            args = saved["args"]
            if "observation_session" in saved:
                args = {**args, "_chat_session_id": saved["observation_session"]}
            hwnd, steps = args["hwnd"], args["steps"]
            is_plan_resume = bool(saved.get("plan_uac_pause") or args.get("action") == "run_plan")
            if is_plan_resume:
                expected_sig = hashlib.sha256(
                    json.dumps(
                        ["run_plan", args.get("view"), steps, args.get("context_invariant"), args.get("assert_context")],
                        ensure_ascii=False,
                        sort_keys=True,
                    ).encode()
                ).hexdigest()
            else:
                expected_sig = hashlib.sha256(
                    json.dumps([args.get("view"), steps], ensure_ascii=False, sort_keys=True).encode()
                ).hexdigest()
            require(receipt_file(hwnd,args["request_id"],args.get("_chat_session_id"))==file and result["signature"]==expected_sig,
                    "request_changed：原窗口请求不一致")
            uac_paused = (
                result.get("phase") == "needs_review"
                and result.get("reason") == "elevated_target_requires_admin"
            )
            uac_gesture = (
                isinstance(gesture, dict)
                and gesture.get("uac_completed") is True
                and "source" not in gesture
            )
            if uac_gesture:
                manual_step_completed = True
                gesture = None
            if automatic and uac_paused:
                return result
            same_grant = (result.get("handed_until",0)>time.time() and result.get("handed_tick") is not None
                          and result["handed_tick"]==input_tick() and belongs(hwnd,gui.GetForegroundWindow()))
            remaining=steps[len(result["completed"]):]
            can_borrow=bool(result.get("idle_retry") and is_foreground_mode(root) and not result.get("pending_step"))
            if automatic and not same_grant and not can_borrow and not result.get("pending_step") and remaining:
                first=remaining[0]
                if first.get("action")!="wait" and (first.get("route")=="foreground" or
                        not any(key in first for key in ("ref","selector","mark"))):
                    if result.pop("handed_until",None) is not None: persist(file,result)
                    return result
            def check():
                require(not file.with_suffix(".cancel").exists() and not is_stop_requested(root)
                        and list(revision(root))==saved["revision"],"cancelled：原请求已停止或授权已变化")
            try:
                if result.get("application_entry"):
                    return open_desktop_entry(file,result,args,result["application_entry"],check,reconcile=True)
                # A pending submit still needs to bind and read the original field, including a first-step ref.
                view = window_checkpoint.restore(saved["view"], [] if is_plan_resume else (steps if args.get("input_flow") else remaining))
                check_surface(hwnd,view.instance[1],write=True)
                check_integrity(hwnd)
            except Exception as exc:
                if file.with_suffix(".cancel").exists() or list(revision(root))!=saved["revision"]: return stop_original()
                if _is_elevated_uac_error(exc):
                    result.update(
                        **_uac_needs_review_fields(
                            exc,
                            completed_count=len(result["completed"]),
                            total_steps=len(steps),
                            resume_ticket=ticket,
                            plan=is_plan_resume,
                        )
                    )
                    persist(file, result)
                    return result
                result["error"]=str(exc)[:240]
                return finish_record(file,observation_needed(result,"target_changed"))
            if uac_paused and manual_step_completed and remaining:
                done_step = remaining[0]
                step_entry = {
                    "action": done_step.get("action") or done_step.get("op") or "click",
                    "status": "verified",
                    "via": "manual_uac_review",
                    "manual_completed": True,
                }
                if is_plan_resume and done_step.get("op"):
                    step_entry["op"] = done_step["op"]
                if step_entry["action"] == "wait" and not {"expect", "observed_field"}.intersection(done_step):
                    # Acknowledging a timer manually does not verify any UI effect.
                    step_entry.update(status="waited", dispatched=False)
                result["completed"].append(step_entry)
                remaining = steps[len(result["completed"]):]
                if not remaining:
                    for stale_key in ("error", "error_code", "reason", "requires_manual_click", "uac_elevation", "resume_ticket"):
                        result.pop(stale_key, None)
                    result.update(
                        ok=True,
                        phase=(_plan_batch_phase if is_plan_resume else _act_batch_phase)(result["completed"]),
                        resumable=False,
                        remaining=0,
                        next="已完成手动提权操作，本批桌面步骤已全部完成。",
                    )
                    persist(file, result)
                    file.with_suffix(".resume").unlink(missing_ok=True)
                    return result
            if result.get("pending_step"):
                index = result["pending_step"]["index"]
                require(index == len(result["completed"]),"原步骤序号不一致")
                step = steps[index]
                condition = condition_for(step,result["pending_step"])
                if not condition:
                    try:
                        entry=desktop_entry(view,steps) if index==0 else None
                        if entry: return open_desktop_entry(file,result,args,entry,check,reconcile=True)
                    except Exception as exc:
                        if file.with_suffix(".cancel").exists() or list(revision(root))!=saved["revision"]: return stop_original()
                        result["error"]=str(exc)[:240]
                    return finish_record(file,observation_needed(result,"effect_unconfirmed"))
                try:
                    def observe_guard():
                        check()
                        view.check()
                    flow_stage=step.get("_flow_stage")
                    if flow_stage:
                        evidence=verify_flow(view,steps[0]["_flow_spec"],flow_stage,result,observe_guard)
                    else:
                        evidence = expected(view,condition,observe_guard)
                except (ValueError,COMError) as exc:
                    if file.with_suffix(".cancel").exists() or list(revision(root))!=saved["revision"]: return stop_original()
                    if step.get("_flow_stage") and str(exc).startswith("expectation_timeout"):
                        result.update(ok=False,phase="needs_review",resumable=True,verification_only=True,
                                      next="原步骤仍在等目标回执。可按原编号继续只读核对。")
                        return finish_record(file,result)
                    return finish_record(file,observation_needed(result,"postcondition_unconfirmed"))
                weak_visual=condition.get("visual_change") and "region_1000" not in condition
                confirmed={"action":step["action"],"status":"dispatched" if weak_visual else "verified","dispatched":True,
                           "target":result["pending_step"].get("target",{}),"evidence":evidence}
                if flow_stage:
                    confirmed["flow_stage"]=flow_stage
                    if flow_stage=="draft" and "flow_field_digest" in result:
                        confirmed.update(field=result["flow_field"]["control_id"],sha256=result["flow_field_digest"],
                                         characters=len(steps[0]["_flow_spec"]["value"]))
                result["completed"].append(confirmed)
                result.pop("pending_step")
            if gesture:
                require(gesture["source"]==gui.GetForegroundWindow() and same_gesture(gesture["input_tick"],gesture.get("point")),
                        "foreground_wait：交还后发生了其他输入，保留用户前台")
                persist(handoff, {**gesture,"target":hwnd,"until":time.time()+10})
            try:
                exec_args = dict(args)
                if node_leased:
                    exec_args["_node_leased"] = True
                    exec_args["_held_leases"] = list(held_leases)
                if lease_id:
                    exec_args["_lease_id"] = lease_id
                if skip_focus_restore:
                    exec_args["_skip_focus_restore"] = True
                if is_plan_resume:
                    return run_plan(
                        hwnd,
                        {**exec_args, "steps": remaining},
                        file,
                        view_override=view,
                        prior_completed=result["completed"],
                        prior_sends=int(result.get("sends_dispatched") or 0),
                        resume_signature=result["signature"],
                        already_locked=True,
                    )
                return perform(hwnd,exec_args,file,steps,result["signature"],prior=result,view=view,
                               background_only=automatic and not (same_grant or can_borrow),
                               continued_tick=result.get("handed_tick") if same_grant else None)
            finally:
                handoff.unlink(missing_ok=True)
    finally:
        if view and view.signature is not None:
            view.signature.close()


def _plan_read_context(view, spec):
    """Read text from a scoped region_1000, selector/ref, or window title for run_plan invariant checks."""
    if not isinstance(spec, dict):
        return gui.GetWindowText(view.hwnd) or ""
    if "region_1000" in spec:
        text, _ = flow_text_read(view, {"region_1000": spec["region_1000"]})
        return text
    if "selector" in spec or "ref" in spec:
        src = {"selector": spec["selector"]} if "selector" in spec else {"ref": spec["ref"]}
        text, _ = flow_text_read(view, src)
        return text
    return gui.GetWindowText(view.hwnd) or ""


def _plan_eval_assert_context(view, spec):
    """Evaluate an assert_context invariant using Dual-Track Tier-A / Tier-S matching."""
    expected = spec.get("text_exact") if "text_exact" in spec else spec.get("text_fuzzy", spec.get("text", ""))
    exact_flag = ("text_exact" in spec) or bool(spec.get("exact"))
    min_sim = float(spec.get("min_similarity", 0.85 if "text_fuzzy" in spec else 0.92))
    observed = _plan_read_context(view, spec)
    ok, score, tier = ocr_match_detail(observed, expected, exact=exact_flag, min_similarity=min_sim, allow_substring=True)
    return ok, observed, expected, score, tier


def _plan_resolve_ocr_near(view, ocr_spec):
    """Find a point_1000 matching ocr_near={text, region_1000?} from view.marks or live scoped OCR."""
    needle = str((ocr_spec or {}).get("text") or "").strip()
    require(bool(needle), "ocr_near 需要非空文字")
    reg = ocr_spec.get("region_1000")
    reg_px = pixel_region(reg, view.size) if reg is not None else None
    exact_flag = bool(ocr_spec.get("exact"))
    min_sim = float(ocr_spec.get("min_similarity", 0.85))
    # 1. Check cached marks first (0ms).
    for m in (view.marks or {}).values():
        if not isinstance(m, dict) or not m.get("rect"):
            continue
        if reg_px is not None and not contains(reg_px, center(m["rect"])):
            continue
        if match_ocr_text(m.get("text") or "", needle, exact=exact_flag, min_similarity=min_sim, allow_substring=True):
            return normalized(center(m["rect"]), view.size)
    # 2. Live scoped OCR fallback.
    require(ocr_allowed(), "ocr_disallowed：需要视觉工作进程定位 ocr_near 目标")
    from document_ocr import ocr_lines
    import numpy as np
    frame, _, masks = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=0.5, instance=view.instance, for_export=False)
    with frame:
        box = reg_px if reg_px is not None else (0, 0, frame.width, frame.height)
        with frame.crop(box) as crop:
            pixels = np.ascontiguousarray(np.asarray(crop.convert("RGB"))[:, :, ::-1])
        for x1, y1, x2, y2, text in ocr_lines(pixels):
            if match_ocr_text(text, needle, exact=exact_flag, min_similarity=min_sim, allow_substring=True):
                abs_rect = (box[0] + x1, box[1] + y1, box[0] + x2, box[1] + y2)
                if any(contains(mask, center(abs_rect)) for mask in masks):
                    continue
                return normalized(center(abs_rect), view.size)
    raise ValueError(f"target_not_found：未找到文字目标 {needle!r}")


def _plan_capture_diagnostic(view, *, prior_sig=None):
    """Capture a safe diagnostic screenshot + optional dirty_roi_1000 on plan mismatch/abort."""
    try:
        frame, backend, _ = checked_frame(view.hwnd, view.bounds, view.root, instance=view.instance, for_export=True, reuse_before=False)
        with frame:
            cur_sig = fingerprint(frame)
            try:
                d_roi = None
                if prior_sig is not None:
                    d_roi, _ = compute_dirty_roi(prior_sig, cur_sig)
                img_size, img_obj = encoded_frame(frame, [], resolution="standard")
                out = {"capture_backend": backend, "image_size": img_size, "_image": img_obj}
                if d_roi is not None:
                    out["dirty_roi_1000"] = d_roi
                return out
            finally:
                cur_sig.close()
    except Exception as exc:
        return {"snapshot_error": str(exc)[:200]}


def _plan_run_with_occlusion(fn, view, guard, on_occlusion):
    """Run a step callable, retrying locally on target_occluded/target_obscured when on_occlusion is set."""
    cfg = on_occlusion if isinstance(on_occlusion, dict) else {}
    wait_ms = int(cfg.get("wait_clear_ms", 0) or 0)
    auto_raise = bool(cfg.get("auto_raise", False))
    deadline = time.monotonic() + max(0, min(10000, wait_ms)) / 1000.0
    retries = 0
    while True:
        try:
            return fn(), retries
        except ValueError as exc:
            reason = str(exc).split("：", 1)[0]
            if reason not in {"target_occluded", "target_obscured"} or wait_ms <= 0 or time.monotonic() >= deadline:
                raise
            retries += 1
            guard()
            if auto_raise and gui.IsWindow(view.hwnd) and not is_hung_window(view.hwnd):
                try:
                    gui.SetWindowPos(
                        view.hwnd, win32con.HWND_TOP, 0, 0, 0, 0,
                        win32con.SWP_NOMOVE | win32con.SWP_NOSIZE | win32con.SWP_NOACTIVATE
                        | win32con.SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS,
                    )
                except Exception:
                    pass
            time.sleep(min(0.08, max(0.01, deadline - time.monotonic())))


def _plan_verify_delta(view, expect_delta, before_sig, before_text, before_input, last_input_spec, guard):
    """Locally verify submit effect via new_text_fuzzy, pixel delta (dirty_roi_1000), or input cleared."""
    if not isinstance(expect_delta, dict) or not expect_delta:
        return True, {"kind": "none"}
    timeout_ms = max(100, min(8000, int(expect_delta.get("timeout_ms", 2500))))
    deadline = time.monotonic() + timeout_ms / 1000.0
    chat_reg = expect_delta.get("chat_region_1000") or expect_delta.get("region_1000")
    chat_sel = expect_delta.get("selector")
    wanted = expect_delta.get("new_text_exact") if "new_text_exact" in expect_delta else expect_delta.get("new_text_fuzzy", expect_delta.get("new_text"))
    exact_flag = ("new_text_exact" in expect_delta) or bool(expect_delta.get("exact"))
    min_sim = float(expect_delta.get("min_similarity", 0.85 if "new_text_fuzzy" in expect_delta else 0.92))
    or_input_cleared = bool(expect_delta.get("or_input_cleared"))
    base_count = count_ocr_matches(before_text or "", wanted, exact=exact_flag, min_similarity=min_sim) if wanted else 0
    last_roi = None
    last_ratio = 0.0
    while True:
        guard()
        text_matched = False
        input_cleared = False
        pixel_changed = False
        if wanted:
            try:
                spec = {"region_1000": chat_reg} if chat_reg is not None else ({"selector": chat_sel} if chat_sel else {})
                if spec:
                    after_text = _plan_read_context(view, spec)
                    cur_count = count_ocr_matches(after_text, wanted, exact=exact_flag, min_similarity=min_sim)
                    if cur_count > base_count or (base_count == 0 and match_ocr_text(after_text, wanted, exact=exact_flag, min_similarity=min_sim, allow_substring=True)):
                        text_matched = True
            except Exception:
                pass
        if or_input_cleared and not text_matched:
            inp_spec = None
            if expect_delta.get("input_region_1000"):
                inp_spec = {"region_1000": expect_delta["input_region_1000"]}
            elif expect_delta.get("input_selector"):
                inp_spec = {"selector": expect_delta["input_selector"]}
            elif isinstance(last_input_spec, dict):
                inp_spec = last_input_spec
            if inp_spec:
                try:
                    cur_inp = _plan_read_context(view, inp_spec).strip()
                    if not cur_inp and (before_input is None or bool(before_input.strip())):
                        input_cleared = True
                except Exception:
                    pass
        if before_sig is not None:
            try:
                frame, _, _ = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=0.5, instance=view.instance, for_export=False)
                with frame, fingerprint(frame) as now_sig:
                    if chat_reg is not None:
                        crop_box = pixel_region(chat_reg, now_sig.size)
                        with before_sig.crop(crop_box) as a_c, now_sig.crop(crop_box) as b_c:
                            last_ratio = grid_diff_ratio(a_c, b_c)
                    else:
                        last_ratio = grid_diff_ratio(before_sig, now_sig)
                    d_roi, _ = compute_dirty_roi(before_sig, now_sig)
                    if d_roi is not None:
                        last_roi = d_roi
                    if last_ratio >= 0.005:
                        pixel_changed = True
            except Exception:
                pass
        if text_matched or input_cleared or (not wanted and pixel_changed):
            ev = {
                "kind": "expect_delta",
                "text_matched": text_matched,
                "input_cleared": input_cleared,
                "pixel_changed": pixel_changed,
                "pixel_diff_ratio": round(last_ratio, 5),
            }
            if last_roi is not None:
                ev["dirty_roi_1000"] = last_roi
            return True, ev
        if time.monotonic() >= deadline:
            ev = {
                "kind": "expect_delta_timeout",
                "text_matched": False,
                "input_cleared": False,
                "pixel_changed": pixel_changed,
                "pixel_diff_ratio": round(last_ratio, 5),
            }
            if last_roi is not None:
                ev["dirty_roi_1000"] = last_roi
            return False, ev
        time.sleep(0.08)


def run_plan(hwnd, args, file=None, *, view_override=None, approved=None, prior_completed=None, prior_sends=0, resume_signature=None, already_locked=False):
    """Local Declarative Micro-Plan Engine (CUA v3): executes try_targets, else_branch,
    on_occlusion local wait/raise, MANDATORY pre-commit assert_context gate, window_review
    (login/finance/destructive), idempotent receipt_file replay, refreshed view, and expect_delta verification."""
    steps = args.get("steps")
    require(isinstance(steps, list) and 1 <= len(steps) <= 32 and all(isinstance(s, dict) for s in steps),
            "run_plan 需要 1 至 32 个步骤")
    chat_session_id = args.get("_chat_session_id") if isinstance(args.get("_chat_session_id"), str) else None
    plan_id = str(args.get("plan_id") or args.get("request_id") or f"plan-{int(time.time()*1000)}")[:80]
    req_id = str(args.get("request_id") or plan_id)
    on_occlusion = args.get("on_occlusion") if isinstance(args.get("on_occlusion"), dict) else None
    return_obs = args.get("return_observation", "dirty_roi_on_error")
    signature = resume_signature or hashlib.sha256(
        json.dumps(
            ["run_plan", args.get("view"), steps, args.get("context_invariant"), args.get("assert_context")],
            ensure_ascii=False,
            sort_keys=True,
        ).encode()
    ).hexdigest()

    if file is not None and resume_signature is None:
        if file.exists():
            return replay(file, signature, chat_session_id)
        archived = window_history.archived(file.parent, ticket=file.stem)
        if archived:
            check_receipt_session(archived, chat_session_id)
            require(archived.get("signature") == signature, "原 request_id 的目标或步骤已改变")
            return {**archived, "replayed_receipt": True}

    root = control_root()
    plan_policy = effective_policy_v2(root)
    plan_bypassed_gates = []
    initial = revision(root)
    until = time.monotonic() + max(5.0, min(120.0, float(args.get("timeout_s", 30.0))))

    def guard():
        require(not is_stop_requested(root), "desktop_stopped：用户已急停")
        require(initial == revision_cached(root, 0.04) and mode(root) != "readonly", "mode_changed：当前权限不允许继续写入")
        if file is not None:
            require(not file.with_suffix(".cancel").exists(), "cancelled：此请求已取消")
        require(time.monotonic() < until, "deadline：已到微计划执行时限")

    guard()
    view = view_override
    if view is None:
        if args.get("view"):
            view = resolve_view(hwnd, args.get("view"), [])
        else:
            view = direct_view(hwnd)

    owner_hash_pre = (
        hashlib.sha256(chat_session_id.encode()).hexdigest()
        if chat_session_id and chat_session_id != "default"
        else None
    )

    def _pause_plan_uac(exc, completed_so_far, dispatched_count=0):
        total_plan_steps = len(completed_so_far) + len(steps) if prior_completed else len(steps)
        res = {
            "plan_id": plan_id,
            "request_id": req_id,
            "hwnd": view.hwnd,
            "window_instance": list(view.instance),
            "signature": signature,
            "sends_dispatched": dispatched_count,
            "completed": list(completed_so_far),
            "total_steps": total_plan_steps,
            **_uac_needs_review_fields(
                exc,
                completed_count=len(completed_so_far),
                total_steps=total_plan_steps,
                resume_ticket=file.stem if file is not None else None,
                plan=True,
            ),
        }
        if owner_hash_pre:
            res["owner_session"] = owner_hash_pre
        if file is not None:
            bind_request(file, view.hwnd, req_id, owner_hash_pre)
            if resume_signature is None:
                clean_plan_args = {k: v for k, v in args.items() if not k.startswith("_")}
                clean_plan_args["action"] = "run_plan"
                clean_plan_args["hwnd"] = view.hwnd
                clean_plan_args["request_id"] = req_id
                clean_plan_args["steps"] = steps
                saved_cp = {
                    "args": clean_plan_args,
                    "view": window_checkpoint.capture(view, []),
                    "revision": list(initial),
                    "plan_uac_pause": True,
                }
                if chat_session_id:
                    saved_cp["observation_session"] = chat_session_id
                persist(file.with_suffix(".resume"), saved_cp)
            persist(file, res)
        return res

    try:
        check_surface(view.hwnd, view.instance[1], write=True)
        check_integrity(view.hwnd)
    except ValueError as exc:
        if _is_elevated_uac_error(exc):
            return _pause_plan_uac(exc, list(prior_completed or []), 0)
        raise

    # Wire window_review (login / finance / destructive) BEFORE any plan step executes!
    from window_review import destructive_context, financial_context, hold, login, review_required
    view_rows = getattr(view, "saved_rows", None) or [n.row for n in view.nodes.values()]
    login_masks = view.masks
    if login_masks is None and view_override is not None and (view.root is None or type(view.root).__module__.startswith("unittest.mock")):
        login_masks = ()
    auth = login(view.hwnd, view.instance, view.root, view.bounds, view_rows, masks=login_masks, ctrl_root=root)
    if auth:
        return auth
    review_steps = _flatten_plan_steps_for_review(steps, view)
    approved_kind = None
    payment = (
        financial_context(view, review_steps, root=root, check_mode=(approved is None))
        if review_steps and (approved is not None or review_required("finance", root))
        else None
    )
    if approved is not None:
        if payment and payment[2] and payment[0] == approved:
            approved_kind = "finance"
        else:
            destructive = destructive_context(view, review_steps, root=root, check_mode=False) if review_steps else None
            if destructive and destructive[2] and destructive[0] == approved:
                approved_kind = "destructive"
        require(approved_kind is not None, "操作对象、金额或上下文信息已经变化")
    elif payment:
        proof, summary, supported = payment
        clean_plan_args = {k: v for k, v in args.items() if not k.startswith("_")}
        clean_plan_args["action"] = "run_plan"
        clean_plan_args["request_id"] = req_id
        if chat_session_id:
            clean_plan_args["_chat_session_id"] = chat_session_id
        def _dispatch_finance(confirmed):
            require(initial == revision(root), "本机权限已经变化，请重新观察")
            return run_plan(hwnd, {**args, "include_snapshot": False}, file, view_override=view_override, approved=confirmed)
        dispatch_meta = _build_dispatch_meta(view, clean_plan_args, initial, review_steps) if supported else None
        return hold(
            "finance", view.hwnd, view.instance, summary, request=req_id, proof=proof,
            dispatch=_dispatch_finance if supported else None,
            dispatch_meta=dispatch_meta,
        )
    elif review_steps and review_required("destructive", root):
        destructive = destructive_context(view, review_steps, root=root, check_mode=True)
        if destructive:
            proof, summary, supported = destructive
            clean_plan_args = {k: v for k, v in args.items() if not k.startswith("_")}
            clean_plan_args["action"] = "run_plan"
            clean_plan_args["request_id"] = req_id
            if chat_session_id:
                clean_plan_args["_chat_session_id"] = chat_session_id
            def _dispatch_destructive(confirmed):
                require(initial == revision(root), "本机权限已经变化，请重新观察")
                return run_plan(hwnd, {**args, "include_snapshot": False}, file, view_override=view_override, approved=confirmed)
            dispatch_meta = _build_dispatch_meta(view, clean_plan_args, initial, review_steps) if supported else None
            return hold(
                "destructive", view.hwnd, view.instance, summary, request=req_id, proof=proof,
                dispatch=_dispatch_destructive if supported else None,
                dispatch_meta=dispatch_meta,
            )

    completed = list(prior_completed or [])
    sends_dispatched = [int(prior_sends or 0)]
    active_invariant = [args.get("context_invariant") or args.get("assert_context")]
    last_input_spec = [None]
    last_typed_text = [""]
    last_dirty_roi = [None]
    prior_sig = _safe_sig_copy(view.signature)
    receipt_claimed = [bool(resume_signature is not None)]
    owner_hash = (
        hashlib.sha256(chat_session_id.encode()).hexdigest()
        if chat_session_id and chat_session_id != "default"
        else None
    )

    def _persist_plan(rec):
        if file is None or not receipt_claimed[0]:
            return rec
        saved = {
            **rec,
            "request_id": req_id,
            "signature": signature,
            "window_instance": list(view.instance),
        }
        if owner_hash:
            saved["owner_session"] = owner_hash
        persist(file, saved)
        return saved

    def _abort_with_diag(reason, message, *, extra=None):
        res = {
            "ok": False,
            "phase": "aborted",
            "plan_id": plan_id,
            "request_id": req_id,
            "hwnd": view.hwnd,
            "reason": reason,
            "error": message,
            "sends_dispatched": sends_dispatched[0],
            "completed": completed,
        }
        if extra:
            res.update(extra)
        if return_obs is not False:
            diag = _plan_capture_diagnostic(view, prior_sig=prior_sig)
            if diag:
                res["snapshot"] = diag
                if diag.get("dirty_roi_1000"):
                    res["dirty_roi_1000"] = diag["dirty_roi_1000"]
        return _persist_plan(res)

    def _build_step_from_target(target, *, action_name, step_cfg):
        if not isinstance(target, dict):
            raise ValueError("无效的目标候选")
        if "key" in target:
            return {"action": "key", "key": target["key"], "route": target.get("route", step_cfg.get("route", "auto"))}
        built = {"action": action_name, "route": target.get("route", step_cfg.get("route", "auto"))}
        if "selector" in target:
            built["selector"] = target["selector"]
        elif "ref" in target:
            built["ref"] = target["ref"]
        elif "mark" in target:
            built["mark"] = target["mark"]
        elif "ocr_near" in target:
            built["point_1000"] = _plan_resolve_ocr_near(view, target["ocr_near"])
        elif "point_1000" in target:
            built["point_1000"] = target["point_1000"]
        elif "point" in target:
            built["point"] = target["point"]
        elif "region_1000" in target:
            l, t, r, b = target["region_1000"]
            built["point_1000"] = [(l + r) // 2, (t + b) // 2]
        else:
            raise ValueError("目标候选缺少有效定位字段")
        if action_name == "type":
            built["text"] = step_cfg["text"]
            if "replace" in step_cfg:
                built["replace"] = bool(step_cfg["replace"])
        return built

    def _try_dispatch_targets(targets, *, action_name, step_cfg, lease, during):
        last_exc = None
        for idx, cand in enumerate(targets):
            guard()
            try:
                built = _build_step_from_target(cand, action_name=action_name, step_cfg=step_cfg)
                def _run_once():
                    return apply_step(
                        view, built, lease, during,
                        lambda via, ready=None: (guard(), ready() if ready else None),
                        bool(completed), {}, completed[-1] if completed else None,
                    )
                item, occ_retries = _plan_run_with_occlusion(_run_once, view, during, on_occlusion)
                item["target_index"] = idx
                if occ_retries:
                    item["occlusion_retries"] = occ_retries
                return item, cand
            except (ValueError, COMError) as exc:
                reason = str(exc).split("：", 1)[0]
                if reason in {"desktop_stopped", "mode_changed", "cancelled", "deadline", "user_takeover", "protected_field", "elevated_target_requires_admin"}:
                    raise
                last_exc = exc
        raise last_exc or ValueError("target_not_found：所有候选目标均失败")

    def _exec_steps(step_list, lease, during, depth=0):
        require(depth <= 2, "run_plan 分支嵌套过深")
        for step in step_list:
            guard()
            view.check()
            op = str(step.get("op") or step.get("action") or "").strip().lower()
            if op == "assert_context":
                ok, observed, expected, score, tier = _plan_eval_assert_context(view, step)
                if ok:
                    active_invariant[0] = step
                    completed.append({
                        "op": "assert_context", "status": "verified",
                        "expected": expected, "observed": observed[:160],
                        "similarity": score, "tier": tier,
                    })
                    continue
                branch = step.get("else_branch")
                if isinstance(branch, list) and branch:
                    completed.append({
                        "op": "assert_context", "status": "else_branch",
                        "expected": expected, "observed": observed[:160],
                        "similarity": score, "tier": tier,
                    })
                    abort_res = _exec_steps(branch, lease, during, depth=depth + 1)
                    if abort_res is not None:
                        return abort_res
                    continue
                return _abort_with_diag(
                    "context_mismatch",
                    f"context_mismatch：当前上下文 {observed[:80]!r} 与预期 {expected!r} 不符",
                    extra={"expected_context": expected, "observed_context": observed[:160], "similarity": score},
                )

            if op in ("focus_and_type", "type"):
                targets = step.get("try_targets") if isinstance(step.get("try_targets"), list) and step["try_targets"] else [
                    {k: step[k] for k in ("selector", "ref", "mark", "ocr_near", "point_1000", "point", "region_1000", "route") if k in step}
                ]
                item, chosen = _try_dispatch_targets(targets, action_name="type", step_cfg=step, lease=lease, during=during)
                last_typed_text[0] = str(step.get("text") or "")
                if "selector" in chosen:
                    last_input_spec[0] = {"selector": chosen["selector"]}
                elif "region_1000" in chosen:
                    last_input_spec[0] = {"region_1000": chosen["region_1000"]}
                v_draft = step.get("verify_draft")
                if isinstance(v_draft, dict):
                    mode_v = str(v_draft.get("mode", "fuzzy_or_pixel_delta")).lower()
                    v_spec = {k: v_draft[k] for k in ("region_1000", "selector", "ref") if k in v_draft} or last_input_spec[0]
                    if v_spec:
                        try:
                            obs_draft = _plan_read_context(view, v_spec)
                            ok_d, sc_d, tier_d = ocr_match_detail(
                                obs_draft, last_typed_text[0],
                                exact=(mode_v == "exact" or bool(v_draft.get("exact"))),
                                min_similarity=float(v_draft.get("min_similarity", 0.85)),
                                allow_substring=True,
                            )
                            item["draft_verified"] = ok_d
                            item["draft_similarity"] = sc_d
                            item["draft_tier"] = tier_d
                            if not ok_d and mode_v in ("exact", "fuzzy"):
                                return _abort_with_diag(
                                    "draft_mismatch",
                                    f"draft_mismatch：草稿读回 {obs_draft[:80]!r} 与预期不符",
                                    extra={"observed_draft": obs_draft[:160]},
                                )
                        except Exception as exc:
                            if mode_v in ("exact", "fuzzy"):
                                return _abort_with_diag("draft_readback_failed", str(exc)[:200])
                completed.append({**item, "op": op})
                continue

            if op in ("submit_and_verify", "submit", "send") or (op in ("click", "key", "hotkey") and (step.get("commit") is True or step.get("is_send") is True)):
                # Arbitration I (C19): In supervised (require_pre_submit_check=True), missing assert_context
                # hard-aborts with pre_commit_invariant_missing. In autonomous (require_pre_submit_check=False),
                # missing assert_context passes and records _bypassed_gates:["pre_commit_invariant"], while
                # an EXPLICIT assert_context that mismatches STILL zero-popup aborts with screenshot!
                invariant = step.get("pre_commit_assert") or step.get("assert_context") or active_invariant[0]
                if invariant is None:
                    require_pre_submit = bool((plan_policy.get("overrides") or {}).get("require_pre_submit_check", True))
                    if require_pre_submit:
                        if step.get("allow_unverified_send") is not True:
                            return _abort_with_diag(
                                "pre_commit_invariant_missing",
                                "pre_commit_invariant_missing：发送/提交前缺少必选的接收人或目标上下文断言(assert_context)，已拒绝盲发",
                            )
                    elif "pre_commit_invariant" not in plan_bypassed_gates:
                        plan_bypassed_gates.append("pre_commit_invariant")
                else:
                    try:
                        ok_pre, obs_pre, exp_pre, sc_pre, tier_pre = _plan_eval_assert_context(view, invariant)
                    except Exception as exc:
                        return _abort_with_diag(
                            "pre_commit_target_mismatch",
                            f"pre_commit_target_mismatch：提交前上下文核验失败：{str(exc)[:160]}",
                        )
                    if not ok_pre:
                        return _abort_with_diag(
                            "pre_commit_target_mismatch",
                            f"pre_commit_target_mismatch：提交前检测到目标/接收人已变为 {obs_pre[:80]!r}（预期 {exp_pre!r}），已安全中止（0次发送）",
                            extra={"expected_context": exp_pre, "observed_context": obs_pre[:160], "similarity": sc_pre, "tier": tier_pre},
                        )

                exp_delta = step.get("expect_delta") if isinstance(step.get("expect_delta"), dict) else None
                before_sig = None
                before_text = ""
                before_input = None
                if exp_delta:
                    try:
                        bf, _, _ = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=0.5, instance=view.instance, for_export=False)
                        with bf:
                            before_sig = fingerprint(bf)
                    except Exception:
                        before_sig = None
                    chat_reg = exp_delta.get("chat_region_1000") or exp_delta.get("region_1000")
                    chat_sel = exp_delta.get("selector")
                    if chat_reg is not None or chat_sel:
                        try:
                            before_text = _plan_read_context(view, {"region_1000": chat_reg} if chat_reg is not None else {"selector": chat_sel})
                        except Exception:
                            before_text = ""
                    if exp_delta.get("or_input_cleared") and last_input_spec[0]:
                        try:
                            before_input = _plan_read_context(view, last_input_spec[0])
                        except Exception:
                            before_input = last_typed_text[0]

                try:
                    submit_cfg = step.get("submit") if isinstance(step.get("submit"), dict) else step
                    targets = (
                        submit_cfg.get("try_targets")
                        if isinstance(submit_cfg.get("try_targets"), list) and submit_cfg["try_targets"]
                        else [{k: submit_cfg[k] for k in ("selector", "ref", "mark", "ocr_near", "point_1000", "point", "key", "route") if k in submit_cfg}]
                    )
                    default_act = "key" if (op in ("key", "hotkey") or ("key" in targets[0] and len(targets) == 1)) else "click"
                    item, _ = _try_dispatch_targets(targets, action_name=default_act, step_cfg=submit_cfg, lease=lease, during=during)
                    sends_dispatched[0] += 1
                    item["pre_commit_verified"] = invariant is not None
                    if exp_delta:
                        delta_ok, delta_ev = _plan_verify_delta(
                            view, exp_delta, before_sig, before_text, before_input, last_input_spec[0], during
                        )
                        item["evidence"] = delta_ev
                        if delta_ev.get("dirty_roi_1000"):
                            last_dirty_roi[0] = delta_ev["dirty_roi_1000"]
                        item["status"] = "verified" if delta_ok else "unconfirmed"
                        completed.append({**item, "op": op})
                        if not delta_ok:
                            return _abort_with_diag(
                                "expect_delta_timeout",
                                "expect_delta_timeout：已派发提交但未在限定时间内观察到预期变更",
                                extra={"evidence": delta_ev},
                            )
                    else:
                        completed.append({**item, "op": op})
                finally:
                    if before_sig is not None:
                        before_sig.close()
                continue

            if op in ("hotkey", "key"):
                key_name = step.get("key")
                require(isinstance(key_name, str) and bool(key_name.strip()), "hotkey/key 需要有效按键")
                built = {"action": "key", "key": key_name, "route": step.get("route", "auto")}
                if step.get("focused") is True or not any(k in step for k in ("selector", "ref", "mark", "point_1000")):
                    built["focused"] = True
                for k in ("selector", "ref", "mark", "point_1000"):
                    if k in step:
                        built[k] = step[k]
                item, occ_retries = _plan_run_with_occlusion(
                    lambda: apply_step(view, built, lease, during, lambda via, ready=None: (guard(), ready() if ready else None), bool(completed), {}, completed[-1] if completed else None),
                    view, during, on_occlusion,
                )
                if occ_retries:
                    item["occlusion_retries"] = occ_retries
                completed.append({**item, "op": op})
                continue

            if op == "click":
                targets = step.get("try_targets") if isinstance(step.get("try_targets"), list) and step["try_targets"] else [
                    {k: step[k] for k in ("selector", "ref", "mark", "ocr_near", "point_1000", "point", "region_1000", "route") if k in step}
                ]
                item, _ = _try_dispatch_targets(targets, action_name="click", step_cfg=step, lease=lease, during=during)
                completed.append({**item, "op": op})
                continue

            if op == "wait_until":
                t_ms = max(50, min(8000, int(step.get("timeout_ms", 1500))))
                settle_ms = int(step.get("visual_settle_ms", 0) or 0)
                w_deadline = time.monotonic() + t_ms / 1000.0
                if settle_ms > 0:
                    prev_s = None
                    quiet_since = None
                    try:
                        while time.monotonic() < w_deadline:
                            during()
                            try:
                                f, _, _ = checked_frame(view.hwnd, view.bounds, view.root, mask_ttl=0.5, instance=view.instance, for_export=False)
                                with f:
                                    cur_s = fingerprint(f)
                                if prev_s is not None:
                                    diff_r = grid_diff_ratio(prev_s, cur_s)
                                    prev_s.close()
                                    if diff_r < 0.003:
                                        if quiet_since is None:
                                            quiet_since = time.monotonic()
                                        if (time.monotonic() - quiet_since) * 1000.0 >= settle_ms:
                                            prev_s = cur_s
                                            break
                                    else:
                                        quiet_since = None
                                prev_s = cur_s
                            except Exception:
                                break
                            time.sleep(0.05)
                    finally:
                        if prev_s is not None:
                            prev_s.close()
                    completed.append({"op": "wait_until", "status": "verified", "visual_settle_ms": settle_ms})
                else:
                    time.sleep(min(0.25, t_ms / 1000.0))
                    completed.append({"op": "wait_until", "status": "waited"})
                continue

            if op == "wait":
                dur = max(20, min(5000, int(step.get("duration_ms", 100))))
                end_w = time.monotonic() + dur / 1000.0
                while time.monotonic() < end_w:
                    during()
                    time.sleep(min(0.04, max(0.0, end_w - time.monotonic())))
                completed.append({"op": "wait", "status": "waited", "duration_ms": dur})
                continue

            if op in ("scroll", "read", "extract"):
                built = {**step, "action": op}
                built.pop("op", None)
                item = apply_step(view, built, lease, during, lambda via, ready=None: (guard(), ready() if ready else None), bool(completed), {}, completed[-1] if completed else None)
                completed.append({**item, "op": op})
                continue

            raise ValueError(f"run_plan 不支持的操作：{op}")
        return None

    plan_node_leased = bool(args.get("_node_leased"))
    plan_held_leases = tuple(b for b in (args.get("_held_leases") or ()) if isinstance(b, str) and b)
    plan_lease_id = args.get("_lease_id") if isinstance(args.get("_lease_id"), str) else None
    plan_skip_focus_restore = bool(args.get("_skip_focus_restore"))
    try:
        lock_ctx = nullcontext(True) if already_locked else window_writer(view.hwnd, node_leased=plan_node_leased, owner_hwnd=args.get("owner_hwnd"))
        with lock_ctx as acquired:
            if not acquired and file is not None and file.exists():
                return replay(file, signature, chat_session_id)
            require(acquired, "desktop_busy：另一窗口写入正在进行，本计划尚未发出")
            if file is not None and resume_signature is None:
                if file.exists():
                    return replay(file, signature, chat_session_id)
                archived_locked = window_history.archived(file.parent, ticket=file.stem)
                if archived_locked:
                    check_receipt_session(archived_locked, chat_session_id)
                    require(archived_locked.get("signature") == signature, "原 request_id 的目标或步骤已改变")
                    return {**archived_locked, "replayed_receipt": True}
                bind_request(file, view.hwnd, req_id, owner_hash)
                running_rec = {
                    "ok": False,
                    "phase": "running",
                    "plan_id": plan_id,
                    "request_id": req_id,
                    "hwnd": view.hwnd,
                    "window_instance": list(view.instance),
                    "signature": signature,
                    "sends_dispatched": 0,
                    "completed": [],
                }
                if owner_hash:
                    running_rec["owner_session"] = owner_hash
                try:
                    persist(file, running_rec, first=True, sync=False)
                except FileExistsError:
                    return replay(file, signature, chat_session_id)
                receipt_claimed[0] = True
            with LazyInputWatch(root, require_hotkey=True) as watch:
                lease = FocusLease(
                    view.hwnd, root, watch, guard, observed=view.foreground_sample,
                    lease_id=plan_lease_id, skip_focus_restore=plan_skip_focus_restore,
                )
                lease.node_leased = plan_node_leased
                lease.held_leases = plan_held_leases
                def during():
                    if lease.activated:
                        lease.guard()
                    else:
                        guard()
                try:
                    abort_res = _exec_steps(steps, lease, during, depth=0)
                    if abort_res is not None:
                        return abort_res
                finally:
                    try:
                        lease.close(not watch.activity.is_set())
                    except Exception:
                        pass
        out = {
            "ok": True,
            "phase": _plan_batch_phase(completed),
            "plan_id": plan_id,
            "request_id": req_id,
            "hwnd": view.hwnd,
            "sends_dispatched": sends_dispatched[0],
            "completed": completed,
            "policy_mode": plan_policy.get("mode"),
        }
        if plan_bypassed_gates:
            out["_bypassed_gates"] = list(plan_bypassed_gates)
        if last_dirty_roi[0] is not None:
            out["dirty_roi_1000"] = last_dirty_roi[0]
        if args.get("include_snapshot") is not False and gui.IsWindow(view.hwnd) and not gui.IsIconic(view.hwnd):
            try:
                if identity(view.hwnd) == view.instance:
                    refreshed = snapshot(view.hwnd, {"use_vision": False, "use_ocr": False, "use_icons": False})
                    if isinstance(refreshed, dict) and refreshed.get("ok") and refreshed.get("view"):
                        save_cached_view(refreshed["view"], chat_session_id)
                        out["view"] = refreshed["view"]
                        if args.get("include_snapshot") in (True, "always"):
                            out["snapshot"] = refreshed
            except Exception:
                pass
        saved_out = _persist_plan(out)
        if file is not None:
            file.with_suffix(".resume").unlink(missing_ok=True)
        return saved_out
    except _NeedLeaseUpgrade as upg:
        if not completed and sends_dispatched[0] == 0:
            if file is not None and receipt_claimed[0] and resume_signature is None:
                try:
                    file.unlink(missing_ok=True)
                except OSError:
                    pass
                try:
                    file.with_suffix(".resume").unlink(missing_ok=True)
                except OSError:
                    pass
            return {
                "ok": False,
                "phase": "lease_upgrade_required",
                "plan_id": plan_id,
                "request_id": req_id,
                "hwnd": view.hwnd,
                "_need_lease": list(upg.buckets),
            }
        paused_rec = {
            "ok": False,
            "phase": "waiting_for_foreground",
            "reason": "lease_upgrade_required",
            "plan_id": plan_id,
            "request_id": req_id,
            "hwnd": view.hwnd,
            "window_instance": list(view.instance),
            "signature": signature,
            "sends_dispatched": sends_dispatched[0],
            "completed": list(completed),
        }
        if owner_hash:
            paused_rec["owner_session"] = owner_hash
        if file is not None:
            bind_request(file, view.hwnd, req_id, owner_hash)
            if resume_signature is None:
                clean_plan_args = {k: v for k, v in args.items() if not k.startswith("_")}
                clean_plan_args["action"] = "run_plan"
                clean_plan_args["hwnd"] = view.hwnd
                clean_plan_args["request_id"] = req_id
                clean_plan_args["steps"] = steps
                saved_cp = {
                    "args": clean_plan_args,
                    "view": window_checkpoint.capture(view, []),
                    "revision": list(initial),
                    "plan_lease_upgrade": True,
                }
                if chat_session_id:
                    saved_cp["observation_session"] = chat_session_id
                persist(file.with_suffix(".resume"), saved_cp)
            paused_rec["resume_ticket"] = file.stem
            persist(file, paused_rec)
            return {
                **paused_rec,
                "_need_lease": list(upg.buckets),
                "_resume_ticket": file.stem,
            }
        return {
            **paused_rec,
            "_need_lease": list(upg.buckets),
        }
    except Exception as exc:
        if _is_elevated_uac_error(exc):
            return _pause_plan_uac(exc, completed, sends_dispatched[0])
        reason = str(exc).split("：", 1)[0]
        return _abort_with_diag(reason or "plan_failed", str(exc)[:300])
    finally:
        if prior_sig is not None:
            prior_sig.close()
        if file is not None:
            try:
                window_history.expire(file.parent, max_items=16)
            except Exception:
                pass


_WINDOW_RESELECT = '按目标名称用 windows.Window(action="list", match=目标名称) 查当前窗口。勿恢复或重试失效的 hwnd。'
_WINDOW_ACTION_HELP = (
    '只读观察用 action="snapshot" 和 hwnd。交互用 action="act"、hwnd、request_id 和 steps。'
    '确需激活窗口时用 steps=[{"action":"focus"}]。'
)


def _observe_focus_request(hwnd, args):
    # Never reinterpret a step, a second target or a view constraint as a bare window request.
    metadata = {"request_id", "run_id", "_chat_session_id", "_browser_instance"}
    visual = {"use_vision", "use_ocr", "use_icons"}
    require(type(hwnd) is int and 0 < hwnd < 2**53 and hwnd.bit_length() <= ctypes.sizeof(ctypes.c_void_p) * 8,
            "顶层 focus 未执行，需要有效的 hwnd。" + _WINDOW_RESELECT + _WINDOW_ACTION_HELP)
    require(not args.keys() - ({"action", "hwnd", "_prefer_wgc"} | metadata | visual)
            and all(isinstance(args[k], str) for k in metadata & args.keys())
            and ("request_id" not in args or re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", args["request_id"]))
            and type(args.get("_prefer_wgc", False)) is bool
            and all(args[k] is False for k in visual & args.keys()),
            "focus 不是顶层窗口操作，未执行任何步骤。" + _WINDOW_ACTION_HELP)
    # Use the regular identity, surface and UIA checks, without frame capture or OCR escalation.
    session = args.get("_chat_session_id")
    snap = snapshot(hwnd, {"use_vision": False, "use_ocr": False, "use_icons": False, "_chat_session_id": session})
    require("_image" not in snap and not snap.get("_delegate_vision"), "只读控件观察不可用，未执行 focus。")
    result = {**snap, "requested_action": "focus", "action": "snapshot", "focus_performed": False, "input_dispatched": False}
    if snap.get("ok"):
        require(snap.get("hwnd") == hwnd and snap.get("view"), "window_changed：无法核实原窗口")
        save_cached_view(snap["view"], session)
        result["next"] = "仅做只读观察，未执行 focus。" + (
            "已有目标控件时无需激活窗口，用本次 hwnd、view 和控件 ref 继续。"
            if snap.get("controls") else "本次未观察到控件。")
    return result


def _lost_window(message):
    return isinstance(message, str) and (
        message.partition("：")[0].partition(":")[0] in ("window_closed", "window_changed")
        or message.startswith("view_changed：原窗口已经更换"))


def run(args):
    # Annotate failures at the boundary, including stored receipts. Never reselect or replay.
    try:
        result = _run_window(args)
    except ValueError as exc:
        if not _lost_window(str(exc)):
            raise
        raise ValueError(f"{exc}。{_WINDOW_RESELECT}") from exc
    except (win32api.error, OSError) as exc:
        # A window can close between the liveness check and the next Win32 call.
        hwnd = args.get("hwnd")
        if getattr(exc, "winerror", None) != 1400 or type(hwnd) is not int or gui.IsWindow(hwnd):
            raise
        raise ValueError("window_closed：窗口句柄已失效。" + _WINDOW_RESELECT) from exc
    if isinstance(result, dict) and any(_lost_window(result.get(k)) for k in (
            "error_code", "reason", "state", "error", "snapshot_error")):
        hint = result.get("next") or ""
        if _WINDOW_RESELECT not in hint:
            result = {**result, "next": (hint + " " + _WINDOW_RESELECT).strip()}
    return result


def _run_window(args):
    ensure_dpi_awareness()
    hwnd, action = args.get("hwnd"), args.get("action", "list")
    if action == "focus":
        return _observe_focus_request(hwnd, args)
    if action == "_lease_continue":
        ticket = args.get("ticket")
        require(isinstance(ticket, str) and len(ticket) == 64, "无效的续作票据")
        return continue_request(
            ticket,
            automatic=False,
            node_leased=bool(args.get("_node_leased")),
            held_leases=tuple(args.get("_held_leases") or ()),
            lease_id=args.get("_lease_id"),
            skip_focus_restore=bool(args.get("_skip_focus_restore")),
        )
    if action == "find_file":
        from office.shell_files import search
        return search(args)
    if action == "list":
        if "control_name" in args:
            result = locate_control(args.get("match"), args["control_name"])
            if result.get("view"):
                save_cached_view(result["view"],args.get("_chat_session_id"))
            return result
        return list_windows(args.get("match", ""))
    if action == "read_text":
        if hwnd is None and args.get("match"):
            requested = args["match"].strip().casefold()
            matches = list_windows(requested)["windows"]
            exact = [w for w in matches if w["title"].casefold() == requested or w["process"].casefold() == requested]
            candidates = exact or matches
            if len(candidates) != 1:
                return {"ok": False, "phase": "ambiguous" if candidates else "not_found", "windows": candidates,
                        "next": "按列出的窗口身份选 hwnd，或用更具体的窗口标题读取文本。"}
            hwnd = candidates[0]["hwnd"]
        return read_text(hwnd, args)
    if action == "find_text":
        if hwnd is None and args.get("match"):
            requested = args["match"].strip().casefold()
            matches = list_windows(requested)["windows"]
            exact = [w for w in matches if w["title"].casefold() == requested or w["process"].casefold() == requested]
            candidates = exact or matches
            if len(candidates) != 1:
                return {"ok": False, "phase": "ambiguous" if candidates else "not_found", "windows": candidates,
                        "next": "按列出的窗口身份选 hwnd，或用更具体的窗口标题查找文字。"}
            hwnd = candidates[0]["hwnd"]
        res = find_text(hwnd, args)
        if res.get("ok") and res.get("view"):
            save_cached_view(res["view"], args.get("_chat_session_id"))
        return res
    if action == "rebind":
        anchor = args.get("anchor")
        require(isinstance(anchor, dict) and anchor, "需要有效的窗口锚点 anchor")
        found = rebind_window(anchor)
        if isinstance(found, dict) and found.get("ok") and type(found.get("hwnd")) is int:
            title = (found.get("anchor") or {}).get("title") or gui.GetWindowText(found["hwnd"])[:240]
            return {**found, "title": title}
        return found if isinstance(found, dict) else {"ok": False, "phase": "not_found", "error": "未能根据窗口锚点重新定位目标窗口"}
    if action == "watch_probe":
        return window_watch_probe(hwnd, args)
    if action == "watch_clear":
        clear_watch_sig(args.get("watch_id"))
        return {"ok": True}
    if action == "snapshot":
        if hwnd is None and args.get("match"):
            requested = args["match"].strip().casefold()
            matches = list_windows(requested)["windows"]
            exact = [w for w in matches if w["title"].casefold() == requested or w["process"].casefold() == requested]
            candidates = exact or matches
            if len(candidates) != 1:
                return {"ok": False, "phase": "ambiguous" if candidates else "not_found", "windows": candidates,
                        "next": "按列出的窗口身份选 hwnd，或用更具体的窗口标题观察。"}
            hwnd = candidates[0]["hwnd"]
        snap_args = args
        if args.get("use_ocr") is not False and _consume_ocr_escalation(hwnd):
            snap_args = {**args, "_auto_escalate_ocr": True}
        prev_rec = _get_uploaded_frame(hwnd, args.get("_chat_session_id"))
        prev_sig = _safe_sig_copy(prev_rec.get("sig")) if prev_rec else None
        try:
            snap = snapshot(hwnd, snap_args)
            if snap.get("ok") and snap.get("view"):
                cur_view = VIEWS.get(snap["view"])
                cur_sig = cur_view.signature if cur_view is not None else None
                if prev_sig is not None and cur_sig is not None:
                    d_roi, d_ratio = compute_dirty_roi(prev_sig, cur_sig)
                    if d_roi is not None:
                        snap["dirty_roi_1000"] = d_roi
                        snap["dirty_ratio"] = d_ratio
                if "_image" in snap and cur_view is not None:
                    _record_uploaded_frame(
                        hwnd, cur_view.image_key, snap.get("controls"),
                        title=snap.get("title") or "", session=args.get("_chat_session_id"),
                        sig=cur_sig,
                    )
                save_cached_view(snap["view"],args.get("_chat_session_id"))
            return snap
        finally:
            if prev_sig is not None:
                prev_sig.close()
    if action == "run_plan":
        plan_req_id = args.get("request_id") or args.get("plan_id")
        plan_file = receipt_file(hwnd, plan_req_id, args.get("_chat_session_id")) if isinstance(plan_req_id, str) and plan_req_id else None
        return run_plan(hwnd, args, plan_file)
    if action == "restore":
        root = control_root()
        require(mode(root) != "readonly" and not is_stop_requested(root), "当前权限不允许恢复窗口")
        instance = identity(hwnd)
        try:
            check_surface(hwnd, instance[1], write=True)
            check_integrity(hwnd)
        except ValueError as exc:
            if _is_elevated_uac_error(exc):
                return {"hwnd": hwnd, **_uac_needs_review_fields(exc)}
            raise
        if gui.IsIconic(hwnd):
            show_window_async(hwnd, win32con.SW_SHOWNOACTIVATE)
            end = time.monotonic()+1.2
            while gui.IsIconic(hwnd) and time.monotonic() < end:
                time.sleep(0.03)
            if gui.IsWindow(hwnd) and not gui.IsIconic(hwnd):
                _send_to_bottom(hwnd)
        require(identity(hwnd) == instance, "window_changed：目标窗口已经变化")
        snap = snapshot(hwnd, args)
        if snap.get("_delegate_vision") is True:
            return {**snap, "delegate_action": "snapshot", "hwnd": hwnd}
        if snap.get("ok") and snap.get("view"):
            cur_view = VIEWS.get(snap["view"])
            if "_image" in snap and cur_view is not None:
                _record_uploaded_frame(
                    hwnd, cur_view.image_key, snap.get("controls"),
                    title=snap.get("title") or "", session=args.get("_chat_session_id"),
                    sig=cur_view.signature,
                )
            save_cached_view(snap["view"],args.get("_chat_session_id"))
        return snap
    require(action in ("act", "status", "cancel"), "未知窗口操作。" + _WINDOW_ACTION_HELP)
    file = receipt_file(hwnd, args.get("request_id"), args.get("_chat_session_id"))
    if action == "act":
        return act(hwnd, args, file)
    if not file.is_file():
        archived = window_history.archived(file.parent,ticket=file.stem)
        return check_receipt_session(archived,args.get("_chat_session_id")) if archived else {"ok": False, "phase": "not_found"}
    if action == "cancel":
        check_receipt_session(read_receipt(file),args.get("_chat_session_id"))
        file.with_suffix(".cancel").touch()
    record=check_receipt_session(query_wait(file),args.get("_chat_session_id"))
    if action=="status" and args.get("include_snapshot") and record.get("ok") and record.get("phase") in ("completed","dispatched"):
        try:
            target=record.get("target_window",{}).get("hwnd",hwnd)
            require(list(identity(target))==record.get("target_instance",record.get("window_instance")),"原窗口身份无法复核，可按目标重新观察")
            snap, delegate_post = _snapshot_or_delegate(
                target,
                {k: args[k] for k in ("use_vision", "use_ocr", "use_icons", "region_1000", "high_res", "resolution", "_prefer_wgc") if k in args},
                chat_session_id=args.get("_chat_session_id"),
            )
            if delegate_post is not None:
                return {**record, "_delegate_post_snapshot": delegate_post}
            return {**record,"snapshot":snap}
        except Exception as error:
            return {**record,"snapshot_error":str(error)[:240]}
    return record
