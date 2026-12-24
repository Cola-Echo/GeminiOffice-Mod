"""Explicit clipboard operations. Read formats under one lock and protect competing copies."""
import base64
import ctypes
import hashlib
import io
import os
import re
import struct
import time
from contextlib import contextmanager
from ctypes import wintypes

import win32api
import win32clipboard as clip
import win32con
import win32crypt
import win32gui
from PIL import Image

from artifact_io import check_write
from project_space import state_directory
from reports import checked
from worker import atomic_json, read_json

MAX_PIXELS = 40_000_000
MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024
MARKER = "GeminiOffice.ClipboardReceipt.v1"

_user32 = ctypes.windll.user32
_kernel32 = ctypes.windll.kernel32
_is_hung_window = _user32.IsHungAppWindow
_is_hung_window.argtypes = [wintypes.HWND]
_is_hung_window.restype = wintypes.BOOL
_global_alloc = _kernel32.GlobalAlloc
_global_alloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
_global_alloc.restype = wintypes.HANDLE
_global_lock = _kernel32.GlobalLock
_global_lock.argtypes = [wintypes.HANDLE]
_global_lock.restype = ctypes.c_void_p
_global_unlock = _kernel32.GlobalUnlock
_global_unlock.argtypes = [wintypes.HANDLE]
_global_unlock.restype = wintypes.BOOL
_global_size = _kernel32.GlobalSize
_global_size.argtypes = [wintypes.HANDLE]
_global_size.restype = ctypes.c_size_t
_global_free = _kernel32.GlobalFree
_global_free.argtypes = [wintypes.HANDLE]
_global_free.restype = wintypes.HANDLE
_is_format_available = _user32.IsClipboardFormatAvailable
_is_format_available.argtypes = [wintypes.UINT]
_is_format_available.restype = wintypes.BOOL
_register_format = _user32.RegisterClipboardFormatW
_register_format.argtypes = [wintypes.LPCWSTR]
_register_format.restype = wintypes.UINT


def sequence():
    return _user32.GetClipboardSequenceNumber() & 0xffffffff


def peek_kinds():
    """Lock-free clipboard kind check without ever calling OpenClipboard()."""
    kinds = []
    png_fmt = _register_format("PNG")
    html_fmt = _register_format("HTML Format")
    if (_is_format_available(win32con.CF_DIB) or _is_format_available(17)
            or (png_fmt and _is_format_available(png_fmt))):
        kinds.append("图")
    if _is_format_available(win32con.CF_HDROP):
        kinds.append("文件")
    if _is_format_available(win32con.CF_UNICODETEXT) or _is_format_available(win32con.CF_TEXT):
        kinds.append("文")
    if html_fmt and _is_format_available(html_fmt):
        kinds.append("HTML")
    rtf_fmt = _register_format("Rich Text Format")
    if rtf_fmt and _is_format_available(rtf_fmt):
        kinds.append("RTF")
    return kinds


@contextmanager
def opened():
    owner = win32gui.CreateWindowEx(0, "STATIC", "", 0, 0, 0, 0, 0, 0, 0, 0, None)
    try:
        deadline = time.monotonic() + .7
        while True:
            try:
                clip.OpenClipboard(owner)
                break
            except clip.error:
                if time.monotonic() >= deadline:
                    raise ValueError("clipboard_busy：剪贴板正在使用")
                time.sleep(.02)
        try:
            yield
        finally:
            clip.CloseClipboard()
    finally:
        win32gui.DestroyWindow(owner)


def format_names():
    known = {getattr(win32con, n): n for n in ("CF_TEXT", "CF_BITMAP", "CF_DIB", "CF_UNICODETEXT",
             "CF_HDROP", "CF_LOCALE", "CF_OEMTEXT", "CF_ENHMETAFILE")}
    known[17] = "CF_DIBV5"
    names = []
    fmt = clip.EnumClipboardFormats(0)
    while fmt:
        if fmt in known:
            names.append(known[fmt])
        elif fmt >= 0xc000:
            try:
                names.append(clip.GetClipboardFormatName(fmt))
            except (clip.error, KeyError, StopIteration):
                names.append(str(fmt))
        else:
            names.append(str(fmt))
        fmt = clip.EnumClipboardFormats(fmt)
    return names


