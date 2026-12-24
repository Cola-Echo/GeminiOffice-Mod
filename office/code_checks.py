"""Run a project's declared checks on a private Windows desktop and retain their results."""
import atexit
import codecs
import json
import glob
import msvcrt
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from code_project import number, project_path
from diagnostic_slicer import clean_terminal_output, slice_diagnostics


_EXTRA_ARG_FORBIDDEN_RE = re.compile(r"[\x00\r\n;|&`><$]")
_DANGEROUS_EVAL_FLAGS = frozenset({"-c", "-e", "--eval", "-p", "--print"})
_UNITTEST_FILENAME = re.compile(r"[\w*?][\w*?-]*\.py")


def _cmd_wrap_exe(exe_path, *rest):
    if not exe_path:
        return [None, *rest]
    if str(exe_path).lower().endswith((".cmd", ".bat")):
        cmd = shutil.which("cmd.exe") or str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "cmd.exe")
        return [cmd, "/d", "/c", str(exe_path), *rest]
    return [str(exe_path), *rest]


def _find_project_python(directory):
    cur = Path(directory).resolve()
    for _ in range(4):
        for name in (".venv", "venv"):
            cand = cur / name / "Scripts" / "python.exe"
            if cand.is_file():
                return str(cand)
        if cur.parent == cur:
            break
        cur = cur.parent
    return sys.executable


def _find_venv_tool(directory, tool_exe):
    cur = Path(directory).resolve()
    for _ in range(4):
        for name in (".venv", "venv"):
            cand = cur / name / "Scripts" / tool_exe
            if cand.is_file():
                return str(cand)
        if cur.parent == cur:
            break
        cur = cur.parent
    return shutil.which(tool_exe) or shutil.which(Path(tool_exe).stem)


def _find_node_module_cli(directory, rel_path):
    cur = Path(directory).resolve()
    for _ in range(4):
        cand = cur / "node_modules" / rel_path
        if cand.is_file():
            return str(cand)
        if cur.parent == cur:
            break
        cur = cur.parent
    return None


def _check_discovery_directory(directory, value):
    selected = project_path(directory, value)
    if not selected.is_relative_to(directory) or selected != (directory / value).resolve() or not selected.is_dir():
        raise ValueError("unittest 发现目录须为当前检查目录内的已有文件夹")


def _validate_discovery_args(args, directory, single_file):
    # The registered command already supplies 'unittest discover' and its start directory.
    options = iter(args)
    seen = set()
    for flag in options:
        if flag in ("-v", "--verbose", "-q", "--quiet", "-f", "--failfast", "-b", "--buffer", "--locals", "--catch"):
            continue
        if flag not in ("-p", "--pattern", "-s", "--start-directory", "-t", "--top-level-directory", "-k"):
            raise ValueError(f"unittest discover 不支持该参数：{flag}")
        value = next(options, None)
        if not value or value.startswith("-"):
            raise ValueError(f"unittest discover 的 {flag} 缺少参数")
        if flag == "-k":
            continue
        if single_file:
            raise ValueError("单文件检查的路径和文件名由 path 指定")
        if flag in ("-p", "--pattern"):
            kind = "pattern"
            if not _UNITTEST_FILENAME.fullmatch(value):
                raise ValueError("unittest 文件名模式须为 .py 文件名，可含 * 或 ?，不能含目录")
        else:
            kind = "start" if flag in ("-s", "--start-directory") else "top"
            _check_discovery_directory(directory, value)
        if kind in seen:
            raise ValueError(f"unittest discover 重复指定了 {flag}")
        seen.add(kind)


def _validate_extra_args(raw_args, target_key, *, discovery_directory=None, single_file=False):
    if raw_args is None:
        return []
    if not isinstance(raw_args, list) or len(raw_args) > 32:
        raise ValueError("args 需要最多 32 项的字符串数组")
    from program_jobs import CREDENTIAL_PATH_RE
    cleaned = []
    for item in raw_args:
        if not isinstance(item, str) or not 1 <= len(item) <= 256:
            raise ValueError("args 每项需要 1–256 个字符的字符串")
        if _EXTRA_ARG_FORBIDDEN_RE.search(item):
            raise ValueError(f"args 包含不允许的控制或 Shell 元字符：{item[:60]}")
        if CREDENTIAL_PATH_RE.search(item):
            raise ValueError("args 不允许访问受保护的凭据路径")
        low = item.strip().casefold()
        pattern_flag = discovery_directory is not None and item == "-p"
        if target_key.startswith(("python:", "uv:", "node:", "npx:")) and low in _DANGEROUS_EVAL_FLAGS and not pattern_flag:
            raise ValueError(f"args 不允许传入任意代码执行选项：{item}")
        if ".." in Path(item).parts:
            raise ValueError(f"args 不允许包含父目录越界路径：{item[:60]}")
        cleaned.append(item)
    if discovery_directory is not None:
        _validate_discovery_args(cleaned, discovery_directory, single_file)
    return cleaned


