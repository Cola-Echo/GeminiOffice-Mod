"""Capture only when requested. Saved PNG and clipboard DIB use the original pixels."""
import base64
import ctypes
import datetime as dt
import io
import math
import os
import threading
import time
import uuid
from contextlib import ExitStack
from pathlib import Path

import win32api
import win32gui
from PIL import Image, ImageGrab

from artifact_io import publish, read_action_receipt, work_path, write_once
from project_space import folder_scope
from reports import checked
from worker import DESKTOP
import win_clipboard
from win_input import access_mode, ensure_dpi_awareness


ensure_dpi_awareness()


def _wgc_capture_monitor(monitor_index):
    try:
        from windows_capture import WindowsCapture
    except ImportError as exc:
        raise ValueError("capture_unavailable：受管环境缺少 Windows Graphics Capture 组件") from exc
    capture = WindowsCapture(monitor_index=monitor_index, cursor_capture=False, draw_border=False)
    ready = threading.Event()
    outcome = {}

    @capture.event
    def on_frame_arrived(frame, control):
        try:
            outcome["image"] = Image.frombytes(
                "RGB", (frame.width, frame.height), frame.frame_buffer.tobytes(), "raw", "BGRX"
            )
        except Exception as exc:
            outcome["error"] = str(exc)
        finally:
            control.stop()
            ready.set()

    @capture.event
    def on_closed():
        ready.set()

    try:
        controller = capture.start_free_threaded()
    except Exception as exc:
        raise ValueError("capture_unavailable：" + str(exc)) from exc
    if not ready.wait(2.5):
        try:
            controller.stop()
        finally:
            waiter = threading.Thread(target=lambda: controller.wait(), daemon=True, name="WgcMonitorWait")
            waiter.start()
            waiter.join(1.5)
        raise ValueError("capture_timeout：未收到显示器画面帧")
    # P2-22: Bound controller.wait() with a timeout so WGC shutdown can never hang indefinitely.
    def _safe_wait():
        try:
            controller.wait()
        except Exception:
            pass
    waiter = threading.Thread(target=_safe_wait, daemon=True, name="WgcMonitorWait")
    waiter.start()
    waiter.join(1.5)
    if "image" not in outcome:
        raise ValueError("capture_unavailable：" + outcome.get("error", "显示器捕获失败"))
    return outcome["image"]