def _html_payload(fragment):
    checked(isinstance(fragment, str) and len(fragment) <= 500000 and "\0" not in fragment,
            "html 需要不含空字符的 HTML 片段，最多 500000 字")
    body = fragment.encode("utf-8")
    header = (b"Version:1.0\r\nStartHTML:%010d\r\nEndHTML:%010d\r\n"
              b"StartFragment:%010d\r\nEndFragment:%010d\r\n")
    prefix = b"<html><body><!--StartFragment-->"
    suffix = b"<!--EndFragment--></body></html>"
    start_html = len(header % (0, 0, 0, 0))
    start = start_html + len(prefix)
    end = start + len(body)
    return header % (start_html, end + len(suffix), start, end) + prefix + body + suffix + b"\0"


def _hdrop_payload(paths):
    # DROPFILES contains DWORD pFiles, POINT, BOOL fNC, BOOL fWide.
    header = struct.Struct("<IiiII")
    names = "\0".join(str(path) for path in paths) + "\0\0"
    return header.pack(header.size, 0, 0, 0, 1) + names.encode("utf-16-le")


def _rtf_payload(value):
    checked(isinstance(value, str) and len(value) <= 500000 and "\0" not in value
            and value.startswith(r"{\rtf") and value.rstrip().endswith("}"), "rtf 需要完整的 RTF 文档，最多 500000 字")
    # Registered RTF is a byte stream. Preserve ANSI bytes and encode literal Unicode as signed UTF-16 units.
    def escape_unicode(match):
        units = struct.iter_unpack("<h", match[0].encode("utf-16-le"))
        return r"{\uc1" + "".join(r"\u%d?" % unit for (unit,) in units) + "}"
    return re.sub(r"[^\x00-\xff]+", escape_unicode, value).encode("latin-1") + b"\0"


def _color_copy(image):
    return image.convert("RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB")


def html_fragment(raw):
    head = raw[:2048]
    start = re.search(rb"StartFragment:\s*(\d+)", head, re.I)
    end = re.search(rb"EndFragment:\s*(\d+)", head, re.I)
    if start and end and 0 <= int(start[1]) <= int(end[1]) <= len(raw):
        raw = raw[int(start[1]):int(end[1])]
    elif b"<!--StartFragment-->" in raw:
        raw = raw.partition(b"<!--StartFragment-->")[2].partition(b"<!--EndFragment-->")[0]
    return raw.rstrip(b"\0").decode("utf-8", "replace")


def _decode_dib(raw):
    """Safely decode CF_DIB / CF_DIBV5 bytes, including 32-bit BI_BITFIELDS."""
    try:
        with Image.open(io.BytesIO(raw)) as dib:
            checked(dib.width * dib.height <= MAX_PIXELS, "剪贴板图像过大")
            dib.load()
            return _color_copy(dib)
    except Exception:
        pass
    if len(raw) < 40:
        raise ValueError("剪贴板 DIB 图像头不完整")
    header_size, width, height, planes, bpp, comp, img_size, _, _, clr_used, _ = struct.unpack_from("<IiiHHIIiiII", raw, 0)
    abs_h = abs(height)
    checked(width > 0 and abs_h > 0 and width * abs_h <= MAX_PIXELS, "剪贴板图像尺寸无效或过大")
    # Prepend a 14-byte BITMAPFILEHEADER so Pillow's full BMP decoder handles V4/V5/BITFIELDS.
    extra = 12 if (header_size == 40 and comp == 3) else 0
    palette = (clr_used if clr_used else (1 << bpp if bpp <= 8 else 0)) * 4
    pixel_offset = 14 + header_size + extra + palette
    bmp_header = struct.pack("<2sIHHI", b"BM", 14 + len(raw), 0, 0, pixel_offset)
    try:
        with Image.open(io.BytesIO(bmp_header + raw)) as bmp:
            bmp.load()
            return _color_copy(bmp)
    except Exception:
        if bpp == 32 and comp in (0, 3):
            offset = header_size + extra + palette
            expected = width * abs_h * 4
            if len(raw) >= offset + expected:
                pixels = raw[offset:offset + expected]
                img = Image.frombytes("RGB", (width, abs_h), pixels, "raw", "BGRX")
                return img if height < 0 else img.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
        raise ValueError("无法解码剪贴板 DIB 图像")


