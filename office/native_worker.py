"""One UTF-8 request and response per line for the extension's persistent native port."""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))


def _isolate_protocol_stdout():
    """Duplicate the real stdout pipe fd for JSON replies and redirect sys.stdout to sys.stderr."""
    proto_fd = os.dup(sys.stdout.fileno())
    try:
        os.set_inheritable(proto_fd, False)
    except OSError:
        pass
    try:
        sys.stdout.flush()
    except Exception:
        pass
    err_stream = sys.stderr
    try:
        if err_stream is not None:
            err_fd = err_stream.fileno()
            os.dup2(err_fd, 1)
        else:
            raise OSError("stderr unavailable")
    except (OSError, AttributeError, ValueError):
        try:
            devnull_fd = os.open(os.devnull, os.O_WRONLY)
            try:
                os.dup2(devnull_fd, 1)
            finally:
                os.close(devnull_fd)
        except OSError:
            pass
    if err_stream is not None:
        sys.stdout = err_stream
    else:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    return os.fdopen(proto_fd, "wb", buffering=0)


def handle(name, args):
    from project_space import current_root
    token = current_root.set(None)
    try:
        if name == "quick_office.py":
            from quick_office import execute
            return execute(args)
        if name == "project_space.py":
            from project_space import native_request
            return native_request(args)
        if name == "job_approval.py":
            from job_approval import handle as approval
            return approval(args)
        if name == "window_handoff.py":
            if args.get("operation") != "window_wait_status":
                raise ValueError("窗口续作需经原生执行通道")
            from window_handoff import handle as handoff
            return handoff(args)
        raise ValueError("未知本机助手")
    finally:
        current_root.reset(token)


def _format_reply(result, req_id):
    if req_id is not None:
        if isinstance(result, dict):
            framed = {**result, "req_id": req_id}
        else:
            framed = {"ok": False, "error": "本机助手返回格式无效", "req_id": req_id}
    else:
        framed = result
    try:
        return (json.dumps(framed, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
    except Exception as exc:
        fallback = {"ok": False, "error": str(exc)[:600]}
        if req_id is not None:
            fallback["req_id"] = req_id
        return (json.dumps(fallback, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")


def main():
    proto_out = _isolate_protocol_stdout()
    try:
        for line in sys.stdin.buffer:
            if not line or not line.strip():
                continue
            req_id = None
            try:
                msg = json.loads(line.decode("utf-8-sig"))
                if not isinstance(msg, dict):
                    raise ValueError("本机助手请求格式无效")
                if "req_id" in msg and msg["req_id"] is not None:
                    req_id = str(msg["req_id"])
                result = handle(msg["script"], msg["request"])
            except Exception as exc:
                result = {"ok": False, "error": str(exc)[:600]}
            payload = _format_reply(result, req_id)
            proto_out.write(payload)
            proto_out.flush()
    finally:
        try:
            proto_out.close()
        except OSError:
            pass


if __name__ == "__main__":
    main()