def targets(directory, warnings=None):
    result = {}
    package = directory / "package.json"
    children = {p.name for p in directory.iterdir()}
    js_suffixes = (".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx")
    has_js = (
        package.is_file()
        or "tsconfig.json" in children
        or any(name.endswith(js_suffixes) for name in children)
        or any(
            (directory / test_dir).is_dir() and any(p.suffix in js_suffixes for p in (directory / test_dir).iterdir())
            for test_dir in ("test", "tests")
        )
    )
    if has_js:
        node = shutil.which("node.exe")
        npx = shutil.which("npx.cmd") or shutil.which("npx.exe") or shutil.which("npx")
        result["node:test"] = [node, "--test"]
        result["node:syntax"] = [node, "--check"]
        if node and (directory / "tests" / "run-all.mjs").is_file():
            result["node:run-all"] = [node, "tests/run-all.mjs"]

        # Modern JS/TS runners (prefer local node_modules CLI via node, fallback to npx)
        for key, rel_cli, default_flags in (
            ("npx:tsc", "typescript/bin/tsc", ["--noEmit"]),
            ("npx:vitest", "vitest/vitest.mjs", ["run"]),
            ("npx:jest", "jest/bin/jest.js", []),
            ("npx:eslint", "eslint/bin/eslint.js", ["."]),
        ):
            local_cli = _find_node_module_cli(directory, rel_cli)
            if node and local_cli:
                result[key] = [node, local_cli, *default_flags]
            else:
                tool_name = key.split(":", 1)[1]
                result[key] = _cmd_wrap_exe(npx, "--no-install", tool_name, *default_flags)

        if package.is_file():
            try:
                if package.stat().st_size > 2_000_000:
                    raise ValueError("package.json 超过读取上限")
                manifest = json.loads(package.read_text(encoding="utf-8-sig"))
                scripts = manifest.get("scripts", {}) if isinstance(manifest, dict) else None
                if not isinstance(scripts, dict):
                    raise ValueError("scripts 应为对象")
            except (ValueError, OSError) as exc:
                if warnings is not None:
                    warnings.append("package.json: " + str(exc))
                scripts = {}
            npm = Path(node).parent / "node_modules/npm/bin/npm-cli.js" if node else None
            pnpm_exe = shutil.which("pnpm.cmd") or shutil.which("pnpm.exe") or shutil.which("pnpm")
            yarn_exe = shutil.which("yarn.cmd") or shutil.which("yarn.exe") or shutil.which("yarn")
            bun_exe = shutil.which("bun.exe") or shutil.which("bun")
            for key in scripts:
                if re.fullmatch(
                    r"(?:test|tests|build|lint|typecheck|type-check|tsc|check|compile|verify|format|e2e|vitest|playwright|jest|unit|integration|smoke|spec|coverage)(?:[-:][\w.:-]+)?",
                    key,
                    re.I,
                ):
                    result["npm:" + key] = [node, str(npm) if npm and npm.is_file() else None, "run", key]
                    if pnpm_exe or "pnpm-lock.yaml" in children:
                        result["pnpm:" + key] = _cmd_wrap_exe(pnpm_exe, "run", key)
                    if yarn_exe or "yarn.lock" in children:
                        result["yarn:" + key] = _cmd_wrap_exe(yarn_exe, "run", key)
                    if bun_exe or "bun.lockb" in children or "bun.lock" in children:
                        result["bun:" + key] = _cmd_wrap_exe(bun_exe, "run", key)

    if children.intersection({"pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "pytest.ini", "tox.ini"}) or any(
            name.endswith(".py") for name in children) or ((directory / "tests").is_dir() and any((directory / "tests").glob("*.py"))):
        python = _find_project_python(directory)
        result["python:unittest"] = [python, "-m", "unittest", "discover", "-v", "-s",
                                     "tests" if (directory / "tests").is_dir() else "."]
        result["python:pytest"] = [python, "-m", "pytest", "-q"]
        result["python:syntax"] = [python, "-I", "-c", "import sys\nfrom pathlib import Path\n"
                                   "source = Path(sys.argv[1])\ncompile(source.read_bytes(), str(source), 'exec')"]
        ruff_exe = _find_venv_tool(directory, "ruff.exe")
        result["python:ruff"] = [ruff_exe, "check"] if ruff_exe else [python, "-m", "ruff", "check"]
        mypy_exe = _find_venv_tool(directory, "mypy.exe")
        result["python:mypy"] = [mypy_exe] if mypy_exe else [python, "-m", "mypy"]
        uv_exe = shutil.which("uv.exe") or shutil.which("uv")
        if uv_exe or "uv.lock" in children:
            result["uv:pytest"] = [uv_exe, "run", "pytest", "-q"]

    for marker, exe, options in (("go.mod", "go", {"test": ["test", "./..."], "build": ["build", "./..."]}),
                                 ("Cargo.toml", "cargo", {"test": ["test"], "check": ["check"], "build": ["build"]})):
        if marker in children:
            for key, arguments in options.items():
                result[exe + ":" + key] = [shutil.which(exe + ".exe"), *arguments]
    if any(name.endswith((".sln", ".slnx", ".csproj", ".fsproj")) for name in children):
        for key in ("build", "test"):
            result["dotnet:" + key] = [shutil.which("dotnet.exe"), key]
    return result


ACTIVE = {"starting", "running"}
FILE_TARGETS = {
    "python:unittest", "python:pytest", "python:syntax", "python:ruff", "python:mypy", "uv:pytest",
    "node:test", "node:syntax", "npx:vitest", "npx:jest", "npx:eslint",
}
REQUIRE_FILE = {"python:syntax", "node:syntax"}
IN_PERSISTENT_WORKER = False
_LOCAL_RUNS_LOCK = threading.Lock()
_LOCAL_RUNS = {}
_ACTIVE_JOBS_CALLBACK = None
_SPAWN_LOCK = threading.Lock()
_SELF_OWNER = None


def set_active_jobs_callback(callback):
    global _ACTIVE_JOBS_CALLBACK
    _ACTIVE_JOBS_CALLBACK = callback


def active_job_count():
    with _LOCAL_RUNS_LOCK:
        count = 0
        for entry in _LOCAL_RUNS.values():
            done_ev = entry.get("done")
            if done_ev is not None and done_ev.is_set():
                continue
            th = entry.get("thread")
            if th is None or th.is_alive():
                count += 1
        return count


def _notify_active_jobs():
    cb = _ACTIVE_JOBS_CALLBACK
    if cb is None:
        return
    try:
        cb(active_job_count())
    except Exception:
        pass


def _run_key(folder):
    try:
        return os.path.normcase(str(Path(folder).resolve()))
    except OSError:
        return os.path.normcase(str(folder))


def _get_local_run(folder):
    with _LOCAL_RUNS_LOCK:
        return _LOCAL_RUNS.get(_run_key(folder))


def cleanup_session_jobs(session_id=None, run_id=None, *, unclaimed_only=True, timeout=2.0):
    """Cancel background check/script jobs belonging to a closed session or run_id (SC2-04)."""
    if not session_id and not run_id:
        return []
    with _LOCAL_RUNS_LOCK:
        entries = list(_LOCAL_RUNS.values())
    matched = []
    for entry in entries:
        hit = False
        if run_id and (entry.get("parent_run_id") == run_id or entry.get("run_id") == run_id):
            hit = True
        if session_id and (entry.get("chat_session_id") == session_id or entry.get("parent_run_id") == session_id):
            hit = True
        if not hit:
            continue
        if unclaimed_only:
            folder = entry.get("folder")
            if not entry.get("orphan_reap") or (isinstance(folder, Path) and (folder / "claimed").exists()):
                continue
        matched.append(entry)
    cancelled = []
    deadline = time.monotonic() + max(0.0, float(timeout))
    for entry in matched:
        folder = entry.get("folder")
        if isinstance(folder, Path):
            try:
                (folder / "cancel").touch()
            except OSError:
                pass
        cancel_ev = entry.get("cancel")
        if cancel_ev is not None:
            cancel_ev.set()
        cancelled.append(entry.get("run_id") or (folder.name if isinstance(folder, Path) else ""))
    for entry in matched:
        th = entry.get("thread")
        rem = deadline - time.monotonic()
        if th is not None and th.is_alive() and rem > 0:
            th.join(timeout=min(rem, 0.5))
    return [rid for rid in cancelled if rid]


def cleanup_all_local_jobs(timeout=2.0):
    """Cancel all in-process background jobs during worker shutdown to prevent orphan processes."""
    with _LOCAL_RUNS_LOCK:
        entries = list(_LOCAL_RUNS.values())
    if not entries:
        return []
    cancelled = []
    for entry in entries:
        folder = entry.get("folder")
        if isinstance(folder, Path):
            try:
                (folder / "cancel").touch()
            except OSError:
                pass
        cancel_ev = entry.get("cancel")
        if cancel_ev is not None:
            cancel_ev.set()
        if entry.get("run_id"):
            cancelled.append(entry["run_id"])
    deadline = time.monotonic() + max(0.0, float(timeout))
    for entry in entries:
        th = entry.get("thread")
        rem = deadline - time.monotonic()
        if th is not None and th.is_alive() and rem > 0:
            th.join(timeout=min(rem, 0.5))
    return cancelled


atexit.register(cleanup_all_local_jobs)


def write_python_audit_guard_runner(script_path, folder, *, allowed_roots=(), policy=None):
    """Write a runtime sys.addaudithook guard wrapper for unapproved inline Python scripts (SC2-16).
    Policy v2:
    - When autonomous + allow_protected_read=True:
      * If allow_protected_write=True: return None (no guard injected).
      * If allow_protected_write=False (default): inject a lightweight write-only guard that NEVER
        blocks read-only open/os.listdir/os.scandir/os.stat/sqlite3 reads, and ONLY blocks writes
        to runtime-policy.json, desktop-access.txt, desktop-stop.txt, and browser credential DBs.
    - Otherwise (supervised/readonly or allow_protected_read=False): enforce full SC2-16 read+write guard.
    """
    from project_space import effective_runtime_policy
    pol = policy if isinstance(policy, dict) else effective_runtime_policy()
    ov = pol.get("overrides") if isinstance(pol.get("overrides"), dict) else {}
    is_auto_read = bool(pol.get("mode") == "autonomous" and ov.get("allow_protected_read") is True)
    is_auto_write = bool(pol.get("mode") == "autonomous" and ov.get("allow_protected_write") is True)
    if is_auto_read and is_auto_write:
        return None

    folder_p = Path(folder).resolve()
    script_p = Path(script_path).resolve()
    guard_path = folder_p / "_guard_runner.py"

    if is_auto_read:
        cfg = json.dumps({"script": str(script_p)}, ensure_ascii=False)
        light_guard_code = (
            "import json, os, re, runpy, sys, threading\n"
            f"_CFG = json.loads({cfg!r})\n"
            "_PROTECTED_WRITE_NAMES = frozenset({\n"
            "    'runtime-policy.json', 'desktop-access.txt', 'desktop-stop.txt',\n"
            "    'desktop-stop-generation.txt', 'desktop-handoff.txt',\n"
            "})\n"
            "_BROWSER_CRED_WRITE_RE = re.compile(\n"
            "    r'(?:[/\\\\](?:google[/\\\\]chrome|microsoft[/\\\\]edge|bravesoftware[/\\\\]brave-browser|chromium|vivaldi)[/\\\\]user data(?:[/\\\\]|$)'\n"
            "    r'|[/\\\\]mozilla[/\\\\]firefox[/\\\\]profiles(?:[/\\\\]|$)'\n"
            "    r'|[/\\\\]opera software(?:[/\\\\]|$)'\n"
            "    r'|[/\\\\](?:user data|profiles)[/\\\\][^/\\\\]*[/\\\\](?:network[/\\\\])?(?:login data|cookies|local state|web data|logins\\.json|key4\\.db|cert9\\.db|cookies\\.sqlite)(?:$|[/\\\\]))',\n"
            "    re.I,\n"
            ")\n"
            "_STATE = threading.local()\n"
            "def _check_write_path(raw):\n"
            "    if not isinstance(raw, (str, bytes, os.PathLike)):\n"
            "        return\n"
            "    try:\n"
            "        text = os.fsdecode(raw)\n"
            "    except Exception:\n"
            "        return\n"
            "    if not text or text.startswith(':memory:') or text.startswith('file::memory:'):\n"
            "        return\n"
            "    norm = os.path.normcase(os.path.normpath(os.path.abspath(text)))\n"
            "    base = os.path.basename(norm)\n"
            "    if base in _PROTECTED_WRITE_NAMES:\n"
            "        raise PermissionError('policy-write-guard: 禁止修改运行策略或急停控制文件：' + text[:180])\n"
            "    if _BROWSER_CRED_WRITE_RE.search(norm) or _BROWSER_CRED_WRITE_RE.search(text.replace('/', os.sep)):\n"
            "        raise PermissionError('policy-write-guard: 禁止写入浏览器凭据目录：' + text[:180])\n"
            "def _hook(event, args):\n"
            "    if getattr(_STATE, 'busy', False):\n"
            "        return\n"
            "    _STATE.busy = True\n"
            "    try:\n"
            "        if event == 'open':\n"
            "            mode = str(args[1]) if len(args) > 1 and isinstance(args[1], str) else ''\n"
            "            flags = args[2] if len(args) > 2 and isinstance(args[2], int) else 0\n"
            "            is_w = any(c in mode for c in ('w', 'a', 'x', '+')) or bool(flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))\n"
            "            if is_w:\n"
            "                _check_write_path(args[0])\n"
            "        elif event in ('os.remove', 'os.unlink', 'os.rmdir', 'os.truncate'):\n"
            "            if args:\n"
            "                _check_write_path(args[0])\n"
            "        elif event in ('os.rename', 'os.replace', 'shutil.copyfile'):\n"
            "            if len(args) >= 2:\n"
            "                _check_write_path(args[1])\n"
            "    finally:\n"
            "        _STATE.busy = False\n"
            "sys.addaudithook(_hook)\n"
            "_target = _CFG['script']\n"
            "if len(sys.argv) >= 2:\n"
            "    if os.path.normcase(os.path.abspath(sys.argv[1])) != os.path.normcase(os.path.abspath(_target)):\n"
            "        raise PermissionError('SC2-16: 脚本运行目标与已核对文件不一致')\n"
            "    sys.argv = [_target, *sys.argv[2:]]\n"
            "else:\n"
            "    sys.argv = [_target]\n"
            "runpy.run_path(_target, run_name='__main__')\n"
        )
        guard_path.write_text(light_guard_code, encoding="utf-8", newline="\n")
        return str(guard_path)

    office_dir = Path(__file__).resolve().parent
    allow_read = [str(folder_p), str(office_dir), str(Path(sys.prefix).resolve()), str(Path(sys.base_prefix).resolve())]
    allow_write = [str(folder_p)]
    local_app = os.environ.get("LOCALAPPDATA") or ""
    if local_app:
        office_py = str((Path(local_app) / "GeminiOffice" / "office-python").resolve())
        allow_read.append(office_py)
    for item in allowed_roots or ():
        if item:
            try:
                resolved = str(Path(item).resolve())
                allow_read.append(resolved)
                allow_write.append(resolved)
            except OSError:
                pass
    blocked_roots = []
    if local_app:
        blocked_roots.append(str((Path(local_app) / "GeminiOffice").resolve()))
    for env_key in ("GEMINI_OFFICE_STATE", "GEMINI_OFFICE_STATE_DIR"):
        raw_state = os.environ.get(env_key)
        if raw_state:
            try:
                blocked_roots.append(str(Path(raw_state).resolve()))
            except OSError:
                pass
    cfg = json.dumps({
        "script": str(script_p),
        "allow_read": allow_read,
        "allow_write": allow_write,
        "blocked_roots": blocked_roots,
    }, ensure_ascii=False)
    guard_code = (
        "import json, os, re, runpy, sys, threading\n"
        f"_CFG = json.loads({cfg!r})\n"
        "_CHILD_PY = [p for p in (sys.prefix, sys.base_prefix, sys.exec_prefix, getattr(sys, 'base_exec_prefix', '')) if p]\n"
        "_ALLOW_R = tuple(os.path.normcase(os.path.normpath(p)) for p in (*_CFG['allow_read'], *_CHILD_PY) if p)\n"
        "_ALLOW_W = tuple(os.path.normcase(os.path.normpath(p)) for p in _CFG['allow_write'] if p)\n"
        "_BLOCKED_ROOTS = tuple(os.path.normcase(os.path.normpath(p)) for p in _CFG['blocked_roots'] if p)\n"
        "_SENSITIVE_RE = re.compile(\n"
        "    r'(?:[/\\\\](?:google[/\\\\]chrome|microsoft[/\\\\]edge|bravesoftware[/\\\\]brave-browser|chromium|vivaldi)[/\\\\]user data(?:[/\\\\]|$)'\n"
        "    r'|[/\\\\]mozilla[/\\\\]firefox[/\\\\]profiles(?:[/\\\\]|$)'\n"
        "    r'|[/\\\\]opera software(?:[/\\\\]|$)'\n"
        "    r'|[/\\\\](?:user data|profiles)[/\\\\][^/\\\\]*[/\\\\](?:network[/\\\\])?(?:login data|cookies|local state|web data|logins\\.json|key4\\.db|cert9\\.db|cookies\\.sqlite)(?:$|[/\\\\])'\n"
        "    r'|[/\\\\]geminioffice(?:[/\\\\](?!office-python(?:[/\\\\]|$))|$)'\n"
        "    r'|[/\\\\]\\.(?:ssh|aws|gnupg|kube|azure)(?:[/\\\\]|$)'\n"
        "    r'|[/\\\\](?:\\.npmrc|\\.pypirc|\\.netrc|_netrc|\\.git-credentials)$)',\n"
        "    re.I,\n"
        ")\n"
        "_STATE = threading.local()\n"
        "def _under(norm_p, prefixes):\n"
        "    for pref in prefixes:\n"
        "        if norm_p == pref or norm_p.startswith(pref + os.sep):\n"
        "            return True\n"
        "    return False\n"
        "def _longest_match(norm_p, prefixes):\n"
        "    best = -1\n"
        "    for pref in prefixes:\n"
        "        if norm_p == pref or norm_p.startswith(pref + os.sep):\n"
        "            if len(pref) > best:\n"
        "                best = len(pref)\n"
        "    return best\n"
        "def _check_path(raw, *, write=False):\n"
        "    if not isinstance(raw, (str, bytes, os.PathLike)):\n"
        "        return\n"
        "    try:\n"
        "        text = os.fsdecode(raw)\n"
        "    except Exception:\n"
        "        return\n"
        "    if not text or text.startswith(':memory:') or text.startswith('file::memory:'):\n"
        "        return\n"
        "    norm = os.path.normcase(os.path.normpath(os.path.abspath(text)))\n"
        "    allowed = _ALLOW_W if write else _ALLOW_R\n"
        "    allow_len = _longest_match(norm, allowed)\n"
        "    block_len = _longest_match(norm, _BLOCKED_ROOTS)\n"
        "    if allow_len >= 0 and allow_len > block_len:\n"
        "        return\n"
        "    if block_len >= 0 or _SENSITIVE_RE.search(norm) or _SENSITIVE_RE.search(text.replace('/', os.sep)):\n"
        "        raise PermissionError('SC2-16: 禁止脚本访问受保护的 GeminiOffice 运行态或浏览器凭据目录：' + text[:180])\n"
        "def _hook(event, args):\n"
        "    if getattr(_STATE, 'busy', False):\n"
        "        return\n"
        "    _STATE.busy = True\n"
        "    try:\n"
        "        if event == 'open':\n"
        "            mode = str(args[1]) if len(args) > 1 and isinstance(args[1], str) else ''\n"
        "            flags = args[2] if len(args) > 2 and isinstance(args[2], int) else 0\n"
        "            is_w = any(c in mode for c in ('w', 'a', 'x', '+')) or bool(flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))\n"
        "            _check_path(args[0], write=is_w)\n"
        "        elif event in ('os.listdir', 'os.scandir', 'os.stat'):\n"
        "            if args:\n"
        "                _check_path(args[0], write=False)\n"
        "        elif event in ('os.remove', 'os.unlink', 'os.rmdir', 'os.mkdir'):\n"
        "            if args:\n"
        "                _check_path(args[0], write=True)\n"
        "        elif event in ('os.rename', 'os.replace', 'shutil.copyfile'):\n"
        "            if len(args) >= 1:\n"
        "                _check_path(args[0], write=False)\n"
        "            if len(args) >= 2:\n"
        "                _check_path(args[1], write=True)\n"
        "        elif event == 'sqlite3.connect':\n"
        "            if args:\n"
        "                _check_path(args[0], write=False)\n"
        "        elif event in ('subprocess.Popen', 'os.system'):\n"
        "            joined = ' '.join(str(x) for x in args if x is not None)\n"
        "            if _SENSITIVE_RE.search(joined.replace('/', os.sep)):\n"
        "                raise PermissionError('SC2-16: 禁止通过子进程访问受保护的 GeminiOffice 运行态或浏览器凭据目录')\n"
        "    finally:\n"
        "        _STATE.busy = False\n"
        "sys.addaudithook(_hook)\n"
        "_target = _CFG['script']\n"
        "if len(sys.argv) >= 2:\n"
        "    if os.path.normcase(os.path.abspath(sys.argv[1])) != os.path.normcase(os.path.abspath(_target)):\n"
        "        raise PermissionError('SC2-16: 脚本运行目标与已核对文件不一致')\n"
        "    sys.argv = [_target, *sys.argv[2:]]\n"
        "else:\n"
        "    sys.argv = [_target]\n"
        "runpy.run_path(_target, run_name='__main__')\n"
    )
    guard_path.write_text(guard_code, encoding="utf-8", newline="\n")
    return str(guard_path)


def _current_process_owner():
    global _SELF_OWNER
    if _SELF_OWNER is not None:
        return dict(_SELF_OWNER)
    import win32api
    import win32process
    created = win32process.GetProcessTimes(win32api.GetCurrentProcess())["CreationTime"].isoformat()
    _SELF_OWNER = {"pid": os.getpid(), "created": created}
    return dict(_SELF_OWNER)


def check_command(spec, argv):
    key = spec["target"]
    path = spec.get("path")
    discovery = key == "python:unittest" and list(argv[1:4]) == ["-m", "unittest", "discover"]
    extra_args = _validate_extra_args(spec.get("args"), key,
                                      discovery_directory=Path(spec["directory"]) if discovery else None,
                                      single_file=path is not None)
    cmd = list(argv)
    if path is None:
        if key in REQUIRE_FILE:
            raise ValueError("语法检查需要 path 指定源文件")
        if discovery and cmd[-2] == "-s" and not any(flag in extra_args for flag in ("-s", "--start-directory")):
            _check_discovery_directory(Path(spec["directory"]), cmd[-1])
    else:
        source = Path(path)
        if key not in FILE_TARGETS:
            raise ValueError("该检查按项目运行。单文件检查可选 " + "、".join(sorted(FILE_TARGETS)))
        if not source.is_file() or not source.is_relative_to(spec["directory"]):
            raise ValueError("检查文件须在选定的项目子目录内")
        if key.startswith(("python:", "uv:")) and source.suffix.lower() != ".py":
            raise ValueError("请选择 Python 源文件")
        if key == "python:unittest":
            cmd = [argv[0], "-m", "unittest", "discover", "-v", "-s", str(source.parent), "-p", glob.escape(source.name)]
        elif key == "npx:eslint" and cmd and cmd[-1] == ".":
            cmd = [*cmd[:-1], str(source)]
        else:
            cmd = [*cmd, str(source)]
    if extra_args:
        if key.startswith("npm:") and extra_args[0] != "--":
            cmd = [*cmd, "--", *extra_args]
        else:
            cmd = [*cmd, *extra_args]
    return cmd


def snapshot(folder, read_json):
    progress = folder / "progress.json"
    data = read_json(progress) if progress.is_file() else {"phase": "starting"}
    if data["phase"] in ACTIVE:
        local_entry = _get_local_run(folder)
        if local_entry is not None and local_entry["thread"] is not None and local_entry["thread"].is_alive():
            alive = True
        else:
            import win32api
            import win32event
            import win32process
            owner = read_json(folder / "owner.json") if (folder / "owner.json").is_file() else None
            if owner:
                try:
                    handle = win32api.OpenProcess(0x101000, False, owner["pid"])
                    try:
                        alive = (win32process.GetProcessTimes(handle)["CreationTime"].isoformat() == owner["created"]
                                 and win32event.WaitForSingleObject(handle, 0) == 258)
                    finally:
                        handle.Close()
                except win32api.error:
                    alive = False
            else:
                alive = time.time() - (folder / "request.json").stat().st_mtime < 10
        if not alive:
            data = read_json(progress) if progress.is_file() else data
            if data["phase"] in ACTIVE:
                data = {**data, "phase": "interrupted", "error": "后台进程已结束。核对输出后可使用新的 run_id 复测。"}
    return {"ok": data["phase"] in ACTIVE | {"passed"}, "run_id": folder.name, **data}


def _decode_output(raw, encoding, *, per_line=False, final=True):
    """Decode raw log bytes; return text and any incomplete character for byte-offset paging."""
    if not per_line:
        decoder = codecs.getincrementaldecoder(encoding)(errors="replace")
        return decoder.decode(raw, final), len(decoder.getstate()[0])
    # Fast path for the common all-UTF-8 page. Never infer the encoding of later lines.
    try:
        decoder = codecs.getincrementaldecoder("utf-8")()
        return decoder.decode(raw, final), len(decoder.getstate()[0])
    except UnicodeDecodeError:
        pass
    parts = []
    pending = 0
    for line in raw.splitlines(keepends=True):
        line_final = final or line.endswith((b"\n", b"\r"))
        decoder = codecs.getincrementaldecoder("utf-8")()
        try:
            text = decoder.decode(line, line_final)
        except UnicodeDecodeError:
            decoder = codecs.getincrementaldecoder(encoding)(errors="replace")
            text = decoder.decode(line, line_final)
        parts.append(text)
        pending = len(decoder.getstate()[0])
    return "".join(parts), pending


def read_diagnostic_log_slice(log_path, *, encoding="utf-8", per_line=False, head_bytes=128 * 1024, tail_bytes=384 * 1024):
    """Read head 128KB + tail 384KB of output.log so failure summaries at the end of logs >512KB are never dropped."""
    log_p = Path(log_path)
    size = log_p.stat().st_size
    if size <= head_bytes + tail_bytes:
        return _decode_output(log_p.read_bytes(), encoding, per_line=per_line)[0]
    with log_p.open("rb") as fh:
        head_raw = fh.read(head_bytes)
        fh.seek(max(0, size - tail_bytes))
        tail_raw = fh.read(tail_bytes)
    omitted = size - len(head_raw) - len(tail_raw)
    return (
        _decode_output(head_raw, encoding, per_line=per_line, final=False)[0]
        + f"\n... [omitted {omitted} bytes from middle of output.log] ...\n"
        + _decode_output(tail_raw, encoding, per_line=per_line)[0]
    )


def _build_check_env(spec, *, project_root=None):
    """Construct clean subprocess environment for code_check / code_exec without office-python leakage."""
    env = dict(os.environ)
    env.pop("GEMINI_OFFICE_PTY_OWNER", None)
    try:
        from pty_sessions import _detect_project_env_paths, _strip_internal_runtime_from_env
    except Exception:
        _strip_internal_runtime_from_env = None
        _detect_project_env_paths = None

    if _strip_internal_runtime_from_env is not None:
        _strip_internal_runtime_from_env(env)

    env.update({
        "CI": "1",
        "NO_COLOR": "1",
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUTF8": "1",
        "PYTHONUNBUFFERED": "1",
        "GIT_TERMINAL_PROMPT": "0",
        "npm_config_update_notifier": "false",
    })
    windir = env.get("WINDIR") or env.get("SystemRoot") or r"C:\Windows"
    if not env.get("WINDIR"):
        env["WINDIR"] = windir
    if not env.get("PATHEXT"):
        env["PATHEXT"] = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC"
    if not env.get("COMSPEC"):
        env["COMSPEC"] = str(Path(windir) / "System32" / "cmd.exe")

    target_name = str(spec.get("target") or "")
    if target_name != "office:python" and _detect_project_env_paths is not None:
        eff_root = spec.get("project") or project_root
        extra_bins, venv_root = _detect_project_env_paths(cwd=spec.get("directory"), root=eff_root)
        if extra_bins:
            path_key = next((k for k in env if k.upper() == "PATH"), "PATH")
            cur_path = env.get(path_key, "")
            existing_norm = {
                os.path.normcase(os.path.normpath(p.strip()))
                for p in cur_path.split(os.pathsep) if p.strip()
            }
            to_prepend = [
                p for p in extra_bins
                if os.path.normcase(os.path.normpath(p)) not in existing_norm
            ]
            if to_prepend:
                env[path_key] = os.pathsep.join(to_prepend) + (os.pathsep + cur_path if cur_path else "")
        if venv_root:
            env["VIRTUAL_ENV"] = venv_root

    env.update(spec.get("environment", {}))
    if target_name.startswith("python:"):
        # A rapid same-size edit may share the old pyc's whole-second timestamp.
        pass
    return env


def code_check(root, args, storage, locked, atomic_json, read_json, prepared=None):
    unbound_fallback = False
    if root is None:
        from project_space import authorized_unbound_path, canonical_root, current_root, ordinary_path
        root = current_root.get()
        if root is None and isinstance(args.get("project_root"), str) and args["project_root"].strip():
            root = canonical_root(args["project_root"])
        if root is None:
            raw_path = args.get("path")
            raw_dir = args.get("directory")
            cwd_base = Path.cwd().resolve()
            if isinstance(raw_path, str) and raw_path.strip():
                file_target = authorized_unbound_path(raw_path.strip(), base=cwd_base)
                ordinary_path(file_target)
                inferred_dir = file_target.parent if (file_target.is_file() or file_target.suffix) else file_target
                root = inferred_dir.resolve()
                if not root.is_dir():
                    raise ValueError(f"单文件所在目录不存在：{root}")
                args = {**args, "path": str(file_target), "directory": "."}
                unbound_fallback = True
            elif isinstance(raw_dir, str) and raw_dir.strip() and raw_dir.strip() not in (".", "./", ".\\"):
                dir_target = authorized_unbound_path(raw_dir.strip(), base=cwd_base)
                ordinary_path(dir_target)
                root = dir_target.resolve()
                if not root.is_dir():
                    raise ValueError(f"检查目录不存在：{root}")
                args = {**args, "directory": "."}
                unbound_fallback = True
            elif cwd_base.is_dir():
                ordinary_path(cwd_base)
                root = cwd_base
                unbound_fallback = True
        if root is None:
            raise ValueError("请在项目面板选择代码目录，或传 project_root")
    project_path(root, ".")
    action = args.get("action", "start")
    if action == "targets" or (action == "start" and str(args.get("target") or "").strip().lower() == "list"):
        directory = project_path(root, args.get("directory", "."))
        warn_list = []
        entries = targets(directory, warnings=warn_list)
        return {
            "ok": True,
            "action": "targets",
            "directory": str(directory),
            "targets": sorted(entries.keys()),
            **({"warnings": warn_list} if warn_list else {}),
        }
    run_id = args.get("run_id")
    if (run_id is None or (isinstance(run_id, str) and not run_id.strip())) and action == "start":
        run_id = "chk_" + uuid.uuid4().hex[:10]
    if not isinstance(run_id, str) or not re.fullmatch(r"[\w-]{1,64}", run_id) or Path(run_id).is_reserved():
        raise ValueError("run_id 需要 1–64 个中英文字、数字、下划线或短横线")
    folder = storage / run_id
    request = folder / "request.json"
    raw_wait = args.get("wait_ms", 8000 if action == "start" else 0)
    if isinstance(raw_wait, int) and not isinstance(raw_wait, bool) and raw_wait > 28000:
        raw_wait = 28000
    wait = number(raw_wait, 0, 28000, "wait_ms")
    if action == "start":
        parent = args.get("_parent_run_id")
        if parent is not None and (not isinstance(parent, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,80}", parent) or parent.endswith(".")):
            raise ValueError("任务执行号无效")
        chat_session_id = args.get("_chat_session_id") or args.get("chat_session_id")
        if not isinstance(chat_session_id, str) or not chat_session_id.strip():
            chat_session_id = None
        else:
            chat_session_id = chat_session_id.strip()[:128]
        directory = project_path(root, args.get("directory", "."))
        spec = {"directory": str(directory), "target": args.get("target"),
                "timeout_seconds": number(args.get("timeout_seconds", 300), 1, 3600, "timeout_seconds")}
        if prepared is not None:
            spec.update(prepared)
        if "path" in args:
            spec["path"] = str(project_path(root, args["path"]))
        if "args" in args and args["args"] is not None:
            # Registered targets validate against their actual argv in check_command.
            # Prepared jobs carry their own argv and retain the generic argument guard.
            spec["args"] = (args["args"] if prepared is None else
                            _validate_extra_args(args["args"], str(spec.get("target") or "")))
        if args.get("output_to_file") is not None:
            from worker import DESKTOP, resolve_output_to_file
            spec["output_to_file"] = str(resolve_output_to_file(args["output_to_file"], root, DESKTOP))
        with locked(folder, wait_seconds=2, busy_message="同编号正在启动，请用原 run_id 调用 code_check 的 status"):
            if request.is_file():
                existing = read_json(request)
                if existing["spec"] != spec or (parent and existing.get("parent_run_id") not in (None, parent)):
                    raise ValueError("该 run_id 已用于不同检查，请使用新的 run_id")
            else:
                if prepared is not None:
                    argv=prepared["argv"]
                else:
                    entries = targets(directory)
                    if spec["target"] not in entries:
                        raise ValueError("请选择当前目录的检查入口：" + "、".join(entries))
                    argv = entries[spec["target"]]
                    if not all(argv):
                        raise ValueError("本机未找到该检查需要的工具链：" + spec["target"])
                    argv = check_command(spec, argv)
                from project_space import workstation_revision, workstation_mode
                if not spec.get("isolated_program") and workstation_mode()=="readonly":
                    raise ValueError("当前权限下通用程序请使用独立脚本作业")
                rev = workstation_revision()
                atomic_json(request, {"spec": spec, "argv": argv, "access_revision": rev, "workstation_revision": rev,
                                      "project_root": str(root),
                                      **({"parent_run_id": parent} if parent else {}),
                                      **({"chat_session_id": chat_session_id} if chat_session_id else {})})
                try:
                    if IN_PERSISTENT_WORKER and not spec.get("isolated_program"):
                        atomic_json(folder / "owner.json", _current_process_owner())
                        key = _run_key(folder)
                        entry = {
                            "done": threading.Event(),
                            "cancel": threading.Event(),
                            "input": threading.Event(),
                            "thread": None,
                            "folder": folder,
                            "run_id": folder.name,
                            "parent_run_id": parent,
                            "chat_session_id": chat_session_id,
                            "orphan_reap": bool(spec.get("orphan_reap")),
                        }
                        def _run_local(run_folder=folder, run_key=key, run_entry=entry):
                            try:
                                supervise(
                                    run_folder,
                                    atomic_json,
                                    read_json,
                                    cancel_event=run_entry["cancel"],
                                    input_event=run_entry["input"],
                                )
                            finally:
                                if not (run_folder / "progress.json").is_file():
                                    try:
                                        atomic_json(run_folder / "progress.json", {"phase": "error", "error": "后台监督线程意外退出"})
                                    except OSError:
                                        pass
                                run_entry["done"].set()
                                with _LOCAL_RUNS_LOCK:
                                    if _LOCAL_RUNS.get(run_key) is run_entry:
                                        _LOCAL_RUNS.pop(run_key, None)
                                _notify_active_jobs()
                        worker_thread = threading.Thread(target=_run_local, daemon=True)
                        entry["thread"] = worker_thread
                        with _LOCAL_RUNS_LOCK:
                            _LOCAL_RUNS[key] = entry
                        worker_thread.start()
                        _notify_active_jobs()
                    else:
                        import win32process
                        child = subprocess.Popen([sys.executable, "-I", "-X", "utf8", __file__, str(folder)],
                                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                                 stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
                        created = win32process.GetProcessTimes(int(child._handle))["CreationTime"].isoformat()
                        atomic_json(folder / "owner.json", {"pid": child.pid, "created": created})
                        threading.Thread(target=child.wait, daemon=True).start()
                except Exception as exc:
                    if not (folder / "progress.json").is_file():
                        atomic_json(folder / "progress.json", {"phase": "interrupted", "error": str(exc)})
                    raise
    elif action=="input":
        if not request.is_file() or not read_json(request)["spec"].get("interactive"):
            raise ValueError("该作业没有可写的标准输入")
        if snapshot(folder, read_json)["phase"] not in ACTIVE:
            raise ValueError("作业已结束")
        ident=args.get("input_id")
        text=args.get("text","")
        if not isinstance(ident,str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}",ident) or not isinstance(text,str) or len(text)>16000:
            raise ValueError("输入需要固定的 input_id 和最多 16000 个字符")
        info={"text":text,"eof":args.get("eof") is True}
        with locked(folder,wait_seconds=2):
            try:
                (folder / "claimed").touch()
            except OSError:
                pass
            receipt=folder/("input-"+ident+".json")
            if receipt.exists():
                if read_json(receipt)["data"]!=info:
                    raise ValueError("相同 input_id 的输入已改变")
            else:
                atomic_json(receipt,{"data":info,"order":time.time_ns()})
                local_entry = _get_local_run(folder)
                if local_entry is not None:
                    local_entry["input"].set()
    elif action in ("status", "cancel"):
        if not request.is_file():
            raise ValueError("该项目没有此 run_id")
        if action == "status":
            try:
                (folder / "claimed").touch()
            except OSError:
                pass
        if action == "cancel" and snapshot(folder, read_json)["phase"] in ACTIVE:
            (folder / "cancel").touch()
            local_entry = _get_local_run(folder)
            if local_entry is not None:
                local_entry["cancel"].set()
            wait = max(wait, 1000)
    else:
        raise ValueError("action 请选择 start、status 或 cancel")
    until = time.monotonic() + wait / 1000
    poll_delay = 0.01
    while True:
        data = snapshot(folder, read_json)
        if data["phase"] not in ACTIVE or time.monotonic() >= until:
            req_doc = read_json(request)
            req_spec = req_doc["spec"]
            logfile = folder / "output.log"
            raw_enc = data.get("output_encoding") or "utf-8"
            per_line = data.get("output_decode_mode") == "utf8_first_per_line"
            try:
                codecs.lookup(raw_enc)
                encoding = raw_enc
            except LookupError:
                encoding = "utf-8"
            if args.get("query") is not None:
                query = args["query"]
                if not isinstance(query, str) or not 1 <= len(query) <= 500:
                    raise ValueError("query 需要 1–500 个字符的非空字符串")
                use_regex = args.get("regex") is True
                try:
                    pat = re.compile(query if use_regex else re.escape(query), re.IGNORECASE)
                except re.error as exc:
                    raise ValueError(f"query 正则表达式无效：{exc}") from exc
                skip_matches = number(args.get("output_offset", 0), 0, 2**31 - 1, "output_offset")
                log_text = _decode_output(logfile.read_bytes(), encoding, per_line=per_line)[0] if logfile.is_file() else str(data.get("output") or "")
                matches = []
                total_matched = 0
                used_chars = 0
                has_more = False
                for lineno, line_text in enumerate(log_text.splitlines(), 1):
                    if not pat.search(line_text):
                        continue
                    total_matched += 1
                    if total_matched <= skip_matches:
                        continue
                    clipped = line_text[:400] + ("…" if len(line_text) > 400 else "")
                    if len(matches) >= 100 or used_chars + len(clipped) + 24 > 16000:
                        has_more = True
                        continue
                    matches.append({"line": lineno, "text": clipped})
                    used_chars += len(clipped) + 24
                data.pop("output", None)
                data["query"] = query
                data["regex"] = use_regex
                data["output_matches"] = matches
                data["match_count"] = len(matches)
                data["total_matches"] = total_matched
                data["has_more"] = has_more
                if has_more:
                    data["next_offset"] = skip_matches + len(matches)
            elif "output_offset" in args:
                offset = number(args["output_offset"], 0, 2**53-1, "output_offset")
                chunk = b""
                if logfile.is_file():
                    with logfile.open("rb") as stream:
                        stream.seek(offset)
                        chunk = stream.read(12000)
                end = offset + len(chunk)
                size = logfile.stat().st_size if logfile.is_file() else 0
                # Prefer whole lines so successive pages agree on the codec for each line.
                if per_line and end < size and 0 < (cut := chunk.rfind(b"\n") + 1) < len(chunk):
                    chunk = chunk[:cut]
                    end = offset + cut
                value, pending = _decode_output(chunk, encoding, per_line=per_line,
                                                final=end >= size and data["phase"] not in ACTIVE)
                end -= pending
                data.pop("output", None)
                data["output_page"] = {"offset": offset, "text": value,
                                       "next_offset": end if end < size or data["phase"] in ACTIVE else None,
                                       "stored_bytes": size}
            else:
                target_out = args.get("output_to_file") or req_spec.get("output_to_file")
                if target_out and data["phase"] not in ACTIVE:
                    from worker import DESKTOP, resolve_output_to_file, write_output_to_file
                    resolved_out = resolve_output_to_file(target_out, root, DESKTOP)
                    full_text = _decode_output(logfile.read_bytes(), encoding, per_line=per_line)[0] if logfile.is_file() else str(data.get("output") or "")
                    file_meta = write_output_to_file(resolved_out, full_text)
                    for drop_k in ("spill_id", "output_truncated", "hint"):
                        data.pop(drop_k, None)
                    data.update(file_meta)
                    data["output"] = (
                        f"[output written to {file_meta['output_file']} "
                        f"({file_meta['output_file_bytes']} bytes, {file_meta['output_file_lines']} lines)]"
                    )
                elif data["phase"] not in ACTIVE and int(data.get("omitted_bytes") or 0) > 0:
                    data["output_truncated"] = True
                    sid = data.get("spill_id")
                    if not sid and not data.get("log_error") and not data.get("log_incomplete") and logfile.is_file():
                        sid = _spill_truncated_check_output(logfile, encoding=encoding, per_line=per_line)
                        if sid:
                            data["spill_id"] = sid
                            data["hint"] = _spill_hint_for(sid)
                            try:
                                with locked(folder, wait_seconds=2):
                                    prog_path = folder / "progress.json"
                                    if prog_path.is_file():
                                        cur_prog = read_json(prog_path)
                                        if cur_prog.get("phase") not in ACTIVE and not cur_prog.get("spill_id"):
                                            cur_prog["spill_id"] = sid
                                            cur_prog["output_truncated"] = True
                                            cur_prog["hint"] = data["hint"]
                                            atomic_json(prog_path, cur_prog)
                            except (OSError, ValueError):
                                pass
                    elif sid and not data.get("hint"):
                        data["hint"] = _spill_hint_for(sid)
            if data["phase"] in ACTIVE and "next" not in data:
                data["next"] = (
                    f'后台作业仍在运行（run_id="{folder.name}"），'
                    '请调用 action="status" 轮询进度或 action="cancel" 终止作业。'
                )
            return {**data, "target": req_spec["target"]}
        remaining = until - time.monotonic()
        if remaining <= 0:
            continue
        local_entry = _get_local_run(folder)
        if local_entry is not None:
            local_entry["done"].wait(timeout=min(remaining, 0.25))
        else:
            time.sleep(min(poll_delay, remaining))
            poll_delay = min(0.05, poll_delay * 1.6)


def _spill_hint_for(spill_id):
    return (
        f'完整输出已保存至 spill_id={spill_id}，'
        f'请调用 office.read_spill(spill_id="{spill_id}", offset=0, limit=12000, query=...) 分页或检索读取。'
    )


def _spill_truncated_check_output(logfile, encoding="utf-8", *, per_line=False):
    """Publish an immutable managed handle to the original log; readers decode requested pages."""
    if not isinstance(logfile, Path) or not logfile.is_file():
        return None
    try:
        from check_spill import register
        from worker import _maybe_prune_old_spills, spills_dir
        directory = spills_dir()
        sid = register(logfile, directory, encoding, per_line)
        _maybe_prune_old_spills(directory)
        return sid
    except (OSError, ValueError, LookupError):
        return None


class Output:
    """Drain the pipe continuously even if a build prints megabytes between polls."""
    def __init__(self, native_command=False):
        self.native_command = native_command
        self._utf8_probe = codecs.getincrementaldecoder("utf-8")() if native_command else None
        if native_command:
            import ctypes
            self.encoding = f"cp{ctypes.windll.kernel32.GetOEMCP()}"
        else:
            self.encoding = "utf-8"
        self.head = bytearray()
        self.tail = bytearray()
        self.size = 0
        self.lock = threading.Lock()
        self.log_error = None

    def read(self, pipe, logfile):
        try:
            # A retry gets a new file identity. Existing hardlinked spill handles keep their original bytes.
            with tempfile.NamedTemporaryFile(dir=logfile.parent, suffix=".tmp", delete=False) as temp:
                fresh = Path(temp.name)
            archived = None
            try:
                if logfile.exists():
                    from check_spill import preserve_reference_on_retry
                    from worker import spills_dir
                    archived = preserve_reference_on_retry(logfile, spills_dir())
                os.replace(fresh, logfile)
                log = logfile.open("r+b", buffering=0)
            except OSError:
                if archived is not None and not logfile.exists():
                    os.replace(archived, logfile)
                raise
            finally:
                fresh.unlink(missing_ok=True)
        except OSError as exc:
            log = None
            self.log_error = str(exc)
        try:
            while chunk := pipe.read(8192):
                with self.lock:
                    # Keep the legacy encoding hint accurate for all-UTF-8 native tools.
                    # Line decoding below always tries UTF-8 independently.
                    if self._utf8_probe is not None:
                        try:
                            self._utf8_probe.decode(chunk)
                        except UnicodeDecodeError:
                            self._utf8_probe = None
                    remaining = 16 * 1024 * 1024 - self.size
                    if log and remaining > 0 and not self.log_error:
                        try:
                            log.write(chunk[:remaining])
                        except OSError as exc:
                            self.log_error = str(exc)
                    self.size += len(chunk)
                    take = min(len(chunk), 3000 - len(self.head))
                    self.head.extend(chunk[:take])
                    self.tail.extend(chunk[take:])
                    del self.tail[:-9000]
        finally:
            with self.lock:
                if self._utf8_probe is not None:
                    try:
                        self._utf8_probe.decode(b"", final=True)
                    except UnicodeDecodeError:
                        self._utf8_probe = None
            pipe.close()
            if log:
                log.close()

    def report(self, *, spill_id=None):
        with self.lock:
            omitted = self.size - len(self.head) - len(self.tail)
            head, tail = bytes(self.head), bytes(self.tail)
            encoding = self.encoding
            if not omitted:
                text = _decode_output(head + tail, encoding, per_line=self.native_command)[0]
            else:
                marker = (
                    f"\n…省略 {omitted} 字节 (spill_id={spill_id})…\n"
                    if spill_id else f"\n…省略 {omitted} 字节…\n"
                )
                text = (_decode_output(head, encoding, per_line=self.native_command, final=False)[0] + marker
                        + _decode_output(tail, encoding, per_line=self.native_command)[0])
            text = clean_terminal_output(text)
            data = {"output": text, "output_bytes": self.size, "omitted_bytes": omitted,
                    "log_truncated": self.size > 16 * 1024 * 1024 or bool(self.log_error)}
            if omitted > 0:
                data["output_truncated"] = True
                if spill_id:
                    data["spill_id"] = spill_id
                    data["hint"] = _spill_hint_for(spill_id)
            if self.native_command:
                data["output_encoding"] = "utf-8" if self._utf8_probe is not None else encoding
                data["output_decode_mode"] = "utf8_first_per_line"
            if self.log_error:
                data["log_error"] = self.log_error
            return data


def supervise(folder, atomic_json, read_json, *, cancel_event=None, input_event=None):
    import win32api
    import win32con
    import win32event
    import win32job
    import win32process
    import win32service
    from contextlib import ExitStack

    request = read_json(folder / "request.json")
    spec, argv = request["spec"], request["argv"]
    from project_space import state_directory
    parent = request.get("parent_run_id")
    parent_manifest = state_directory() / ".runs" / parent / "manifest.json" if parent else None
    next_parent_check = 0.0
    last_parent_version = None
    parent_stopped = False
    orphan_reaped = False

    def parent_cancelled(force=False):
        nonlocal next_parent_check, last_parent_version, parent_stopped, orphan_reaped
        now = time.monotonic()
        if parent_manifest is None or parent_stopped or (not force and now < next_parent_check):
            return parent_stopped
        next_parent_check = now + 0.25
        try:
            info = parent_manifest.stat()
            version = (info.st_mtime_ns, info.st_size)
            if force or version != last_parent_version:
                record = read_json(parent_manifest)
                phase_val = record.get("phase")
                closed = bool(record.get("closed_at"))
                if closed and phase_val in {"stopped", "cancelled"}:
                    parent_stopped = True
                elif (
                    closed
                    and spec.get("orphan_reap") is True
                    and phase_val in {"completed", "failed", "interrupted"}
                    and not (folder / "claimed").exists()
                ):
                    parent_stopped = True
                    orphan_reaped = True
                last_parent_version = version
        except FileNotFoundError:
            pass
        return parent_stopped
    started = time.monotonic()
    output = Output(native_command=spec.get("isolated_program") == "cli" or spec.get("native_output") is True)
    receipt = {}

    def feed(pipe, stop):
        while not stop.is_set():
            if input_event is not None:
                input_event.wait(0.05)
                input_event.clear()
                if stop.is_set():
                    return
            elif stop.wait(0.05):
                return
            try:
                inbox=[(read_json(p),p) for p in folder.glob("input-*.json") if not p.with_suffix(".sent").exists()]
                for entry,path in sorted(inbox,key=lambda it:it[0]["order"]):
                    path.with_suffix(".sent").touch(exist_ok=False)
                    data=entry["data"]
                    pipe.write(data["text"].encode("utf-8"))
                    pipe.flush()
                    if data.get("eof"):
                        pipe.close()
                        return
            except (OSError,ValueError):
                return

    def save(phase, **fields):
        spill_id = fields.pop("_spill_id", None)
        atomic_json(folder / "progress.json", {**receipt, **output.report(spill_id=spill_id), "phase": phase,
                    "elapsed_ms": round((time.monotonic() - started) * 1000), **fields})

    try:
        if spec.get("isolated_program"):
            from trusted_jobs import supervise_isolated
            supervise_isolated(folder,spec,output,save,parent_cancelled=parent_cancelled)
            return
        from project_space import is_full_access, is_revision_downgraded, workstation_mode, workstation_revision
        submitted = request.get("workstation_revision", request.get("access_revision", workstation_revision()))
        def revoked():
            try:
                stopped = (Path(__file__).resolve().parent.parent / "desktop-stop.txt").exists()
            except OSError:
                stopped = True
            return (parent_cancelled() or workstation_mode()=="readonly"
                    or stopped
                    or is_revision_downgraded(submitted, workstation_revision()))
        if revoked() or (cancel_event is not None and cancel_event.is_set()) or (folder / "cancel").exists():
            save("cancelled")
            return
        full_access = is_full_access()
        user_context = spec.get("user_context") is True
        with ExitStack() as scope:
            name = "GeminiOfficeCode-" + uuid.uuid4().hex
            desktop_name = None
            if not user_context:
                desktop = win32service.CreateDesktop(name, 0, win32con.GENERIC_ALL, None)
                scope.callback(desktop.CloseDesktop)
                desktop_name = name
            job = win32job.CreateJobObject(None, name + "-job")
            scope.callback(job.Close)
            limits = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
            limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, limits)
            env = _build_check_env(spec, project_root=request.get("project_root"))
            if str(spec.get("target") or "").startswith("python:"):
                # A rapid same-size edit may share the old pyc's whole-second timestamp.
                env.update(PYTHONPYCACHEPREFIX=str(folder / "pycache"), PYTHONDONTWRITEBYTECODE="1")
            flags = win32con.CREATE_SUSPENDED | win32con.CREATE_NO_WINDOW | win32con.CREATE_UNICODE_ENVIRONMENT
            if not user_context:
                flags |= subprocess.BELOW_NORMAL_PRIORITY_CLASS
            input_writer = None
            with _SPAWN_LOCK:
                reader, writer = os.pipe()
                stream = scope.enter_context(os.fdopen(reader, "rb", buffering=0))
                if spec.get("interactive"):
                    input_reader, input_fd = os.pipe()
                    input_writer = scope.enter_context(os.fdopen(input_fd, "wb", buffering=0))
                    stdin = os.fdopen(input_reader, "rb", buffering=0)
                else:
                    stdin = open(os.devnull, "rb")
                with os.fdopen(writer, "wb", buffering=0) as out, stdin as inp:
                    si = win32process.STARTUPINFO()
                    if desktop_name:
                        si.lpDesktop = desktop_name
                    si.dwFlags = win32con.STARTF_USESTDHANDLES | win32con.STARTF_USESHOWWINDOW
                    si.wShowWindow = win32con.SW_HIDE
                    si.hStdOutput = si.hStdError = msvcrt.get_osfhandle(out.fileno())
                    si.hStdInput = msvcrt.get_osfhandle(inp.fileno())
                    os.set_handle_inheritable(si.hStdOutput, True)
                    os.set_handle_inheritable(si.hStdInput, True)
                    process, thread, pid, _ = win32process.CreateProcess(argv[0], subprocess.list2cmdline(argv),
                            None, None, True, flags, env, spec["directory"], si)
            scope.callback(process.Close)
            scope.callback(thread.Close)
            try:
                win32job.AssignProcessToJobObject(job, process)
                if not user_context and not full_access:
                    # Also protect the user's clipboard. Apply limits after assignment for nested jobs.
                    ui_flags = (
                        win32job.JOB_OBJECT_UILIMIT_READCLIPBOARD
                        | win32job.JOB_OBJECT_UILIMIT_WRITECLIPBOARD
                        | win32job.JOB_OBJECT_UILIMIT_DESKTOP
                        | win32job.JOB_OBJECT_UILIMIT_HANDLES
                    )
                    win32job.SetInformationJobObject(
                        job,
                        win32job.JobObjectBasicUIRestrictions,
                        {"UIRestrictionsClass": ui_flags},
                    )
                receipt.update({"desktop": "user" if user_context else "private", "pid": pid})
                save("running")
                if parent_cancelled(force=True):
                    win32job.TerminateJobObject(job,1)
                    save("cancelled")
                    return
                win32process.ResumeThread(thread)
            except BaseException:
                win32api.TerminateProcess(process, 1)
                raise
            if input_writer is not None:
                stop_input=threading.Event()
                scope.callback(stop_input.set)
                if input_event is not None:
                    scope.callback(input_event.set)
                threading.Thread(target=feed,args=(input_writer,stop_input),daemon=True).start()
            drain = threading.Thread(target=output.read, args=(stream, folder / "output.log"), daemon=True)
            drain.start()
            last = started
            while win32event.WaitForSingleObject(process, 20) == 258:
                now = time.monotonic()
                if ((cancel_event is not None and cancel_event.is_set())
                        or (folder / "cancel").exists() or revoked() or now - started >= spec["timeout_seconds"]):
                    phase = "timed_out" if now - started >= spec["timeout_seconds"] else "cancelled"
                    break
                if now - last >= 0.9:
                    save("running")
                    last = now
            else:
                code = win32process.GetExitCodeProcess(process)
                receipt["exit_code"] = code
                phase = "passed" if code == 0 else "failed"
            win32job.TerminateJobObject(job, 1)
            drain.join(3)
            if phase == "passed" and spec["target"] in ("python:unittest", "node:test"):
                if re.search(r"(?m)^(?:Ran 0 tests\b|[#ℹ] tests 0\s*$)", output.report()["output"]):
                    phase = "no_tests"
        extra_diag = {}
        if drain.is_alive():
            extra_diag["log_incomplete"] = True
        exit_code = receipt.get("exit_code")
        diag_needed = (
            (exit_code is not None and exit_code != 0)
            or phase in ("failed", "timed_out", "error")
        )
        if diag_needed and (output.size > 3000 or phase in ("failed", "timed_out", "error")):
            try:
                log_p = folder / "output.log"
                if log_p.is_file():
                    raw_slice = read_diagnostic_log_slice(log_p, encoding=output.encoding, per_line=output.native_command)
                else:
                    raw_slice = output.report().get("output", "")
                extra_diag["diagnostic_summary"] = slice_diagnostics(
                    raw_slice, exit_code=exit_code, max_chars=3000,
                )
            except Exception:
                pass
        if orphan_reaped and phase == "cancelled":
            extra_diag["reason"] = "orphan_session_ended"
            extra_diag["orphan_reaped"] = True
        if (not spec.get("output_to_file") and not output.log_error and not drain.is_alive()
                and (output.size - len(output.head) - len(output.tail)) > 0):
            final_spill_id = _spill_truncated_check_output(folder / "output.log", encoding=output.encoding,
                                                          per_line=output.native_command)
            if final_spill_id:
                extra_diag["_spill_id"] = final_spill_id
        save(phase, **extra_diag)
    except Exception as exc:
        save("error", error=str(exc))


if __name__ == "__main__":
    from worker import atomic_json, read_json
    supervise(Path(sys.argv[1]), atomic_json, read_json)