def _wgc_screen_grab(box, raw_monitors):
    """Fallback to Windows Graphics Capture when legacy GDI BitBlt / ImageGrab fails."""
    bx0, by0, bx1, by1 = box
    width, height = bx1 - bx0, by1 - by0
    hitting = []
    for wgc_index, info in raw_monitors:
        mx0, my0, mx1, my1 = info["Monitor"]
        ix0, iy0 = max(bx0, mx0), max(by0, my0)
        ix1, iy1 = min(bx1, mx1), min(by1, my1)
        if ix0 < ix1 and iy0 < iy1:
            hitting.append((wgc_index, (mx0, my0, mx1, my1), (ix0, iy0, ix1, iy1)))
    checked(hitting, "截图区域未命中可用显示器")
    if len(hitting) == 1:
        wgc_index, (mx0, my0, mx1, my1), (ix0, iy0, ix1, iy1) = hitting[0]
        frame = _wgc_capture_monitor(wgc_index)
        if (mx0, my0, mx1, my1) == box and frame.size == (width, height):
            return frame
        try:
            # Handle any monitor DPI scaling cleanly if WGC frame dimensions differ from monitor rect.
            sx = frame.width / max(1, mx1 - mx0)
            sy = frame.height / max(1, my1 - my0)
            cx0 = max(0, min(frame.width - 1, round((ix0 - mx0) * sx)))
            cy0 = max(0, min(frame.height - 1, round((iy0 - my0) * sy)))
            cx1 = max(cx0 + 1, min(frame.width, round((ix1 - mx0) * sx)))
            cy1 = max(cy0 + 1, min(frame.height, round((iy1 - my0) * sy)))
            cropped = frame.crop((cx0, cy0, cx1, cy1))
            target_w, target_h = ix1 - ix0, iy1 - iy0
            if (ix0, iy0, ix1, iy1) == box:
                if cropped.size != (width, height):
                    with cropped:
                        return cropped.resize((width, height), Image.Resampling.LANCZOS)
                return cropped
            # Single-monitor partial crop (box overhangs monitor edge): composite at (ix0-bx0, iy0-by0) without stretching!
            canvas = Image.new("RGB", (width, height))
            try:
                with cropped:
                    if cropped.size != (target_w, target_h):
                        with cropped.resize((target_w, target_h), Image.Resampling.LANCZOS) as scaled:
                            canvas.paste(scaled, (ix0 - bx0, iy0 - by0))
                    else:
                        canvas.paste(cropped, (ix0 - bx0, iy0 - by0))
                return canvas
            except Exception:
                canvas.close()
                raise
        finally:
            frame.close()
    canvas = Image.new("RGB", (width, height))
    try:
        for wgc_index, (mx0, my0, mx1, my1), (ix0, iy0, ix1, iy1) in hitting:
            with _wgc_capture_monitor(wgc_index) as frame:
                sx = frame.width / max(1, mx1 - mx0)
                sy = frame.height / max(1, my1 - my0)
                cx0 = max(0, min(frame.width - 1, round((ix0 - mx0) * sx)))
                cy0 = max(0, min(frame.height - 1, round((iy0 - my0) * sy)))
                cx1 = max(cx0 + 1, min(frame.width, round((ix1 - mx0) * sx)))
                cy1 = max(cy0 + 1, min(frame.height, round((iy1 - my0) * sy)))
                with frame.crop((cx0, cy0, cx1, cy1)) as part:
                    target_w, target_h = ix1 - ix0, iy1 - iy0
                    if part.size != (target_w, target_h):
                        with part.resize((target_w, target_h), Image.Resampling.LANCZOS) as scaled:
                            canvas.paste(scaled, (ix0 - bx0, iy0 - by0))
                    else:
                        canvas.paste(part, (ix0 - bx0, iy0 - by0))
        return canvas
    except Exception:
        canvas.close()
        raise


def _is_desktop_interactive():
    try:
        import system_state
        return bool(system_state.is_input_desktop_interactive())
    except Exception:
        return True


