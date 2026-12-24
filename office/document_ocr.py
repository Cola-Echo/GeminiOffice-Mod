"""Read a bounded image or a PDF page with Windows native WinRT OCR (fast path) and offline RapidOCR fallback."""
import atexit
import base64
import ctypes
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import unicodedata
from functools import lru_cache
from time import monotonic

from reports import checked

IMAGE_TYPES={".png",".jpg",".jpeg",".webp",".bmp",".tif",".tiff",".gif"}
THREAD_PRIORITY_NORMAL = 0
THREAD_PRIORITY_BELOW_NORMAL = -1

_CJK_INTER_SPACE_RE = re.compile(
    r"(?<=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])"
)
_LAST_OCR_BACKEND = None
_WINRT_BRIDGE_LOCK = threading.Lock()
_WINRT_BRIDGE = None
_WINRT_BRIDGE_DISABLED = False


def fast_ocr_enabled():
    """Feature flag GEMINI_CUA_FAST_OCR (default ON; set to '0' to force pure RapidOCR)."""
    raw = os.environ.get("GEMINI_CUA_FAST_OCR", "1").strip().lower()
    return raw not in ("0", "false", "off", "no")


def last_ocr_backend():
    return _LAST_OCR_BACKEND


def _set_current_thread_priority(priority=THREAD_PRIORITY_NORMAL):
    if sys.platform != "win32":
        return
    try:
        from ctypes import wintypes as wt
        kernel32 = ctypes.windll.kernel32
        get_thread = kernel32.GetCurrentThread
        get_thread.argtypes = []
        get_thread.restype = wt.HANDLE
        set_prio = kernel32.SetThreadPriority
        set_prio.argtypes = [wt.HANDLE, ctypes.c_int]
        set_prio.restype = wt.BOOL
        set_prio(get_thread(), int(priority))
    except Exception:
        pass


def _lower_current_thread_priority():
    """Optional background-priority helper; interactive OCR uses NORMAL priority."""
    _set_current_thread_priority(THREAD_PRIORITY_BELOW_NORMAL)


def _normal_current_thread_priority():
    """Keep interactive CUA OCR worker thread at NORMAL priority to prevent CPU starvation."""
    _set_current_thread_priority(THREAD_PRIORITY_NORMAL)


def ocr_thread_count():
    return min(4, max(2, os.cpu_count() or 2))


@lru_cache(maxsize=1)
def _ocr_worker():
    return ThreadPoolExecutor(
        max_workers=1,
        thread_name_prefix="OfficeOcrRead",
        initializer=_normal_current_thread_priority,
    )


def _normalize_winrt_text(text):
    cleaned = str(text or "").strip()
    if not cleaned:
        return ""
    return _CJK_INTER_SPACE_RE.sub("", cleaned)


