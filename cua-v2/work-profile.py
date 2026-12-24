"""Identify browser owners by their exact dedicated profile and process ancestry."""
import json
import os
import sys
import tempfile
import time
from pathlib import Path

import psutil


def owners(profile):
    expected = os.path.normcase(str(profile.resolve()))
    result = []
    for p in psutil.process_iter(("pid","name")):
        if (p.info["name"] or "").lower() not in {"msedge.exe","chrome.exe","chromium.exe","brave.exe","vivaldi.exe"}:
            continue
        try:
            args = p.cmdline()[1:]
            if any(a.startswith("--type=") for a in args):
                continue
            for i, arg in enumerate(args):
                value = (args[i+1] if arg == "--user-data-dir" and i+1 < len(args)
                         else arg.split("=",1)[1] if arg.startswith("--user-data-dir=") else None)
                if value:
                    cand = Path(value)
                    if not cand.is_absolute():
                        cand = Path(p.cwd()) / cand
                    if os.path.normcase(str(cand.resolve())) == expected:
                        result.append({"pid":p.pid,"created":p.create_time(),"parent":p.ppid(),
                                       "pipe":"--remote-debugging-pipe" in args,"image":os.path.normcase(p.exe())})
                        break
        except (psutil.Error,OSError):
            continue
    return result


def record(profile, action, service_pid):
    profile = profile.resolve()
    if (not (profile.name == "edge-work-profile" or profile.name == "work-browser-profile"
             or profile.name.startswith("work-browser-profile-"))
            or profile.parent != Path(__file__).resolve().parents[1]):
        raise ValueError("不是本安装的专用工作浏览器配置")
    marker = profile.parent / ("edge-work-owner.json" if profile.name == "edge-work-profile" else profile.name + "-owner.json")
    if profile.name == "work-browser-profile":
        marker = profile.parent / "work-browser-owner.json"
    try:
        own_service = psutil.Process(service_pid)
        parent = psutil.Process(os.getppid())
        # The Windows venv redirector starts the base interpreter as a child.
        py_exes = {os.path.normcase(str(Path(sys.executable).resolve()))}
        base_exe = getattr(sys, "_base_executable", None)
        if base_exe:
            try:
                py_exes.add(os.path.normcase(str(Path(base_exe).resolve())))
            except OSError:
                pass
        if os.path.normcase(str(Path(parent.exe()).resolve())) in py_exes:
            parent = parent.parent()
        if not parent or own_service.pid != parent.pid or own_service.name().casefold() != "node.exe":
            raise ValueError("工作配置登记需由本机执行服务发起")
    except (psutil.NoSuchProcess, psutil.AccessDenied, OSError) as exc:
        raise ValueError("工作配置登记需由本机执行服务发起") from exc
    browser = owners(profile)
    if action == "register":
        if len(browser) != 1 or not browser[0]["pipe"] or browser[0]["parent"] != service_pid:
            raise ValueError("未核实工作浏览器与启动进程的关系")
        entry = {"browser":browser[0], "executor":{"pid":service_pid,"created":own_service.create_time()}}
        with tempfile.NamedTemporaryFile(mode="w",encoding="utf8",dir=marker.parent,delete=False) as fp:
            tmp = Path(fp.name)
            json.dump(entry,fp);fp.flush();os.fsync(fp.fileno())
        try:
            for attempt in range(6):
                try:
                    os.replace(tmp,marker)
                    break
                except PermissionError:
                    if attempt >= 5:
                        raise
                    time.sleep(0.02 * (attempt + 1))
        finally:
            tmp.unlink(missing_ok=True)
        sys.path.insert(0,str(profile.parent/"office"))
        from received_files import downloads_folder
        return {"state":"owned","downloads":str(downloads_folder())}
    if action != "inspect":
        raise ValueError("工作配置操作无效")
    if not browser:
        return {"state":"available"}
    try:
        entry = json.loads(marker.read_text("utf8"))
        if browser != [entry.get("browser",entry.get("edge"))]:
            return {"state":"occupied"}
        old = entry["executor"]
        try:
            running = psutil.Process(old["pid"]).create_time() == old["created"]
        except psutil.NoSuchProcess:
            running = False
        except (psutil.AccessDenied, psutil.Error, OSError):
            # Fail-closed: AccessDenied means a process with this PID exists (or cannot be verified dead).
            running = True
        return {"state":"occupied" if running else "recovering"}
    except (OSError, ValueError, KeyError, psutil.AccessDenied):
        return {"state":"occupied"}


if __name__ == "__main__":
    print(json.dumps(record(Path(sys.argv[1]),sys.argv[2],int(sys.argv[3]))))
