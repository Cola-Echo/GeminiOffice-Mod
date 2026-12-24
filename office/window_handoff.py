"""Native readback or one user-initiated continuation of an existing window request."""
import ctypes
import json
import math
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _resume_requires_ocr(action_file):
    """Inspect .resume checkpoint to see whether pending/remaining steps require OCR (Iron Rule #6)."""
    resume_path = action_file.with_suffix(".resume")
    if not resume_path.is_file():
        return False
    try:
        saved = json.loads(resume_path.read_text("utf8"))
    except (OSError, ValueError):
        return False
    args = saved.get("args") or {}
    if args.get("use_ocr") is True or args.get("use_icons") is True:
        return True
    flow = args.get("input_flow")
    if isinstance(flow,dict) and (flow.get("read_region_1000") or
            any(isinstance(flow.get(k),dict) and flow[k].get("region_1000") for k in ("context","result"))):
        return True
    for step in args.get("steps") or ():
        if not isinstance(step, dict):
            continue
        if step.get("use_ocr") is True:
            return True
        if step.get("action") == "scroll_until" and isinstance(step.get("text_contains"), str) and step["text_contains"].strip():
            return True
        exp = step.get("expect")
        if isinstance(exp, dict) and any(exp.get(k) for k in ("text_contains", "abort_if_text", "not_text")):
            return True
    return False


def handle(args):
    ticket = args.get("ticket")
    if not isinstance(ticket,str) or not re.fullmatch("[a-f0-9]{64}",ticket):
        raise ValueError("原请求编号无效")
    base = Path(os.environ.get("GEMINI_OFFICE_STATE",ROOT/"office-jobs"))/".window-actions"
    file = base/(ticket+".json")
    record = json.loads(file.read_text("utf8"))
    if args.get("request_id")!=record.get("request_id") or args.get("hwnd")!=record.get("hwnd"):
        raise ValueError("窗口或原请求编号与回执不一致")
    if record.get("resume_ticket") != ticket:
        return record
    operation=args["operation"]
    if operation not in ("window_wait_status","window_background_resume","window_handoff","window_wait_cancel"):
        raise ValueError("未知桌面交还操作")
    for folder in (ROOT, ROOT/"cua-v2", ROOT/"office"):
        if str(folder) not in sys.path:
            sys.path.insert(0,str(folder))
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    from win_observe import ocr_allowed
    from window_engine import continue_request, query_wait
    if operation=="window_wait_cancel":
        file.with_suffix(".cancel").touch()
    if operation in ("window_wait_cancel","window_wait_status"):
        return query_wait(file)
    if not ocr_allowed() and _resume_requires_ocr(file):
        return {
            "ok": False,
            "_delegate_vision": True,
            "delegate_action": "window_handoff",
            "operation": operation,
            "ticket": ticket,
            "hwnd": record.get("hwnd"),
            "request_id": record.get("request_id"),
            "use_ocr": True,
        }
    if operation=="window_background_resume":
        record=query_wait(file)
        if record.get("phase") in ("stopped","running") or not record.get("background_possible"):
            return record
        return continue_request(ticket,automatic=True)
    import psutil
    import win32gui
    import win32process
    from win_input import input_tick, ticks_now, same_gesture
    source = win32gui.GetForegroundWindow()
    tick = input_tick()
    issued = args.get("issued_ms")
    now = time.time()*1000
    since_input=((ticks_now()-tick)&0xffffffff) if tick is not None else None
    point=args.get("point")
    coords,origin,scale=args.get("screen_point"),args.get("screen_origin"),args.get("screen_scale")
    if (isinstance(coords,list) and isinstance(origin,list) and len(coords)==len(origin)==2
            and all(type(n) in (int,float) and math.isfinite(n) for n in coords+origin)
            and type(scale) in (int,float) and .5<=scale<=8):
        import win32api
        monitor=win32api.MonitorFromPoint(win32gui.GetCursorPos(),2)
        work=win32api.GetMonitorInfo(monitor)["Work"]
        point=[round(work[i]+(coords[i]-origin[i])*scale) for i in (0,1)]
    if not isinstance(point,list) or len(point)!=2 or not all(type(c) is int for c in point): point=None
    recent=type(issued) in (int,float) and 0<=now-issued<=12000 and since_input is not None
    valid=recent and (now-issued-35<=since_input<=now-issued+1500 or
                      point and now-issued-since_input>35 and same_gesture((ticks_now()-int(now-issued))&0xffffffff,point))
    browser_pid=win32process.GetWindowThreadProcessId(source)[1] if source else 0
    browser=psutil.Process(browser_pid) if browser_pid else None
    source_ok=browser and (browser.name().lower() in {"msedge.exe","chrome.exe","brave.exe","vivaldi.exe","opera.exe","chromium.exe"} or
             (win32gui.GetClassName(source).startswith("Chrome_WidgetWin") and browser_pid in {p.pid for p in psutil.Process().parents()}))
    if not (valid and source_ok):
        return {**record,"next":"当前前台已经变化，仍为你保留原进度。"}
    return continue_request(ticket,{"source":source,"input_tick":tick,"point":list(win32gui.GetCursorPos())})


if __name__=="__main__":
    try:
        print(json.dumps(handle(json.load(sys.stdin.buffer)),ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"ok":False,"error":str(exc)[:400]},ensure_ascii=False))