def _clipboard_owner():
    try:
        return clip.GetClipboardOwner() if hasattr(clip, "GetClipboardOwner") else None
    except Exception:
        return None


def _clipboard_owner_hung():
    try:
        owner = clip.GetClipboardOwner() if hasattr(clip, "GetClipboardOwner") else 0
        if owner and isinstance(owner, int) and hasattr(win32gui, "IsWindow") and win32gui.IsWindow(owner):
            return bool(_is_hung_window(owner))
    except Exception:
        pass
    return False


def _read_format_bytes_locked(fmt):
    """Read raw bytes for a clipboard format, supporting bytes/bytearray/memoryview and HGLOBAL fallback."""
    try:
        raw = clip.GetClipboardData(fmt)
    except Exception:
        raw = None
    if isinstance(raw, (bytes, bytearray, memoryview)):
        data = bytes(raw)
        if data:
            return data
    if hasattr(clip, "GetClipboardDataHandle"):
        try:
            handle = clip.GetClipboardDataHandle(fmt)
            if isinstance(handle, int) and handle > 0:
                length = _global_size(handle)
                if 0 < length <= MAX_SNAPSHOT_BYTES:
                    ptr = _global_lock(handle)
                    if ptr:
                        try:
                            return ctypes.string_at(ptr, length)
                        finally:
                            _global_unlock(handle)
        except Exception:
            pass
    return None


def _extract_image_bytes_locked():
    candidates = []
    for name in ("PNG", "image/png"):
        try:
            fmt = clip.RegisterClipboardFormat(name)
        except Exception:
            continue
        if clip.IsClipboardFormatAvailable(fmt):
            data = _read_format_bytes_locked(fmt)
            if data:
                candidates.append(("png", data))
                break
    for fmt in (17, win32con.CF_DIB):
        if clip.IsClipboardFormatAvailable(fmt):
            data = _read_format_bytes_locked(fmt)
            if data:
                candidates.append(("dib", data))
    if not candidates:
        return None, None
    if len(candidates) == 1:
        return candidates[0]
    return "multi", candidates


def _decode_image_bytes(kind, raw):
    if kind == "multi" and isinstance(raw, list):
        last_exc = None
        for sub_kind, sub_raw in raw:
            try:
                img = _decode_image_bytes(sub_kind, sub_raw)
                if img is not None:
                    return img
            except Exception as exc:
                last_exc = exc
        if last_exc is not None:
            raise last_exc
        return None
    if kind == "png":
        try:
            with Image.open(io.BytesIO(raw)) as im:
                checked(im.width * im.height <= MAX_PIXELS, "剪贴板图像过大")
                im.load()
                return _color_copy(im)
        except Exception:
            return None
    if kind == "dib":
        return _decode_dib(raw)
    return None


def _read_image_locked():
    kind, raw = _extract_image_bytes_locked()
    if kind is None:
        return None
    return _decode_image_bytes(kind, raw)


