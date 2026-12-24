"""Install and verify the pinned, CPU-compatible icon detector, plus pure-local offline fallback."""
import argparse
import hashlib
import os
import stat
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path


REPO = "onnx-community/OmniParser-v2.0_icon_detect"
REVISION = "f0fbccdf5f56c2a689f669b95cb4f67bcf4e12b1"
SHA256 = "c0d3d261e3368a5e51fe0d632c5d62e4bd4da489ac4b95fbbee450eb640e36fe"
SIZE = 80_305_670
NAME = "omniparser-v2-icon-detect.onnx"
URL = f"https://huggingface.co/{REPO}/resolve/{REVISION}/onnx/model.onnx"

_VERIFIED_CACHE = {}
_VERIFIED_LOCK = threading.Lock()
_VERIFIED_CACHE_MAX = 64


def clear_verified_cache():
    with _VERIFIED_LOCK:
        _VERIFIED_CACHE.clear()


def verified(path):
    abs_path = os.path.abspath(os.fspath(path))
    try:
        st = os.stat(abs_path)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode) or st.st_size != SIZE:
        return False
    cache_key = (abs_path, st.st_mtime_ns, st.st_size)
    with _VERIFIED_LOCK:
        cached_sha = _VERIFIED_CACHE.get(cache_key)
    if cached_sha is not None and cached_sha == SHA256:
        return True
    try:
        with open(abs_path, "rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
    except OSError:
        return False
    ok = digest == SHA256
    with _VERIFIED_LOCK:
        for existing_key in [k for k in _VERIFIED_CACHE if k[0] == abs_path and k != cache_key]:
            _VERIFIED_CACHE.pop(existing_key, None)
        if ok:
            if len(_VERIFIED_CACHE) >= _VERIFIED_CACHE_MAX:
                _VERIFIED_CACHE.pop(next(iter(_VERIFIED_CACHE)), None)
            _VERIFIED_CACHE[cache_key] = digest
        else:
            _VERIFIED_CACHE.pop(cache_key, None)
    return ok


def _iou(a, b):
    iw = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    ih = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = iw * ih
    if inter <= 0:
        return 0.0
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / max(1, union)


def _nms_boxes(scored_boxes, iou_thresh=0.45, max_boxes=120):
    scored_boxes.sort(key=lambda item: item[0], reverse=True)
    kept = []
    for score, box in scored_boxes:
        if any(_iou(box, prev) > iou_thresh for prev in kept):
            continue
        kept.append(box)
        if len(kept) >= max_boxes:
            break
    return kept


def _connected_components_numpy(mask, *, min_w, min_h, max_w, max_h):
    """Pure-numpy 4-neighbor connected-component bounding boxes when OpenCV is unavailable."""
    import numpy as np
    h, w = mask.shape
    ys, xs = np.nonzero(mask)
    if len(ys) == 0:
        return []
    visited = np.zeros((h, w), dtype=np.uint8)
    boxes = []
    for idx in range(len(ys)):
        sy, sx = int(ys[idx]), int(xs[idx])
        if visited[sy, sx]:
            continue
        visited[sy, sx] = 1
        stack = [(sy, sx)]
        minx = maxx = sx
        miny = maxy = sy
        pixels = 0
        while stack:
            cy, cx = stack.pop()
            pixels += 1
            if cx < minx:
                minx = cx
            elif cx > maxx:
                maxx = cx
            if cy < miny:
                miny = cy
            elif cy > maxy:
                maxy = cy
            for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not visited[ny, nx]:
                    visited[ny, nx] = 1
                    stack.append((ny, nx))
        bw, bh = maxx - minx + 1, maxy - miny + 1
        if min_w <= bw <= max_w and min_h <= bh <= max_h:
            boxes.append((minx, miny, maxx + 1, maxy + 1, pixels))
    return boxes


def detect_icons_local(frame, *, max_boxes=120, min_size=12, max_size=160):
    """Pure-local lightweight edge + connected-component contour icon detector (zero network/ONNX)."""
    import numpy as np
    start = time.perf_counter()
    w, h = frame.size
    if w < min_size or h < min_size:
        return [], round((time.perf_counter() - start) * 1000)

    # Downscale very large frames to keep CPU latency under ~25ms while preserving icon geometry.
    scale = min(1.0, 960.0 / max(w, h))
    rw, rh = max(1, round(w * scale)), max(1, round(h * scale))
    if scale < 1.0:
        work_img = frame.convert("L").resize((rw, rh))
    else:
        work_img = frame.convert("L")
    try:
        gray = np.asarray(work_img, dtype=np.uint8)
    finally:
        work_img.close()

    scaled_min = max(8, round(min_size * scale))
    scaled_max = max(scaled_min + 4, round(max_size * scale))
    scored = []

    try:
        import cv2
        edges = cv2.Canny(gray, 50, 150)
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
        closed = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, kernel, iterations=1)
        contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for cnt in contours:
            x, y, bw, bh = cv2.boundingRect(cnt)
            if not (scaled_min <= bw <= scaled_max and scaled_min <= bh <= scaled_max):
                continue
            aspect = bw / max(1.0, float(bh))
            if not (0.25 <= aspect <= 4.0):
                continue
            roi_edges = edges[y:y + bh, x:x + bw]
            edge_density = float(np.count_nonzero(roi_edges)) / max(1, bw * bh)
            if edge_density < 0.04 or edge_density > 0.85:
                continue
            l = max(0, min(w - 1, round(x / scale)))
            t = max(0, min(h - 1, round(y / scale)))
            r = max(l + 1, min(w, round((x + bw) / scale)))
            b = max(t + 1, min(h, round((y + bh) / scale)))
            if (r - l) >= min_size and (b - t) >= min_size:
                # Favor compact square-ish UI icons/buttons with crisp edges.
                squareness = min(aspect, 1.0 / aspect)
                scored.append((edge_density * (0.5 + 0.5 * squareness), (l, t, r, b)))
    except ImportError:
        g16 = gray.astype(np.int16)
        gx = np.abs(np.diff(g16, axis=1, prepend=g16[:, :1]))
        gy = np.abs(np.diff(g16, axis=0, prepend=g16[:1, :]))
        edge_mask = (gx >= 24) | (gy >= 24)
        # 1-pixel horizontal+vertical dilation bridges broken strokes into coherent icon components.
        dilated = edge_mask.copy()
        dilated[:, 1:] |= edge_mask[:, :-1]
        dilated[:, :-1] |= edge_mask[:, 1:]
        dilated[1:, :] |= edge_mask[:-1, :]
        dilated[:-1, :] |= edge_mask[1:, :]
        for x0, y0, x1, y1, px_cnt in _connected_components_numpy(
            dilated, min_w=scaled_min, min_h=scaled_min, max_w=scaled_max, max_h=scaled_max
        ):
            bw, bh = x1 - x0, y1 - y0
            aspect = bw / max(1.0, float(bh))
            if not (0.25 <= aspect <= 4.0):
                continue
            density = float(np.count_nonzero(edge_mask[y0:y1, x0:x1])) / max(1, bw * bh)
            if density < 0.04 or density > 0.85:
                continue
            l = max(0, min(w - 1, round(x0 / scale)))
            t = max(0, min(h - 1, round(y0 / scale)))
            r = max(l + 1, min(w, round(x1 / scale)))
            b = max(t + 1, min(h, round(y1 / scale)))
            if (r - l) >= min_size and (b - t) >= min_size:
                squareness = min(aspect, 1.0 / aspect)
                scored.append((density * (0.5 + 0.5 * squareness), (l, t, r, b)))

    boxes = _nms_boxes(scored, iou_thresh=0.45, max_boxes=max_boxes)
    return boxes, round((time.perf_counter() - start) * 1000)


