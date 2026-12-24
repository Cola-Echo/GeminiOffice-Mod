"""Window-local target geometry, OCR and optional icon boxes for Gemini."""
import base64
from collections import OrderedDict, deque
import hashlib
import io
import math
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageStat

from icon_model import NAME, detect_icons, verified


def normalized(point, size):
    return [round(n * 1000 / max(1, span - 1)) for n, span in zip(point, size)]


def client_point(point, size):
    if not isinstance(point, list) or len(point) != 2 or any(type(n) is not int or not 0 <= n <= 1000 for n in point):
        raise ValueError("point_1000 需要两个 0 至 1000 的整数")
    return tuple(round(n * (span - 1) / 1000) for n, span in zip(point, size))


def pixel_region(rect, size):
    if not isinstance(rect, list) or len(rect)!=4:
        raise ValueError("region_1000 需要左上、右下四个整数")
    l,t=client_point(rect[:2],size)
    r,b=client_point(rect[2:],size)
    if rect[0]>=rect[2] or rect[1]>=rect[3]:
        raise ValueError("region_1000 没有面积")
    return l,t,r+1,b+1


def nearby_label(marks, point, padding=32):
    x, y = point
    near = []
    for mark in marks:
        if mark.get("source") != "OCR":
            continue
        l, t, r, b = mark["rect"]
        dx, dy = max(l - x, 0, x - r + 1), max(t - y, 0, y - b + 1)
        dist_sq = dx * dx + dy * dy
        if dist_sq <= padding * padding:
            near.append((dist_sq, mark))
    if not near:
        return None
    near.sort(key=lambda item: item[0])
    if len(near) == 1 or near[0][0] == 0 and near[1][0] > 0 or near[0][0] * 4 < near[1][0]:
        return near[0][1]
    return None


