"""Rebind only the controls and visual anchors of an unfinished desktop batch."""
import base64
import io
import time

import uiautomation as ui
from PIL import Image

from win_capture import client_bounds
from win_grounding import center, client_point, nearby_label, normalized, pixel_region
from win_observe import Node, View, collect, identity, require, select


def _selector_matches_row(sel, row):
    if not sel or not isinstance(row, dict):
        return False
    for k, v in sel.items():
        if k == "nth":
            continue
        if k == "name_contains":
            if not isinstance(v, str) or v.casefold() not in (row.get("name") or "").casefold():
                return False
            continue
        rv = row.get(k)
        if k == "role" and isinstance(v, str) and isinstance(rv, str):
            norm_v = v if v.endswith("Control") else v + "Control"
            norm_rv = rv if rv.endswith("Control") else rv + "Control"
            if norm_rv != norm_v:
                return False
        elif rv != v:
            return False
    return True


_CHECKPOINT_ROW_KEYS = (
    "ref", "name", "role", "automation_id", "rect",
    "enabled", "interactive", "value", "patterns", "focused", "point_1000", "parent_ref",
)


def _step_refs_and_selectors(steps):
    refs = set()
    selectors = []
    for s in steps:
        if not isinstance(s, dict):
            continue
        if isinstance(s.get("ref"), int):
            refs.add(s["ref"])
        if type(s.get("if_exists")) is int:
            refs.add(s["if_exists"])
        elif isinstance(s.get("if_exists"), dict):
            selectors.append(s["if_exists"])
        if isinstance(s.get("selector"), dict):
            selectors.append(s["selector"])
        exp = s.get("expect")
        if isinstance(exp, dict):
            if isinstance(exp.get("ref"), int):
                refs.add(exp["ref"])
            if isinstance(exp.get("selector"), dict):
                selectors.append(exp["selector"])
    return refs, selectors


def capture(view, steps):
    refs, selectors = _step_refs_and_selectors(steps)
    marks = {m: view.marks[m] for m in {s["mark"] for s in steps if "mark" in s} if m in view.marks}
    for step in steps:
        point=step.get("point")
        if "point_1000" in step: point=client_point(step["point_1000"],view.size)
        if "mark" in step and step["mark"] in marks: point=center(marks[step["mark"]]["rect"])
        if point is not None:
            label=nearby_label(view.marks.values(),point)
            if label:
                marks[label["mark"]]=label
    refs.update(m["ref"] for m in marks.values() if "ref" in m)
    refs.update(ref for ref,node in view.nodes.items() if any(
        _selector_matches_row(sel, node.row) for sel in selectors))
    nodes = {}
    for i in refs:
        if i in view.nodes:
            src_row = view.nodes[i].row
            saved_row = {k: src_row[k] for k in _CHECKPOINT_ROW_KEYS if k in src_row}
            saved_row.setdefault("ref", i)
            saved_row.setdefault("name", "")
            saved_row.setdefault("role", "")
            saved_row.setdefault("automation_id", "")
            nodes[i] = {
                "id": list(view.nodes[i].runtime_id),
                "row": saved_row,
                "value_digest": view.nodes[i].value_digest,
            }
    saved = {
        "hwnd": view.hwnd,
        "instance": list(view.instance),
        "bounds": list(view.bounds),
        "nodes": nodes,
        "marks": marks,
        "foreground_sample": list(view.foreground_sample or ()),
        "title": getattr(view, "title", "") or "",
        "popup_hwnd": getattr(view, "popup_hwnd", None),
        "masks": [list(m) for m in (getattr(view, "masks", None) or ())],
        "session": getattr(view, "session", None),
        "image_uploaded": bool(getattr(view, "image_uploaded", False)),
        "is_diff_only": bool(getattr(view, "is_diff_only", False)),
    }
    if view.signature is None:
        return saved
    # Keep only pixels around an actual target, not an image of the whole window.
    sig = view.signature
    boxes=set()
    for step in steps:
        condition=step.get("expect") or {}
        if isinstance(condition, dict) and condition.get("visual_change") is True:
            boxes.add(pixel_region(condition.get("region_1000",[0,0,1000,1000]),sig.size))
        points_to_crop = []
        point = step.get("point_1000")
        if "point" in step:
            point = normalized(step["point"], view.size)
        if "mark" in step and step["mark"] in marks:
            point = normalized(center(marks[step["mark"]]["rect"]), view.size)
        if point is not None:
            points_to_crop.append(point)
        if "to_point_1000" in step and isinstance(step["to_point_1000"], list):
            points_to_crop.append(step["to_point_1000"])
        for pt in points_to_crop:
            x, y = client_point(pt, sig.size)
            rx = max(26, round(sig.width * 26 / 160))
            ry = max(19, round(sig.height * 19 / 100))
            boxes.add((max(0, x-rx), max(0, y-ry), min(sig.width, x+rx+1), min(sig.height, y+ry+1)))
    patches=[]
    for box in sorted(boxes):
        with io.BytesIO() as out, sig.crop(box) as part:
            part.save(out, "PNG")
            patches.append({"box": box, "png": base64.b64encode(out.getvalue()).decode("ascii")})
    if patches:
        saved.update(size=sig.size, patches=patches)
    return saved


