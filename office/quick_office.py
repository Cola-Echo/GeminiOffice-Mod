"""Two fixed office operations initiated by a user sending a Gemini draft."""
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from project_space import binding_file, canonical_root, folder_key, local_path
from received_files import is_document, named_file, regular_document
from reports import file_version
from worker import DESKTOP, answer

POLICY_FILE = Path(__file__).resolve().parent.parent / "runtime-policy.json"
POLICY_MJS = Path(__file__).resolve().parent.parent / "policy.mjs"
_FALLBACK_PERMISSIVE_MODES = frozenset(
    {"normal", "standard", "full", "autonomous", "background", "parallel", "handoff", "unrestricted"}
)


def _load_permissive_modes():
    """Read PERMISSIVE_MODES from runtime/policy.mjs as single source of truth, with static fallback."""
    try:
        src = POLICY_MJS.read_text(encoding="utf-8-sig")
        m = re.search(r"export\s+const\s+PERMISSIVE_MODES\s*=\s*new\s+Set\(\[(.*?)\]\)", src, re.S)
        if m:
            modes = frozenset(re.findall(r"['\"]([a-zA-Z0-9_-]+)['\"]", m.group(1)))
            if modes:
                return modes
    except OSError:
        pass
    return _FALLBACK_PERMISSIVE_MODES


PERMISSIVE_MODES = _load_permissive_modes()

def filename(value, extensions):
    path = local_path(value)
    if path.name != value or not is_document(value) or path.suffix.lower() not in extensions:
        raise ValueError("需要一个带有受支持扩展名的普通文件名")
    return value


def project_root(key):
    if key is None:
        return None
    if not isinstance(key, str) or not re.fullmatch("[a-f0-9]{64}", key):
        raise ValueError("项目标识无效")
    saved = json.loads(binding_file(key[:20]).read_text(encoding="utf-8"))
    root = canonical_root(saved["root"])
    if saved["key"] != key or folder_key(root) != key:
        raise ValueError("项目文件夹绑定已变化")
    return root


def source(location, name, root):
    if location in ("desktop", "downloads"):
        path = named_file(location, name, DESKTOP)
    elif location == "project" and root is not None:
        path = root / name
        if not regular_document(path.lstat()) or path.resolve(strict=True).parent != root:
            raise ValueError("请选择项目目录中直接存放的普通文件")
    else:
        raise ValueError("请指明下载文件夹、桌面或已绑定的当前项目")
    return location + ":" + name, path


def execute(query):
    from project_space import workstation_mode
    if query.get("action")!="lookup" and workstation_mode()=="readonly":
        raise ValueError("当前电脑权限为只读")
    action = query.get("action")
    common = {"operation", "action", "location", "projectKey"}
    fields = {"lookup": {"names", "identifier"}, "summary": {"name", "output", "group", "measure", "job"}}
    if query.get("operation") != "quick_office" or action not in fields or set(query) - (common | fields[action]):
        raise ValueError("不支持的直办请求")
    try:
        raw_policy = json.loads(POLICY_FILE.read_text(encoding="utf-8-sig"))
        raw_mode = raw_policy.get("mode", "normal") if isinstance(raw_policy, dict) else "readonly"
        mode = "normal" if raw_mode is None or (isinstance(raw_mode, str) and not raw_mode.strip()) else (
            raw_mode.strip() if isinstance(raw_mode, str) else "readonly"
        )
    except FileNotFoundError:
        mode = "normal"
    permissive = mode in PERMISSIVE_MODES
    if (not permissive and mode not in ("read_only_validation", "readonly")) or (action == "summary" and not permissive):
        raise ValueError("当前本机权限设置不允许这项操作")
    root = project_root(query.get("projectKey"))
    scoped = {"project_root": str(root)} if root is not None else {}
    location = query["location"]
    if action == "lookup":
        names, identifier = query["names"], query["identifier"]
        if not isinstance(names, list) or len(names) != 2 or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,79}", identifier):
            raise ValueError("请指定两份文件和一个完整编号")
        inputs = [source(location, filename(n, {".txt", ".log", ".md"}), root) for n in names]
        paths = [ref for ref, _ in inputs]
        if paths[0].casefold() == paths[1].casefold():
            raise ValueError("请选择两份不同的文件")
        versions = [file_version(path) for _, path in inputs]
        result = answer("inspect_many", {**scoped, "paths": paths, "find_id": identifier, "limit": 6})
        if not result.get("ok"):
            raise ValueError(result.get("error") or next((r.get("error") for r in result.get("results", []) if not r.get("ok")), "无法读取文件"))
        rows = []
        for name, path, page in zip(names, paths, result["results"], strict=True):
            matches = list(page["matches"])
            # Continue sparse text files without another Gemini turn. Recheck the source version across pages.
            for _ in range(7):
                if page["next_offset"] is None or len(matches) >= 12:
                    break
                following = answer("inspect", {**scoped, "path": path, "find_id": identifier,
                                              "offset": page["next_offset"], "limit": 12-len(matches)})
                if not following.get("ok"):
                    raise ValueError(f"续查时未能核实同一版本的文件：{name}")
                matches.extend(following["matches"])
                page = following
            rows.append({"文件": name, "命中行": matches, "续查位置": page["next_offset"]})
        if versions != [file_version(path) for _, path in inputs]:
            raise ValueError("核对期间原文件发生变化，请使用同一版本重新核对")
        return {"ok": True, "complete": all(r["续查位置"] is None for r in rows), "data": {"完整编号": identifier, "文件核对": rows}}

    if not re.fullmatch(r"quick-[a-f0-9]{32}", query["job"]):
        raise ValueError("制表任务标识无效")
    name = filename(query["name"], {".csv", ".tsv", ".xls", ".xlsx", ".xlsm"})
    output = filename(query["output"], {".xlsx"})
    if not all(isinstance(h, str) and 1 <= len(h.strip()) <= 64 for h in (query["group"], query["measure"])):
        raise ValueError("请给出分组列和求和列的表头")
    reference, _ = source(location, name, root)
    result = answer("deliver", {**scoped, "job_id": query["job"], "summary": {
        "path": reference, "group_by": query["group"], "sum": query["measure"], "filename": output}})
    if not result.get("ok") or result.get("phase") != "verified":
        return {"ok": False, "job": query["job"], "error": result.get("error") or result.get("message") or "未能核实成品状态"}
    file = result["files"][0]
    return {"ok": True, "complete": file["group_summary"]["complete"], "data": {
        "成品路径": file["path"], "表格行数": result.get("row_counts"), "成品回读": file["group_summary"]}}


if __name__ == "__main__":
    try:
        reply = execute(json.load(sys.stdin.buffer))
    except Exception as error:
        reply = {"ok": False, "error": str(error)[:600]}
    sys.stdout.buffer.write(json.dumps(reply, ensure_ascii=False, allow_nan=False).encode("utf-8"))