def center(rect):
    l, t, r, b = rect
    return ((l + r - 1) // 2, (t + b - 1) // 2)


def clipped(box, size):
    w, h = size
    l, t, r, b = (round(float(n)) for n in box)
    l, t, r, b = max(0, l), max(0, t), min(w, r), min(h, b)
    return (l, t, r, b) if l < r and t < b else None


def overlap(a, b):
    w = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    h = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    intersection = w * h
    union = (a[2]-a[0]) * (a[3]-a[1]) + (b[2]-b[0]) * (b[3]-b[1]) - intersection
    return intersection / max(union, 1)


def fingerprint(frame):
    return frame.resize((320, 200), Image.Resampling.BILINEAR)


def target_sig_box(sig_size, grid_point, *, target_rect=None, view_size=None, tight=False):
    """Map a target control rect or grid point into signature pixel coordinates (l, t, r, b)."""
    sig_w, sig_h = int(sig_size[0]), int(sig_size[1])
    x, y = client_point(grid_point, (sig_w, sig_h))
    if (
        target_rect is not None
        and len(target_rect) == 4
        and view_size is not None
        and len(view_size) == 2
        and view_size[0] > 0
        and view_size[1] > 0
    ):
        vw, vh = float(view_size[0]), float(view_size[1])
        tl, tt, tr, tb = (float(v) for v in target_rect)
        rw, rh = tr - tl, tb - tt
        # Ignore full-window or oversized container rects when tight=True so a video canvas pane
        # never inflates the target box into the entire viewport.
        if rw > 0 and rh > 0 and (not tight or (rw <= vw * 0.28 and rh <= vh * 0.28)):
            pad = 0 if tight else 1
            bl = max(0, min(sig_w - 1, int(math.floor(tl * sig_w / vw)) - pad))
            bt = max(0, min(sig_h - 1, int(math.floor(tt * sig_h / vh)) - pad))
            br = max(bl + 1, min(sig_w, int(math.ceil(tr * sig_w / vw)) + pad))
            bb = max(bt + 1, min(sig_h, int(math.ceil(tb * sig_h / vh)) + pad))
            if (br - bl) < 3 and sig_w >= 3:
                cx = (bl + br) // 2
                bl = max(0, min(sig_w - 3, cx - 1))
                br = min(sig_w, bl + 3)
            if (bb - bt) < 3 and sig_h >= 3:
                cy = (bt + bb) // 2
                bt = max(0, min(sig_h - 3, cy - 1))
                bb = min(sig_h, bt + 3)
            return (bl, bt, br, bb)
    if tight:
        if view_size is not None and len(view_size) == 2 and view_size[0] > 0 and view_size[1] > 0:
            rx = max(3, min(10, round(28 * sig_w / float(view_size[0]))))
            ry = max(2, min(8, round(18 * sig_h / float(view_size[1]))))
        else:
            rx = max(3, round(sig_w * 4 / 320))
            ry = max(2, round(sig_h * 3 / 200))
    else:
        rx = max(7, round(sig_w * 7 / 160))
        ry = max(6, round(sig_h * 6 / 100))
    return (max(0, x - rx), max(0, y - ry), min(sig_w, x + rx + 1), min(sig_h, y + ry + 1))


def matches_view(previous, current, grid_point, *, target_rect=None, view_size=None, tight=False):
    """Compare an unannotated frame and the neighborhood (or tight target ROI) of the requested point."""
    box = target_sig_box(previous.size, grid_point, target_rect=target_rect, view_size=view_size, tight=tight)
    with previous.crop(box) as original, current.crop(box) as observed, ImageChops.difference(original, observed) as local:
        return max(ImageStat.Stat(local).mean) <= 13


def _gradient_cosine(lum_a, lum_b):
    """Luminance-polarity & contrast invariant continuous gradient cosine similarity."""
    import numpy as np
    if lum_a.shape != lum_b.shape or lum_a.shape[0] < 2 or lum_a.shape[1] < 2:
        return 0.0, 0.0
    agx = np.diff(lum_a, axis=1)
    agy = np.diff(lum_a, axis=0)
    bgx = np.diff(lum_b, axis=1)
    bgy = np.diff(lum_b, axis=0)
    v1 = np.concatenate((agx.ravel(), agy.ravel()))
    v2 = np.concatenate((bgx.ravel(), bgy.ravel()))
    n1 = float(np.linalg.norm(v1))
    n2 = float(np.linalg.norm(v2))
    if n1 <= 1e-6 or n2 <= 1e-6:
        return 0.0, n1
    return abs(float(np.dot(v1, v2)) / (n1 * n2)), n1


def _glyph_gradient_match(lum_old_full, lum_new_full, cl, ct, cr, cb, dx=0, dy=0, *, min_cos=0.72):
    """Verify continuous gradient similarity on both core box and inset glyph interior.

    Survives color/polarity flips (Gray->Green, Light->Dark) and micro-shifts while rejecting
    replaced button labels (e.g. '保存草稿'->'撤销归档', '播放'->'删除') whose binary edge blobs overlap.
    """
    h, w = lum_new_full.shape
    if cl + dx < 0 or ct + dy < 0 or cr + dx > w or cb + dy > h:
        return False, 0.0
    a_core = lum_old_full[ct:cb, cl:cr]
    b_core = lum_new_full[ct + dy:cb + dy, cl + dx:cr + dx]
    full_cos, full_norm = _gradient_cosine(a_core, b_core)
    if full_norm < 12.0 or full_cos < min_cos:
        return False, full_cos
    bw, bh = cr - cl, cb - ct
    ix = 2 if bw >= 12 else (1 if bw >= 7 else 0)
    iy = 2 if bh >= 10 else (1 if bh >= 6 else 0)
    if ix > 0 or iy > 0:
        a_in = lum_old_full[ct + iy:cb - iy, cl + ix:cr - ix]
        b_in = lum_new_full[ct + iy + dy:cb - iy + dy, cl + ix + dx:cr - ix + dx]
        in_cos, in_norm = _gradient_cosine(a_in, b_in)
        if in_norm >= 15.0 and in_cos < min_cos:
            return False, min(full_cos, in_cos)
        if in_norm >= 15.0:
            return True, min(full_cos, in_cos)
    return True, full_cos


def relocated_point(previous, current, grid_point, *, target_rect=None, view_size=None, allow_dynamic_bg=False):
    """Match a control's local edges after a preceding edit changes its colours or shifts it slightly."""
    import numpy as np
    x, y = client_point(grid_point, previous.size)
    # Include both lettering and the outline; colour alone cannot identify a control.
    scale_x = max(1, round(previous.width / 160))
    scale_y = max(1, round(previous.height / 100))
    lum_old = np.asarray(previous.convert("L"), dtype=np.float32)
    lum_new = np.asarray(current.convert("L"), dtype=np.float32)

    def edges(pic):
        rgb = np.asarray(pic, dtype=np.int16)
        dx = np.abs(np.diff(rgb, axis=1, prepend=rgb[:, :1])).max(axis=2)
        dy = np.abs(np.diff(rgb, axis=0, prepend=rgb[:1])).max(axis=2)
        return np.stack((dx >= 8, dy >= 8), axis=2)

    if allow_dynamic_bg:
        # L1 dynamic-background path: match ONLY the button's tight core edges + continuous glyph gradients
        # without requiring the surrounding 680x466 outer background ring to remain static, and without
        # expanding outside target_sig_box into neighboring animating video pixels.
        cl, ct, cr, cb = target_sig_box(
            previous.size, grid_point, target_rect=target_rect, view_size=view_size, tight=True,
        )
        old_full = edges(previous)
        core = old_full[ct:cb, cl:cr]
        min_core = max(6, 5 * scale_x)
        if int(core.sum()) < min_core or not all(int(core[:, :, i].sum()) >= 2 for i in (0, 1)):
            return None
        live = edges(current)
        inner = live[ct:cb, cl:cr]
        shared0 = int(np.count_nonzero(core & inner))
        core_dice0 = 2.0 * shared0 / max(1, int(core.sum()) + int(inner.sum()))
        if core_dice0 >= 0.68 and shared0 >= min_core:
            ok0, _ = _glyph_gradient_match(lum_old, lum_new, cl, ct, cr, cb, 0, 0, min_cos=0.72)
            if ok0:
                return grid_point
        if view_size is not None and len(view_size) == 2 and view_size[0] > 0 and view_size[1] > 0:
            max_dx = max(2 * scale_x, min(20, int(math.ceil(48 * previous.width / float(view_size[0])))))
            max_dy = max(2 * scale_y, min(16, int(math.ceil(48 * previous.height / float(view_size[1])))))
        else:
            max_dx = max(4, 3 * scale_x)
            max_dy = max(3, 3 * scale_y)
        candidates = []
        core_total = int(core.sum())
        for dy in range(-max_dy, max_dy + 1):
            nt, nb = ct + dy, cb + dy
            if nt < 0 or nb > current.height:
                continue
            for dx in range(-max_dx, max_dx + 1):
                nl, nr = cl + dx, cr + dx
                if nl < 0 or nr > current.width:
                    continue
                area = live[nt:nb, nl:nr]
                sh = int(np.count_nonzero(core & area))
                if sh < min_core:
                    continue
                dice = 2.0 * sh / max(1, core_total + int(area.sum()))
                if dice < 0.62:
                    continue
                ok_g, gcos = _glyph_gradient_match(lum_old, lum_new, cl, ct, cr, cb, dx, dy, min_cos=0.72)
                if not ok_g:
                    continue
                candidates.append((min(dice, gcos), dice, gcos, sh, dx, dy))
        if not candidates:
            return None
        candidates.sort(key=lambda item: (item[0], item[2], item[3], -(abs(item[4]) + abs(item[5]))), reverse=True)
        best_score, best_dice, best_gcos, best_sh, best_dx, best_dy = candidates[0]
        if best_dice < 0.66 or best_gcos < 0.72 or best_sh < min_core:
            return None
        # Reject ambiguous repeated patterns by checking the strongest distinct non-adjacent peak (>=2 sigpx away).
        second_far = next(
            (c[0] for c in candidates[1:] if max(abs(c[4] - best_dx), abs(c[5] - best_dy)) >= 2),
            None,
        )
        if second_far is not None and (best_score - second_far) < 0.035:
            return None
        return normalized((x + best_dx, y + best_dy), previous.size) if (best_dx or best_dy) else grid_point

    wx, wy = 21 * scale_x, 15 * scale_y
    cx, cy = 8 * scale_x, 6 * scale_y
    left, top = max(0, x - wx), max(0, y - wy)
    right, bottom = min(previous.width, x + wx + 1), min(previous.height, y + wy + 1)
    core_l, core_t = max(left, x - cx), max(top, y - cy)
    core_r, core_b = min(right, x + cx + 1), min(bottom, y + cy + 1)

    old = edges(previous)[top:bottom, left:right]
    core = old[core_t - top:core_b - top, core_l - left:core_r - left]
    if core.sum() < 7 * scale_x or old.sum() < 22 * scale_x:
        return None
    live = edges(current)
    here = live[top:bottom, left:right]
    # Luminance-polarity-invariant glyph + outline match: survives Gray->Green enabled button state flips!
    inner = here[core_t - top:core_b - top, core_l - left:core_r - left]
    shared = np.count_nonzero(core & inner)
    core_dice = 2 * shared / max(1, int(core.sum()) + int(inner.sum()))
    yy, xx = np.ogrid[top:bottom, left:right]
    ring = (abs(xx - x) >= 16 * scale_x) | (abs(yy - y) >= 11 * scale_y)
    old_rgb = np.asarray(previous, dtype=np.int16)[top:bottom, left:right]
    new_rgb = np.asarray(current, dtype=np.int16)[top:bottom, left:right]
    ring_stable = ring.sum() >= 80 and np.percentile(abs(old_rgb - new_rgb)[ring], 95) <= 10
    if ring_stable and core_dice >= 0.68 and shared >= 12 * scale_x and all(core[:, :, i].sum() >= 4 for i in (0, 1)):
        ok0, _ = _glyph_gradient_match(lum_old, lum_new, core_l, core_t, core_r, core_b, 0, 0, min_cos=0.72)
        if ok0:
            return grid_point
    # Also accept a clean stationary button outline + label edge match even if button fill extended into ring.
    whole_dice = 2 * np.count_nonzero(old & here) / max(1, int(old.sum()) + int(here.sum()))
    if core_dice >= 0.72 and whole_dice >= 0.65 and shared >= 14 * scale_x and all(core[:, :, i].sum() >= 4 for i in (0, 1)):
        ok0, _ = _glyph_gradient_match(lum_old, lum_new, core_l, core_t, core_r, core_b, 0, 0, min_cos=0.72)
        if ok0:
            return grid_point
    scores = []
    step = scale_x
    for dy in range(-2 * scale_y, 2 * scale_y + 1, scale_y):
        for dx in range(-2 * step, 2 * step + 1, step):
            if left+dx < 0 or top+dy < 0 or right+dx > current.width or bottom+dy > current.height:
                continue
            area = live[top+dy:bottom+dy, left+dx:right+dx]
            score = 2 * np.count_nonzero(old & area) / max(1, int(old.sum()) + int(area.sum()))
            center_area = area[core_t - top:core_b - top, core_l - left:core_r - left]
            central = 2 * np.count_nonzero(core & center_area) / max(1, int(core.sum()) + int(center_area.sum()))
            ok_g, gcos = _glyph_gradient_match(lum_old, lum_new, core_l, core_t, core_r, core_b, dx, dy, min_cos=0.72)
            if ok_g:
                scores.append((min(score, central, gcos), dx, dy))
    scores.sort(reverse=True)
    if not scores or scores[0][0] < .66 or len(scores) > 1 and scores[0][0] - scores[1][0] < .035:
        return None
    _, dx, dy = scores[0]
    return normalized((x+dx, y+dy), previous.size) if dx or dy else grid_point


def roi_temporal_motion(sig_a, sig_b, roi_box, *, pixel_thresh=12):
    """Measure live temporal pixel motion inside roi_box between two shortly-spaced signature frames.

    Returns dict with:
      - roi_moving: True iff roi_box shows genuine live motion and NOT a uniform modal dimming backdrop.
      - uniform_dim_cover: True iff the whole frame + ROI dimmed uniformly (e.g. modal overlay fade-in).
      - roi_changed_ratio / roi_mean_diff / roi_diff_std / whole_changed_ratio: numeric telemetry.
    """
    import numpy as np
    if sig_a is None or sig_b is None or roi_box is None or len(roi_box) != 4:
        return {
            "roi_moving": False,
            "uniform_dim_cover": False,
            "roi_changed_ratio": 0.0,
            "roi_mean_diff": 0.0,
            "roi_diff_std": 0.0,
            "whole_changed_ratio": 0.0,
        }
    if sig_a.size != sig_b.size:
        return {
            "roi_moving": False,
            "uniform_dim_cover": False,
            "roi_changed_ratio": 0.0,
            "roi_mean_diff": 0.0,
            "roi_diff_std": 0.0,
            "whole_changed_ratio": 1.0,
        }
    w, h = sig_a.size
    l, t, r, b = (int(v) for v in roi_box)
    l, t = max(0, min(w - 1, l)), max(0, min(h - 1, t))
    r, b = max(l + 1, min(w, r)), max(t + 1, min(h, b))
    arr_a = np.asarray(sig_a.convert("RGB"), dtype=np.int16)
    arr_b = np.asarray(sig_b.convert("RGB"), dtype=np.int16)
    abs_rgb = np.abs(arr_b - arr_a).max(axis=2)
    roi_abs = abs_rgb[t:b, l:r]
    if roi_abs.size == 0:
        return {
            "roi_moving": False,
            "uniform_dim_cover": False,
            "roi_changed_ratio": 0.0,
            "roi_mean_diff": 0.0,
            "roi_diff_std": 0.0,
            "whole_changed_ratio": 0.0,
        }
    roi_changed_ratio = float(np.mean(roi_abs >= pixel_thresh))
    roi_mean_diff = float(np.mean(roi_abs))
    roi_diff_std = float(np.std(roi_abs))
    whole_changed_ratio = float(np.mean(abs_rgb >= pixel_thresh))

    lum_delta = arr_b.mean(axis=2) - arr_a.mean(axis=2)
    roi_lum_delta = lum_delta[t:b, l:r]
    whole_dim_frac = float(np.mean(lum_delta <= -pixel_thresh))
    whole_bright_frac = float(np.mean(lum_delta >= pixel_thresh))
    roi_dim_frac = float(np.mean(roi_lum_delta <= -pixel_thresh))
    roi_bright_frac = float(np.mean(roi_lum_delta >= pixel_thresh))
    roi_lum_std = float(np.std(roi_lum_delta))
    uniform_dim_cover = bool(
        whole_dim_frac >= 0.55
        and whole_bright_frac < 0.03
        and roi_dim_frac >= 0.65
        and roi_bright_frac < 0.02
        and roi_lum_std < 10.0
    )
    roi_moving = bool((not uniform_dim_cover) and (roi_changed_ratio >= 0.08 or roi_mean_diff >= 6.0))
    return {
        "roi_moving": roi_moving,
        "uniform_dim_cover": uniform_dim_cover,
        "roi_changed_ratio": round(roi_changed_ratio, 4),
        "roi_mean_diff": round(roi_mean_diff, 3),
        "roi_diff_std": round(roi_diff_std, 3),
        "whole_changed_ratio": round(whole_changed_ratio, 4),
    }


def relocated_label(frame, mark):
    """A unique matching OCR label near its original box can survive a change of colours."""
    if not mark or mark.get("source") != "OCR" or not mark.get("text"):
        return None
    import numpy as np
    from document_ocr import ocr_lines
    l, t, r, b = mark["rect"]
    region = (max(0, l-36), max(0, t-24), min(frame.width, r+36), min(frame.height, b+24))
    norm = lambda s: "".join(s.split()).casefold()
    with frame.crop(region) as crop:
        pixels = np.ascontiguousarray(np.asarray(crop)[:, :, ::-1])
    hits = []
    for x1, y1, x2, y2, text in ocr_lines(pixels):
        if norm(text) == norm(mark["text"]):
            box = (region[0]+x1, region[1]+y1, region[0]+x2, region[1]+y2)
            if overlap(box, mark["rect"]) >= .45:
                hits.append(center(box))
    return normalized(hits[0], frame.size) if len(hits) == 1 else None


def _lower_current_thread_priority():
    """Lower ONLY the current ONNX/icon worker thread priority (never the whole worker process!)."""
    try:
        import ctypes
        from ctypes import wintypes as wt
        k32 = ctypes.windll.kernel32
        get_thread = k32.GetCurrentThread
        get_thread.argtypes = []
        get_thread.restype = wt.HANDLE
        set_prio = k32.SetThreadPriority
        set_prio.argtypes = [wt.HANDLE, ctypes.c_int]
        set_prio.restype = wt.BOOL
        set_prio(get_thread(), -1)  # THREAD_PRIORITY_BELOW_NORMAL
    except Exception:
        pass


@lru_cache(maxsize=1)
def detector(path):
    if not verified(path):
        raise ValueError("未安装已校验的图标模型")
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])