def read(args):
    offset, limit = args.get("offset", 0), args.get("limit", 8000)
    checked(type(offset) is int and offset >= 0 and type(limit) is int and 1 <= limit <= 30000, "分页范围无效")
    field = args.get("format_field")
    checked(field in (None, "text", "html", "rtf", "files_clipboard"), "未知剪贴板分页字段")
    wants_image = bool(args.get("return_image", field is None) or "save_path" in args or args.get("ocr"))
    image = None
    raw_image_kind = None
    raw_image_bytes = None
    with opened():
        checked(not _clipboard_owner_hung(), "clipboard_owner_hung：剪贴板持有窗口当前无响应")
        if "equals_text" in args:
            expected = args["equals_text"]
            checked(isinstance(expected, str) and len(expected) <= 4000 and not args.get("save_path") and not args.get("ocr"),
                    "纯比较读取仅需目标文字")
            has_text = bool(clip.IsClipboardFormatAvailable(win32con.CF_UNICODETEXT))
            return {"ok": True, "sequence": sequence(),
                    "text_matches": has_text and clip.GetClipboardData(win32con.CF_UNICODETEXT) == expected}, None
        result = {"ok": True, "formats": format_names()}
        for key, fmt in (("text", win32con.CF_UNICODETEXT), ("html", clip.RegisterClipboardFormat("HTML Format")),
                         ("rtf", clip.RegisterClipboardFormat("Rich Text Format"))):
            if field in (None, key) and clip.IsClipboardFormatAvailable(fmt):
                value = clip.GetClipboardData(fmt)
                if key == "html":
                    value = html_fragment(value)
                elif key == "rtf" and isinstance(value, bytes):
                    # Preserve RTF control words, escapes and embedded bytes one-to-one.
                    value = value.rstrip(b"\0").decode("latin-1")
                result.update({key: value[offset:offset+limit], key+"_length": len(value),
                               key+"_next_offset": offset+limit if offset+limit < len(value) else None})
        if field in (None, "text") and "text" not in result and clip.IsClipboardFormatAvailable(win32con.CF_TEXT):
            raw_ansi = clip.GetClipboardData(win32con.CF_TEXT)
            value = raw_ansi.rstrip(b"\0").decode("mbcs", "replace") if isinstance(raw_ansi, bytes) else str(raw_ansi)
            result.update({"text": value[offset:offset+limit], "text_length": len(value),
                           "text_next_offset": offset+limit if offset+limit < len(value) else None})
        if field in (None, "files_clipboard") and clip.IsClipboardFormatAvailable(win32con.CF_HDROP):
            paths = clip.GetClipboardData(win32con.CF_HDROP)
            end = offset + min(limit, 256)
            result.update(files_clipboard=list(paths[offset:end]), file_count=len(paths),
                          files_clipboard_length=len(paths), files_clipboard_next_offset=end if end < len(paths) else None)
        if wants_image:
            raw_image_kind, raw_image_bytes = _extract_image_bytes_locked()
        result["sequence"] = sequence()
    # Decode potentially large images outside the OS OpenClipboard lock.
    if raw_image_kind is not None and raw_image_bytes is not None:
        image = _decode_image_bytes(raw_image_kind, raw_image_bytes)
    return result, image


def recent_input():
    """Return True only when Ctrl is actively held (potential Ctrl+C/Ctrl+X in flight)."""
    return bool(
        (win32api.GetAsyncKeyState(win32con.VK_CONTROL) & 0x8000)
        or (win32api.GetAsyncKeyState(win32con.VK_LCONTROL) & 0x8000)
        or (win32api.GetAsyncKeyState(win32con.VK_RCONTROL) & 0x8000)
    )


def copy_formats(*, require_all=False):
    from win_input import copy_clipboard_formats
    limit = MAX_PIXELS * 4 + 131072
    return copy_clipboard_formats(max_format_bytes=limit, max_total_bytes=2*limit, require_all=require_all)


def return_format(fmt, handle):
    from win_input import restore_clip_copy
    checked(restore_clip_copy(fmt, handle), 'clipboard_recovery_failed：Windows 未接收原格式，保留加密快照')


def release_format(handle):
    from win_input import release_clip_copy
    release_clip_copy(handle)


def _is_real_clipboard():
    return hasattr(clip, "GetClipboardDataHandle")


def _extract_copy_payload(value):
    from win_input import EmfBytes
    if isinstance(value, EmfBytes):
        return "emf", bytes(value)
    if isinstance(value, str):
        return "str", value.encode("utf-8")
    if isinstance(value, (bytes, bytearray)):
        return "bytes", bytes(value)
    if isinstance(value, int) and value > 0:
        length = _global_size(value)
        if not 0 < length <= MAX_SNAPSHOT_BYTES:
            return None, None
        ptr = _global_lock(value)
        if not ptr:
            return None, None
        try:
            return "hglobal", ctypes.string_at(ptr, length)
        finally:
            _global_unlock(value)
    return None, None


def _protect_bytes(raw):
    return base64.b64encode(win32crypt.CryptProtectData(raw, 'Gemini Office', None, None, None, 1)).decode('ascii')


def _unprotect_bytes(encoded):
    return win32crypt.CryptUnprotectData(base64.b64decode(encoded), None, None, None, 1)[1]