def restore(saved, remaining):
    hwnd = saved["hwnd"]
    require(identity(hwnd) == tuple(saved["instance"]), "window_changed：原任务窗口已经更换")
    bounds = client_bounds(hwnd)
    original=saved["bounds"]
    require((bounds[2]-bounds[0],bounds[3]-bounds[1])==(original[2]-original[0],original[3]-original[1]),
            "view_changed：窗口大小已经变化，请重新观察")
    root = ui.ControlFromHandle(hwnd)
    require(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
    raw_masks = saved.get("masks")
    restored_masks = tuple(tuple(m) for m in raw_masks if isinstance(m, (list, tuple)) and len(m) == 4) if raw_masks is not None else None
    view = View(
        time.monotonic(), hwnd, tuple(saved["instance"]), bounds, root, {},
        {int(k): v for k,v in saved["marks"].items()}, None, tuple(saved.get("foreground_sample",())),
        masks=restored_masks,
        title=saved.get("title") or "",
        popup_hwnd=saved.get("popup_hwnd"),
        session=saved.get("session"),
        image_uploaded=bool(saved.get("image_uploaded", False)),
        is_diff_only=bool(saved.get("is_diff_only", False)),
    )
    needed, selectors = _step_refs_and_selectors(remaining)
    needed.update(view.marks[s["mark"]]["ref"] for s in remaining if "mark" in s
                  and "ref" in view.marks.get(s["mark"],{}))
    needed.update(int(ref) for ref,stored in saved["nodes"].items() if any(
        _selector_matches_row(sel, stored["row"]) for sel in selectors))
    if needed:
        live, _ = collect(root,bounds)
        by_id = {item.runtime_id:item for item in live.values()}
        for ref in needed:
            stored = saved["nodes"].get(str(ref))
            if stored is None:
                stored = saved["nodes"].get(ref)
            require(stored, "view_changed：原控件标识缺失")
            rid, row = tuple(stored["id"]), dict(stored["row"])
            node = by_id.get(rid)
            if not node:
                selector = {k:row[k] for k in ("role","automation_id","name") if row.get(k)}
                node = select(view, selector)
            require(node and node.runtime_id == rid, "view_changed：原控件已经替换")
            merged_row = {**node.row, **row, "ref": ref}
            view.nodes[ref] = Node(node.control, rid, merged_row, stored.get("value_digest",""))
    if saved.get("nodes"):
        view.saved_rows = [
            dict(stored["row"]) for stored in saved["nodes"].values()
            if isinstance(stored, dict) and isinstance(stored.get("row"), dict)
        ]
    if saved.get("patches"):
        view.signature = Image.new("RGB", tuple(saved["size"]))
        for item in saved["patches"]:
            with Image.open(io.BytesIO(base64.b64decode(item["png"]))) as part:
                view.signature.paste(part, tuple(item["box"][:2]))
    return view