def icon_boxes(frame, model_dir):
    import cv2
    import numpy as np
    start = time.perf_counter()
    session = detector(Path(model_dir) / NAME)
    w, h = frame.size
    # The pinned model takes RGB NCHW float32 and emits xywh plus one confidence.
    ratio = min(640 / w, 640 / h)
    rw, rh = max(1, round(w * ratio)), max(1, round(h * ratio))
    px, py = (640 - rw) // 2, (640 - rh) // 2
    data = np.full((640, 640, 3), 114, dtype=np.uint8)
    data[py:py+rh, px:px+rw] = cv2.resize(np.asarray(frame), (rw, rh), interpolation=cv2.INTER_LINEAR)
    tensor = np.ascontiguousarray(data.transpose(2, 0, 1)[None], dtype=np.float32) / 255
    pred = session.run(["output0"], {"images": tensor})[0][0].T
    candidates, confidences = [], []
    for x, y, width, height, score in pred[pred[:, 4] >= 0.30]:
        rect = clipped(((x-width/2-px)/ratio, (y-height/2-py)/ratio,
                        (x+width/2-px)/ratio, (y+height/2-py)/ratio), (w, h))
        if rect:
            l, t, r, b = rect
            candidates.append([l, t, r-l, b-t])
            confidences.append(float(score))
    selected = cv2.dnn.NMSBoxes(candidates, confidences, 0.30, 0.45)
    boxes = []
    for i in np.asarray(selected).flatten()[:120]:
        l, t, width, height = candidates[int(i)]
        boxes.append((l, t, l+width, t+height))
    return boxes, round((time.perf_counter()-start)*1000)


