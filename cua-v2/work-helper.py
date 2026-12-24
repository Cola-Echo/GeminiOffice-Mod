"""Resident stdio helper for work-browser.mjs: DPAPI protect/unprotect and in-memory WebP/JPEG compression."""
import base64
import ctypes
from ctypes import wintypes
import io
import json
import os
import sys


class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


_crypt32 = None
_kernel32 = None
_PIL_Image = None
_PIL_WEBP_SUPPORTED = None


def _ensure_pil():
    global _PIL_Image, _PIL_WEBP_SUPPORTED
    if _PIL_Image is None:
        from PIL import Image, features
        _PIL_Image = Image
        try:
            _PIL_WEBP_SUPPORTED = bool(features.check("webp"))
        except Exception:
            _PIL_WEBP_SUPPORTED = False
    return _PIL_Image, bool(_PIL_WEBP_SUPPORTED)


def _detect_image_format(raw):
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp", "image/webp"
    if len(raw) >= 8 and raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "png", "image/png"
    if len(raw) >= 2 and raw[0] == 0xFF and raw[1] == 0xD8:
        return "jpeg", "image/jpeg"
    return "jpeg", "image/jpeg"


def _init_win32():
    global _crypt32, _kernel32
    if _crypt32 is None:
        _crypt32 = ctypes.windll.crypt32
        _kernel32 = ctypes.windll.kernel32


def _dpapi(mode, raw):
    _init_win32()
    buf = ctypes.create_string_buffer(raw, max(1, len(raw)))
    inb = DATA_BLOB(len(raw), buf)
    outb = DATA_BLOB()
    if mode == "protect":
        ok = _crypt32.CryptProtectData(ctypes.byref(inb), None, None, None, None, 1, ctypes.byref(outb))
    else:
        ok = _crypt32.CryptUnprotectData(ctypes.byref(inb), None, None, None, None, 1, ctypes.byref(outb))
    if not ok:
        raise RuntimeError(f"dpapi_{mode}_failed")
    try:
        return ctypes.string_at(outb.pbData, outb.cbData)
    finally:
        if outb.pbData:
            _kernel32.LocalFree(outb.pbData)


def _compress_image(raw, max_bytes, qualities, prefer_format="webp"):
    Image, webp_ok = _ensure_pil()
    use_webp = (str(prefer_format or "webp").lower() == "webp") and webp_ok
    out_fmt = "WEBP" if use_webp else "JPEG"
    out_mime = "image/webp" if use_webp else "image/jpeg"

    with Image.open(io.BytesIO(raw)) as src:
        img = src.convert("RGB") if src.mode != "RGB" else src.copy()
    try:
        width, height = img.size
        best = None
        best_q = None
        best_size = (width, height)

        def encode(target_img, q):
            buf = io.BytesIO()
            if out_fmt == "WEBP":
                target_img.save(buf, format="WEBP", quality=int(q), method=4)
            else:
                target_img.save(buf, format="JPEG", quality=int(q), subsampling=2)
            return buf.getvalue()

        for q in qualities:
            out = encode(img, q)
            best, best_q, best_size = out, q, img.size
            if len(out) <= max_bytes:
                return out, best_size[0], best_size[1], best_q, False, out_fmt.lower(), out_mime

        resample = getattr(getattr(Image, "Resampling", Image), "BILINEAR", Image.BILINEAR)
        resize_qualities = (50, 36, 24) if out_fmt == "WEBP" else (42, 30, 22)
        for scale in (0.85, 0.72, 0.60, 0.50, 0.40, 0.30):
            nw = max(1, int(round(width * scale)))
            nh = max(1, int(round(height * scale)))
            resized = img.resize((nw, nh), resample)
            try:
                for q in resize_qualities:
                    out = encode(resized, q)
                    best, best_q, best_size = out, q, (nw, nh)
                    if len(out) <= max_bytes:
                        return out, nw, nh, q, True, out_fmt.lower(), out_mime
            finally:
                resized.close()

        return best, best_size[0], best_size[1], best_q, True, out_fmt.lower(), out_mime
    finally:
        img.close()


def handle_request(req):
    op = req.get("op")
    if op == "ping":
        return {"ok": True, "pid": os.getpid()}
    if op == "shutdown":
        return {"ok": True, "shutdown": True}
    if op in ("dpapi_protect", "dpapi_unprotect"):
        raw = base64.b64decode(req.get("data_b64") or "")
        mode = "protect" if op == "dpapi_protect" else "unprotect"
        res = _dpapi(mode, raw)
        return {"ok": True, "data_b64": base64.b64encode(res).decode("ascii")}
    if op == "compress_image":
        in_b64 = req.get("data_b64") or ""
        raw = base64.b64decode(in_b64)
        max_bytes = int(req.get("max_bytes") or 585000)
        qualities = req.get("qualities") or [68, 50, 38, 26]
        prefer_format = str(req.get("format") or req.get("prefer_format") or "webp").lower()
        always_convert = bool(req.get("always_convert", False))
        in_fmt, in_mime = _detect_image_format(raw)
        if len(raw) <= max_bytes and not (always_convert and prefer_format == "webp" and in_fmt != "webp"):
            return {
                "ok": True,
                "data_b64": in_b64,
                "bytes": len(raw),
                "format": in_fmt,
                "mime_type": in_mime,
                "reencoded": False,
            }
        out, w, h, q, resized, out_fmt, out_mime = _compress_image(raw, max_bytes, qualities, prefer_format=prefer_format)
        return {
            "ok": True,
            "data_b64": base64.b64encode(out).decode("ascii"),
            "bytes": len(out),
            "width": w,
            "height": h,
            "quality": q,
            "resized": resized,
            "format": out_fmt,
            "mime_type": out_mime,
            "reencoded": True,
        }
    return {"ok": False, "error": f"unknown_op:{op}"}


def main():
    stdin = sys.stdin
    stdout = sys.stdout
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            resp = handle_request(req)
        except Exception as exc:
            resp = {"ok": False, "error": str(exc)[:240]}
        if req_id is not None:
            resp["id"] = req_id
        stdout.write(json.dumps(resp, ensure_ascii=False, separators=(",", ":")) + "\n")
        stdout.flush()
        if resp.get("shutdown"):
            break


if __name__ == "__main__":
    main()