def screen(args):
    ensure_dpi_awareness()
    if not _is_desktop_interactive():
        raise ValueError("desktop_locked：当前桌面已锁屏或处于非交互桌面，无法截取屏幕画面")
    scope = args.get("scope", "full")
    if scope in ("window", "active_window"):
        import uiautomation as ui
        from win_capture import client_bounds
        from win_observe import check_surface, checked_frame, identity, is_cloaked, owned_popups
        hwnd = win32gui.GetForegroundWindow() if scope == "active_window" else args.get("hwnd")
        if scope == "window" and not hwnd:
            label = str(args.get("match") or "").casefold().strip()
            checked(label, "请传入 hwnd 或窗口标题 match")
            matches = []
            def match(handle, _):
                if (win32gui.IsWindowVisible(handle) and not is_cloaked(handle)
                        and label in (win32gui.GetWindowText(handle) or "").casefold()):
                    matches.append(handle)
            win32gui.EnumWindows(match, None)
            checked(len(matches) == 1, "窗口标题无匹配或有多项，请指定 hwnd")
            hwnd = matches[0]
        checked(type(hwnd) is int and hwnd > 0, "未找到可见窗口")
        popups = owned_popups(hwnd)
        handles = [hwnd, *reversed(popups)]
        layers = []
        with ExitStack() as frames:
            for handle in handles:
                instance = identity(handle)
                check_surface(handle, instance[1], write=False)
                bounds = client_bounds(handle)
                root = ui.ControlFromHandle(handle)
                checked(root is not None and not root.IsPassword, "protected_window：无法核实窗口根控件")
                frame, backend, masks = checked_frame(handle, bounds, root, instance=instance, for_export=True)
                frames.callback(frame.close)
                layers.append((handle, instance, bounds, frame, backend, len(masks)))
            checked(owned_popups(hwnd) == popups and all(identity(h) == inst and client_bounds(h) == b
                    for h, inst, b, *_ in layers), "view_changed：取图时窗口或菜单已变化，请在原窗口重新观察")
            bounds = (min(b[0] for _, _, b, *_ in layers), min(b[1] for _, _, b, *_ in layers),
                      max(b[2] for _, _, b, *_ in layers), max(b[3] for _, _, b, *_ in layers))
            meta = {"hwnd": hwnd, "backend": layers[0][4], "bounds": bounds,
                    "redacted_regions": sum(layer[5] for layer in layers)}
            if not popups:
                frames.pop_all()
                return layers[0][3], meta
            width, height = bounds[2]-bounds[0], bounds[3]-bounds[1]
            checked(width*height <= win_clipboard.MAX_PIXELS, "窗口及弹层范围过大，请按各自 hwnd 分别截图")
            image = Image.new("RGB", (width, height), "#31343b")
            for _, _, box, frame, _, _ in layers:
                image.paste(frame, (box[0]-bounds[0], box[1]-bounds[1]))
            meta.update(owner_bounds=layers[0][2], popups=[{"hwnd": h, "bounds": b} for h, _, b, *_ in layers[1:]])
            return image, meta
    checked(scope in ("full", "monitor", "region"), "未知截图范围")
    raw_monitors = [(idx + 1, win32api.GetMonitorInfo(m[0])) for idx, m in enumerate(win32api.EnumDisplayMonitors())]
    monitors = [info for _, info in raw_monitors]
    monitors.sort(key=lambda m: (not (m["Flags"] & 1), m["Monitor"]))
    screens = [m["Monitor"] for m in monitors]
    virtual = (min(b[0] for b in screens), min(b[1] for b in screens),
               max(b[2] for b in screens), max(b[3] for b in screens))
    box = virtual if args.get("all_monitors") else screens[0]
    if scope == "monitor" or (scope == "region" and "monitor_index" in args and not args.get("all_monitors")):
        index = args.get("monitor_index", 0)
        checked(type(index) is int and 0 <= index < len(screens), "monitor_index 超出可用显示器范围")
        box = screens[index]
    if scope == "region":
        norm = "region_1000" in args
        values = args.get("region_1000" if norm else "region")
        checked(isinstance(values, list) and len(values) == 4 and all(type(v) is int for v in values), "区域需要 [左,上,右,下]")
        if norm:
            checked(all(0 <= v <= 1000 for v in values), "归一化坐标超出范围")
            x, y, r, b = box
            rect = (x+math.floor((r-x)*values[0]/1000), y+math.floor((b-y)*values[1]/1000),
                    x+math.ceil((r-x)*values[2]/1000), y+math.ceil((b-y)*values[3]/1000))
        else:
            rect = tuple(values)
            if "monitor_index" in args and not args.get("all_monitors"):
                mx0, my0, mx1, my1 = box
                mw, mh = mx1 - mx0, my1 - my0
                in_mon = (mx0 <= rect[0] < rect[2] <= mx1 and my0 <= rect[1] < rect[3] <= my1)
                in_local = (0 <= rect[0] < rect[2] <= mw and 0 <= rect[1] < rect[3] <= mh)
                # An explicit monitor selects local pixels in the overlapping case. All-monitor
                # or unindexed rectangles use virtual screen pixels (including negative origins).
                if in_local:
                    rect = (mx0 + rect[0], my0 + rect[1], mx0 + rect[2], my0 + rect[3])
                else:
                    checked(in_mon, "截图区域超出所选显示器边界")
        checked(virtual[0] <= rect[0] < rect[2] <= virtual[2] and virtual[1] <= rect[1] < rect[3] <= virtual[3],
                "截图区域超出桌面像素边界")
        box = rect
    checked((box[2]-box[0])*(box[3]-box[1]) <= win_clipboard.MAX_PIXELS, "截图过大，请指定显示器或区域")
    try:
        image = ImageGrab.grab(bbox=box, all_screens=True)
        backend = "ImageGrab"
    except OSError:
        image = _wgc_screen_grab(box, raw_monitors)
        backend = "WGC"
    return image, {"backend": backend, "bounds": box, "monitor_count": len(screens)}