@lru_cache(maxsize=1)
def icon_worker():
    return ThreadPoolExecutor(max_workers=1, thread_name_prefix="OfficeIconRead", initializer=_lower_current_thread_priority)


def _nms_rects(boxes, iou_thresh=0.45, max_boxes=120):
    kept = []
    for box in boxes:
        if any(overlap(box, prev) > iou_thresh for prev in kept):
            continue
        kept.append(box)
        if len(kept) >= max_boxes:
            break
    return kept


def _quadrant_tiles(w, h, pad=32):
    mx, my = w // 2, h // 2
    return (
        (0, 0, min(w, mx + pad), min(h, my + pad)),
        (max(0, mx - pad), 0, w, min(h, my + pad)),
        (0, max(0, my - pad), min(w, mx + pad), h),
        (max(0, mx - pad), max(0, my - pad), w, h),
    )


def detect_icons_with_fallback(frame, model_dir, *, allow_fallback=True, max_boxes=120, tile_small=None):
    """Detect icons via verified ONNX or local contour fallback, tiling 2x2 quadrants only when tile_small=True."""
    start = time.perf_counter()
    w, h = frame.size
    boxes, _ms, backend = detect_icons(frame, model_dir, allow_fallback=allow_fallback, max_boxes=max_boxes)
    # Wave 1 speedup: avoid blindly running 5x full-image ONNX inference unless caller explicitly sets tile_small=True.
    want_tiles = (tile_small is True)
    tiled = False
    if want_tiles and w >= 240 and h >= 240:
        tiled = True
        merged = list(boxes)
        for ql, qt, qr, qb in _quadrant_tiles(w, h, pad=32):
            if (qr - ql) < 64 or (qb - qt) < 64:
                continue
            with frame.crop((ql, qt, qr, qb)) as tile:
                tboxes, _, _ = detect_icons(tile, model_dir, allow_fallback=allow_fallback, max_boxes=max(32, max_boxes // 2))
            for l, t, r, b in tboxes:
                rect = clipped((l + ql, t + qt, r + ql, b + qt), (w, h))
                if rect:
                    merged.append(rect)
        boxes = _nms_rects(merged, iou_thresh=0.45, max_boxes=max_boxes)
    elapsed = round((time.perf_counter() - start) * 1000)
    return boxes, elapsed, backend, tiled


def read_icon_copy(frame, model_dir, *, tile_small=None):
    with frame:
        return detect_icons_with_fallback(frame, model_dir, allow_fallback=True, tile_small=tile_small)


def _compute_spatial_cells(size, uia_rects, *, grid_x=12, grid_y=10):
    w, h = size
    area = max(1, w * h)
    if w < 80 or h < 80:
        return 1.0, []
    # Ignore full-window container shells (>=65% area) so a bare Pane/Document never masks an empty viewport.
    effective = [
        r for r in uia_rects
        if r and len(r) == 4 and (r[2] - r[0]) > 0 and (r[3] - r[1]) > 0
        and ((r[2] - r[0]) * (r[3] - r[1])) < 0.65 * area
    ]
    total = grid_x * grid_y
    covered = 0
    uncovered_cells = []
    for gy in range(grid_y):
        cy = (gy + 0.5) * h / grid_y
        for gx in range(grid_x):
            cx = (gx + 0.5) * w / grid_x
            hit = any(r[0] <= cx < r[2] and r[1] <= cy < r[3] for r in effective)
            if hit:
                covered += 1
            else:
                uncovered_cells.append((gx, gy))
    return covered / max(1, total), uncovered_cells


def _cells_to_roi(size, uncovered_cells, *, grid_x=12, grid_y=10):
    if not uncovered_cells:
        return None
    w, h = size
    # Prefer uncovered cells inside the central/working area (skip thin top chrome strip when central cells exist).
    central = [(gx, gy) for gx, gy in uncovered_cells if gy >= 1]
    cells = central if len(central) >= 6 else uncovered_cells
    min_gx = min(gx for gx, _ in cells)
    max_gx = max(gx for gx, _ in cells) + 1
    min_gy = min(gy for _, gy in cells)
    max_gy = max(gy for _, gy in cells) + 1
    l = max(0, int(round(min_gx * w / grid_x)))
    t = max(0, int(round(min_gy * h / grid_y)))
    r = min(w, int(round(max_gx * w / grid_x)))
    b = min(h, int(round(max_gy * h / grid_y)))
    if (r - l) < 40 or (b - t) < 40:
        return None
    return (l, t, r, b)


def detect_spatial_hole(size, uia_rects, *, grid_x=12, grid_y=10, coverage_threshold=0.40):
    """Compute UIA spatial coverage and return (coverage, hole_rect) when an uncovered central ROI exists."""
    coverage, uncovered_cells = _compute_spatial_cells(size, uia_rects, grid_x=grid_x, grid_y=grid_y)
    if coverage >= coverage_threshold or not uncovered_cells:
        return coverage, None
    return coverage, _cells_to_roi(size, uncovered_cells, grid_x=grid_x, grid_y=grid_y)


def _select_dominant_dirty_cluster(mask, bh, bw, max_area):
    """Pick the primary changed cluster when sparse diagonal changes would inflate a single union box > max_area."""
    visited = [[False] * bw for _ in range(bh)]
    clusters = []
    for y in range(bh):
        for x in range(bw):
            if not mask[y, x] or visited[y][x]:
                continue
            q = deque([(x, y)])
            visited[y][x] = True
            count = 0
            min_x = max_x = x
            min_y = max_y = y
            while q:
                cx, cy = q.popleft()
                count += 1
                if cx < min_x:
                    min_x = cx
                if cx > max_x:
                    max_x = cx
                if cy < min_y:
                    min_y = cy
                if cy > max_y:
                    max_y = cy
                for dy in (-1, 0, 1):
                    ny = cy + dy
                    if ny < 0 or ny >= bh:
                        continue
                    for dx in (-1, 0, 1):
                        nx = cx + dx
                        if 0 <= nx < bw and not visited[ny][nx] and mask[ny, nx]:
                            visited[ny][nx] = True
                            q.append((nx, ny))
            clusters.append((count, min_x, min_y, max_x, max_y))
    if not clusters:
        return None
    clusters.sort(key=lambda item: item[0], reverse=True)
    _, bx0, by0, bx1, by1 = clusters[0]
    total_blocks = float(max(1, bh * bw))
    merge_cap = max(0.05, float(max_area) * 0.85)
    # Greedily merge nearby secondary clusters if the merged box stays comfortably within merge_cap.
    for _, cx0, cy0, cx1, cy1 in clusters[1:]:
        nx0, ny0 = min(bx0, cx0), min(by0, cy0)
        nx1, ny1 = max(bx1, cx1), max(by1, cy1)
        merged_ratio = ((nx1 - nx0 + 1) * (ny1 - ny0 + 1)) / total_blocks
        if merged_ratio <= merge_cap:
            bx0, by0, bx1, by1 = nx0, ny0, nx1, ny1
    return (bx0, by0, bx1, by1)


def compute_dirty_roi(previous, current, *, block_size=8, thresh=14, max_area=0.60):
    """Return (dirty_roi_1000, changed_ratio) for the minimal changed pixel bounding box between two frames."""
    import numpy as np
    if previous is None or current is None:
        return None, 0.0
    if previous.size != current.size:
        return [0, 0, 1000, 1000], 1.0
    ga = np.asarray(previous.convert("L"), dtype=np.int16)
    gb = np.asarray(current.convert("L"), dtype=np.int16)
    h, w = ga.shape
    if h < block_size or w < block_size:
        changed = np.abs(ga - gb) >= thresh
        ratio = float(np.mean(changed))
        if ratio <= 0.0:
            return None, 0.0
        ys, xs = np.nonzero(changed)
        return [*normalized((int(xs.min()), int(ys.min())), (w, h)),
                *normalized((int(xs.max()), int(ys.max())), (w, h))], round(ratio, 5)
    bh, bw = h // block_size, w // block_size
    diff = np.abs(ga[:bh * block_size, :bw * block_size] - gb[:bh * block_size, :bw * block_size])
    blocks = diff.reshape(bh, block_size, bw, block_size).mean(axis=(1, 3))
    mask = blocks >= thresh
    ratio = float(np.mean(mask))
    if not np.any(mask):
        return None, 0.0
    by, bx = np.nonzero(mask)
    bx0, by0, bx1, by1 = int(bx.min()), int(by.min()), int(bx.max()), int(by.max())
    union_area_ratio = ((bx1 - bx0 + 1) * (by1 - by0 + 1)) / float(max(1, bh * bw))
    # Avoid dropping dirty-ROI images when two tiny diagonal changes stretch the single union bbox > max_area.
    if max_area is not None and union_area_ratio > max_area and ratio < 0.25:
        picked = _select_dominant_dirty_cluster(mask, bh, bw, max_area)
        if picked is not None:
            bx0, by0, bx1, by1 = picked
    x0 = bx0 * block_size
    y0 = by0 * block_size
    x1 = min(w - 1, (bx1 + 1) * block_size - 1)
    y1 = min(h - 1, (by1 + 1) * block_size - 1)
    return [*normalized((x0, y0), (w, h)), *normalized((x1, y1), (w, h))], round(ratio, 5)


_OCR_CACHE_LOCK = threading.Lock()
_OCR_TILE_CACHE = OrderedDict()  # full_key -> {"shape": (h, w), "fn_id": int, "grid": (gx, gy), "tiles": tuple, "lines": tuple}
_OCR_TILE_CACHE_MAX = 48
_OCR_GRID_X = 4
_OCR_GRID_Y = 3


def clear_ocr_cache():
    with _OCR_CACHE_LOCK:
        _OCR_TILE_CACHE.clear()


def _tile_perceptual_hashes(pixels, gx=_OCR_GRID_X, gy=_OCR_GRID_Y):
    """Compute perceptual 5-bit quantized tile digests tolerating <=3 RGB jitter while catching 1-char changes."""
    h, w = pixels.shape[:2]
    quant = pixels >> 3
    hashes = []
    for ty in range(gy):
        y0 = (ty * h) // gy
        y1 = ((ty + 1) * h) // gy
        for tx in range(gx):
            x0 = (tx * w) // gx
            x1 = ((tx + 1) * w) // gx
            tile = quant[y0:y1, x0:x1]
            hashes.append(hashlib.blake2b(tile.tobytes(), digest_size=12).digest())
    full_digest = hashlib.blake2b(b"".join(hashes), digest_size=16).hexdigest()
    return full_digest, tuple(hashes)


def _ocr_lines_cached(pixels, ocr_fn, *, allow_partial_tile=True):
    """Tile-level perceptual-hash OCR cache: 0ms on full hit, minimal dirty-tile OCR on partial hit."""
    import numpy as np
    h, w = pixels.shape[:2]
    fn_id = id(ocr_fn)
    gx = _OCR_GRID_X if w >= 320 else 1
    gy = _OCR_GRID_Y if h >= 240 else 1
    full_digest, tile_hashes = _tile_perceptual_hashes(pixels, gx=gx, gy=gy)
    cache_key = (fn_id, h, w, gx, gy, full_digest)

    best_prior = None
    best_changed = None
    with _OCR_CACHE_LOCK:
        hit = _OCR_TILE_CACHE.get(cache_key)
        if hit is not None:
            _OCR_TILE_CACHE.move_to_end(cache_key)
            return list(hit["lines"]), "full"
        if allow_partial_tile and (gx * gy) > 1 and max(w, h) >= 640:
            for entry in reversed(_OCR_TILE_CACHE.values()):
                if entry["fn_id"] != fn_id or entry["shape"] != (h, w) or entry["grid"] != (gx, gy):
                    continue
                changed = [i for i, (a, b) in enumerate(zip(entry["tiles"], tile_hashes)) if a != b]
                if 0 < len(changed) < (gx * gy):
                    if best_changed is None or len(changed) < len(best_changed):
                        best_prior = entry
                        best_changed = changed
                        if len(changed) == 1:
                            break

    # Partial tile reuse: run OCR ONCE only on the minimal bounding box of changed tiles (with 12px margin).
    if best_prior is not None and best_changed is not None:
        xs = [idx % gx for idx in best_changed]
        ys = [idx // gx for idx in best_changed]
        pad = 12
        rx0 = max(0, (min(xs) * w) // gx - pad)
        ry0 = max(0, (min(ys) * h) // gy - pad)
        rx1 = min(w, ((max(xs) + 1) * w) // gx + pad)
        ry1 = min(h, ((max(ys) + 1) * h) // gy + pad)
        sub_area = ((rx1 - rx0) * (ry1 - ry0)) / float(max(1, w * h))
        if sub_area <= 0.65 and (rx1 - rx0) >= 32 and (ry1 - ry0) >= 24:
            sub_pixels = np.ascontiguousarray(pixels[ry0:ry1, rx0:rx1])
            sub_lines = list(ocr_fn(sub_pixels) or [])
            dirty_box = (rx0, ry0, rx1, ry1)
            merged = [
                ln for ln in best_prior["lines"]
                if overlap((ln[0], ln[1], ln[2], ln[3]), dirty_box) <= 0.0
            ]
            for x1, y1, x2, y2, txt in sub_lines:
                merged.append((x1 + rx0, y1 + ry0, x2 + rx0, y2 + ry0, txt))
            with _OCR_CACHE_LOCK:
                _OCR_TILE_CACHE[cache_key] = {
                    "shape": (h, w),
                    "fn_id": fn_id,
                    "grid": (gx, gy),
                    "tiles": tile_hashes,
                    "lines": tuple(merged),
                }
                _OCR_TILE_CACHE.move_to_end(cache_key)
                while len(_OCR_TILE_CACHE) > _OCR_TILE_CACHE_MAX:
                    _OCR_TILE_CACHE.popitem(last=False)
            return merged, "partial"

    lines = list(ocr_fn(pixels) or [])
    with _OCR_CACHE_LOCK:
        _OCR_TILE_CACHE[cache_key] = {
            "shape": (h, w),
            "fn_id": fn_id,
            "grid": (gx, gy),
            "tiles": tile_hashes,
            "lines": tuple(lines),
        }
        _OCR_TILE_CACHE.move_to_end(cache_key)
        while len(_OCR_TILE_CACHE) > _OCR_TILE_CACHE_MAX:
            _OCR_TILE_CACHE.popitem(last=False)
    return lines, "miss"


def ocr_raster_limit(size, *, high_res=False, cropped=False):
    """Choose adaptive 1600-2048px OCR cap; cropped regions keep 1:1 native pixels up to 2048px."""
    w, h = size
    span = max(w, h)
    if cropped or high_res or span >= 2200:
        return 2048
    if span >= 1600:
        return 1920
    return 1600


def target_map(frame, rows, *, ocr, vision, model_dir, protected=(), region=None, limit=180, high_res=False, _cropped=False, tile_small=None, dirty_roi=None):
    if region:
        l,t,r,b=region
        selected=[{**row,"rect":[max(l,row["rect"][0])-l,max(t,row["rect"][1])-t,
                   min(r,row["rect"][2])-l,min(b,row["rect"][3])-t]} for row in rows if overlap(region,row["rect"])>0]
        masks=[(a-l,c-t,d-l,e-t) for a,c,d,e in protected]
        with frame.crop(region) as crop:
            marks,metrics=target_map(crop,selected,ocr=ocr,vision=vision,model_dir=model_dir,
                                     protected=masks,limit=limit,high_res=high_res,_cropped=True,tile_small=tile_small)
        for mark in marks:
            a,c,d,e=mark["rect"]
            mark["rect"]=[a+l,c+t,d+l,e+t]
            mark["point_1000"]=normalized(center(mark["rect"]),frame.size)
        return marks,metrics
    # Only known interactive UIA rows become marks. OCR text and detected icons
    # have distinct sources, so a text label is never described as a verified button.
    sizes = frame.size
    uia_marks = []
    metrics = {}
    for row in rows:
        if not row.get("interactive") or not clipped(row["rect"], sizes):
            continue
        mark = {"source":"UIA", "ref":row["ref"], "rect":row["rect"], "role":row["role"], "text":row["name"]}
        if not row.get("enabled"):
            # A named form button can become enabled after the preceding step fills a field.
            if row["role"] != "ButtonControl" or not row["name"]:
                continue
            mark["enabled"] = False
        uia_marks.append(mark)
    # Wave 1 speedup (flipped L398): ALWAYS compute UIA spatial coverage & uncovered hole ROI
    # regardless of whether len(unredacted_uia) reaches limit(180), or restrict to dirty_roi if supplied.
    # Never feed regions already covered by UIA into full-frame OCR or ONNX!
    visual_roi = None
    unredacted_uia = [m for m in uia_marks if not any(overlap(m["rect"], box) > 0 for box in protected)]
    if dirty_roi is not None and (ocr or vision):
        d_box = clipped(dirty_roi, sizes)
        if d_box is not None and (d_box[2] - d_box[0]) >= 24 and (d_box[3] - d_box[1]) >= 24:
            visual_roi = d_box
            metrics["dirty_roi"] = list(d_box)
    if visual_roi is None and (ocr or vision) and unredacted_uia and not _cropped:
        uia_cov, uncovered_cells = _compute_spatial_cells(sizes, [m["rect"] for m in unredacted_uia])
        metrics["uia_coverage"] = round(uia_cov, 3)
        hole_rect = _cells_to_roi(sizes, uncovered_cells) if uia_cov < 0.40 else None
        if hole_rect is not None:
            visual_roi = hole_rect
            metrics["spatial_hole_roi"] = list(hole_rect)
        elif limit is not None and len(unredacted_uia) >= limit:
            ocr = vision = False
            metrics["visual_skip"] = "uia_dense_coverage"
        else:
            # 0.40 <= uia_cov < 1.0 with <180 UIA rows: restrict OCR/icons strictly to the remaining
            # uncovered cells instead of full-screen, or skip entirely when >=85% covered by UIA.
            rem_roi = _cells_to_roi(sizes, uncovered_cells) if uia_cov < 0.85 else None
            if rem_roi is not None:
                visual_roi = rem_roi
                metrics["spatial_hole_roi"] = list(rem_roi)
            else:
                ocr = vision = False
                metrics["visual_skip"] = "uia_dense_coverage"

    visual_marks = []
    if visual_roi is not None:
        vl, vt, vr, vb = visual_roi
        visual_frame = frame.crop(visual_roi)
    else:
        vl, vt = 0, 0
        visual_frame = frame
    try:
        pending_icons = (
            icon_worker().submit(read_icon_copy, visual_frame.copy(), model_dir, tile_small=tile_small)
            if (ocr and vision) else None
        )
        if ocr:
            try:
                import document_ocr
                ocr_fn = document_ocr.ocr_lines
                import numpy as np
                start = time.perf_counter()
                ocr_cap = ocr_raster_limit(visual_frame.size, high_res=high_res, cropped=_cropped or (visual_roi is not None))
                with visual_frame.copy() as raster:
                    if max(raster.size) > ocr_cap:
                        raster.thumbnail((ocr_cap, ocr_cap), Image.Resampling.LANCZOS)
                    sx, sy = visual_frame.width / raster.width, visual_frame.height / raster.height
                    pixels = np.ascontiguousarray(np.asarray(raster)[:, :, ::-1])
                existing = uia_marks + visual_marks
                raw_lines, cache_state = _ocr_lines_cached(
                    pixels, ocr_fn, allow_partial_tile=(not _cropped),
                )
                metrics["ocr_cache"] = cache_state
                if hasattr(document_ocr, "last_ocr_backend"):
                    backend_name = document_ocr.last_ocr_backend()
                    if backend_name:
                        metrics["ocr_backend"] = backend_name
                for l, t, r, b, label in raw_lines:
                    rect = clipped((l * sx + vl, t * sy + vt, r * sx + vl, b * sy + vt), sizes)
                    if rect and not any(m["text"] == label and overlap(rect, m["rect"]) >= 0.35 for m in existing):
                        new_m = {"source":"OCR", "rect":rect, "role":"Text", "text":label[:240]}
                        visual_marks.append(new_m)
                        existing.append(new_m)
                metrics["ocr_ms"] = round((time.perf_counter()-start)*1000)
            except (ImportError, OSError, RuntimeError, ValueError) as exc:
                metrics["ocr_status"] = str(exc)[:160]
        if vision:
            try:
                icons, icons_ms, icons_backend, icons_tiled = (
                    pending_icons.result() if pending_icons
                    else detect_icons_with_fallback(visual_frame, model_dir, allow_fallback=True, tile_small=tile_small)
                )
                metrics["icons_ms"] = icons_ms
                metrics["icons_backend"] = icons_backend
                if icons_tiled:
                    metrics["icons_tiled"] = True
                existing = uia_marks + visual_marks
                for il, it, ir, ib in icons:
                    rect = clipped((il + vl, it + vt, ir + vl, ib + vt), sizes)
                    if rect and not any(overlap(rect, m["rect"]) > 0.5 for m in existing):
                        new_m = {"source":"icon", "rect":rect, "role":"Icon", "text":""}
                        visual_marks.append(new_m)
                        existing.append(new_m)
            except (ImportError, OSError, RuntimeError, ValueError) as exc:
                metrics["icons_status"] = str(exc)[:160]
    finally:
        if visual_roi is not None:
            visual_frame.close()

    uia_kept = [m for m in uia_marks if not any(overlap(m["rect"], box) > 0 for box in protected)]
    visual_kept = [m for m in visual_marks if not any(overlap(m["rect"], box) > 0 for box in protected)]
    if limit is not None and (len(uia_kept) + len(visual_kept)) > limit:
        if visual_roi is not None and visual_kept:
            # Reserve slots for spatial-hole OCR/icon marks so 180+ ribbon UIA marks never starve the hole!
            vis_cap = min(len(visual_kept), max(48, limit // 2))
            uia_cap = max(0, limit - vis_cap)
            marks = uia_kept[:uia_cap] + visual_kept[:vis_cap]
        else:
            marks = (uia_kept + visual_kept)[:limit]
    else:
        marks = uia_kept + visual_kept
    for i, mark in enumerate(marks, 1):
        mark.update(mark=i, point_1000=normalized(center(mark["rect"]), sizes))
    return marks, metrics


def grid_diff_ratio(previous, current, region=None, *, block_thresh=14):
    """8x8 block perceptual change ratio ignoring tiny 1-2px caret blinks."""
    import numpy as np
    a = previous.crop(region) if region else previous
    b = current.crop(region) if region else current
    try:
        ga = np.asarray(a.convert("L"), dtype=np.int16)
        gb = np.asarray(b.convert("L"), dtype=np.int16)
        if ga.shape != gb.shape:
            return 1.0
        h, w = ga.shape
        if h < 8 or w < 8:
            return float(np.mean(np.abs(ga - gb) >= block_thresh))
        bh, bw = h // 8, w // 8
        diff = np.abs(ga[:bh * 8, :bw * 8] - gb[:bh * 8, :bw * 8])
        blocks = diff.reshape(bh, 8, bw, 8).mean(axis=(1, 3))
        return float(np.mean(blocks >= block_thresh))
    finally:
        if region:
            a.close()
            b.close()


_RESOLUTION_SPECS = {
    "fast": (768, 68),
    "standard": (1024, 72),
    "detail": (1536, 82),
}

_MARK_STYLES = {
    "UIA": ("#f6c23e", "#142035", "#ffffff"),   # UIA gold
    "OCR": ("#22d3ee", "#083344", "#ffffff"),   # OCR cyan
    "icon": ("#e879f9", "#4a044e", "#ffffff"),  # Icon magenta
}


@lru_cache(maxsize=8)
def _ui_font(size):
    for name in ("segoeui.ttf", "arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def _ruler_ticks(lo_px, hi_px, full_span, canvas_span):
    """Compute (canvas_pos, full_client_1000_value, is_major) ruler ticks for full or cropped frames."""
    crop_span = max(1, hi_px - lo_px)
    denom_full = max(1, full_span - 1)
    lo_1000 = lo_px * 1000.0 / denom_full
    hi_1000 = (hi_px - 1) * 1000.0 / denom_full
    span_1000 = max(1.0, hi_1000 - lo_1000)
    if span_1000 >= 600:
        minor, major = 100, 200
    elif span_1000 >= 250:
        minor, major = 50, 100
    elif span_1000 >= 100:
        minor, major = 25, 50
    elif span_1000 >= 40:
        minor, major = 10, 20
    else:
        minor, major = 5, 10
    start_val = (int(lo_1000 // minor) + 1) * minor
    ticks = []
    denom_crop = max(1, crop_span - 1)
    val = start_val
    while val < hi_1000 and val < 1000:
        if val > 0:
            full_pos = val * denom_full / 1000.0
            rel = (full_pos - lo_px) / denom_crop if crop_span > 1 else 0.0
            pos = round(rel * max(1, canvas_span - 1))
            if 1 <= pos < canvas_span - 1:
                ticks.append((pos, val, (val % major) == 0))
        val += minor
    return ticks


def encoded_frame(frame, marks, *, region=None, high_res=False, resolution=None):
    full_size = frame.size
    source = frame.crop(region) if region else frame
    if region:
        l,t,r,b=region
        marks=[{**m,"rect":[max(0,m["rect"][0]-l),max(0,m["rect"][1]-t),
                min(r-l,m["rect"][2]-l),min(b-t,m["rect"][3]-t)]} for m in marks if overlap(m["rect"],region)>0]
    original = source.size
    canvas = source.copy()
    if region: source.close()
    res_tier = str(resolution).lower() if isinstance(resolution, str) else None
    if res_tier not in _RESOLUTION_SPECS:
        res_tier = None
    # Finalize crisp LANCZOS canvas dimensions before drawing coordinate ticks & SoM labels.
    if res_tier is not None:
        max_dim, base_q = _RESOLUTION_SPECS[res_tier]
        canvas.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
    elif high_res or region:
        base_q = 85
        canvas.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    else:
        base_q = 72
        canvas.thumbnail((1280, 1280), Image.Resampling.LANCZOS)
    draw = ImageDraw.Draw(canvas)
    tick_font = _ui_font(max(9, min(11, round(min(canvas.size) / 72))))
    show_tick_labels = canvas.width >= 180 and canvas.height >= 120
    rx0, ry0, rx1, ry1 = region if region else (0, 0, full_size[0], full_size[1])
    x_ticks = _ruler_ticks(rx0, rx1, full_size[0], canvas.width)
    y_ticks = _ruler_ticks(ry0, ry1, full_size[1], canvas.height)
    last_x_right = -1
    for x, scale, major in x_ticks:
        tlen = 7 if major else 4
        for y0, y1 in ((0, tlen), (max(0, canvas.height - 1 - tlen), canvas.height - 1)):
            draw.line((x, y0, x, y1), fill="#647d9e", width=1)
        if major and show_tick_labels:
            txt = str(scale)
            tb = draw.textbbox((0, 0), txt, font=tick_font)
            tw, th = tb[2] - tb[0] + 4, tb[3] - tb[1] + 2
            tx = max(1, min(max(1, canvas.width - tw - 1), x - tw // 2))
            ty = min(max(0, canvas.height - th - 1), tlen + 1)
            if tx > last_x_right + 2:
                draw.rectangle((tx, ty, tx + tw, ty + th), fill="#142035", outline="#647d9e")
                draw.text((tx + 2 - tb[0], ty + 1 - tb[1]), txt, fill="#e2e8f0", font=tick_font)
                last_x_right = tx + tw
    last_y_bottom = -1
    for y, scale, major in y_ticks:
        tlen = 7 if major else 4
        for x0, x1 in ((0, tlen), (max(0, canvas.width - 1 - tlen), canvas.width - 1)):
            draw.line((x0, y, x1, y), fill="#647d9e", width=1)
        if major and show_tick_labels:
            txt = str(scale)
            tb = draw.textbbox((0, 0), txt, font=tick_font)
            tw, th = tb[2] - tb[0] + 4, tb[3] - tb[1] + 2
            ly_top = max(1, min(max(1, canvas.height - th - 1), y - th // 2))
            lx_left = min(max(0, canvas.width - tw - 1), tlen + 1)
            if ly_top > last_y_bottom + 2:
                draw.rectangle((lx_left, ly_top, lx_left + tw, ly_top + th), fill="#142035", outline="#647d9e")
                draw.text((lx_left + 2 - tb[0], ly_top + 1 - tb[1]), txt, fill="#e2e8f0", font=tick_font)
                last_y_bottom = ly_top + th
    if marks:
        mark_font = _ui_font(max(10, min(13, round(min(canvas.size) / 64))))
        sx, sy = canvas.width / original[0], canvas.height / original[1]
        occupied=[]
        centers=[(round(center(mark["rect"])[0]*sx),round(center(mark["rect"])[1]*sy)) for mark in marks]
        for mark in marks:
            outline_col, bg_col, text_col = _MARK_STYLES.get(mark.get("source"), _MARK_STYLES["UIA"])
            l, t, r, b = mark["rect"]
            l, t, r, b = round(l*sx), round(t*sy), max(round(l*sx), round(r*sx)-1), max(round(t*sy), round(b*sy)-1)
            draw.rectangle((l,t,r,b), outline=outline_col, width=1)
            label = str(mark["mark"])
            box = draw.textbbox((0,0), label, font=mark_font)
            bw, bh = box[2]-box[0]+5, box[3]-box[1]+3
            candidates=[]
            max_lx = max(0, canvas.width - bw - 1)
            max_ly = max(0, canvas.height - bh - 1)
            for px,py in ((l,t-bh),(r-bw,t-bh),(l,b+1),(r-bw,b+1)):
                lx=max(0,min(max_lx,px))
                ly=max(0,min(max_ly,py))
                candidates.append((lx,ly,lx+bw,ly+bh))
            def obscured(q):
                a,c,d,e=q
                return (sum(a-1<=x<=d+1 and c-1<=y<=e+1 for x,y in centers),sum(overlap(q,k) for k in occupied))
            choice=min(candidates,key=obscured)
            occupied.append(choice)
            lx,ly=choice[:2]
            draw.rectangle(choice, fill=bg_col, outline=outline_col)
            draw.text((lx+2-box[0], ly+1-box[1]), label, fill=text_col, font=mark_font)
    try:
        attempts = [(base_q, 1.0), (58, 1.0), (46, 0.82), (38, 0.68)]
        for quality, factor in attempts:
            work = canvas if factor == 1.0 else canvas.resize(
                (max(1, round(canvas.width * factor)), max(1, round(canvas.height * factor))),
                Image.Resampling.LANCZOS,
            )
            try:
                with io.BytesIO() as buf:
                    work.save(buf, "WEBP", quality=quality, method=2)
                    if buf.tell() <= 585000:
                        return list(work.size), {"mimeType": "image/webp", "data": base64.b64encode(buf.getvalue()).decode("ascii")}
            finally:
                if work is not canvas:
                    work.close()
        raise ValueError("窗口图超过回执容量，请使用较小窗口")
    finally:
        canvas.close()