def _serialize_bundle(copies, marker_format):
    """Build a DPAPI-encrypted multi-format bundle from copied clipboard formats.
    Returns None if any non-marker format exceeds MAX_SNAPSHOT_BYTES or cannot be extracted,
    so callers never silently drop large 4K DIBs or rich formats before wiping the clipboard.
    """
    from win_input import HISTORY_FLAGS, portable_format
    history_fmts = set()
    for flag_name in HISTORY_FLAGS:
        try:
            history_fmts.add(clip.RegisterClipboardFormat(flag_name))
        except Exception:
            pass
    entries = []
    total = 0
    for fmt, value in copies.items():
        if fmt == marker_format or fmt in history_fmts:
            continue
        name = None
        is_opaque_custom = False
        if fmt >= 0xc000:
            try:
                name = clip.GetClipboardFormatName(fmt)
            except (clip.error, KeyError, StopIteration):
                continue
            is_opaque_custom = not portable_format(name)
        kind, raw = _extract_copy_payload(value)
        if kind is None or raw is None:
            if is_opaque_custom:
                continue
            return None
        if total + len(raw) > MAX_SNAPSHOT_BYTES:
            if is_opaque_custom:
                continue
            return None
        total += len(raw)
        entries.append({"fmt": int(fmt), "name": name, "kind": kind, "data": _protect_bytes(raw)})
    return entries


def _restore_bundle_locked(data, marker_format, token, is_real):
    if is_real:
        from win_input import HISTORY_FLAGS
        for flag_name in HISTORY_FLAGS:
            try:
                clip.SetClipboardData(clip.RegisterClipboardFormat(flag_name), bytes(4))
            except Exception:
                pass
    clip.SetClipboardData(marker_format, token.encode('ascii'))
    entries = data.get("formats")
    if isinstance(entries, list) and entries:
        restored_any = False
        for entry in entries:
            raw = _unprotect_bytes(entry["data"])
            fmt = clip.RegisterClipboardFormat(entry["name"]) if entry.get("name") else int(entry["fmt"])
            kind = entry.get("kind", "bytes")
            if kind == "str":
                clip.SetClipboardText(raw.decode("utf-8"), fmt)
                restored_any = True
            elif kind == "emf" and is_real:
                return_format(win32con.CF_ENHMETAFILE, raw)
                restored_any = True
            elif kind == "hglobal" and is_real:
                hmem = _global_alloc(0x0042, max(1, len(raw)))
                checked(bool(hmem), "clipboard_recovery_failed：无法分配剪贴板内存")
                ptr = _global_lock(hmem)
                if not ptr:
                    _global_free(hmem)
                    raise ValueError("clipboard_recovery_failed：无法锁定剪贴板内存")
                try:
                    if raw:
                        ctypes.memmove(ptr, raw, len(raw))
                finally:
                    _global_unlock(hmem)
                try:
                    return_format(fmt, hmem)
                except Exception:
                    _global_free(hmem)
                    raise
                restored_any = True
            else:
                clip.SetClipboardData(fmt, raw)
                restored_any = True
        if restored_any:
            return
    checked(data.get('previous') is not None or data.get('was_empty') is True, '上一条剪贴板没有可恢复的快照')
    if data.get('was_empty') is True and data.get('previous') is None:
        return
    text = _unprotect_bytes(data['previous']).decode('utf-8')
    clip.SetClipboardText(text, win32con.CF_UNICODETEXT)


def _read_marker_token(marker_format):
    if not clip.IsClipboardFormatAvailable(marker_format):
        return None
    raw = clip.GetClipboardData(marker_format)
    if isinstance(raw, str):
        raw = raw.encode("ascii", "ignore")
    return raw.rstrip(b"\0")[:32]


@contextmanager
def rollback_on_error(copies=None):
    before = sequence()
    owner_before = _clipboard_owner()
    owned = copies is None
    if owned:
        copies = copy_formats()
    checked(copies is not None, 'clipboard_unrestorable：无法完整暂存当前格式，已保留原内容')
    try:
        after_copy = sequence()
        if after_copy != before:
            # While OpenClipboard is held, OLE delayed rendering (WM_RENDERFORMAT) from the
            # same clipboard owner legitimately advances sequence().
            checked(owned and _clipboard_owner() == owner_before, 'clipboard_conflict：原格式发生变化，已保留原内容')
            before = after_copy
        try:
            yield
        except Exception:
            if sequence() != before:
                # The same OpenClipboard lock still excludes every other writer.
                try:
                    clip.EmptyClipboard()
                    for fmt in list(copies):
                        try:
                            return_format(fmt, copies[fmt])
                            del copies[fmt]
                        except Exception:
                            pass
                except Exception:
                    pass
            raise
    finally:
        if owned:
            for handle in copies.values():
                release_format(handle)


