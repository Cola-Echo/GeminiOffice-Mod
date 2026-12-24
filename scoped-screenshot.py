"""Read the selected ERP window into memory, even when another app has focus."""
import base64
import ctypes
import io
import json
import sys

import psutil
import win32gui
import win32process


def client_box(hwnd):
    left, top, right, bottom = win32gui.GetClientRect(hwnd)
    return (*win32gui.ClientToScreen(hwnd, (left, top)),
            *win32gui.ClientToScreen(hwnd, (right, bottom)))


def intersect(a, b):
    box = (max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3]))
    if box[2] <= box[0] or box[3] <= box[1]:
        raise ValueError("截图区域不在目标窗口中")
    return box


def identity(hwnd, prefix):
    title = win32gui.GetWindowText(hwnd)
    if (prefix and not title.startswith(prefix)) or not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd):
        return None
    pid = win32process.GetWindowThreadProcessId(hwnd)[1]
    return pid, title, win32gui.GetWindowRect(hwnd)


def select_window(request):
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    prefix=request.get("prefix") or ""
    handle=request.get("hwnd")
    if handle is None and (not isinstance(prefix,str) or not prefix.strip()):
        raise ValueError("请指定窗口句柄或唯一标题前缀")
    def matches(hwnd):
        ident=identity(hwnd,prefix)
        if not ident:
            return None
        if not (request.get("edge_only") or request.get("browser_only")):
            return ident
        browsers = {"chrome.exe", "msedge.exe", "brave.exe", "vivaldi.exe", "opera.exe", "chromium.exe"}
        try:
            proc_name = psutil.Process(ident[0]).name().lower()
        except (psutil.Error, OSError):
            return None
        return ident if proc_name in browsers else None
    if handle is not None:
        if type(handle) is not int or not win32gui.IsWindow(handle) or not matches(handle):
            raise ValueError("目标窗口已关闭或发生变化")
        return handle,prefix,matches(handle)
    windows=[]
    win32gui.EnumWindows(lambda hwnd,unused: windows.append(hwnd) if matches(hwnd) else None,None)
    if len(windows)!=1:
        raise ValueError("窗口标题须唯一匹配，或使用 hwnd")
    return windows[0],prefix,matches(windows[0])


def _check_scoped_surface(hwnd, pid, edge_only):
    from win_observe import check_surface, is_protected_process, require
    if not edge_only:
        check_surface(hwnd, pid)
        return
    try:
        name = psutil.Process(pid).name().casefold()
    except (psutil.Error, OSError):
        raise ValueError("protected_window：无法核实目标窗口进程身份")
    require(not is_protected_process(name), "protected_window：此窗口不属于可操作的办公窗口")
    require(not ("devtools" in win32gui.GetWindowText(hwnd).casefold()
                 or win32gui.GetClassName(hwnd) in {"Credential Dialog Xaml Host", "CredentialUIBroker"}),
            "protected_window：此窗口属于受保护界面")