_WINRT_PS_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($op, $resultType) {
    $t = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
    $t.Wait()
    return $t.Result
}
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
$engine = $null
foreach ($l in $langs) {
    if ($l.LanguageTag -like 'zh*') {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($l)
        if ($engine) { break }
    }
}
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine -and $langs.Count -gt 0) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langs[0]) }
if (-not $engine) { throw 'no_winrt_ocr_engine' }
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while (($line = [Console]::In.ReadLine()) -ne $null) {
    if (-not $line) { continue }
    $bitmap = $null; $writer = $null; $stream = $null
    try {
        $bytes = [Convert]::FromBase64String($line)
        $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
        $writer = New-Object Windows.Storage.Streams.DataWriter($stream)
        $writer.WriteBytes($bytes)
        $null = Await ($writer.StoreAsync()) ([UInt32])
        $null = $writer.DetachStream()
        $stream.Seek(0)
        $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $ocr = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $rows = New-Object System.Collections.ArrayList
        foreach ($ln in $ocr.Lines) {
            $x1 = 1e9; $y1 = 1e9; $x2 = 0.0; $y2 = 0.0
            foreach ($w in $ln.Words) {
                $r = $w.BoundingRect
                if ($r.X -lt $x1) { $x1 = $r.X }
                if ($r.Y -lt $y1) { $y1 = $r.Y }
                if (($r.X + $r.Width) -gt $x2) { $x2 = $r.X + $r.Width }
                if (($r.Y + $r.Height) -gt $y2) { $y2 = $r.Y + $r.Height }
            }
            if ($x2 -gt $x1 -and $y2 -gt $y1) {
                [void]$rows.Add(@([math]::Round($x1,1), [math]::Round($y1,1), [math]::Round($x2,1), [math]::Round($y2,1), $ln.Text))
            }
        }
        $payload = @{ ok = $true; lines = $rows }
        [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 5 -InputObject $payload))
    } catch {
        $errMsg = ($_.Exception.Message -replace '[\r\n]+',' ')
        $payload = @{ ok = $false; error = $errMsg }
        [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 3 -InputObject $payload))
    } finally {
        if ($bitmap) { try { $bitmap.Dispose() } catch {} }
        if ($writer) { try { $writer.Dispose() } catch {} }
        if ($stream) { try { $stream.Dispose() } catch {} }
    }
    [Console]::Out.Flush()
}
"""


def _encode_image_to_png_bytes(data):
    """Convert BGR ndarray / bytes / PIL Image / file path into fast PNG bytes for WinRT OCR."""
    if isinstance(data, (bytes, bytearray, memoryview)):
        return bytes(data), None
    if isinstance(data, (str, Path)):
        return Path(data).read_bytes(), None
    # PIL Image
    if hasattr(data, "save") and hasattr(data, "size"):
        buf = io.BytesIO()
        data.save(buf, format="PNG", compress_level=1)
        return buf.getvalue(), data.size
    # numpy ndarray (BGR uint8 as passed by win_grounding / image_text / pdf_text)
    if hasattr(data, "shape") and hasattr(data, "dtype"):
        h, w = int(data.shape[0]), int(data.shape[1])
        try:
            import cv2
            ok, encoded = cv2.imencode(".png", data, [int(cv2.IMWRITE_PNG_COMPRESSION), 1])
            if ok:
                return encoded.tobytes(), (w, h)
        except Exception:
            pass
        from PIL import Image
        rgb = data[:, :, ::-1] if (len(data.shape) == 3 and data.shape[2] >= 3) else data
        with Image.fromarray(rgb) as im:
            buf = io.BytesIO()
            im.save(buf, format="PNG", compress_level=1)
            return buf.getvalue(), (w, h)
    return None, None


def _needs_rapidocr_fallback(data, winrt_lines):
    """Fall back to RapidOCR when WinRT returned nothing on a low-contrast / textured image."""
    if winrt_lines:
        return False
    if not (hasattr(data, "shape") and hasattr(data, "dtype")):
        return False
    try:
        import numpy as np
        arr = data
        h, w = int(arr.shape[0]), int(arr.shape[1])
        if h < 12 or w < 12:
            return False
        # Subsample for <0.5ms edge/contrast check.
        step_y = max(1, h // 160)
        step_x = max(1, w // 240)
        sub = arr[::step_y, ::step_x]
        gray = sub.mean(axis=2) if sub.ndim == 3 else sub.astype(np.float32)
        ptp = float(gray.max() - gray.min())
        if ptp < 18.0:
            return False  # Solid / blank canvas -> genuinely no text.
        gx = np.abs(np.diff(gray, axis=1))
        gy = np.abs(np.diff(gray, axis=0))
        edge_density = float(np.mean(gx >= 10.0) + np.mean(gy >= 10.0)) * 0.5
        return edge_density >= 0.008
    except Exception:
        return False


class _WinRTOcrBridge:
    """Warm hidden PowerShell child process hosting Windows.Media.Ocr.OcrEngine (~18-130ms/frame)."""

    def __init__(self, startup_timeout=4.0):
        enc = base64.b64encode(_WINRT_PS_SCRIPT.encode("utf-16-le")).decode("ascii")
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self._proc = subprocess.Popen(
            [
                "powershell.exe", "-NoProfile", "-NonInteractive",
                "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass",
                "-EncodedCommand", enc,
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            creationflags=flags,
        )
        ready_box = []

        def _read_ready():
            try:
                ready_box.append(self._proc.stdout.readline().strip())
            except Exception:
                ready_box.append("")

        t = threading.Thread(target=_read_ready, daemon=True, name="WinRtOcrInit")
        t.start()
        t.join(startup_timeout)
        if not ready_box or ready_box[0] != "READY":
            self.close()
            raise RuntimeError("winrt_ocr_bridge_init_failed")

    def is_alive(self):
        return self._proc is not None and self._proc.poll() is None

    def recognize_png_bytes(self, png_bytes, timeout=3.5):
        if not self.is_alive():
            raise RuntimeError("winrt_ocr_bridge_dead")
        b64 = base64.b64encode(png_bytes).decode("ascii")
        self._proc.stdin.write(b64 + "\n")
        self._proc.stdin.flush()
        out_box = []

        def _read_line():
            try:
                out_box.append(self._proc.stdout.readline())
            except Exception as exc:
                out_box.append(exc)

        t = threading.Thread(target=_read_line, daemon=True, name="WinRtOcrRead")
        t.start()
        t.join(timeout)
        if not out_box:
            self.close()
            raise TimeoutError("winrt_ocr_timeout")
        raw = out_box[0]
        if isinstance(raw, Exception) or not raw:
            self.close()
            raise RuntimeError("winrt_ocr_read_failed")
        parsed = json.loads(raw)
        if not isinstance(parsed, dict) or not parsed.get("ok"):
            raise RuntimeError(str((parsed or {}).get("error") or "winrt_ocr_error"))
        raw_lines = parsed.get("lines") or []
        if raw_lines and not isinstance(raw_lines[0], list):
            raw_lines = [raw_lines]
        result = []
        for row in raw_lines:
            if not isinstance(row, (list, tuple)) or len(row) < 5:
                continue
            txt = _normalize_winrt_text(row[4])
            if txt:
                result.append((float(row[0]), float(row[1]), float(row[2]), float(row[3]), txt))
        return result

    def close(self):
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except Exception:
                    pass
        try:
            proc.terminate()
            proc.wait(timeout=1.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def shutdown_fast_ocr():
    global _WINRT_BRIDGE
    with _WINRT_BRIDGE_LOCK:
        bridge = _WINRT_BRIDGE
        _WINRT_BRIDGE = None
    if bridge is not None:
        bridge.close()


atexit.register(shutdown_fast_ocr)


def _try_winrt_ocr_lines(data):
    """Run Windows native WinRT OcrEngine if available; returns list of lines or None to trigger RapidOCR fallback."""
    global _WINRT_BRIDGE, _WINRT_BRIDGE_DISABLED
    if sys.platform != "win32" or not fast_ocr_enabled():
        return None
    png_bytes, dims = _encode_image_to_png_bytes(data)
    if not png_bytes:
        return None
    # WinRT OcrEngine caps bitmap dimensions at OcrEngine.MaxImageDimension (typically 4096-16384);
    # skip tiny degenerate strips where RapidOCR is more accurate.
    if dims is not None and (dims[0] < 16 or dims[1] < 16):
        return None
    with _WINRT_BRIDGE_LOCK:
        if _WINRT_BRIDGE_DISABLED:
            return None
        try:
            if _WINRT_BRIDGE is None or not _WINRT_BRIDGE.is_alive():
                _WINRT_BRIDGE = _WinRTOcrBridge()
            return _WINRT_BRIDGE.recognize_png_bytes(png_bytes)
        except Exception:
            if _WINRT_BRIDGE is not None:
                _WINRT_BRIDGE.close()
                _WINRT_BRIDGE = None
            return None


@lru_cache(maxsize=1)
def engine():
    from rapidocr_onnxruntime import RapidOCR
    return RapidOCR(intra_op_num_threads=ocr_thread_count(), inter_op_num_threads=1)


def _run_rapidocr_lines(data):
    rows, _ = engine()(data)
    lines = []
    for points, text, _ in rows or []:
        if text.strip():
            xs, ys = zip(*points)
            lines.append((min(xs), min(ys), max(xs), max(ys), text.strip()))
    return lines


def _run_ocr_lines(data):
    global _LAST_OCR_BACKEND
    if fast_ocr_enabled() and sys.platform == "win32":
        winrt_lines = _try_winrt_ocr_lines(data)
        if winrt_lines is not None and not _needs_rapidocr_fallback(data, winrt_lines):
            _LAST_OCR_BACKEND = "winrt"
            return winrt_lines
    _LAST_OCR_BACKEND = "rapidocr"
    return _run_rapidocr_lines(data)


def ocr_lines(data):
    return _ocr_worker().submit(_run_ocr_lines, data).result()


def reading_order(lines):
    # Group overlapping baselines, then order cells left to right.
    result = []
    current = []
    top = bottom = 0
    for line in sorted(lines, key=lambda p: ((p[1]+p[3])/2, p[0])):
        if current and min(bottom,line[3])-max(top,line[1]) < .5*min(bottom-top,line[3]-line[1]):
            result.append("\t".join(p[4] for p in sorted(current, key=lambda p:p[0])))
            current = []
        if current:
            top,bottom=max(top,line[1]),min(bottom,line[3])
        else:
            top,bottom=line[1],line[3]
        current.append(line)
    if current:
        result.append("\t".join(p[4] for p in sorted(current, key=lambda p:p[0])))
    return "\n".join(result)


def image_text(path):
    from PIL import Image, ImageOps
    with Image.open(path) as im:
        checked(im.width*im.height<=32_000_000,"图片较大，请先裁取相关页面")
        im.thumbnail((2000,2000))
        oriented=ImageOps.exif_transpose(im).convert("RGB")
        try:
            import numpy as np
            bgr = np.ascontiguousarray(np.asarray(oriented)[:, :, ::-1])
            return reading_order(ocr_lines(bgr))
        except ImportError:
            stream=io.BytesIO()
            oriented.save(stream,format="PNG")
            return reading_order(ocr_lines(stream.getvalue()))


def preview_image(path, attach):
    import base64
    from PIL import Image, ImageOps
    with Image.open(path) as original:
        checked(original.width * original.height <= 32_000_000, "图片较大，请先裁取相关区域")
        result = {"source": "image", "original_width": original.width, "original_height": original.height}
        if original.format == "GIF":
            result["frame_count"] = original.n_frames
            original.seek(0)
        if not attach:
            return {**result, "note": "使用单项 inspect 或在单批内选择最多三张图片可取得视觉附件"}
        oriented = ImageOps.exif_transpose(original)
        oriented.thumbnail((1600, 1600))
        for width, quality in ((1600, 86), (1440, 74), (1080, 60), (800, 48)):
            oriented.thumbnail((width, width))
            with io.BytesIO() as output:
                oriented.save(output, format="WEBP", quality=quality)
                if output.tell() <= 585_000:
                    return {**result, "width": oriented.width, "height": oriented.height,
                            "_image": {"mimeType": "image/webp", "data": base64.b64encode(output.getvalue()).decode("ascii")}}
    raise ValueError("图片压缩后仍超出回传上限")


@contextmanager
def open_pdf(path, password=None):
    import pymupdf
    with pymupdf.open(path) as doc:
        if doc.needs_pass:
            checked(isinstance(password, str) and password and doc.authenticate(password),
                    "PDF 已加密，请传入正确的文档 password 密码")
        yield doc


def pdf_page(doc, index):
    """Hide password widgets in the in-memory document, including their appearance."""
    import pymupdf
    page = doc[index]
    # Omitting field_value alone is insufficient. Text, tables and pixmaps
    # can include the visible widget text as well. Never save these edits.
    for field in list(page.widgets(types=[pymupdf.PDF_WIDGET_TYPE_TEXT]) or ()):
        if field.field_flags & pymupdf.PDF_TX_FIELD_IS_PASSWORD:
            page.delete_widget(field)
    return page


def pdf_markup(page):
    import pymupdf
    annotations = [{"type": a.type[1], "rect": list(a.rect), "content": a.info.get("content", "")}
                   for a in page.annots() or ()]
    widgets = []
    for field in page.widgets() or ():
        item = {"name": field.field_name, "type": field.field_type_string, "rect": list(field.rect)}
        if not (field.field_type == pymupdf.PDF_WIDGET_TYPE_TEXT and
                field.field_flags & pymupdf.PDF_TX_FIELD_IS_PASSWORD):
            item["value"] = field.field_value
        widgets.append(item)
    return {"annotations": annotations, "widgets": widgets}


def pdf_structure(page):
    # PyMuPDF otherwise prints a one-time layout recommendation on the worker's RPC stdout.
    os.environ.setdefault("PYMUPDF_SUGGEST_LAYOUT_ANALYZER", "0")
    tables = [{"bbox": list(table.bbox), "rows": table.extract()}
              for table in page.find_tables().tables]
    return {"tables": tables, **pdf_markup(page)}


def render_pdf_pages(doc, targets):
    import pymupdf
    pages, images = [], []
    for number in targets:
        page = pdf_page(doc, number - 1)
        zoom = min(2.5, 1600 / max(page.rect.width, page.rect.height, 1))
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), colorspace=pymupdf.csRGB, alpha=False)
        raw = pix.tobytes("jpeg", jpg_quality=86)
        pages.append({"page": number, "width": pix.width, "height": pix.height})
        images.append({"mimeType": "image/jpeg", "data": base64.b64encode(raw).decode("ascii")})
    first = pages[0]
    return {"image_page": first["page"], "width": first["width"], "height": first["height"],
            "image_pages": pages, **({"_image": images[0]} if len(images) == 1 else {"_images": images})}


def pdf_text(page,ocr):
    text=page.get_text()
    if not ocr:
        return text,"text_layer"
    import pymupdf
    if text.strip():
        images = page.get_image_info()
        area = max(1,page.rect.get_area())
        image_area = sum((pymupdf.Rect(im["bbox"]) * page.rotation_matrix & page.rect).get_area()
                         for im in images if im["width"] >= 24 and im["height"] >= 12)
        if image_area < min(area*.015, 2400):
            return text,"text_layer"
    zoom=min(2.5,1800/max(page.rect.width,page.rect.height,1))
    pix=page.get_pixmap(matrix=pymupdf.Matrix(zoom,zoom),colorspace=pymupdf.csRGB,alpha=False)
    try:
        import numpy as np
        rgb = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 3)
        bgr = np.ascontiguousarray(rgb[:, :, ::-1])
        raster = ocr_lines(bgr)
    except ImportError:
        raster = ocr_lines(pix.tobytes("png"))
    if not text.strip():
        return reading_order(raster),"ocr"
    native=[]
    transform=page.rotation_matrix * pymupdf.Matrix(zoom,zoom)
    for block in page.get_text("dict",flags=pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES)["blocks"]:
        for line in block.get("lines",[]):
            value="".join(span["text"] for span in line["spans"]).strip()
            if value:
                rect=pymupdf.Rect(line["bbox"])*transform
                native.append((*rect,value))
    def normalized(value):
        return "".join(unicodedata.normalize("NFKC",value).casefold().split())
    def already_present(hit):
        box=pymupdf.Rect(hit[:4])
        value=normalized(hit[4])
        return any((box & pymupdf.Rect(line[:4])).get_area() >= .45*box.get_area()
                   and value in normalized(line[4]) for line in native)
    extra=[line for line in raster if not already_present(line)]
    return (reading_order(native+extra),"text_layer+ocr") if extra else (text,"text_layer")


def pdf_pages(doc,offset,limit,ocr,deadline_seconds=12,*,include_markup=False):
    # Return the first unread page if a dense scan uses most of the call budget.
    deadline=monotonic()+deadline_seconds
    for index in range(offset,min(len(doc),offset+limit)):
        if ocr and index>offset and monotonic()>=deadline:
            break
        page = pdf_page(doc, index)
        text,source=pdf_text(page,ocr)
        if include_markup:
            meta = pdf_markup(page)
            extra = [a["content"] for a in meta["annotations"]]
            for field in meta["widgets"]:
                extra.extend((field["name"], field.get("value")))
            text = "\n".join(str(s) for s in (text, *extra) if s)
        yield index,text,source
