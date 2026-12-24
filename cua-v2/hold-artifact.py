"""Hold the existing verified artifact's Windows share lock until the local browser finishes."""
import json
import os
import sys
import threading
from pathlib import Path

if __name__ == "__main__":
    timer=threading.Timer(40,lambda:os._exit(1))
    timer.daemon=True
    timer.start()
    try:
        sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"office"))
        from browser_workflow import verified_artifact
        from project_space import folder_scope
        from worker import job_scope
        raw=sys.stdin.buffer.readline(16000)
        if not raw:
            raise ValueError("缺少附件核验输入参数")
        args=json.loads(raw)
        scope={"project_root":args["project_root"]} if args.get("project_root") else {}
        with folder_scope(job_scope("browser",scope)), verified_artifact(args["artifact"]) as receipt:
            print(json.dumps({"ok":True,"file":receipt},ensure_ascii=False),flush=True)
            sys.stdin.buffer.readline(16)
    except Exception as error:
        print(json.dumps({"ok":False,"error":str(error)[:320]},ensure_ascii=False),flush=True)
    finally:
        timer.cancel()