def snapshot(request):
    import uiautomation as uia
    hwnd,prefix,ident=select_window(request)
    _check_scoped_surface(hwnd, ident[0], bool(request.get("edge_only")))
    top=uia.ControlFromHandle(hwnd)
    if top is None:
        raise ValueError("protected_window：无法核实窗口根控件")
    stack=[(top,0)]
    rows=[]
    while stack and len(rows)<250:
        control,depth=stack.pop()
        try:
            secret=bool(control.IsPassword)
            row={"depth":depth,"role":control.ControlTypeName,"name":"" if secret else (control.Name or "")[:220],
                 "enabled":bool(control.IsEnabled),"offscreen":bool(control.IsOffscreen)}
            box=control.BoundingRectangle
            if not row["offscreen"] and box.width()>0 and box.height()>0:
                row["rect"]=[box.left,box.top,box.right,box.bottom]
                left,top,right,bottom=ident[2]
                x,y=max(left,box.left),max(top,box.top)
                r,b=min(right,box.right),min(bottom,box.bottom)
                if x<r and y<b and not secret:
                    row["center"]=[(x+r)//2,(y+b)//2]
            if not secret:
                pattern=control.GetPattern(uia.PatternId.ValuePattern)
                if pattern is not None:
                    row["value"]=str(pattern.Value or "")[:500]
            rows.append(row)
            if depth<10 and not secret:
                stack.extend((child,depth+1) for child in reversed(control.GetChildren()))
        except Exception:
            continue
    if identity(hwnd,prefix)!=ident:
        raise ValueError("目标窗口已变化，请重新读取")
    return {"hwnd":hwnd,"title":ident[1],"coordinate_space":"screen_pixels","controls":rows,"partial":bool(stack)}


def compact_image(image,native_thumbnail=False,resolution=None):
    from PIL import Image
    res_map={"fast":(768,68),"standard":(1024,72),"detail":(1536,82)}
    tier=res_map.get(str(resolution or "").lower())
    if tier is not None:
        max_dim,quality=tier
    else:
        max_dim,quality=(768,58) if native_thumbnail else (1024,72)
    image.thumbnail((max_dim,max_dim),Image.Resampling.LANCZOS)
    output=io.BytesIO()
    image.convert("RGB").save(output,format="WEBP",quality=quality,method=2)
    return {"mime":"image/webp","data":base64.b64encode(output.getvalue()).decode("ascii"),
            "width":image.width,"height":image.height}


def compact_encoded(data,native_thumbnail=False):
    from PIL import Image
    if len(data)>40*1024*1024:
        raise ValueError("截图过大，请指定窗口或区域")
    with Image.open(io.BytesIO(base64.b64decode(data,validate=True))) as image:
        return compact_image(image,native_thumbnail)


def screenshot(request):
    import uiautomation as uia
    from win_observe import checked_frame
    hwnd,prefix,before=select_window(request)
    _check_scoped_surface(hwnd, before[0], bool(request.get("edge_only")))
    regions = []

    def content(child, _):
        if win32gui.GetClassName(child) == "Chrome_RenderWidgetHostHWND" and win32gui.IsWindowVisible(child):
            box = client_box(child)
            if box[2] - box[0] > 200 and box[3] - box[1] > 150:
                regions.append(box)
        return True

    win32gui.EnumChildWindows(hwnd, content, None)
    region = request.get("region")
    if isinstance(region, str):
        region = json.loads(region)
    if region is not None and (not isinstance(region, list) or len(region) != 4 or
                               any(type(v) is not int for v in region)):
        raise ValueError("region 需要四个以像素为单位的整数")
    monitor_index = request.get("monitor_index")
    monitor_box = None
    if monitor_index is not None:
        import win32api
        monitors = [win32api.GetMonitorInfo(m[0]) for m in win32api.EnumDisplayMonitors()]
        monitors.sort(key=lambda m: (not (m["Flags"] & 1), m["Monitor"]))
        if type(monitor_index) is not int or not (0 <= monitor_index < len(monitors)):
            raise ValueError("monitor_index 超出可用显示器范围")
        monitor_box = monitors[monitor_index]["Monitor"]
        if region is not None:
            # Allow monitor-local region coordinates when monitor_index is explicitly specified
            # if they do not already fall inside the monitor's virtual desktop rect.
            mx0, my0, mx1, my1 = monitor_box
            mw, mh = mx1 - mx0, my1 - my0
            in_virtual = (mx0 <= region[0] < region[2] <= mx1 and my0 <= region[1] < region[3] <= my1)
            in_local = (0 <= region[0] < region[2] <= mw and 0 <= region[1] < region[3] <= mh)
            if not in_virtual and in_local:
                region = [mx0 + region[0], my0 + region[1], mx0 + region[2], my0 + region[3]]
    if request.get("edge_only") and not regions and region is None:
        raise ValueError("无法定位页面内容区，请指定窗口内部的 region")
    bounds = max(regions, key=lambda b: (b[2] - b[0]) * (b[3] - b[1])) if regions else client_box(hwnd)
    bounds = intersect(before[2], bounds)
    if monitor_box is not None:
        bounds = intersect(bounds, monitor_box)
    bounds = intersect(bounds, region) if region else bounds
    if before != identity(hwnd, prefix):
        raise ValueError("目标窗口发生变化，请重新读取")
    client = client_box(hwnd)
    root_ctrl = uia.ControlFromHandle(hwnd)
    if root_ctrl is None:
        raise ValueError("protected_window：无法核实窗口根控件")
    frame, backend, _ = checked_frame(hwnd,client,root_ctrl)
    with frame:
        if before != identity(hwnd, prefix) or intersect(client, bounds) != bounds:
            raise ValueError("目标窗口已变化，请重新读取")
        left, top, right, bottom = bounds
        crop = (left-client[0], top-client[1], right-client[0], bottom-client[1])
        metadata = {"capture_backend":backend,"client_offset":list(crop[:2]),
                    "client_size":[client[2]-client[0],client[3]-client[1]],"source_size":[right-left,bottom-top],
                    "dpi":ctypes.windll.user32.GetDpiForWindow(ctypes.c_void_p(hwnd))}
        with frame.crop(crop) as image:
            if not region and not request.get("original"):
                return {**compact_image(image, resolution=request.get("resolution")), **metadata}
            with io.BytesIO() as output:
                image.save(output, format="PNG")
                return {"mime":"image/png", "data":base64.b64encode(output.getvalue()).decode("ascii"),
                        "width":image.width, "height":image.height, **metadata}


if __name__ == "__main__":
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parent / "cua-v2"))
    try:
        print(json.dumps(screenshot(json.load(sys.stdin))))
    except Exception as error:
        print(json.dumps({"error": str(error)}))
        sys.exit(1)