def _wait_polite_input(expected):
    """Wait briefly if Ctrl is held so parallel non-clipboard typing never spuriously conflicts."""
    if not recent_input():
        return
    deadline = time.monotonic() + 0.35
    while time.monotonic() < deadline:
        checked(sequence() == expected, 'clipboard_conflict：已保留用户新复制的内容')
        if not recent_input():
            return
        time.sleep(0.025)
    checked(sequence() == expected and not recent_input(), 'clipboard_conflict：已保留用户新复制的内容')


def replace(args, *, text=None, image=None, html=None, rtf=None, file_paths=None, restore=False, start_sequence=None):
    import secrets
    from worker import locked
    expected = args.get("expected_sequence", start_sequence if start_sequence is not None else sequence())
    checked(type(expected) is int and 0 <= expected <= 0xffffffff, "剪贴板序列号无效")
    payload = None
    png_payload = None
    html_bytes = _html_payload(html) if html is not None else None
    html_format = clip.RegisterClipboardFormat("HTML Format") if html_bytes is not None else None
    rtf_bytes = _rtf_payload(rtf) if rtf is not None else None
    drop_bytes = _hdrop_payload(file_paths) if file_paths is not None else None
    if image is not None:
        # An unmodified PNG can retain its original compressed pixels, palette and color profile.
        fp = getattr(image, "fp", None)
        if image.format == "PNG" and fp is not None:
            pos = fp.tell()
            try:
                fp.seek(0)
                png_payload = fp.read(MAX_SNAPSHOT_BYTES + 1)
                if len(png_payload) > MAX_SNAPSHOT_BYTES:
                    png_payload = None
            finally:
                fp.seek(pos)
        with _color_copy(image) as pixels, io.BytesIO() as bmp:
            with Image.new("RGB", pixels.size, "white") as legacy:
                legacy.paste(pixels, mask=pixels.getchannel("A") if pixels.mode == "RGBA" else None)
                legacy.save(bmp, "BMP")
            payload = bmp.getvalue()[14:]
            if png_payload is None:
                with io.BytesIO() as png_buf:
                    pixels.save(png_buf, "PNG")
                    png_payload = png_buf.getvalue()
    folder = state_directory() / ".clipboard-restore"
    marker_format = clip.RegisterClipboardFormat(MARKER)
    is_real = _is_real_clipboard()
    with locked(folder, wait_seconds=3):
        snapshot, pending, timeout_backup = folder/'snapshot.json', folder/'pending.json', folder/'timeout-backup.json'
        token = secrets.token_hex(16)
        used_timeout_backup = False
        _wait_polite_input(expected)
        with opened():
            check_write()
            checked(sequence() == expected and not recent_input(), 'clipboard_conflict：已保留用户新复制的内容')
            owner_hwnd_before = _clipboard_owner()
            owner = _read_marker_token(marker_format)
            pending_data = read_json(pending) if pending.is_file() else None
            if pending_data and owner == pending_data['token'].encode('ascii'):
                # Process exited after Windows accepted our marker but before atomic rename.
                os.replace(pending, snapshot)
                pending_data = None
            restore_data = None
            copies = copy_formats()
            checked(copies is not None, 'clipboard_unrestorable：无法完整暂存当前格式，已保留原内容')
            try:
                if restore:
                    if owner is None and not format_names() and pending_data:
                        # Crash recovery: process died between EmptyClipboard() and SetClipboardData(marker).
                        restore_data = pending_data
                    elif owner and snapshot.is_file():
                        snap_data = read_json(snapshot)
                        if owner == snap_data['token'].encode('ascii'):
                            restore_data = snap_data
                    if restore_data is None and timeout_backup.is_file():
                        backup_data = read_json(timeout_backup)
                        b_token = str(backup_data.get('token') or '').encode('ascii', 'ignore')
                        b_sha = backup_data.get('payload_sha256')
                        cur_sha = None
                        if clip.IsClipboardFormatAvailable(win32con.CF_UNICODETEXT):
                            cur_text = clip.GetClipboardData(win32con.CF_UNICODETEXT)
                            if isinstance(cur_text, str):
                                cur_sha = hashlib.sha256(cur_text.encode('utf-8')).hexdigest()
                        backup_match = (
                            (owner is not None and bool(b_token) and owner == b_token)
                            or (owner is None and not format_names())
                            or (owner is None and bool(b_sha) and cur_sha == b_sha)
                            or (args.get("from_backup") is True and (owner is None or (bool(b_token) and owner == b_token)))
                        )
                        if backup_match:
                            restore_data = backup_data
                            used_timeout_backup = True
                    if restore_data is None:
                        if owner and snapshot.is_file():
                            checked(False, 'clipboard_conflict：剪贴板已更新')
                        checked(False, 'clipboard_conflict：当前剪贴板不属于上一次工具写入')
                    checked(bool(restore_data.get('formats')) or restore_data.get('previous') is not None or restore_data.get('was_empty') is True,
                            '上一条剪贴板没有可恢复的快照')
                else:
                    previous = None
                    if clip.IsClipboardFormatAvailable(win32con.CF_UNICODETEXT):
                        raw = clip.GetClipboardData(win32con.CF_UNICODETEXT).encode('utf-8')
                        if len(raw) <= 4*1024*1024:
                            previous = _protect_bytes(raw)
                    bundle = _serialize_bundle(copies, marker_format)
                    checked(bundle is not None, 'clipboard_unrestorable：剪贴板内容过大或格式无法完整暂存，已保留原内容')
                    was_empty = (not bundle and previous is None and len(copies) == 0)
                    atomic_json(pending, {'token': token, 'version': 2, 'previous': previous, 'formats': bundle, 'was_empty': was_empty})
                current_seq = sequence()
                if current_seq != expected:
                    # Inside OpenClipboard, OLE delayed rendering from the same owner legitimately advances sequence().
                    checked(_clipboard_owner() == owner_hwnd_before, 'clipboard_conflict：已保留用户新复制的内容')
                    expected = current_seq
                with rollback_on_error(copies):
                    clip.EmptyClipboard()
                    if restore:
                        _restore_bundle_locked(restore_data, marker_format, token, is_real)
                    else:
                        if is_real:
                            from win_input import HISTORY_FLAGS
                            for flag_name in HISTORY_FLAGS:
                                try:
                                    clip.SetClipboardData(clip.RegisterClipboardFormat(flag_name), bytes(4))
                                except Exception:
                                    pass
                        clip.SetClipboardData(marker_format, token.encode('ascii'))
                        if html_bytes is not None:
                            clip.SetClipboardData(html_format, html_bytes)
                        if rtf_bytes is not None:
                            clip.SetClipboardData(clip.RegisterClipboardFormat("Rich Text Format"), rtf_bytes)
                        if text is not None:
                            clip.SetClipboardText(text, win32con.CF_UNICODETEXT)
                        if drop_bytes is not None:
                            clip.SetClipboardData(win32con.CF_HDROP, drop_bytes)
                        if payload is not None:
                            clip.SetClipboardData(win32con.CF_DIB, payload)
                            clip.SetClipboardData(clip.RegisterClipboardFormat("PNG"), png_payload)
                        os.replace(pending, snapshot)
            finally:
                for handle in copies.values():
                    release_format(handle)
        # Windows may synthesize formats when closing the clipboard (advancing sequence).
        # Always verify ownership via our marker AFTER CloseClipboard(), never by pre-close sequence.
        with opened():
            if _read_marker_token(marker_format) != token.encode('ascii'):
                if restore:
                    try:
                        (timeout_backup if used_timeout_backup else snapshot).unlink(missing_ok=True)
                    except OSError:
                        pass
                raise ValueError('clipboard_conflict：剪贴板交付后用户已产生新复制')
            if restore and restore_data and restore_data.get('was_empty') is True and not restore_data.get('formats') and restore_data.get('previous') is None:
                clip.EmptyClipboard()
            result_sequence = sequence()
        result = {"ok": True, "sequence": result_sequence, "restored": restore}
        if used_timeout_backup:
            result["recovered_from_timeout_backup"] = True
        try:
            if restore:
                if used_timeout_backup:
                    timeout_backup.unlink(missing_ok=True)
                else:
                    snapshot.unlink(missing_ok=True)
            pending.unlink(missing_ok=True)
        except OSError:
            result['cleanup_deferred'] = True
    return result