def image_receipt(image, args):
    result = {"width": image.width, "height": image.height}
    if "save_path" in args:
        name = args["save_path"]
        directory = DESKTOP if name == "auto" else work_path(name, DESKTOP)
        if directory.is_dir() or name == "auto" or name.endswith(("/", "\\")):
            stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
            target = directory / ("截图-" + stamp + "-" + uuid.uuid4().hex[:6] + ".png")
        else:
            target = directory
        encoding = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".webp": "WEBP"}.get(target.suffix.lower())
        checked(encoding, "请指定 PNG、JPEG 或 WebP 保存路径")
        def write_image(path):
            if encoding == "JPEG" and image.mode not in ("L", "RGB"):
                with image.convert("RGB") as rgb:
                    rgb.save(path, encoding)
            else:
                image.save(path, encoding)
        def verify(path):
            with Image.open(path) as saved:
                saved.load()
                checked(saved.size == image.size and saved.format == encoding, "图片回读尺寸或格式不一致")
                return {"width": saved.width, "height": saved.height, "format": saved.format}
        result.update(publish(target, write_image, verify))
    if args.get("return_image", True):
        high_res = args.get("high_res") is True
        fmt = str(args.get("format") or "webp").lower()
        checked(fmt in ("webp", "png"), "图片格式支持 webp 或 png")
        res_tier = str(args.get("resolution") or "").lower()
        res_map = {"fast": (768, 68), "standard": (1024, 72), "detail": (1536, 82)}
        if res_tier in res_map:
            max_dim, webp_q = res_map[res_tier]
        else:
            max_dim = 2048 if high_res else 1024
            webp_q = 85 if high_res else 72
        detailed = max_dim >= 1536
        byte_limit = 2_500_000 if detailed else 585_000
        with image.copy() as preview, io.BytesIO() as stream:
            preview.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
            if args.get("annotate"):
                from PIL import ImageDraw
                ImageDraw.Draw(preview).rectangle((0, 0, preview.width-1, preview.height-1), outline="#ffc400", width=2)
            if fmt == "png":
                preview.save(stream, "PNG", optimize=True)
            if fmt == "webp" or stream.tell() > byte_limit:
                fmt = "webp"
                retries = [(max_dim, 65), (max_dim, 48), (1536, 55)] if detailed else []
                for dimension, quality in [(max_dim, webp_q), *retries, (896, 64), (768, 50), (512, 45)]:
                    stream.seek(0)
                    stream.truncate()
                    preview.thumbnail((dimension, dimension), Image.Resampling.LANCZOS)
                    preview.save(stream, "WEBP", quality=quality, method=2)
                    if stream.tell() <= byte_limit:
                        break
            checked(stream.tell() <= byte_limit, "预览图超过大小上限")
            result["preview_width"] = preview.width
            result["preview_height"] = preview.height
            result["_image"] = {
                "mimeType": "image/png" if fmt == "png" else "image/webp",
                "data": base64.b64encode(stream.getvalue()).decode("ascii"),
            }
    return result