def detect_icons(frame, model_dir=None, *, allow_fallback=True, max_boxes=120):
    """Detect icons using verified ONNX model when available, gracefully degrading to local contour detector offline."""
    if model_dir is not None:
        model_path = Path(model_dir) / NAME
        if verified(model_path):
            try:
                from win_grounding import icon_boxes
                boxes, ms = icon_boxes(frame, model_dir)
                return boxes[:max_boxes], ms, "onnx"
            except Exception:
                if not allow_fallback:
                    raise
    if not allow_fallback:
        raise ValueError("未安装已校验的图标模型")
    boxes, ms = detect_icons_local(frame, max_boxes=max_boxes)
    return boxes, ms, "local_contour"


def install(folder, *, allow_offline_fallback=False):
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / NAME
    if verified(target):
        return target
    offline_env = str(os.environ.get("GEMINI_OFFICE_OFFLINE_ICONS", "")).strip().lower() in ("1", "true", "yes")
    if offline_env and allow_offline_fallback:
        return None
    request = urllib.request.Request(URL, headers={"User-Agent": "GeminiOffice-model-installer"})
    with tempfile.NamedTemporaryFile(dir=folder, prefix="icon-", suffix=".partial", delete=False) as tmp:
        partial = Path(tmp.name)
    try:
        with urllib.request.urlopen(request, timeout=40) as response, partial.open("wb") as dest:
            total = 0
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                if total > SIZE:
                    raise ValueError("图标模型下载超出固定版本大小")
                dest.write(chunk)
        if not verified(partial):
            raise ValueError("图标模型校验失败")
        os.replace(partial, target)
        return target
    except (urllib.error.URLError, OSError, TimeoutError):
        if allow_offline_fallback or offline_env:
            return None
        raise
    finally:
        partial.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path,
                        default=Path(os.environ["LOCALAPPDATA"]) / "GeminiOffice/models")
    parser.add_argument("--allow-offline", action="store_true",
                        help="Gracefully return fallback mode when huggingface.co is unreachable")
    parsed = parser.parse_args()
    result = install(parsed.directory, allow_offline_fallback=parsed.allow_offline)
    print(result if result is not None else "local_contour_fallback")
