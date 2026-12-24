"""CLI and persistent window-worker entry point for application activation."""
import json
import sys
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parent/"cua-v2"))
sys.path.insert(1,str(Path(__file__).resolve().parent/"office"))
from office.app_launch import observe, open_entry


if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        result = open_entry(request) if request.get("operation") in ("open","status") else observe(request)
        print(json.dumps(result))
    except Exception as exc:
        print(json.dumps({"error":str(exc)}))
        sys.exit(1)