def _clipboard_files(values, handles):
    import win32con
    import win32file
    from browser_workflow import check_attachment_path
    from code_project import project_path
    from project_space import (authorized_unbound_path, current_root, effective_runtime_policy, is_blocked_reparse,
                               is_full_access, is_non_secret_env_template, is_protected_path,
                               local_path, _unbound_documents)
    from received_files import downloads_folder
    from trusted_jobs import BACKUP_SEMANTICS, OPEN_REPARSE_POINT, stable_directory_chain

    checked(isinstance(values, list) and 1 <= len(values) <= 256, "file_paths 需要 1–256 个本机文件")
    root = current_root.get()
    autonomous = effective_runtime_policy().get("mode") == "autonomous"
    allowed = None if is_full_access() else [DESKTOP.resolve(), downloads_folder().resolve(), _unbound_documents()]
    if allowed is not None and root is not None:
        allowed.append(root)
    paths = []
    pinned_dirs = set()
    for value in values:
        checked(isinstance(value, str) and value.strip() and len(value) <= 4096, "文件路径无效")
        raw = value.strip()
        prefix, sep, rest = raw.partition(":")
        alias = prefix.lower() if sep else ""
        named_root = alias in ("desktop", "documents", "downloads", "project", "temp")
        local = local_path(rest.lstrip("/\\") if named_root else raw, allow_unc=False)
        if named_root and alias != "project":
            path = authorized_unbound_path(raw, desktop=DESKTOP, access="read")
        else:
            path = project_path(root, raw, desktop=DESKTOP, access="read")
        local_path(str(path), allow_unc=False)
        checked(allowed is None or any(path.is_relative_to(base) for base in allowed), "文件超出授权目录")
        checked(not is_protected_path(path) and ".git" not in {p.casefold() for p in path.parts},
                "不能交付受保护的文件")
        check_attachment_path(path, local.name)
        for name in (local.name.casefold(), path.name.casefold()):
            checked(name not in (".env", "netrc", "_netrc")
                    and (not name.startswith(".env.") or is_non_secret_env_template(name)),
                    "不能交付敏感附件")
        directory = path.is_dir()
        checked(path.is_file() or (autonomous and directory and path != Path(path.anchor)), "请选择授权的普通文件或文件夹")
        if path.parent not in pinned_dirs:
            handles.enter_context(stable_directory_chain(path.parent))
            pinned_dirs.add(path.parent)
        # Hold the authorized identity until Windows receives the complete path list.
        handle = win32file.CreateFile(str(path), win32con.GENERIC_READ, win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE,
                                      None, win32con.OPEN_EXISTING, OPEN_REPARSE_POINT | (BACKUP_SEMANTICS if directory else 0), None)
        handles.callback(handle.Close)
        info = win32file.GetFileInformationByHandle(handle)
        final = Path(win32file.GetFinalPathNameByHandle(handle, 0).removeprefix("\\\\?\\"))
        checked(final == path and bool(info[0] & win32con.FILE_ATTRIBUTE_DIRECTORY) == directory
                and not is_blocked_reparse(path.lstat()), "文件身份已改变或不是普通路径")
        if not directory and info[7] != 1:
            checked(autonomous, "请选择单一普通文件")
            volume = Path(win32file.GetVolumePathName(str(final)))
            aliases = {volume / name.lstrip("\\") for name in win32file.FindFileNames(str(final))}
            checked(final in aliases and len(aliases) == info[7], "硬链接名称发生变化")
            for alias_path in aliases:
                verified = project_path(root, str(alias_path), desktop=DESKTOP, access="read")
                checked(verified == alias_path and not is_protected_path(verified)
                        and (allowed is None or any(verified.is_relative_to(base) for base in allowed)), "硬链接超出授权目录")
                check_attachment_path(verified, verified.name)
            checked(win32file.GetFileInformationByHandle(handle)[7] == len(aliases), "硬链接名称发生变化")
        paths.append(path)
    return paths


