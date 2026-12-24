"""Local Python Code-Mode SDK (`office_tools`) for GeminiOffice.

Allows a single `office.python_script` invocation to orchestrate loops, filtering,
cross-file inspection, DuckDB queries, and Subagent delegation locally while
remaining 100% subject to host `policy.mjs` and `cua-risk-policy.json`.
"""
import json
import os
import urllib.error
import urllib.request


class OfficeToolError(RuntimeError):
    """Raised when an office_tools SDK call fails or is denied by host policy."""

    def __init__(self, message, *, tool="", payload=None, status=0):
        super().__init__(message)
        self.tool = tool
        self.payload = payload
        self.status = status


_override_url = None
_override_token = None
_call_count = 0
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def configure(url=None, token=None):
    """Explicitly configure or clear bridge credentials (used by py_repl kernel per call)."""
    global _override_url, _override_token
    _override_url = url or None
    _override_token = token or None


def is_available():
    url = _override_url or os.environ.get("GO_SDK_BRIDGE_URL", "")
    tok = _override_token or os.environ.get("GO_SDK_BRIDGE_TOKEN", "")
    return bool(url and tok)


def stats():
    return {
        "available": is_available(),
        "calls_made": _call_count,
    }


def call(tool, args=None, *, timeout=60, raise_on_error=True):
    """Invoke a permitted host office tool through the authenticated local SDK bridge."""
    global _call_count
    url = _override_url or os.environ.get("GO_SDK_BRIDGE_URL", "")
    tok = _override_token or os.environ.get("GO_SDK_BRIDGE_TOKEN", "")
    if not url or not tok:
        raise OfficeToolError(
            "office_tools SDK 桥接未激活（缺少 GO_SDK_BRIDGE_URL / GO_SDK_BRIDGE_TOKEN）",
            tool=str(tool),
        )

    payload = json.dumps({"tool": str(tool), "args": args or {}}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Authorization": f"Bearer {tok}",
        },
    )
    try:
        with _NO_PROXY_OPENER.open(req, timeout=float(timeout)) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            body = json.loads(raw)
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace") if exc.fp else str(exc)
        try:
            parsed = json.loads(err_body)
            msg = parsed.get("error") or err_body
        except Exception:
            parsed = None
            msg = err_body
        if raise_on_error:
            raise OfficeToolError(str(msg), tool=str(tool), payload=parsed, status=exc.code) from None
        return {"ok": False, "error": str(msg), "status": exc.code}
    except Exception as exc:
        if raise_on_error:
            raise OfficeToolError(f"SDK 桥接通信失败: {exc}", tool=str(tool)) from None
        return {"ok": False, "error": str(exc)}

    _call_count += 1
    if not body.get("ok"):
        err_msg = body.get("error")
        if not err_msg and isinstance(body.get("data"), dict):
            err_msg = body["data"].get("error")
        if not err_msg:
            err_msg = body.get("text") or f"工具 {tool} 调用失败"
        if raise_on_error:
            raise OfficeToolError(str(err_msg), tool=str(tool), payload=body.get("data"))
        return body.get("data") if isinstance(body.get("data"), dict) else {"ok": False, "error": str(err_msg)}

    if body.get("data") is not None:
        return body["data"]
    return {"ok": True, "text": body.get("text", "")}


def files(action, **kwargs):
    return call("office.files", {"action": action, **kwargs})


def inspect(path, **kwargs):
    return call("office.inspect", {"path": path, **kwargs})


def inspect_many(paths, **kwargs):
    return call("office.inspect_many", {"paths": list(paths), **kwargs})


def batch_inspect(paths, chunk_size=6, **kwargs):
    """Chunk arbitrary numbers of files through office.inspect_many (respecting max 6 per call)."""
    items = list(paths)
    step = max(1, min(6, int(chunk_size)))
    results = []
    for i in range(0, len(items), step):
        chunk = items[i : i + step]
        res = inspect_many(chunk, **kwargs)
        results.append(res)
    return results


def query(sources, queries=None, **kwargs):
    args = {"sources": sources, **kwargs}
    if queries is not None:
        args["queries"] = queries
    return call("office.query", args)


def lookup_records(keys, sources, **kwargs):
    return call("office.lookup_records", {"keys": list(keys), "sources": list(sources), **kwargs})


def browser(action, **kwargs):
    return call("office.browser", {"action": action, **kwargs})


def subagent(task, role="research", backend="auto", **kwargs):
    return call(
        "office.subagent",
        {"action": "run", "task": task, "role": role, "backend": backend, **kwargs},
        timeout=max(60, int(kwargs.get("timeout_seconds", 180)) + 15),
    )


def git(action, **kwargs):
    return call("office.git", {"action": action, **kwargs})


def project_context(action, **kwargs):
    return call("office.project_context", {"action": action, **kwargs})