def run(args):
    tool = args["tool"]
    if tool == "SystemTarget":
        from urllib.parse import urlsplit
        if args.get("mode") == "launch_status":
            checked(isinstance(args.get("target"), str) and args["target"].strip(), "需要原请求的目标")
            receipt = read_action_receipt(tool, {**args, "mode": "open_target"})
            return {**receipt, "target_verified": False, "next": "请核对目标网页或窗口，再决定是否需要其他操作。"}
        checked(args.get("mode") in ("notify", "open_target"), "未知的系统目标操作")
        def perform():
            if args.get("mode") == "notify":
                from queue import Queue
                from threading import Event, Thread
                import win32con
                message = args.get("message") or ""
                checked(isinstance(message,str) and 1 <= len(message) <= 240, "需要 1–240 字的通知内容")
                prev_cancel = getattr(run, "_notify_cancel", None)
                if prev_cancel is not None:
                    prev_cancel.set()
                cancel_event = Event()
                run._notify_cancel = cancel_event
                ready = Queue()
                def notify():
                    hwnd = None
                    try:
                        hwnd = win32gui.CreateWindowEx(0,"STATIC","",0,0,0,0,0,0,0,0,None)
                        icon = win32gui.LoadIcon(0,win32con.IDI_INFORMATION)
                        win32gui.Shell_NotifyIcon(win32gui.NIM_ADD,(hwnd,1,win32gui.NIF_ICON|win32gui.NIF_TIP,0,icon,"Gemini 本地办公"))
                        win32gui.Shell_NotifyIcon(win32gui.NIM_MODIFY,(hwnd,1,win32gui.NIF_INFO,0,icon,"Gemini 本地办公",
                                                  message,8000,str(args.get("title") or "Gemini 本地办公")[:60],win32gui.NIIF_INFO))
                        ready.put(None)
                        deadline = time.monotonic() + 9.0
                        while not cancel_event.is_set() and time.monotonic() < deadline:
                            try:
                                win32gui.PumpWaitingMessages()
                            except Exception:
                                pass
                            cancel_event.wait(min(0.05, max(0.0, deadline - time.monotonic())))
                    except Exception as error:
                        ready.put(error)
                    finally:
                        if hwnd:
                            try:
                                win32gui.Shell_NotifyIcon(win32gui.NIM_DELETE,(hwnd,1))
                            finally:
                                win32gui.DestroyWindow(hwnd)
                Thread(target=notify,name="office-notification",daemon=True).start()
                error = ready.get(timeout=10)
                if error:
                    raise error
                return {"ok":True,"phase":"notification_dispatched"}
            target=args.get("target") or ""
            if target.lower().startswith(("http://","https://")):
                url=urlsplit(target)
                checked(url.hostname and not url.username and not url.password,"网页地址无效")
            else:
                target = work_path(target, DESKTOP)
                # P1-36: Relax hardcoded office-only extension whitelist while strictly blocking
                # executable/script/shortcut files (consistent with Wave 0 P1-08 LocalMediaHost).
                blocked_exec_exts = {
                    ".exe", ".com", ".bat", ".cmd", ".ps1", ".psm1", ".psd1", ".vbs", ".vbe",
                    ".js", ".jse", ".mjs", ".cjs", ".wsf", ".wsh", ".hta", ".msi", ".msp", ".mst",
                    ".scr", ".pif", ".cpl", ".msc", ".reg", ".inf", ".lnk", ".url", ".scf", ".jar",
                    ".sh", ".bash", ".zsh", ".py", ".pyw", ".rb", ".pl", ".php", ".dll", ".sys", ".ocx",
                    ".appref-ms", ".application", ".gadget", ".chm", ".iso", ".img", ".vhd", ".vhdx",
                }
                suffix = target.suffix.lower()
                checked(target.is_file() and suffix not in blocked_exec_exts,
                        "禁止直接执行脚本或可执行文件；请指定普通文档、代码、配置、图片、媒体或网页")
            os.startfile(str(target), "open")
            return {"ok": True, "phase": "dispatched", "target": str(target), "target_verified": False,
                    "next": "已交给系统打开。请核对目标网页或窗口。"}
        return write_once(tool, args, perform)
    if tool == "Environment":
        ensure_dpi_awareness()
        import platform
        from received_files import downloads_folder
        ctrl_root = Path(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT", Path(__file__).resolve().parent.parent))
        monitors = [win32api.GetMonitorInfo(m[0]) for m in win32api.EnumDisplayMonitors()]
        primary = next((m["Monitor"] for m in monitors if m["Flags"] & 1),
                       monitors[0]["Monitor"] if monitors else (0, 0, 0, 0))
        # Lock-free clipboard availability check: never calls OpenClipboard().
        kinds = win_clipboard.peek_kinds()
        return {"os": "Windows "+platform.version(), "monitors": len(monitors),
                "primary": [primary[2]-primary[0], primary[3]-primary[1]],
                "desktop": str(DESKTOP), "downloads": str(downloads_folder()),
                "clipboard": kinds, "access_mode": access_mode(ctrl_root)}
    action = args.get("action", "read")
    def execute():
        if tool == "Screen":
            initial = win_clipboard.sequence() if args.get("copy_to_clipboard") else None
            try:
                image, result = screen(args)
            except ValueError as exc:
                if str(exc).startswith("desktop_locked"):
                    return {
                        "ok": False,
                        "phase": "needs_intervention",
                        "reason": "desktop_locked",
                        "intervention": "desktop_locked",
                        "needs_intervention": True,
                        "error": str(exc)[:240],
                    }
                raise
            with image:
                result.update(image_receipt(image, args))
                if initial is not None:
                    result["clipboard"] = win_clipboard.replace(args, image=image, start_sequence=initial)
            return {"ok": True, **result}
        checked(tool == "Clipboard", "未知图像工具")
        checked(action == "write" or not {"html", "rtf", "file_paths"}.intersection(args),
                "html、rtf 和 file_paths 仅用于剪贴板写入")
        checked(action == "read" or "format_field" not in args, "format_field 仅用于分页读取")
        if action == "read":
            if args.get("ocr"):
                from win_observe import ocr_allowed
                if not ocr_allowed():
                    return {
                        "ok": False,
                        "_delegate_vision": True,
                        "delegate_action": "clipboard_ocr",
                        "tool": "Clipboard",
                        "ocr": True,
                    }
            result, image = win_clipboard.read(args)
            if image is not None:
                with image:
                    result.update(image_receipt(image, args))
                    if args.get("ocr"):
                        import numpy as np
                        from document_ocr import ocr_lines, reading_order
                        pixels = np.ascontiguousarray(np.asarray(image.convert("RGB"))[:, :, ::-1])
                        result["ocr_text"] = reading_order(ocr_lines(pixels))[:30000]
            else:
                checked("save_path" not in args, "剪贴板中没有可保存的图片")
            return result
        if action == "restore":
            return win_clipboard.replace(args, restore=True)
        checked(action == "write" and {"text", "html", "rtf", "image_path", "file_paths"}.intersection(args),
                "写入时请指定文字、富文本、图片或文件路径")
        initial = win_clipboard.sequence()
        data = {key: args[key] for key in ("text", "html", "rtf") if key in args}
        for key, value in data.items():
            checked(isinstance(value, str) and len(value) <= 500000 and "\0" not in value, f"{key} 无效或过长")
        with ExitStack() as handles:
            if "file_paths" in args:
                data["file_paths"] = _clipboard_files(args["file_paths"], handles)
            if "image_path" in args:
                image = handles.enter_context(Image.open(work_path(args["image_path"], DESKTOP)))
                checked(image.width*image.height <= win_clipboard.MAX_PIXELS, "图片尺寸过大")
                data["image"] = image
            return win_clipboard.replace(args, start_sequence=initial, **data)
    writing = "save_path" in args or args.get("copy_to_clipboard") or (tool == "Clipboard" and action != "read")
    with folder_scope(args.get("project_root")):
        return write_once(tool, args, execute) if writing else execute()
