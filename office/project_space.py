"""Folder identity, project instructions and file lookup shared by Edge and MCP."""
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import threading
import time
import unicodedata
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from functools import lru_cache
from itertools import islice
from pathlib import Path


current_root = ContextVar("project_root", default=None)
_PATH_ACCESS_INTENT = ContextVar("path_access_intent", default=None)


@contextmanager
def path_access_scope(intent):
    """Scoped path-access intent ('read' or 'write') so legacy ordinary_path/is_protected_path callers inherit read/write split."""
    token = _PATH_ACCESS_INTENT.set(intent)
    try:
        yield intent
    finally:
        _PATH_ACCESS_INTENT.reset(token)
SKILL_DIRS = (".gemini/skills", ".agents/skills")
SKILL_RESOURCE_SUBDIRS = ("scripts", "references", "resources", "assets", "examples", "templates")
SKILL_RESOURCE_EXTENSIONS = frozenset({
    ".md", ".json", ".yaml", ".yml", ".txt", ".csv", ".xlsx", ".docx",
    ".py", ".ps1", ".mjs", ".sh", ".toml", ".xml",
})
SKILL_PREFETCH_LIMIT = 12000
SKILL_SLUG_RE = re.compile(r"^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._-]{0,63}$")
INSTRUCTION_BUDGET = 16000
HIGH_SENSITIVITY_CREDENTIAL_DIRS = frozenset({".ssh", ".aws", ".gnupg", ".kube", ".azure"})
HIGH_SENSITIVITY_CREDENTIAL_FILES = frozenset({
    ".git-credentials", ".netrc", ".pypirc", ".npmrc",
    "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
})
NON_SECRET_ENV_FILENAMES = frozenset({
    ".env.example", ".env.sample", ".env.template", ".env.dist", ".env.schema",
})
DEV_ROAMING_APPDATA_ALLOW_DIRS = frozenset({"npm", "pnpm", "python"})
DEV_LOCAL_APPDATA_ALLOW_DIRS = frozenset({
    "temp", "programs", "pnpm", "uv", "go-build", "npm-cache", "pip", "yarn",
})
DEV_LOCAL_APPDATA_ALLOW_PAIRS = frozenset({
    ("microsoft", "windowsapps"),
    ("geminioffice", "office-python"),
})
REPARSE_FLAG = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
IO_REPARSE_TAG_MOUNT_POINT = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
IO_REPARSE_TAG_SYMLINK = getattr(stat, "IO_REPARSE_TAG_SYMLINK", 0xA000000C)
IO_REPARSE_TAG_APPEXECLINK = getattr(stat, "IO_REPARSE_TAG_APPEXECLINK", 0x8000001B)
IO_REPARSE_TAG_LX_SYMLINK = 0xA000001D
IO_REPARSE_TAG_CLOUD = 0x9000001A
IO_REPARSE_TAG_CLOUD_MASK = 0x0000F000
IO_REPARSE_TAG_ONEDRIVE = 0x80000021
IO_REPARSE_TAG_ONEDRIVE_LEGACY = 0x80000015


def is_cloud_reparse_tag(tag):
    """True for Windows Cloud Files / OneDrive Files On-Demand placeholder tags."""
    if not tag:
        return False
    return (tag & ~IO_REPARSE_TAG_CLOUD_MASK) == IO_REPARSE_TAG_CLOUD or tag in (
        IO_REPARSE_TAG_ONEDRIVE,
        IO_REPARSE_TAG_ONEDRIVE_LEGACY,
    )


def is_blocked_reparse(info, *, allow_autonomous=False):
    """Block symlinks, junctions/mount points, and unknown reparse points while allowing OneDrive/Cloud Files.
    When allow_autonomous=True in autonomous mode, benign symlinks/junctions/APPEXECLINK are permitted
    (callers still enforce ordinary_path() on resolved targets)."""
    allow_links = bool(allow_autonomous and allows_finance_auto())
    if stat.S_ISLNK(info.st_mode):
        return not allow_links
    attrs = getattr(info, "st_file_attributes", 0)
    if not (attrs & REPARSE_FLAG):
        return False
    tag = getattr(info, "st_reparse_tag", 0)
    if tag in (IO_REPARSE_TAG_SYMLINK, IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_APPEXECLINK, IO_REPARSE_TAG_LX_SYMLINK):
        return not allow_links
    if is_cloud_reparse_tag(tag):
        return False
    return True


def global_skill_root():
    override = os.environ.get("GEMINI_OFFICE_GLOBAL_HOME")
    return Path(override).resolve() if override else Path.home().resolve()


def builtin_skills_root():
    override = os.environ.get("GEMINI_OFFICE_BUILTIN_SKILLS")
    if override is not None:
        return Path(override).resolve() if override.strip() else None
    cand = (Path(__file__).resolve().parent / "builtin_skills").resolve()
    return cand if cand.is_dir() else None


def _hidden_builtin_skills_file():
    return global_skill_root() / ".gemini" / "hidden-builtin-skills.json"


def _read_hidden_builtin_slugs():
    fp = _hidden_builtin_skills_file()
    try:
        if fp.is_file() and not _is_symlink_or_reparse(fp):
            raw = json.loads(fp.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                return {" ".join(unicodedata.normalize("NFKC", str(s)).casefold().split()) for s in raw if str(s).strip()}
    except Exception:
        pass
    return set()


def _set_builtin_skill_hidden(slug, hidden):
    key = " ".join(unicodedata.normalize("NFKC", str(slug or "")).casefold().split())
    if not key:
        return
    cur = _read_hidden_builtin_slugs()
    if hidden:
        cur.add(key)
    else:
        if key not in cur:
            return
        cur.discard(key)
    fp = _hidden_builtin_skills_file()
    try:
        _atomic_write_skill_file(fp, json.dumps(sorted(cur), ensure_ascii=False))
    except OSError:
        pass


def _safe_builtin_chain(base, relative_parts):
    """Resolve read-only shipped builtin skill files strictly inside office/builtin_skills without symlinks."""
    base_resolved = base.resolve()
    cur = base_resolved
    for part in relative_parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part or any(c in '<>:"|?*' or ord(c) < 32 for c in part):
            raise ValueError("内置技能路径包含非法片段")
        cur = cur / part
        if _is_symlink_or_reparse(cur):
            raise ValueError("内置技能路径禁止包含符号链接或目录联接")
    resolved = Path(os.path.realpath(str(cur))).resolve()
    if not resolved.is_relative_to(base_resolved):
        raise ValueError("内置技能路径超出允许范围")
    return resolved


def builtin_catalog_entries():
    """Yield shipped builtin skill entries exposed under virtual ~/.gemini/skills/<slug>/SKILL.md."""
    b_root = builtin_skills_root()
    if b_root is None or _is_symlink_or_reparse(b_root):
        return
    hidden = _read_hidden_builtin_slugs()
    try:
        with os.scandir(b_root) as children:
            entries = sorted(list(children), key=lambda e: e.name.casefold())
    except OSError:
        return
    for child in entries:
        try:
            if child.name.startswith(".") or not child.is_dir(follow_symlinks=False):
                continue
            slug = child.name
            if not SKILL_SLUG_RE.fullmatch(slug):
                continue
            slug_norm = " ".join(unicodedata.normalize("NFKC", slug).casefold().split())
            if slug_norm in hidden:
                continue
            md_path = _safe_builtin_chain(b_root, [slug, "SKILL.md"])
            data = os.lstat(md_path)
            if stat.S_ISREG(data.st_mode) and not is_blocked_reparse(data):
                yield f"~/.gemini/skills/{slug}/SKILL.md", md_path, file_stamp(data)
        except (OSError, ValueError):
            continue


def _is_symlink_or_reparse(path):
    try:
        info = os.lstat(path)
    except OSError:
        return True
    return is_blocked_reparse(info)


def _controlled_skill_roots(base):
    roots = [base.resolve()]
    raw_extra = os.environ.get("GEMINI_OFFICE_SKILL_ROOTS", "")
    for item in raw_extra.split(os.pathsep):
        cleaned = item.strip()
        if not cleaned:
            continue
        try:
            p = Path(cleaned).resolve()
            if p.is_dir():
                roots.append(p)
        except OSError:
            continue
    return tuple(roots)


def _is_within_any(target, allowed_roots):
    return any(target.is_relative_to(root) for root in allowed_roots)


def _safe_chain(base, relative_parts, *, allow_internal_symlink=False, allowed_roots=None):
    """Resolve relative_parts under base. Rejects symlinks/junctions unless allow_internal_symlink=True
    and the resolved realpath remains strictly inside base/allowed_roots (and passes ordinary_path)."""
    base_resolved = base.resolve()
    roots = tuple(r.resolve() for r in allowed_roots) if allowed_roots else _controlled_skill_roots(base_resolved)
    cur = base_resolved
    for part in relative_parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part or any(c in '<>:"|?*' or ord(c) < 32 for c in part):
            raise ValueError("技能路径包含非法片段")
        cur = cur / part
        if _is_symlink_or_reparse(cur):
            if not allow_internal_symlink:
                raise ValueError("技能路径不能经过符号链接或目录联接")
            try:
                real_step = Path(os.path.realpath(str(cur))).resolve(strict=True)
            except OSError as exc:
                raise ValueError("技能符号链接目标不存在或无法访问") from exc
            if not _is_within_any(real_step, roots):
                raise ValueError("技能符号链接超出工作区或受控技能根目录边界")
            ordinary_path(real_step)
    resolved = Path(os.path.realpath(str(cur))).resolve()
    if allow_internal_symlink:
        if not _is_within_any(resolved, roots):
            raise ValueError("技能路径超出工作区或受控技能根目录边界")
    elif not resolved.is_relative_to(base_resolved):
        raise ValueError("技能路径超出允许范围")
    return ordinary_path(resolved)


_UNC_ANCHOR_RE = re.compile(r"^\\\\([^\\/?*:<>|\" ]+)\\([^\\/?*:<>|\" ]+)\\?$")


def _is_valid_unc_anchor(anchor):
    m = _UNC_ANCHOR_RE.fullmatch(anchor or "")
    if not m:
        return False
    server, share = m.group(1), m.group(2)
    return server not in (".", "?") and share not in (".", "..")


def local_path(value, *, allow_unc=None):
    if not isinstance(value, str) or not value.strip() or len(value) > 32767:
        raise ValueError("请提供有效的本机路径")
    if value.startswith(("\\\\?\\", "\\\\.\\")):
        raise ValueError("不支持 Win32 设备命名空间路径")
    path = Path(value)
    if path.anchor:
        if not re.fullmatch(r"[A-Za-z]:\\", path.anchor):
            unc_ok = allows_finance_auto() if allow_unc is None else bool(allow_unc)
            if not (unc_ok and _is_valid_unc_anchor(path.anchor)):
                raise ValueError("请选择本机盘符下的路径")
    parts = path.parts[1:] if path.anchor else path.parts
    for part in parts:
        if part != ".." and (part.endswith((" ", ".")) or Path(part).is_reserved()
                              or any(c in '<>:"|?*' or ord(c) < 32 for c in part)):
            raise ValueError("路径中含有无效的 Windows 文件名")
    return path


@lru_cache(maxsize=16)
def _protected_locations(local, roaming, state):
    roots = [local / "GeminiOffice", Path(__file__).resolve().parents[1] / "office-jobs", state, local / "Microsoft/Edge/User Data",
             local / "Google/Chrome/User Data", roaming / "Mozilla/Firefox/Profiles",
             local / "BraveSoftware/Brave-Browser/User Data", local / "Vivaldi/User Data",
             roaming / "Opera Software", roaming / "Microsoft/Windows/Start Menu/Programs/Startup",
             Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "Microsoft/Windows/Start Menu/Programs/Startup",
             Path.home() / ".codex", Path.home() / ".azure", Path.home() / ".kube",
             roaming / "Microsoft/Credentials", local / "Microsoft/Credentials",
             roaming / "Microsoft/Protect", local / "Microsoft/Protect",
             roaming / "Microsoft/Vault", local / "Microsoft/Vault",
             Path.home() / ".ssh", Path.home() / ".aws", Path.home() / ".gnupg",
             Path(os.environ.get("SystemRoot", r"C:\Windows"))]
    return tuple(base.resolve() for base in roots)


def protected_locations():
    return _protected_locations(
        Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local")),
        Path(os.environ.get("APPDATA", Path.home() / "AppData/Roaming")),
        state_directory(),
    )


@lru_cache(maxsize=16)
def protected_prefixes(roots):
    return tuple(os.path.normcase(str(p)).rstrip(os.sep) + os.sep for p in roots)


def is_non_secret_env_template(path_or_name):
    """True for non-secret .env template files (.env.example, .env.sample, .env.template, .env.dist, .env.schema)."""
    name = Path(str(path_or_name)).name.casefold()
    return name in NON_SECRET_ENV_FILENAMES


def is_secret_env_file(path_or_name, *, include_bare_dotenv=True):
    """True for secret .env files (.env, .env.local, .env.production, .env.secret, etc.), excluding safe templates."""
    name = Path(str(path_or_name)).name.casefold()
    if name in NON_SECRET_ENV_FILENAMES:
        return False
    if name == ".env":
        return bool(include_bare_dotenv)
    return name.startswith(".env.")


def _is_allowed_dev_appdata_subpath(scope, sub_parts):
    """Allow known dev toolchain directories under AppData while keeping browser/credential/token dirs blocked."""
    if not sub_parts:
        return False
    first = sub_parts[0]
    if scope == "roaming":
        return first in DEV_ROAMING_APPDATA_ALLOW_DIRS
    if scope == "local":
        if first in DEV_LOCAL_APPDATA_ALLOW_DIRS:
            return True
        if len(sub_parts) >= 2 and (first, sub_parts[1]) in DEV_LOCAL_APPDATA_ALLOW_PAIRS:
            return True
    return False


def _is_allowed_dev_appdata_target(target):
    """True when resolved target lives inside an allowlisted AppData dev toolchain directory (or OS Temp)."""
    temp_root = _unbound_temp()
    if target.is_relative_to(temp_root):
        return True
    roaming_env = os.environ.get("APPDATA")
    local_env = os.environ.get("LOCALAPPDATA")
    checks = []
    if roaming_env:
        checks.append(("roaming", Path(roaming_env)))
    checks.append(("roaming", Path.home() / "AppData" / "Roaming"))
    if local_env:
        checks.append(("local", Path(local_env)))
    checks.append(("local", Path.home() / "AppData" / "Local"))
    for scope, base in checks:
        try:
            base_r = base.resolve()
            if target.is_relative_to(base_r):
                sub = tuple(p.casefold() for p in target.relative_to(base_r).parts)
                if _is_allowed_dev_appdata_subpath(scope, sub):
                    return True
        except OSError:
            continue
    parts = tuple(p.casefold() for p in target.parts)
    for i, part in enumerate(parts):
        if part == "appdata" and i + 2 < len(parts):
            scope = parts[i + 1]
            if scope in ("roaming", "local") and _is_allowed_dev_appdata_subpath(scope, parts[i + 2 :]):
                return True
    return False


def _read_location_roots():
    return _cached_read_location_roots(tempfile.gettempdir(), os.environ.get("APPDATA"),
                                       os.environ.get("LOCALAPPDATA"), Path.home(), int(time.monotonic()))


@lru_cache(maxsize=8)
def _cached_read_location_roots(temp_path, roaming, local, home, ttl_second):
    temp = Path(temp_path).resolve()
    scopes = [(scope, Path(raw).resolve()) for scope, raw in (
        ("roaming", roaming), ("roaming", home / "AppData/Roaming"),
        ("local", local), ("local", home / "AppData/Local"),
        ("locallow", home / "AppData/LocalLow"),
    ) if raw]
    return (tuple(os.path.normcase(p) for p in temp.parts),
            tuple((scope, tuple(os.path.normcase(p) for p in base.parts)) for scope, base in scopes))


def _has_appdata_token_segment(target, location_roots=None):
    """Detect AppData credential/application-data locations (excluding OS Temp and allowlisted dev toolchains)."""
    temp_parts, scopes = location_roots or _read_location_roots()
    parts = tuple(os.path.normcase(p) for p in target.parts)
    if parts[:len(temp_parts)] == temp_parts:
        rel_parts = parts[len(temp_parts):]
    else:
        for scope, base in scopes:
            if parts[:len(base)] == base:
                return not _is_allowed_dev_appdata_subpath(scope, parts[len(base):])
        rel_parts = parts
    for i, part in enumerate(rel_parts):
        if part == "appdata" and i + 1 < len(rel_parts):
            nxt = rel_parts[i + 1]
            sub = rel_parts[i + 2 :]
            if nxt == "locallow":
                return True
            if nxt in ("roaming", "local"):
                if _is_allowed_dev_appdata_subpath(nxt, sub):
                    return False
                return True
    return False


def is_credential_path(path, *, include_dotenv=False):
    """Permanently identify high-sensitivity credential directories/files (.ssh/.aws/.gnupg/AppData tokens/secret .env etc.)."""
    try:
        target = Path(path).resolve()
    except OSError:
        return True
    return _resolved_credential_path(target, include_dotenv=include_dotenv)


def _resolved_credential_path(target, *, include_dotenv=False, location_roots=None, protected=None):
    parts = tuple(p.casefold() for p in target.parts)
    if any(p in HIGH_SENSITIVITY_CREDENTIAL_DIRS for p in parts):
        return True
    low_name = target.name.casefold()
    if low_name in HIGH_SENSITIVITY_CREDENTIAL_FILES:
        return True
    for i in range(len(parts) - 1):
        if parts[i] == ".docker" and parts[i + 1] == "config.json":
            return True
    # Non-secret env templates (.env.example, .env.sample, .env.template, .env.dist, .env.schema) are always allowed
    # unless residing inside a blocked credential/AppData/protected location.
    if low_name not in NON_SECRET_ENV_FILENAMES:
        if low_name.startswith(".env."):
            return True
        if low_name == ".env":
            bound = current_root.get()
            in_bound_workspace = False
            if bound is not None and not include_dotenv:
                try:
                    in_bound_workspace = target.is_relative_to(Path(bound).resolve())
                except OSError:
                    in_bound_workspace = False
            if include_dotenv or not in_bound_workspace:
                return True
    if _has_appdata_token_segment(target, location_roots):
        return True
    if protected is not None:
        return (os.path.normcase(str(target)).rstrip(os.sep) + os.sep).startswith(protected)
    sys_root = Path(os.environ.get("SystemRoot", r"C:\Windows")).resolve()
    return any(base != sys_root and target.is_relative_to(base) for base in protected_locations())


_SELF_POLICY_FILENAMES = frozenset({
    "runtime-policy.json",
    "desktop-access.txt",
    "desktop-stop.txt",
    "desktop-stop-generation.txt",
    "desktop-handoff.txt",
})
_BROWSER_CRED_PATH_RE = re.compile(
    r"(?:[/\\](?:google[/\\]chrome|microsoft[/\\]edge|bravesoftware[/\\]brave-browser|chromium|vivaldi)[/\\]user data(?:[/\\]|$)"
    r"|[/\\]mozilla[/\\]firefox[/\\]profiles(?:[/\\]|$)"
    r"|[/\\]opera software(?:[/\\]|$)"
    r"|[/\\](?:user data|profiles)[/\\][^/\\]*[/\\](?:network[/\\])?(?:login data|cookies|local state|web data|logins\.json|key4\.db|cert9\.db|cookies\.sqlite)(?:$|[/\\]))",
    re.IGNORECASE,
)


def _effective_access_intent(access=None):
    if access is not None:
        return access
    return _PATH_ACCESS_INTENT.get() or "write"


def _is_self_policy_control_file(target):
    name = target.name.casefold()
    if name not in _SELF_POLICY_FILENAMES:
        return False
    return True


_HARD_READ_DIRS = HIGH_SENSITIVITY_CREDENTIAL_DIRS | {".gcloud"}
_HARD_READ_FILES = HIGH_SENSITIVITY_CREDENTIAL_FILES | _SELF_POLICY_FILENAMES | {
    "credentials", "credentials.json", "netrc", "_netrc", "known_hosts", "mcp-servers.json",
}
_HARD_READ_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".kdb", ".kdbx", ".keychain", ".keychain-db")
_PRIVATE_PROFILE_RE = re.compile(
    r"/(?:google/chrome|microsoft/edge(?: beta| dev)?|bravesoftware/brave-browser|vivaldi|chromium)/user data/"
    r"|/mozilla/firefox/profiles/|/opera software/|/microsoft/(?:credentials|protect|vault|systemcertificates)/"
)


def _hard_read_path(target):
    """Credential stores and runtime controls stay private under every permission preset."""
    name = target.name.casefold()
    if (name in _HARD_READ_FILES or name.endswith(_HARD_READ_SUFFIXES)
            or name == ".env" or name.startswith(".env.") and name not in NON_SECRET_ENV_FILENAMES):
        return True
    parts = tuple(part.casefold() for part in target.parts)
    if _HARD_READ_DIRS.intersection(parts):
        return True
    if (".inputs" in parts or ".project-folders" in parts) and target.is_relative_to(state_directory()):
        return True
    normalized = "/" + "/".join(parts) + "/"
    return bool("/.docker/config.json/" in normalized or _PRIVATE_PROFILE_RE.search(normalized)
                or _BROWSER_CRED_PATH_RE.search(normalized))


def is_protected_path(path, *, access=None, policy=None):
    """Check hard privacy boundaries before applying the preset's location rules."""
    try:
        target = Path(path).resolve()
    except (OSError, RuntimeError):
        return True
    if _hard_read_path(target):
        return True
    if _effective_access_intent(access) == "read" and policy_allows_protected_read(policy):
        return False
    return any(target.is_relative_to(base) for base in protected_locations()) or is_credential_path(target)


def is_read_blocked_path(path, *, include_dotenv=False, policy=None):
    """Return True iff reading `path` should be blocked/pruned under the active runtime policy."""
    return is_protected_path(path, access="read", policy=policy)


def ordinary_read_path(path, recursive=False, *, reject_ancestors=False, policy=None, resolved=False):
    """Authorize ordinary inspection, keeping private files separate from preset-specific location rules."""
    target = Path(path) if resolved else Path(path).resolve()
    if _hard_read_path(target):
        raise ValueError("该路径包含凭据或运行控制数据，请指定普通工作文件")
    if policy_allows_protected_read(policy):
        return target
    protected = protected_locations()
    if (_resolved_credential_path(target, protected=protected_prefixes(tuple(protected)))
            or (reject_ancestors and recursive and any(base.is_relative_to(target) for base in protected))):
        raise ValueError("该目录包含运行配置或账户数据，请指定普通工作文件夹")
    return target


def ordinary_write_path(path, recursive=False, *, reject_ancestors=False, policy=None):
    """Validate a path for mutating operations (write/patch/delete/move/unpack).
    When allow_protected_write=False (default even in autonomous mode), blocks writes to
    runtime-policy.json, desktop-access.txt, desktop-stop.txt, browser credential DBs,
    and protected runtime/credential directories to prevent prompt-injection self-elevation."""
    target = Path(path).resolve()
    if policy_allows_protected_write(policy):
        return target
    if _is_self_policy_control_file(target):
        raise ValueError("该文件属于运行策略或急停控制文件，默认禁止写入（防止自我提权）")
    norm_str = str(target).replace("/", os.sep)
    if _BROWSER_CRED_PATH_RE.search(norm_str):
        raise ValueError("该路径属于浏览器凭据数据库目录，默认禁止写入")
    protected = protected_locations()
    if (is_credential_path(target)
            or any(target.is_relative_to(base) or (reject_ancestors and recursive and base.is_relative_to(target)) for base in protected)):
        raise ValueError("该目录包含运行配置或账户数据，请指定普通工作文件夹")
    return target


def ordinary_path(path, recursive=False, *, reject_ancestors=False, policy=None, access=None):
    """Backward-compatible path guard alias delegating to ordinary_read_path / ordinary_write_path.
    Defaults to write-safe protection unless access='read' or active path_access_scope('read')."""
    eff = _effective_access_intent(access)
    if eff == "read":
        return ordinary_read_path(path, recursive=recursive, reject_ancestors=reject_ancestors, policy=policy)
    return ordinary_write_path(path, recursive=recursive, reject_ancestors=reject_ancestors, policy=policy)


def _windows_shell_folder(csidl, fallback):
    try:
        import ctypes
        buf = ctypes.create_unicode_buffer(32768)
        if ctypes.windll.shell32.SHGetFolderPathW(None, csidl, None, 0, buf) == 0 and buf.value:
            return Path(buf.value).resolve()
    except Exception:
        pass
    return fallback.resolve()


def _unbound_desktop(desktop=None):
    if desktop is not None:
        return Path(desktop).resolve()
    override = os.getenv("GEMINI_OFFICE_DESKTOP")
    if override:
        return Path(override).resolve()
    return _windows_shell_folder(0x10, Path.home() / "Desktop")


def _unbound_documents():
    override = os.getenv("GEMINI_OFFICE_DOCUMENTS")
    if override:
        return Path(override).resolve()
    return _windows_shell_folder(0x05, Path.home() / "Documents")


def _unbound_temp():
    return Path(tempfile.gettempdir()).resolve()


def _unbound_blocked_roots(*, autonomous=False):
    sys_drive = Path(os.environ.get("SystemDrive", "C:") + "\\")
    roots = [
        Path(os.environ.get("SystemRoot", r"C:\Windows")),
        sys_drive / "$Recycle.Bin",
        sys_drive / "System Volume Information",
        sys_drive / "Recovery",
    ]
    if not autonomous:
        roots.extend([
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")),
            Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")),
            Path(os.environ.get("ProgramData", r"C:\ProgramData")),
        ])
    return tuple(p.resolve() for p in roots if str(p))


def _check_unbound_target(target, *, recursive=False, access=None, policy=None):
    eff = _effective_access_intent(access)
    pol = policy if isinstance(policy, dict) else effective_runtime_policy()
    autonomous = pol.get("mode") == "autonomous"
    if eff == "read":
        target = ordinary_read_path(target, recursive=recursive, policy=pol)
        if policy_allows_protected_read(pol):
            return target
    else:
        target = ordinary_write_path(target, recursive=recursive, policy=pol)
    if not autonomous:
        if target == Path(target.anchor):
            raise ValueError("不能直接操作磁盘根目录，请指定具体工作目录")
        temp_root = _unbound_temp()
        # Allow explicit Temp and allowlisted dev toolchain directories under AppData.
        in_temp_or_dev = target.is_relative_to(temp_root) or _is_allowed_dev_appdata_target(target)
        if not in_temp_or_dev:
            appdata = (Path.home() / "AppData").resolve()
            if target.is_relative_to(appdata):
                raise ValueError("未绑定项目时不能访问 AppData 系统或应用数据目录，请使用桌面、下载、文档、Temp 或工作目录")
    for blocked in _unbound_blocked_roots(autonomous=autonomous):
        if target.is_relative_to(blocked):
            raise ValueError("不能访问受保护的系统目录，请指定用户工作目录")
    return target


def _resolve_unbound_relative(root, relative, *, access, recursive, policy):
    if relative.anchor:
        raise ValueError("路径超出授权目录范围")
    if ".." not in relative.parts:
        target = (root / relative).resolve()
        if not target.is_relative_to(root):
            raise ValueError("路径超出授权目录范围")
        return _check_unbound_target(target, recursive=recursive, access=access, policy=policy)
    if _effective_access_intent(access) != "read" or recursive or relative.name == "..":
        raise ValueError("仅普通文件读取支持授权目录内的 .. 路径")

    # Windows can collapse a directory followed by '..' before resolving links.
    # Verify even the directories that disappear from the final spelling.
    current = root
    pol = policy if isinstance(policy, dict) else effective_runtime_policy()
    blocked = _unbound_blocked_roots(autonomous=pol.get("mode") == "autonomous")
    protected = protected_prefixes(tuple(protected_locations()) + blocked)
    for index, part in enumerate(relative.parts):
        if part == "..":
            if current == root:
                raise ValueError("路径超出授权目录范围")
            current = current.parent
            continue
        current = current / part
        if (_resolved_credential_path(current, include_dotenv=True, protected=protected)
                or _is_self_policy_control_file(current) or _BROWSER_CRED_PATH_RE.search(str(current))):
            raise ValueError("请指定普通工作文件")
        try:
            info = current.lstat()
            if is_blocked_reparse(info) or current.resolve(strict=True) != current:
                raise ValueError("路径不能经过符号链接或目录联接")
        except (OSError, RuntimeError) as exc:
            raise ValueError("无法核实授权目录内的文件路径") from exc
        if index < len(relative.parts) - 1:
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError("中间路径必须是普通目录")
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("请指定普通工作文件")
    if _check_unbound_target(current, access=access, policy=pol) != current:
        raise ValueError("文件路径在核验期间发生变化")
    return current


def authorized_unbound_path(value, *, desktop=None, base=None, recursive=False, access=None, policy=None):
    """Resolve an authorized unbound user path (Desktop/Downloads/Documents/Temp/workspace) with read/write policy split."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("请提供完整的本机路径，或 desktop:/downloads:/documents:/temp: 路径")
    raw = value.strip()
    low = raw.lower()
    prefix_base = None
    if low.startswith("desktop:"):
        prefix_base = _unbound_desktop(desktop)
        rel = raw[8:].lstrip("/\\") or "."
    elif low.startswith("downloads:"):
        from received_files import downloads_folder
        prefix_base = downloads_folder().resolve()
        rel = raw[10:].lstrip("/\\") or "."
    elif low.startswith("documents:"):
        prefix_base = _unbound_documents()
        rel = raw[10:].lstrip("/\\") or "."
    elif low.startswith("temp:"):
        prefix_base = _unbound_temp()
        rel = raw[5:].lstrip("/\\") or "."
    else:
        rel = None

    if prefix_base is not None:
        rel_path = local_path(rel)
        return _resolve_unbound_relative(prefix_base, rel_path, access=access, recursive=recursive, policy=policy)

    pol = policy if isinstance(policy, dict) else effective_runtime_policy()
    autonomous = pol.get("mode") == "autonomous"
    parsed = local_path(raw, allow_unc=autonomous)
    if ".." in parsed.parts and (parsed.is_absolute() or base is None):
        raise ValueError("未绑定项目时路径不能包含 .. 跳转")
    if parsed.is_absolute():
        if raw.startswith("\\\\") and not autonomous:
            raise ValueError("请选择本机盘符下的路径")
        candidate = parsed.resolve()
        return _check_unbound_target(candidate, recursive=recursive, access=access, policy=policy)
    if base is not None:
        base_resolved = _check_unbound_target(Path(base).resolve(), access=access, policy=policy)
        if ".." in parsed.parts and Path(base) != base_resolved:
            raise ValueError("无法核实授权目录内的文件路径")
        return _resolve_unbound_relative(base_resolved, parsed, access=access, recursive=recursive, policy=pol)
    raise ValueError("未绑定项目时请提供本机绝对路径，或 desktop:/downloads:/documents:/temp: 路径")


def canonical_root(value):
    path = local_path(value)
    if not path.is_absolute():
        raise ValueError("项目文件夹需要完整的本机盘符路径")
    try:
        root = path.resolve(strict=True)
        if not root.is_dir():
            raise ValueError("所选路径不是文件夹")
        ordinary_path(root)
        local_path(str(root))
        return root
    except OSError as error:
        raise ValueError(f"无法打开项目文件夹，请检查路径或重新选择：{path}") from error


def folder_key(root):
    return hashlib.sha256(os.fsencode(os.path.normcase(str(root)))).hexdigest()


_DEFAULT_STATE_DIRECTORY = Path(__file__).resolve().parent.parent / "office-jobs"


def state_directory():
    return Path(os.getenv("GEMINI_OFFICE_STATE") or _DEFAULT_STATE_DIRECTORY)


def binding_file(key):
    return state_directory() / ".project-folders" / (key + ".json")

def links_directory(root):
    return state_directory() / ".project-folders" / (folder_key(root) + ".links")


def linked_folders(root):
    folders = []
    for entry in links_directory(root).glob("*.json"):
        try:
            path = local_path(json.loads(entry.read_text(encoding="utf-8"))["path"])
            if path.is_absolute() and entry.stem == folder_key(path):
                folders.append(path)
        except FileNotFoundError:
            continue  # Another tab removed this link.
    return sorted(folders, key=lambda path: os.path.normcase(str(path)))


def change_link(root, value, add):
    binding = json.loads(binding_file(folder_key(root)[:20]).read_text(encoding="utf-8"))
    if binding.get("root") != str(root) or binding.get("key") != folder_key(root):
        raise ValueError("请先绑定项目根目录")
    path = canonical_root(value) if add else local_path(value)
    if not path.is_absolute() or path.is_relative_to(root):
        raise ValueError("请选择项目之外需要协作的文件夹")
    entry = links_directory(root) / (folder_key(path) + ".json")
    if add:
        entry.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=entry.parent, delete=False) as out:
            temporary = Path(out.name)
            json.dump({"path": str(path)}, out, ensure_ascii=False)
        try:
            os.replace(temporary, entry)
        finally:
            temporary.unlink(missing_ok=True)
    else:
        entry.unlink(missing_ok=True)
    return describe(root)


def bind_folder(root):
    # Older running MCP clients can carry a project reference in their published job_id field.
    key = folder_key(root)
    target = binding_file(key[:20])
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        saved = json.loads(target.read_text(encoding="utf-8"))
        if saved["key"] != key:
            raise ValueError("项目目录标识冲突")
        if saved["root"] == str(root):
            return
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=target.parent, delete=False) as stream:
        temporary = Path(stream.name)
        json.dump({"key": key, "root": str(root)}, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def job_scope(operation, args):
    explicit = args.pop("project_root", None)
    job = args.get("job_id")
    match = isinstance(job, str) and re.fullmatch(r"gpf_([0-9a-f]{20})(?:_([\w-]{1,39}))?", job)
    if not match:
        return explicit
    ref = binding_file(match[1])
    if not ref.is_file():
        if explicit is not None or (state_directory() / job).is_dir():
            return explicit  # Preserve literal job IDs already in use.
        raise ValueError("找不到该项目绑定，请重新打开对应项目文件夹")
    saved = json.loads(ref.read_text(encoding="utf-8"))
    root = canonical_root(saved["root"])
    if folder_key(root) != saved["key"] or not saved["key"].startswith(match[1]):
        raise ValueError("项目文件夹与绑定记录不一致")
    if explicit is not None and canonical_root(explicit) != root:
        raise ValueError("任务标识属于另一个项目文件夹")
    if match[2]:
        args["job_id"] = match[2]
    elif operation == "status":
        del args["job_id"]
    else:
        raise ValueError("请在项目任务标识后加下划线和任务名")
    return str(root)


@contextmanager
def folder_scope(value):
    token = current_root.set(canonical_root(value) if value is not None else None)
    try:
        yield current_root.get()
    finally:
        current_root.reset(token)


def within(root, value, desktop=None, *, access=None, policy=None):
    base = root
    if isinstance(value, str) and value.lower().startswith("project:"):
        value = value[8:].lstrip("/\\") or "."
    elif isinstance(value, str) and value.lower().startswith("desktop:") and desktop is not None:
        base = desktop
        value = value[8:].lstrip("/\\") or "."
    path = (base / local_path(value)).resolve()
    if not path.is_relative_to(root) or base != root and not path.is_relative_to(base):
        raise ValueError("路径超出当前项目文件夹")
    if _effective_access_intent(access) == "read":
        return ordinary_read_path(path, policy=policy, resolved=True)
    return ordinary_path(path, access=access, policy=policy)


POLICY_SCHEMA_VERSION = 2
AUTONOMOUS_DEFAULT_OVERRIDES = {
    "confirm_destructive": False,
    "confirm_finance": False,
    "confirm_program_exec": True,
    "allow_protected_read": False,
    "allow_protected_write": False,
    "taint_downgrade": True,
    "require_pre_submit_check": False,
    "allow_ext_mcp_sensitive": False,
}
SUPERVISED_DEFAULT_OVERRIDES = {
    "confirm_destructive": True,
    "confirm_finance": True,
    "confirm_program_exec": True,
    "allow_protected_read": False,
    "allow_protected_write": False,
    "taint_downgrade": True,
    "require_pre_submit_check": True,
    "allow_ext_mcp_sensitive": False,
}
_LEGACY_FULL_DEFAULT_OVERRIDES = dict(SUPERVISED_DEFAULT_OVERRIDES)
READONLY_DEFAULT_OVERRIDES = dict(SUPERVISED_DEFAULT_OVERRIDES)

_VALID_POLICY_MODES = frozenset({
    "normal", "standard", "autonomous", "supervised", "full", "background",
    "parallel", "handoff", "unrestricted", "trusted", "readonly", "read_only_validation",
})
_VALID_V2_POLICY_MODES = frozenset({
    "autonomous", "supervised", "readonly", "read_only_validation",
    "full", "background", "normal", "standard",
})
ACCESS_RANK = {"readonly": 0, "background": 1, "full": 2, "supervised": 2, "autonomous": 3}
_POLICY_LKG_LOCK = threading.Lock()
_POLICY_LKG = {}


def default_overrides_for_mode(mode, *, legacy_mode=None):
    if mode == "autonomous":
        return dict(AUTONOMOUS_DEFAULT_OVERRIDES)
    if mode in ("readonly", "read_only_validation"):
        return dict(READONLY_DEFAULT_OVERRIDES)
    if legacy_mode == "full":
        return dict(_LEGACY_FULL_DEFAULT_OVERRIDES)
    return dict(SUPERVISED_DEFAULT_OVERRIDES)


def access_rank(mode):
    return ACCESS_RANK.get(mode, 0)


def _read_text_retry(path, encoding="utf-8-sig"):
    for attempt in range(6):
        try:
            text = path.read_text(encoding=encoding)
            return text.lstrip("\ufeff")
        except FileNotFoundError:
            raise
        except (PermissionError, OSError) as exc:
            if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33, None):
                raise
            time.sleep(0.02 * (attempt + 1))


def _lkg_get(loc_key, name):
    with _POLICY_LKG_LOCK:
        return _POLICY_LKG.get((loc_key, name))


def _lkg_set(loc_key, name, value):
    with _POLICY_LKG_LOCK:
        _POLICY_LKG[(loc_key, name)] = value


def _lkg_clear(loc_key, name):
    with _POLICY_LKG_LOCK:
        _POLICY_LKG.pop((loc_key, name), None)


def clear_policy_cache():
    with _POLICY_LKG_LOCK:
        _POLICY_LKG.clear()


def _read_desktop_access_legacy(loc):
    """Read desktop-access.txt with BOM stripping & retries. Returns (legacy_mode, existed, failed_closed)."""
    access_file = loc / "desktop-access.txt"
    for attempt in range(3):
        try:
            raw = _read_text_retry(access_file).strip()
            if not raw and attempt < 2:
                time.sleep(0.02 * (attempt + 1))
                continue
            if raw == "trusted":
                return "full", True, False
            if raw in {"autonomous", "full", "background", "readonly"}:
                return raw, True, False
            return "readonly", True, False
        except FileNotFoundError:
            return "background", False, False
        except OSError:
            return "readonly", True, True
    return "readonly", True, True


def _build_policy_dict(mode, legacy_mode, overrides, *, updated_at=None, updated_by=None,
                       autonomous_acknowledged_at=None, lan_allowlist=None, tool_view_mode="tier1",
                       policy_corrupt=False, migrated_from_v1=False, explicit_v2=False):
    clean_ov = default_overrides_for_mode(mode, legacy_mode=(None if explicit_v2 else legacy_mode))
    if mode != "readonly" and isinstance(overrides, dict):
        for k in ("confirm_destructive", "confirm_finance", "require_pre_submit_check"):
            if isinstance(overrides.get(k), bool):
                clean_ov[k] = overrides[k]
    return {
        "schema_version": POLICY_SCHEMA_VERSION,
        "mode": mode,
        "legacy_mode": legacy_mode,
        "updated_at": updated_at,
        "updated_by": updated_by,
        "autonomous_acknowledged_at": autonomous_acknowledged_at,
        "overrides": clean_ov,
        "lan_allowlist": list(lan_allowlist) if isinstance(lan_allowlist, list) else [],
        "tool_view_mode": tool_view_mode if isinstance(tool_view_mode, str) and tool_view_mode else "tier1",
        "policy_corrupt": bool(policy_corrupt),
        "migrated_from_v1": bool(migrated_from_v1),
        "explicit_v2": bool(explicit_v2),
    }


def _fail_closed_policy():
    return _build_policy_dict(
        "readonly", "readonly", READONLY_DEFAULT_OVERRIDES,
        policy_corrupt=True, migrated_from_v1=False, explicit_v2=False,
    )


def load_runtime_policy(location=None):
    """Single source of truth parser for runtime-policy.json v2 (with UTF-8 BOM stripping,
    lossless v1 + desktop-access.txt migration, and strict fail-closed readonly on corruption)."""
    loc = Path(location) if location is not None else Path(__file__).resolve().parent.parent
    policy_path = loc / "runtime-policy.json"
    policy_raw = None
    for attempt in range(3):
        try:
            policy_raw = _read_text_retry(policy_path)
            if not policy_raw.strip() and attempt < 2:
                time.sleep(0.02 * (attempt + 1))
                continue
            break
        except FileNotFoundError:
            policy_raw = None
            break
        except OSError:
            return _fail_closed_policy()

    if policy_raw is not None:
        try:
            parsed = json.loads(policy_raw)
        except ValueError:
            return _fail_closed_policy()
        if not isinstance(parsed, dict):
            return _fail_closed_policy()

        sv = parsed.get("schema_version")
        raw_mode = parsed.get("mode")
        if isinstance(raw_mode, str):
            raw_mode = raw_mode.strip()

        # Schema v2+ authoritative path
        if isinstance(sv, int) and not isinstance(sv, bool) and sv >= 2:
            if raw_mode not in _VALID_V2_POLICY_MODES:
                return _fail_closed_policy()
            if raw_mode == "autonomous":
                v2_mode, legacy_mode = "autonomous", "autonomous"
            elif raw_mode in ("readonly", "read_only_validation"):
                v2_mode, legacy_mode = "readonly", "readonly"
            elif raw_mode == "background":
                v2_mode, legacy_mode = "supervised", "background"
            elif raw_mode in ("supervised", "full", "normal", "standard"):
                acc_val, acc_exists, _ = _read_desktop_access_legacy(loc)
                legacy_mode = "background" if (acc_exists and acc_val == "background" and raw_mode == "supervised") else "full"
                v2_mode = "supervised"
            else:
                return _fail_closed_policy()
            return _build_policy_dict(
                v2_mode,
                legacy_mode,
                parsed.get("overrides"),
                updated_at=parsed.get("updated_at"),
                updated_by=parsed.get("updated_by"),
                autonomous_acknowledged_at=parsed.get("autonomous_acknowledged_at"),
                lan_allowlist=parsed.get("lan_allowlist"),
                tool_view_mode=parsed.get("tool_view_mode") or "tier1",
                policy_corrupt=False,
                migrated_from_v1=False,
                explicit_v2=True,
            )

        # Schema v1 (no schema_version or schema_version < 2): lossless migration with desktop-access.txt
        if raw_mode in ("read_only_validation", "readonly"):
            return _build_policy_dict(
                "readonly", "readonly", parsed.get("overrides"),
                lan_allowlist=parsed.get("lan_allowlist"),
                migrated_from_v1=True,
            )
        if raw_mode is not None and raw_mode != "" and raw_mode not in _VALID_POLICY_MODES:
            return _fail_closed_policy()

        legacy_acc, acc_exists, acc_err = _read_desktop_access_legacy(loc)
        if acc_err:
            return _fail_closed_policy()
        if raw_mode in ("normal", "standard", "unrestricted", "", None):
            eff_legacy = legacy_acc
        elif legacy_acc == "readonly":
            eff_legacy = "readonly"
        elif raw_mode == "autonomous":
            eff_legacy = legacy_acc if acc_exists else "autonomous"
        elif raw_mode in ("supervised", "full", "trusted"):
            eff_legacy = "background" if (acc_exists and legacy_acc == "background") else "full"
        else:
            eff_legacy = "background"

        if eff_legacy == "autonomous":
            v2_mode = "autonomous"
        elif eff_legacy == "readonly":
            v2_mode = "readonly"
        else:
            v2_mode = "supervised"
        return _build_policy_dict(
            v2_mode,
            eff_legacy,
            parsed.get("overrides"),
            updated_at=parsed.get("updated_at"),
            updated_by=parsed.get("updated_by") or "migration",
            autonomous_acknowledged_at=parsed.get("autonomous_acknowledged_at"),
            lan_allowlist=parsed.get("lan_allowlist"),
            tool_view_mode=parsed.get("tool_view_mode") or "tier1",
            policy_corrupt=False,
            migrated_from_v1=True,
            explicit_v2=(raw_mode == "supervised"),
        )

    # No runtime-policy.json: derive cleanly from desktop-access.txt
    legacy_acc, _, acc_err = _read_desktop_access_legacy(loc)
    if acc_err:
        return _fail_closed_policy()
    if legacy_acc == "autonomous":
        v2_mode = "autonomous"
    elif legacy_acc == "readonly":
        v2_mode = "readonly"
    else:
        v2_mode = "supervised"
    return _build_policy_dict(
        v2_mode,
        legacy_acc,
        None,
        updated_by="migration",
        policy_corrupt=False,
        migrated_from_v1=True,
        explicit_v2=False,
    )


def effective_runtime_policy(location=None, mode=None):
    """Return active v2 policy dict, reconciling mocked workstation_mode() or explicit mode overrides."""
    pol = load_runtime_policy(location)
    if pol["mode"] == "readonly":
        return pol
    eff_mode = mode
    if eff_mode is None and location is None:
        eff_mode = workstation_mode()
    if eff_mode is None:
        return pol
    if eff_mode == pol["legacy_mode"] or (eff_mode == pol["mode"] and pol.get("explicit_v2")):
        return pol
    if eff_mode == "autonomous":
        return _build_policy_dict("autonomous", "autonomous", AUTONOMOUS_DEFAULT_OVERRIDES, explicit_v2=True)
    if eff_mode in ("readonly", "read_only_validation"):
        return _build_policy_dict("readonly", "readonly", READONLY_DEFAULT_OVERRIDES, explicit_v2=True)
    if eff_mode == "supervised":
        return _build_policy_dict("supervised", "full", SUPERVISED_DEFAULT_OVERRIDES, explicit_v2=True)
    if eff_mode == "full":
        return _build_policy_dict("supervised", "full", _LEGACY_FULL_DEFAULT_OVERRIDES, explicit_v2=False)
    if eff_mode == "background":
        return _build_policy_dict("supervised", "background", SUPERVISED_DEFAULT_OVERRIDES, explicit_v2=False)
    return _fail_closed_policy()


def policy_allows_protected_read(policy=None):
    pol = policy if isinstance(policy, dict) else effective_runtime_policy()
    return bool(pol.get("mode") == "autonomous" and (pol.get("overrides") or {}).get("allow_protected_read") is True)


def policy_allows_protected_write(policy=None):
    pol = policy if isinstance(policy, dict) else effective_runtime_policy()
    return bool(pol.get("mode") == "autonomous" and (pol.get("overrides") or {}).get("allow_protected_write") is True)


def workstation_mode(location=None):
    return load_runtime_policy(location)["legacy_mode"]


def is_full_access(mode=None):
    """True for both Tier-1 ('autonomous') and Tier-2 ('full') desktop modes."""
    m = workstation_mode() if mode is None else mode
    return m in {"autonomous", "full"}


def allows_finance_auto(mode=None):
    """True ONLY in Tier-1 ('autonomous'), where finance/payment actions auto-execute."""
    m = workstation_mode() if mode is None else mode
    return m == "autonomous"


_HELD_CANONICAL_LOCKS = threading.local()


def _held_locks_set():
    s = getattr(_HELD_CANONICAL_LOCKS, "keys", None)
    if s is None:
        s = set()
        _HELD_CANONICAL_LOCKS.keys = s
    return s


def canonical_path_lock_key(path):
    """Canonical SHA-256 lock digest for a filesystem path: sha256(normcase(normpath(realpath(p))))."""
    raw = os.fspath(path)
    try:
        real = os.path.realpath(raw)
    except OSError:
        real = os.path.abspath(raw)
    norm = os.path.normcase(os.path.normpath(real))
    return hashlib.sha256(norm.encode("utf-8", errors="surrogatepass")).hexdigest()


@contextmanager
def canonical_path_locks(paths, wait_seconds=12.0, *, lock_fn=None, busy_message="同一文件仍在写入，请稍后重试"):
    """Acquire sorted cross-process locks under state_directory()/'.canonical-path-locks'/<sha256>
    in ascending digest order to prevent deadlocks across concurrent windows/processes.
    Thread-local re-entrant so nested helpers (e.g. organize -> recycle) never self-deadlock."""
    from job_lock import locked as default_locked
    acquire = default_locked if lock_fn is None else lock_fn
    if paths is None:
        yield
        return
    if isinstance(paths, (str, os.PathLike)):
        items = [paths]
    else:
        items = [p for p in paths if p is not None]
    digests = sorted({canonical_path_lock_key(p) for p in items})
    if not digests:
        yield
        return
    base = state_directory() / ".canonical-path-locks"
    base_norm = os.path.normcase(os.path.normpath(str(base)))
    held = _held_locks_set()
    newly_acquired = []
    with ExitStack() as stack:
        try:
            for digest in digests:
                token = (base_norm, digest)
                if token in held:
                    continue
                stack.enter_context(acquire(base / digest, wait_seconds=wait_seconds, busy_message=busy_message))
                held.add(token)
                newly_acquired.append(token)
            yield
        finally:
            for token in newly_acquired:
                held.discard(token)


def git_repo_lock_key(common_dir):
    """Canonical SHA-256 lock digest for a Git common dir: sha256(normcase(normpath(realpath(common_dir))))."""
    return canonical_path_lock_key(common_dir)


@contextmanager
def git_repo_lock(common_dir, wait_seconds=15.0, *, lock_fn=None, busy_message="同一 Git 仓库正在执行写操作，请稍后重试"):
    """Acquire a cross-process Git repository lock under state_directory()/'.git-repo-locks'/<sha256>.
    Thread-local re-entrant so nested git helpers never self-deadlock."""
    from job_lock import locked as default_locked
    acquire = default_locked if lock_fn is None else lock_fn
    digest = git_repo_lock_key(common_dir)
    base = state_directory() / ".git-repo-locks"
    base_norm = os.path.normcase(os.path.normpath(str(base)))
    held = _held_locks_set()
    token = (base_norm, digest)
    if token in held:
        yield
        return
    with acquire(base / digest, wait_seconds=wait_seconds, busy_message=busy_message):
        held.add(token)
        try:
            yield
        finally:
            held.discard(token)


def _stop_file_active(stop_path):
    """Fail-closed existence check for desktop-stop.txt (OSError treated as stopped)."""
    try:
        stop_path.stat()
        return True
    except FileNotFoundError:
        return False
    except OSError:
        return True


def _read_stop_generation(gen_path):
    """Read desktop-stop-generation.txt content digest instead of 15.625ms-colliding st_mtime_ns.
    Returns (stop_gen_token, failed_closed)."""
    try:
        raw = _read_text_retry(gen_path).strip()
        return hashlib.sha256(raw.encode("utf-8")).hexdigest(), False
    except FileNotFoundError:
        return None, False
    except OSError:
        # Fail-closed: never swallow OSError as None (which would falsely match initial None).
        return f"__oserror__:{time.monotonic_ns()}", True


def workstation_revision(location=None):
    """Mode-aware revision vector for background workstation jobs (excludes desktop-handoff.txt
    and uses file content rather than coarse 15.625ms NTFS mtime ticks)."""
    root = Path(location) if location is not None else Path(__file__).resolve().parent.parent
    mode = workstation_mode(root)
    stop_exists = _stop_file_active(root / "desktop-stop.txt")
    stop_gen, gen_failed = _read_stop_generation(root / "desktop-stop-generation.txt")
    if gen_failed:
        stop_exists = True
    return [access_rank(mode), stop_exists, stop_gen]


def is_revision_downgraded(submitted, current):
    """True ONLY when permissions were downgraded or emergency-stopped; upgrading mode never aborts live jobs."""
    if submitted is None or current is None:
        return False
    if (
        isinstance(submitted, (list, tuple))
        and isinstance(current, (list, tuple))
        and len(submitted) == 3
        and len(current) == 3
        and type(submitted[0]) is int
        and type(current[0]) is int
        and isinstance(submitted[1], bool)
        and isinstance(current[1], bool)
    ):
        if current[0] < submitted[0]:
            return True
        if current[1]:
            return True
        if current[2] != submitted[2]:
            return True
        return False
    return list(submitted) != list(current)


def foreground_revision():
    """Revision vector for foreground desktop handoff lease (includes parsed expiry check)."""
    root = Path(__file__).resolve().parent.parent
    handoff = root / "desktop-handoff.txt"
    try:
        raw = _read_text_retry(handoff).strip()
        until = int(raw) if raw.isdigit() else 0
        active = until > int(time.time() * 1000)
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest() if raw else None
        return [digest, until if active else 0, active]
    except (FileNotFoundError, OSError, ValueError):
        return [None, 0, False]


def access_revision():
    return workstation_revision()


def is_controlled_skill_path(value, root=None):
    """True ONLY when path resolves strictly inside a verified controlled skill package:
    ~/.gemini/skills/<slug>/..., ~/.agents/skills/<slug>/..., or <project>/.{gemini,agents}/skills/<slug>/...
    Always rejects .. traversal, escaping symlinks/junctions, credential dirs, and arbitrary dot-folders (.ssh/.aws/.git)."""
    try:
        if isinstance(value, Path):
            raw = str(value)
        elif isinstance(value, str):
            raw = value.strip()
        else:
            return False
        if not raw or "\0" in raw:
            return False
        norm_slash = raw.replace("\\", "/")
        if norm_slash.startswith(("~/.gemini/skills/", "~/.agents/skills/")):
            raw_path = global_skill_root() / norm_slash[2:]
        else:
            raw_path = local_path(raw)
        if ".." in raw_path.parts or not raw_path.is_absolute():
            return False
        target = raw_path.resolve()
    except (OSError, ValueError):
        return False

    if is_credential_path(target):
        return False
    low_parts = tuple(p.casefold() for p in target.parts)
    if any(p in HIGH_SENSITIVITY_CREDENTIAL_DIRS or p == ".git" for p in low_parts):
        return False

    bases = [global_skill_root()]
    active_root = root if root is not None else current_root.get()
    if active_root is not None:
        try:
            bases.append(Path(active_root).resolve())
        except OSError:
            pass

    for base in bases:
        for rel_dir in SKILL_DIRS:
            rel_prefix = rel_dir.split("/")
            allow_link = rel_dir == ".agents/skills"
            skills_root_raw = base / rel_prefix[0] / rel_prefix[1]
            try:
                if not raw_path.is_relative_to(skills_root_raw):
                    continue
                rel_tail = raw_path.relative_to(skills_root_raw).parts
            except ValueError:
                continue
            # Must address an entry INSIDE a named skill package (<slug>/<entry>...), never the root itself.
            if len(rel_tail) < 2:
                continue
            slug = rel_tail[0]
            if not slug or slug in (".", "..") or slug.startswith("."):
                continue
            if any(p in ("", ".", "..") or p.casefold() in HIGH_SENSITIVITY_CREDENTIAL_DIRS or p.casefold() == ".git" for p in rel_tail[1:]):
                continue
            if any(p.startswith(".") for p in rel_tail[1:]):
                continue
            try:
                # Verify existing path prefix through _safe_chain so escaping symlinks/junctions are strictly blocked.
                full_parts = [*rel_prefix, *rel_tail]
                existing_len = 0
                probe = base.resolve()
                for part in full_parts:
                    nxt = probe / part
                    if not (nxt.exists() or nxt.is_symlink()):
                        break
                    probe = nxt
                    existing_len += 1
                if existing_len < 3:
                    # Skill package directory itself must exist to be a verified controlled skill directory.
                    continue
                verified_prefix = _safe_chain(base, full_parts[:existing_len], allow_internal_symlink=allow_link)
                expected_tail = full_parts[existing_len:]
                verified_target = verified_prefix.joinpath(*expected_tail).resolve() if expected_tail else verified_prefix
                if not verified_target.is_relative_to(verified_prefix):
                    continue
                ordinary_path(verified_target)
                return True
            except (OSError, ValueError):
                continue
    return False


def working_path(root, value, desktop=None, *, access=None, policy=None):
    eff = _effective_access_intent(access)
    pol = policy if isinstance(policy, dict) else effective_runtime_policy()
    if isinstance(value, str):
        norm_val = value.strip().replace("\\", "/")
        if is_global_skill_path(norm_val):
            candidate = global_skill_root() / norm_val[2:]
            if is_controlled_skill_path(candidate, root):
                return ordinary_path(candidate, access=eff, policy=pol)
    try:
        return within(root, value, desktop, access=eff, policy=pol)
    except ValueError:
        if isinstance(value, str) and is_full_access(pol.get("legacy_mode")):
            low = value.lower()
            prefix_base = None
            rel = None
            if low.startswith("desktop:"):
                prefix_base = Path(desktop).resolve() if desktop is not None else _unbound_desktop()
                rel = value[8:].lstrip("/\\") or "."
            elif low.startswith("downloads:"):
                from received_files import downloads_folder
                prefix_base = downloads_folder().resolve()
                rel = value[10:].lstrip("/\\") or "."
            elif low.startswith("documents:"):
                prefix_base = _unbound_documents()
                rel = value[10:].lstrip("/\\") or "."
            elif low.startswith("temp:"):
                prefix_base = _unbound_temp()
                rel = value[5:].lstrip("/\\") or "."
            if prefix_base is not None:
                rel_path = local_path(rel)
                return _resolve_unbound_relative(prefix_base, rel_path, access=eff, recursive=False, policy=pol)
        autonomous = pol.get("mode") == "autonomous"
        path = local_path(value, allow_unc=autonomous)
        if not path.is_absolute() or ".." in path.parts:
            raise
        target = ordinary_path(path, access=eff, policy=pol)
        for folder in linked_folders(root):
            if path.is_relative_to(folder) and target.is_relative_to(folder) and folder.resolve() == folder and folder.is_dir():
                return target
        if is_controlled_skill_path(path, root):
            return target
        if autonomous:
            return target
        if is_full_access(pol.get("legacy_mode")) and path == target and target != Path(target.anchor):
            return _check_unbound_target(target, access=eff, policy=pol)
        raise


def display_path(root, path):
    return path.relative_to(root).as_posix() if root is not None and path.is_relative_to(root) else str(path)


def resolve_work_paths(root, paths, read_inputs, desktop, recursive=False):
    if not isinstance(paths, list) or len(paths) > 1024:
        raise ValueError("一次最多处理 1024 个本机路径")
    intent = "read" if read_inputs else "write"
    if root is None:
        return {"paths": [str(ordinary_path(local_path(path), recursive, access=intent)) for path in paths]}
    if recursive:
        for path in paths:
            ordinary_path(working_path(root, path, desktop, access=intent), True, access=intent)
    if read_inputs:
        from reports import input_path
        from project_space import folder_scope as reader_scope
        with reader_scope(str(root)), path_access_scope("read"):
            return {"paths": [str(input_path(path, desktop)) for path in paths]}
    return {"paths": [str(working_path(root, path, desktop, access="write")) for path in paths]}


def read_page(path, offset, limit):
    if not path.is_file():
        raise ValueError("找不到所选的项目说明或技能文件")
    with path.open(encoding="utf-8-sig") as stream:
        # Offset counts decoded characters, including on non-ASCII documents.
        for start in range(0, offset, 8192):
            if not stream.read(min(8192, offset - start)):
                break
        text = stream.read(limit + 1)
    result = {"text": text[:limit]}
    if len(text) > limit:
        result["next_offset"] = offset + limit
    return result


def file_catalog(root):
    folders = []
    for relative in SKILL_DIRS:
        try:
            allow_link = relative == ".agents/skills"
            base = _safe_chain(root, relative.split("/"), allow_internal_symlink=allow_link)
            if base.is_dir():
                folders.append((relative, base))
        except (OSError, ValueError):
            continue
    return folders


def global_file_catalog():
    home = global_skill_root()
    folders = []
    for relative in SKILL_DIRS:
        try:
            allow_link = relative == ".agents/skills"
            base = _safe_chain(home, relative.split("/"), allow_internal_symlink=allow_link)
            if base.is_dir():
                folders.append((relative, base))
        except (OSError, ValueError):
            continue
    return folders


def file_stamp(data):
    return data.st_dev, data.st_ino, data.st_size, data.st_mtime_ns, data.st_ctime_ns


@lru_cache(maxsize=256)
def skill_label(path, stamp):
    """Read just the optional human-readable part of a SKILL.md front matter."""
    with path.open(encoding="utf-8-sig") as stream:
        head = stream.read(2200)
    block = re.match(r"^---[ \t]*\n(.*?)\n---[ \t]*(?:\n|$)", head, re.S)
    if not block:
        return {}
    fields = {}
    for key, limit in (("name", 70), ("description", 180)):
        match = re.search(rf"^{key}:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)", block[1], re.M)
        if match:
            text = match[1].strip()
            if text.startswith((">", "|")) and "\n" in text:
                text = text.split("\n", 1)[1]
            if len(text) > 1 and text[0] == text[-1] and text[0] in "\"'":
                text = text[1:-1]
            fields[key] = " ".join(text.split())[:limit]
    triggers = re.search(r"^triggers:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)", block[1], re.M)
    if triggers:
        raw = triggers[1].strip().strip("[]")
        words = [s.strip().removeprefix("- ").strip(" \"'") for s in re.split(r"[,，、;；\n]", raw)]
        if any(words):
            fields["triggers"] = list(dict.fromkeys(word[:70] for word in words if word))[:24]
    act = re.search(r"^activation:[ \t]*([^\n]*)", block[1], re.M)
    if act:
        mode = act[1].strip().strip("\"'").casefold()
        if mode in ("always", "keywords", "manual"):
            fields["activation"] = mode
    return fields


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:24]


def skill_files(root, relative, children, prefix=""):
    allow_link = relative == ".agents/skills"
    for child in children:
        try:
            child_path = Path(child.path)
            is_link = _is_symlink_or_reparse(child_path)
            if is_link:
                if not allow_link:
                    continue
                if not child_path.is_dir():
                    continue
            elif not child.is_dir(follow_symlinks=False):
                continue
            rel = f"{relative}/{child.name}/SKILL.md"
            path = _safe_chain(root, rel.split("/"), allow_internal_symlink=allow_link)
            data = os.stat(path) if allow_link else os.lstat(path)
            if stat.S_ISREG(data.st_mode) and (allow_link or not is_blocked_reparse(data)):
                yield f"{prefix}{rel}", path, file_stamp(data)
        except (OSError, ValueError, RuntimeError):
            continue


def catalog_entries(root, folders, preview=None, prefix=""):
    for relative, base in folders:
        try:
            with os.scandir(base) as children:
                if preview is None:
                    yield from skill_files(root, relative, children, prefix=prefix)
                else:
                    first = list(islice(children, 65))
                    if len(first) > 64:
                        preview["more_skills"] = True
                    yield from skill_files(root, relative, first[:64], prefix=prefix)
        except OSError:
            if preview is not None:
                preview["more_skills"] = True


def catalog_label(path, stamp):
    try:
        return skill_label(path, stamp)
    except (OSError, UnicodeError):
        return {}


def load_nested_instructions(root, target_dir=None, *, budget=None):
    """Collect root GEMINI.md/AGENTS.md plus nested subdirectory AGENTS.md files from root down to target_dir,
    preserving nearest-wins override ordering within INSTRUCTION_BUDGET."""
    cap = INSTRUCTION_BUDGET if budget is None else int(budget)
    root_resolved = Path(root).resolve()
    if target_dir is None:
        end_dir = root_resolved
    else:
        if isinstance(target_dir, Path):
            end_dir = within(root_resolved, str(target_dir))
        else:
            end_dir = within(root_resolved, target_dir)
        if end_dir.is_file():
            end_dir = end_dir.parent
        if not end_dir.is_dir():
            raise ValueError("找不到目标项目子文件夹")
    if end_dir == root_resolved:
        return _load_merged_instructions(root_resolved, budget=cap)

    rel_parts = end_dir.relative_to(root_resolved).parts
    chain = [root_resolved]
    cur = root_resolved
    for part in rel_parts:
        cur = cur / part
        chain.append(cur)

    entries = []
    issues = []
    for idx, folder in enumerate(chain):
        names = ("GEMINI.md", "AGENTS.md") if idx == 0 else ("AGENTS.md", "GEMINI.md")
        for filename in names:
            rel_label = display_path(root_resolved, folder / filename)
            try:
                file = within(root_resolved, rel_label)
                if file.is_file():
                    page = read_page(file, 0, cap)
                    entries.append((rel_label, page["text"], "next_offset" in page, file_stamp(file.stat())))
            except (OSError, UnicodeError, ValueError):
                issues.append(f"无法读取 {rel_label}")
    if not entries:
        return None, ("; ".join(issues) if issues else None), None
    if len(entries) == 1:
        label, text, has_more, stamp = entries[0]
        inst = {"file": label, "files": [label], "layers": [label], "text": text, "budget": cap}
        if has_more:
            inst["next_offset"] = len(text)
        return inst, ("; ".join(issues) if issues else None), [stamp]

    # Allocate budget across layers, prioritizing deeper/closer overrides when total exceeds cap.
    headers = [f"# {label}\n" if i == 0 else f"\n\n# {label}\n" for i, (label, _, _, _) in enumerate(entries)]
    header_chars = sum(len(h) for h in headers)
    avail = max(0, cap - header_chars)
    total_text = sum(len(t) for _, t, _, _ in entries)
    parts = [None] * len(entries)
    truncated = {}
    if total_text <= avail:
        for i, (_, text, has_more, _) in enumerate(entries):
            parts[i] = text
            if has_more:
                truncated[entries[i][0]] = len(text)
    else:
        # Reserve fair shares from deepest (most specific) back to root so nearest overrides are preserved.
        remaining = avail
        n = len(entries)
        for i in range(n - 1, -1, -1):
            label, text, has_more, _ = entries[i]
            slots_left = i + 1
            if i == n - 1:
                share = min(len(text), max(remaining // slots_left, min(len(text), remaining // 2)))
            else:
                share = min(len(text), remaining // slots_left)
            if i == 0:
                share = min(len(text), remaining)
            parts[i] = text[:share]
            remaining = max(0, remaining - len(parts[i]))
            if has_more or len(parts[i]) < len(text):
                truncated[label] = len(parts[i])
        # Second pass: distribute any leftover budget from deepest back to root.
        if remaining > 0:
            for i in range(n - 1, -1, -1):
                label, text, has_more, _ = entries[i]
                cur_len = len(parts[i])
                if cur_len < len(text) and remaining > 0:
                    extra = min(len(text) - cur_len, remaining)
                    parts[i] = text[: cur_len + extra]
                    remaining -= extra
                    if has_more or len(parts[i]) < len(text):
                        truncated[label] = len(parts[i])
                    else:
                        truncated.pop(label, None)

    combined = "".join(h + p for h, p in zip(headers, parts))
    labels = [label for label, _, _, _ in entries]
    inst = {
        "file": " + ".join(labels),
        "files": labels,
        "layers": labels,
        "target_directory": display_path(root_resolved, end_dir),
        "budget": cap,
        "text": combined,
    }
    if truncated:
        inst["truncated_files"] = truncated
        first_truncated = next(label for label in labels if label in truncated)
        inst["truncated_file"] = first_truncated
        inst["next_offset"] = truncated[first_truncated]
    return inst, ("; ".join(issues) if issues else None), [stamp for _, _, _, stamp in entries]


def _load_merged_instructions(root, *, budget=None):
    """Merge GEMINI.md, AGENTS.md, CLAUDE.md, .cursorrules, and .gemini/rules/*.md (up to INSTRUCTION_BUDGET chars combined)."""
    cap = INSTRUCTION_BUDGET if budget is None else int(budget)
    found = []
    issues = []
    for filename in ("GEMINI.md", "AGENTS.md", "CLAUDE.md", ".cursorrules"):
        try:
            file = within(root, filename)
            if file.is_file():
                page = read_page(file, 0, cap)
                found.append((filename, page["text"], "next_offset" in page, file_stamp(file.stat())))
        except (OSError, UnicodeError, ValueError):
            issues.append(f"无法读取 {filename}")
    try:
        rules_dir = Path(root).resolve() / ".gemini" / "rules"
        if rules_dir.is_dir() and not _is_symlink_or_reparse(rules_dir):
            rule_files = sorted(
                (p for p in rules_dir.iterdir() if p.is_file() and p.suffix.lower() == ".md" and not _is_symlink_or_reparse(p)),
                key=lambda p: p.name.casefold(),
            )[:16]
            for rf in rule_files:
                rel_name = f".gemini/rules/{rf.name}"
                try:
                    page = read_page(rf, 0, cap)
                    found.append((rel_name, page["text"], "next_offset" in page, file_stamp(rf.stat())))
                except (OSError, UnicodeError, ValueError):
                    issues.append(f"无法读取 {rel_name}")
    except OSError:
        pass
    if not found:
        return None, ("; ".join(issues) if issues else None), None
    if len(found) == 1:
        filename, text, has_more, stamp = found[0]
        inst = {"file": filename, "text": text}
        if has_more:
            inst["next_offset"] = len(text)
        return inst, ("; ".join(issues) if issues else None), [stamp]
    headers = [f"{'' if i == 0 else chr(10) + chr(10)}# {fn}\n" for i, (fn, _, _, _) in enumerate(found)]
    avail = max(0, cap - sum(len(h) for h in headers))
    total_len = sum(len(t) for _, t, _, _ in found)
    parts = []
    truncated = {}
    if total_len <= avail:
        for fn, text, has_more, _ in found:
            parts.append(text)
            if has_more:
                truncated[fn] = len(text)
    else:
        remaining = avail
        for idx, (fn, text, has_more, _) in enumerate(found):
            left_count = len(found) - idx
            share = min(len(text), max(0, remaining // left_count))
            parts.append(text[:share])
            remaining -= share
            if has_more or share < len(text):
                truncated[fn] = share
    names = [fn for fn, _, _, _ in found]
    inst = {
        "file": " + ".join(names),
        "files": names,
        "text": "".join(h + p for h, p in zip(headers, parts)),
    }
    if truncated:
        inst["truncated_files"] = truncated
        first_truncated = next(fn for fn in names if fn in truncated)
        inst["truncated_file"] = first_truncated
        inst["next_offset"] = truncated[first_truncated]
    return inst, ("; ".join(issues) if issues else None), [stamp for _, _, _, stamp in found]


def is_global_instruction_path(value):
    return isinstance(value, str) and value in ("~/.gemini/GEMINI.md", "~/.gemini/AGENTS.md")


def _resolve_global_instruction(document):
    if not is_global_instruction_path(document):
        raise ValueError("仅支持读取 ~/.gemini/GEMINI.md 或 ~/.gemini/AGENTS.md")
    rel = document[2:]
    home = global_skill_root()
    target = _safe_chain(home, rel.split("/"))
    data = os.lstat(target)
    if not stat.S_ISREG(data.st_mode) or is_blocked_reparse(data):
        raise ValueError("全局说明文件不是普通文件")
    return target


def _load_global_instructions():
    """Auto-load global ~/.gemini/GEMINI.md (and ~/.gemini/AGENTS.md if present) safely."""
    home = global_skill_root()
    found = []
    issues = []
    for filename in ("GEMINI.md", "AGENTS.md"):
        ref = f"~/.gemini/{filename}"
        try:
            file = _safe_chain(home, [".gemini", filename])
            if file.is_file():
                data = os.lstat(file)
                if stat.S_ISREG(data.st_mode) and not is_blocked_reparse(data):
                    page = read_page(file, 0, INSTRUCTION_BUDGET)
                    found.append((ref, page["text"], "next_offset" in page, file_stamp(data)))
        except (OSError, UnicodeError, ValueError):
            continue
    if not found:
        return None, ("; ".join(issues) if issues else None), None
    if len(found) == 1:
        ref, text, has_more, stamp = found[0]
        inst = {"file": ref, "scope": "global", "text": text}
        if has_more:
            inst["next_offset"] = len(text)
        return inst, None, [stamp]
    (g_ref, g_text, g_more, g_stamp), (a_ref, a_text, a_more, a_stamp) = found[0], found[1]
    h1, h2 = f"# {g_ref}\n", f"\n\n# {a_ref}\n"
    avail = INSTRUCTION_BUDGET - len(h1) - len(h2)
    if len(g_text) + len(a_text) <= avail:
        g_part, a_part = g_text, a_text
    else:
        g_limit = min(len(g_text), max(avail // 2, avail - len(a_text)))
        a_limit = min(len(a_text), max(0, avail - g_limit))
        g_part, a_part = g_text[:g_limit], a_text[:a_limit]
    inst = {
        "file": f"{g_ref} + {a_ref}",
        "files": [g_ref, a_ref],
        "scope": "global",
        "text": f"{h1}{g_part}{h2}{a_part}",
    }
    truncated = {}
    if g_more or len(g_part) < len(g_text):
        truncated[g_ref] = len(g_part)
    if a_more or len(a_part) < len(a_text):
        truncated[a_ref] = len(a_part)
    if truncated:
        inst["truncated_files"] = truncated
        first_truncated = g_ref if g_ref in truncated else a_ref
        inst["truncated_file"] = first_truncated
        inst["next_offset"] = truncated[first_truncated]
    return inst, None, [g_stamp, a_stamp]


def _skill_has_scripts(skill_md_path):
    """Fast check whether a skill package contains at least one script under scripts/."""
    try:
        scripts_dir = skill_md_path.parent / "scripts"
        if not scripts_dir.is_dir():
            return False
        with os.scandir(scripts_dir) as entries:
            for ent in entries:
                if not ent.name.startswith("."):
                    return True
    except OSError:
        return False
    return False


def _load_cached_repo_map(root, *, max_bytes=1200):
    """Fetch <= max_bytes RepoMap cached by (root, git HEAD mtime) without circular import."""
    try:
        import code_project
        rm = code_project.cached_repo_map(root, max_bytes=max_bytes)
        if isinstance(rm, dict) and any(
            rm.get(k) for k in ("tree", "stack", "manifests", "scripts", "branch", "dirty_files", "hot_files", "hot_symbols")
        ):
            return rm
    except Exception:
        return None
    return None


def describe_global_skills():
    home = global_skill_root()
    folders = global_file_catalog()
    skills = []
    labels = {}
    stamps = {}
    seen_slugs = set()
    more_global_skills = False
    for ref, path, stamp in catalog_entries(home, folders, prefix="~/"):
        if len(stamps) == 32:
            more_global_skills = True
            break
        slug_key = normalized(ref.split("/")[-2])
        if slug_key:
            if slug_key in seen_slugs:
                continue
            seen_slugs.add(slug_key)
        skills.append(ref)
        stamps[ref] = stamp
        label = catalog_label(path, stamp)
        entry_label = {**label, "scope": "global"}
        if _skill_has_scripts(path):
            entry_label["has_scripts"] = True
        labels[ref] = entry_label
    if not more_global_skills:
        for ref, path, stamp in builtin_catalog_entries():
            slug_key = normalized(ref.split("/")[-2])
            if slug_key in seen_slugs:
                continue
            if len(stamps) == 32:
                more_global_skills = True
                break
            seen_slugs.add(slug_key)
            skills.append(ref)
            stamps[ref] = stamp
            label = catalog_label(path, stamp)
            entry_label = {**label, "scope": "global", "builtin": True}
            if _skill_has_scripts(path):
                entry_label["has_scripts"] = True
            labels[ref] = entry_label
    skills.sort(key=str.casefold)
    global_inst, global_issue, global_inst_stamp = _load_global_instructions()
    out = {
        "global_skills": skills,
        "global_skill_labels": labels,
        "global_skill_dirs": [f"~/{rel}" for rel, _ in folders],
        "more_global_skills": more_global_skills,
        "_stamps": stamps,
        "_global_instructions_stamp": global_inst_stamp,
    }
    if global_inst is not None:
        out["global_instructions"] = global_inst
        out["instructions_revision"] = digest([global_inst, global_issue, global_inst_stamp])
    return out


def _layer_global_and_project_instructions(global_inst, project_inst, *, budget=None):
    """Layer Global (~/.gemini/GEMINI.md + AGENTS.md) followed by Project (and nested subdir) rules
    within INSTRUCTION_BUDGET so Global rules are never discarded when Project rules exist."""
    if global_inst is None:
        return project_inst
    if project_inst is None:
        return global_inst
    cap = INSTRUCTION_BUDGET if budget is None else int(budget)
    g_files = list(global_inst.get("files") or ([global_inst["file"]] if global_inst.get("file") else ["~/.gemini/GEMINI.md"]))
    p_files = list(project_inst.get("files") or ([project_inst["file"]] if project_inst.get("file") else ["GEMINI.md"]))
    g_layers = list(global_inst.get("layers") or g_files)
    p_layers = list(project_inst.get("layers") or p_files)
    g_text = str(global_inst.get("text") or "")
    p_text = str(project_inst.get("text") or "")
    g_header = "" if len(g_files) > 1 else f"# {g_files[0]}\n"
    p_header = "\n\n" if len(p_files) > 1 else f"\n\n# {p_files[0]}\n"
    avail = max(0, cap - len(g_header) - len(p_header))
    if len(g_text) + len(p_text) <= avail:
        g_part, p_part = g_text, p_text
    else:
        # Preserve Project overrides while reserving a fair floor for Global rules.
        g_floor = min(len(g_text), avail // 3)
        p_limit = min(len(p_text), max(avail - len(g_text), avail - g_floor))
        g_limit = min(len(g_text), max(0, avail - p_limit))
        g_part, p_part = g_text[:g_limit], p_text[:p_limit]
    all_files = g_files + p_files
    all_layers = g_layers + p_layers
    out = {
        "file": " + ".join(all_files),
        "files": all_files,
        "layers": all_layers,
        "scope": "layered",
        "budget": cap,
        "text": f"{g_header}{g_part}{p_header}{p_part}",
    }
    if "target_directory" in project_inst:
        out["target_directory"] = project_inst["target_directory"]
    truncated = {}
    if isinstance(global_inst.get("truncated_files"), dict):
        truncated.update(global_inst["truncated_files"])
    elif "next_offset" in global_inst and len(g_files) == 1:
        truncated[g_files[0]] = global_inst["next_offset"]
    if len(g_part) < len(g_text):
        truncated[g_files[0]] = min(truncated.get(g_files[0], len(g_part)), len(g_part))
    if isinstance(project_inst.get("truncated_files"), dict):
        truncated.update(project_inst["truncated_files"])
    elif "next_offset" in project_inst and len(p_files) == 1:
        truncated[p_files[0]] = project_inst["next_offset"]
    if len(p_part) < len(p_text):
        truncated[p_files[0]] = min(truncated.get(p_files[0], len(p_part)), len(p_part))
    if truncated:
        out["truncated_files"] = truncated
        first_trunc = next((f for f in all_files if f in truncated), next(iter(truncated)))
        out["truncated_file"] = first_trunc
        out["next_offset"] = truncated[first_trunc]
    return out


def describe(root, *, target_dir=None):
    info = {"root": str(root), "key": folder_key(root), "name": root.name or root.anchor,
            "skills": [], "skill_labels": {}, "skill_dirs": []}
    instructions, issue, guide_stamp = (
        load_nested_instructions(root, target_dir) if target_dir is not None else _load_merged_instructions(root)
    )
    if instructions is not None:
        info["instructions"] = instructions
    if issue:
        info["instructions_issue"] = issue
    folders = file_catalog(root)
    info["skill_dirs"] = [relative for relative, _ in folders]
    stamps = {}
    for ref, path, stamp in catalog_entries(root, folders, info):
        if len(stamps) == 32:
            info["more_skills"] = True
            break
        info["skills"].append(ref)
        stamps[ref] = stamp
        label = catalog_label(path, stamp)
        has_scripts = _skill_has_scripts(path)
        if label or has_scripts:
            entry_label = dict(label) if label else {}
            if has_scripts:
                entry_label["has_scripts"] = True
            info["skill_labels"][ref] = entry_label
    info["skills"].sort(key=str.casefold)
    global_info = describe_global_skills()
    info["global_skills"] = global_info["global_skills"]
    info["global_skill_dirs"] = global_info["global_skill_dirs"]
    info["global_skill_labels"] = global_info["global_skill_labels"]
    info["more_global_skills"] = global_info["more_global_skills"]
    if "global_instructions" in global_info:
        info["global_instructions"] = global_info["global_instructions"]
        if "instructions" in info:
            info["project_instructions"] = info["instructions"]
            info["instructions"] = _layer_global_and_project_instructions(
                global_info["global_instructions"], info["instructions"]
            )
        else:
            info["instructions"] = global_info["global_instructions"]
    for ref, label in global_info["global_skill_labels"].items():
        if ref not in info["skill_labels"]:
            info["skill_labels"][ref] = label
    info["skill_search"] = True
    info["skill_documents"] = True
    info["skill_library"] = True
    info["instructions_revision"] = digest([
        info.get("instructions"), info.get("global_instructions"),
        info.get("instructions_issue"), guide_stamp, global_info.get("_global_instructions_stamp"),
    ])
    info["skills_revision"] = digest([stamps, global_info["_stamps"], info["skill_labels"], info["skill_dirs"],
                                      info["global_skill_dirs"], info.get("more_skills")])
    info["linked_folders"] = [str(path) for path in linked_folders(root)]
    info["revision"] = digest([info["key"], info["instructions_revision"], info["skills_revision"], info["linked_folders"]])
    repo_map = _load_cached_repo_map(root, max_bytes=1200)
    if repo_map is not None:
        info["repo_map"] = repo_map
        info["repo_map_revision"] = digest(repo_map)
    return info


def normalized(value):
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def is_global_skill_path(value):
    return isinstance(value, str) and value.startswith(("~/.gemini/skills/", "~/.agents/skills/"))


def is_skill_document(value):
    if not isinstance(value, str):
        return False
    stripped = value[2:] if value.startswith("~/") else value
    return (bool(re.fullmatch(r"\.(?:gemini|agents)/skills/[^/\\]+/SKILL\.md", stripped))
            and stripped.split("/")[2] not in (".", ".."))


def is_skill_resource(value):
    """Allow SKILL.md and bundled files under scripts/, references/, resources/, assets/, examples/, templates/
    inside a project or global skill package."""
    if not isinstance(value, str) or "\\" in value or "\0" in value:
        return False
    if is_skill_document(value):
        return True
    stripped = value[2:] if value.startswith("~/") else value
    parts = stripped.split("/")
    if len(parts) < 5 or parts[0] not in (".gemini", ".agents") or parts[1] != "skills":
        return False
    skill_name, subdir = parts[2], parts[3]
    rest = parts[4:]
    if skill_name in ("", ".", "..") or skill_name.startswith("."):
        return False
    if any(p in ("", ".", "..") or p.startswith(".") for p in rest):
        return False
    low_rest = [p.casefold() for p in rest]
    if any(p in HIGH_SENSITIVITY_CREDENTIAL_DIRS or p == ".git" for p in low_rest):
        return False
    if low_rest[-1] in HIGH_SENSITIVITY_CREDENTIAL_FILES or is_secret_env_file(low_rest[-1]):
        return False
    if subdir == "scripts":
        return True
    if subdir in ("references", "resources", "assets", "examples", "templates"):
        return Path(rest[-1]).suffix.casefold() in SKILL_RESOURCE_EXTENSIONS
    return False


def resolve_skill_path(root, document):
    """Resolve a skill SKILL.md or bundled resource under scripts/, references/, resources/, assets/, examples/, templates/.
    Allows workspace-bounded symlinks inside .agents/skills when realpath stays within root/controlled skill root,
    and falls back to shipped office/builtin_skills/<slug>/ for un-overridden ~/.gemini/skills/<slug>/ paths."""
    if not is_skill_resource(document):
        raise ValueError("请选择技能目录下的 SKILL.md 或 scripts/、references/、resources/、assets/、examples/、templates/ 附带资源")
    is_global = document.startswith("~/")
    rel = document[2:] if is_global else document
    base = global_skill_root() if is_global else root
    if base is None:
        raise ValueError("请传入此对话绑定的 project_root")
    parts = rel.split("/")
    allow_link = (parts[0] == ".agents" and parts[1] == "skills")
    try:
        skill_dir = _safe_chain(base, parts[:3], allow_internal_symlink=allow_link)
        # Within the skill directory, bundled resources must never escape the resolved skill_dir.
        if len(parts) > 3:
            target = _safe_chain(skill_dir, parts[3:], allow_internal_symlink=allow_link, allowed_roots=(skill_dir,))
        else:
            target = skill_dir
        if not target.is_relative_to(skill_dir):
            raise ValueError("技能文件超出技能目录")
        data = os.stat(target) if allow_link else os.lstat(target)
        if not stat.S_ISREG(data.st_mode) or (not allow_link and is_blocked_reparse(data)):
            raise ValueError("技能文件不是普通文件")
        return target, skill_dir
    except (OSError, ValueError) as primary_err:
        if is_global and parts[0] == ".gemini" and parts[1] == "skills" and len(parts) >= 3:
            b_root = builtin_skills_root()
            slug = parts[2]
            user_override_exists = (base / ".gemini" / "skills" / slug).is_dir() or (base / ".agents" / "skills" / slug).is_dir()
            if b_root is not None and (user_override_exists or normalized(slug) not in _read_hidden_builtin_slugs()):
                try:
                    b_skill_dir = _safe_builtin_chain(b_root, [slug])
                    b_target = _safe_builtin_chain(b_skill_dir, parts[3:]) if len(parts) > 3 else b_skill_dir
                    b_data = os.lstat(b_target)
                    if stat.S_ISREG(b_data.st_mode) and not is_blocked_reparse(b_data):
                        return b_target, b_skill_dir
                except (OSError, ValueError):
                    pass
        raise primary_err


def _list_skill_resources(skill_dir, document):
    """List safe bundled files across references/, scripts/, resources/, assets/, examples/, templates/
    inside skill_dir (symlinks allowed only inside .agents/skills within skill_dir)."""
    prefix = document.rsplit("/", 1)[0]
    stripped = document[2:] if document.startswith("~/") else document
    allow_link = stripped.startswith(".agents/skills/")
    skill_real = Path(os.path.realpath(str(skill_dir))).resolve()
    found = {}
    for sub in ("references", "scripts", "resources", "assets", "examples", "templates"):
        sub_path = skill_dir / sub
        if _is_symlink_or_reparse(sub_path):
            if not allow_link:
                continue
            try:
                sub_real = Path(os.path.realpath(str(sub_path))).resolve(strict=True)
                if not sub_real.is_relative_to(skill_real):
                    continue
                ordinary_path(sub_real)
            except (OSError, ValueError):
                continue
        if not sub_path.is_dir():
            continue
        items = []
        visited = {os.path.normcase(os.path.realpath(str(sub_path)))}
        stack = [(sub_path, "")]
        while stack and len(items) < 20:
            cur_dir, rel_dir = stack.pop(0)
            try:
                with os.scandir(cur_dir) as entries:
                    for entry in sorted(entries, key=lambda e: e.name.casefold()):
                        if len(items) >= 20:
                            break
                        if entry.name.startswith("."):
                            continue
                        entry_path = Path(entry.path)
                        is_link = _is_symlink_or_reparse(entry_path)
                        if is_link:
                            if not allow_link:
                                continue
                            try:
                                real_ep = Path(os.path.realpath(str(entry_path))).resolve(strict=True)
                                if not real_ep.is_relative_to(skill_real):
                                    continue
                                ordinary_path(real_ep)
                            except (OSError, ValueError):
                                continue
                        rel_entry = f"{rel_dir}/{entry.name}" if rel_dir else entry.name
                        is_dir = entry_path.is_dir() if is_link else entry.is_dir(follow_symlinks=False)
                        is_file = entry_path.is_file() if is_link else entry.is_file(follow_symlinks=False)
                        if is_dir:
                            real_key = os.path.normcase(os.path.realpath(str(entry_path)))
                            if rel_entry.count("/") < 3 and real_key not in visited:
                                visited.add(real_key)
                                stack.append((entry_path, rel_entry))
                        elif is_file:
                            if sub == "scripts" or Path(entry.name).suffix.casefold() in SKILL_RESOURCE_EXTENSIONS:
                                candidate = f"{prefix}/{sub}/{rel_entry}"
                                if is_skill_resource(candidate):
                                    items.append(candidate)
            except OSError:
                continue
        if items:
            found[sub] = items
    if document.startswith("~/.gemini/skills/"):
        b_root = builtin_skills_root()
        slug = stripped.split("/")[2] if len(stripped.split("/")) >= 3 else ""
        if b_root is not None and slug:
            try:
                b_dir = _safe_builtin_chain(b_root, [slug])
                if b_dir.is_dir() and b_dir.resolve() != skill_real:
                    for sub, b_items in _list_skill_resources_raw(b_dir, prefix).items():
                        merged = list(found.get(sub, []))
                        for item in b_items:
                            if item not in merged and len(merged) < 20:
                                merged.append(item)
                        if merged:
                            found[sub] = merged
            except (OSError, ValueError):
                pass
    return found


def _list_skill_resources_raw(b_dir, prefix):
    """Scan non-symlinked bundled resources inside a builtin skill directory."""
    out = {}
    for sub in ("references", "scripts", "resources", "assets", "examples", "templates"):
        sub_path = b_dir / sub
        if not sub_path.is_dir() or _is_symlink_or_reparse(sub_path):
            continue
        items = []
        stack = [(sub_path, "")]
        while stack and len(items) < 20:
            cur_dir, rel_dir = stack.pop(0)
            try:
                with os.scandir(cur_dir) as entries:
                    for entry in sorted(entries, key=lambda e: e.name.casefold()):
                        if len(items) >= 20 or entry.name.startswith("."):
                            continue
                        ep = Path(entry.path)
                        if _is_symlink_or_reparse(ep):
                            continue
                        rel_entry = f"{rel_dir}/{entry.name}" if rel_dir else entry.name
                        if entry.is_dir(follow_symlinks=False):
                            if rel_entry.count("/") < 3:
                                stack.append((ep, rel_entry))
                        elif entry.is_file(follow_symlinks=False):
                            if sub == "scripts" or Path(entry.name).suffix.casefold() in SKILL_RESOURCE_EXTENSIONS:
                                candidate = f"{prefix}/{sub}/{rel_entry}"
                                if is_skill_resource(candidate):
                                    items.append(candidate)
            except OSError:
                continue
        if items:
            out[sub] = items
    return out


def bound_folder_key(root):
    key = folder_key(root)
    record = binding_file(key[:20])
    saved = json.loads(record.read_text(encoding="utf-8")) if record.is_file() else {}
    if saved.get("key") != key or os.path.normcase(saved.get("root", "")) != os.path.normcase(str(root)):
        raise ValueError("请先绑定这个项目文件夹")
    return key


def read_named_documents(root, documents, *, per_skill_limit=None):
    key = bound_folder_key(root) if root is not None else ""
    if not isinstance(documents, list) or not 1 <= len(documents) <= 8 or not all(is_skill_document(d) for d in documents):
        raise ValueError("请选择最多八份项目技能文件")
    if root is None and not all(is_global_skill_path(d) for d in documents):
        raise ValueError("未绑定项目时只能读取全局技能")
    names = list(dict.fromkeys(documents))
    if per_skill_limit is not None:
        if type(per_skill_limit) is not int or not 500 <= per_skill_limit <= SKILL_PREFETCH_LIMIT:
            raise ValueError(f"per_skill_limit 需在 500–{SKILL_PREFETCH_LIMIT} 之间")
        limit = per_skill_limit
    else:
        limit = SKILL_PREFETCH_LIMIT
    pages = []
    for name in names:
        try:
            target, skill_dir = resolve_skill_path(root, name)
            entry = {"document": name, "skill_dir": str(skill_dir), **read_page(target, 0, limit)}
            resources = _list_skill_resources(skill_dir, name)
            if resources:
                entry["skill_resources"] = resources
            pages.append(entry)
        except (OSError, ValueError, RuntimeError) as error:
            pages.append({"document": name, "error": str(error)[:200]})
    return {"ok": True, "root": str(root) if root is not None else "", "key": key, "documents": pages}


def _atomic_write_skill_file(target, content):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=target.parent, delete=False, suffix=".tmp") as stream:
        tmp = Path(stream.name)
        try:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            stream.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        for attempt in range(6):
            try:
                os.replace(tmp, target)
                break
            except PermissionError as exc:
                if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                    raise
                time.sleep(0.015 * (attempt + 1))
    finally:
        tmp.unlink(missing_ok=True)


def _merge_skill_subfiles(files, scripts=None, references=None):
    merged = {}
    if files is not None:
        if not isinstance(files, dict):
            raise ValueError("files 需为不超过 32 项的 {相对路径: 文本内容} 字典")
        merged.update(files)
    for folder, extra in (("scripts", scripts), ("references", references)):
        if extra is None:
            continue
        if not isinstance(extra, dict):
            raise ValueError(f"{folder} 需为 {{文件名: 文本内容}} 字典")
        for raw_key, body in extra.items():
            if not isinstance(raw_key, str) or not raw_key.strip() or "\0" in raw_key:
                raise ValueError(f"{folder} 附带文件路径无效")
            clean_key = raw_key.strip().replace("\\", "/")
            if clean_key.startswith("/") or re.match(r"^[A-Za-z]:", clean_key):
                raise ValueError(f"{folder} 附带文件禁止使用绝对路径：{raw_key}")
            rel_key = clean_key if clean_key.startswith(f"{folder}/") else f"{folder}/{clean_key}"
            merged[rel_key] = body
    if len(merged) > 32:
        raise ValueError("files 需为不超过 32 项的 {相对路径: 文本内容} 字典")
    return merged or None


def _validate_skill_slug(slug):
    if not isinstance(slug, str) or not slug.strip():
        raise ValueError("slug 不能为空")
    clean_slug = slug.strip()
    if (not SKILL_SLUG_RE.fullmatch(clean_slug)
            or clean_slug in (".", "..")
            or clean_slug.startswith(".")
            or clean_slug.endswith((" ", "."))
            or Path(clean_slug).is_reserved()
            or "/" in clean_slug or "\\" in clean_slug or "\0" in clean_slug):
        raise ValueError("slug 格式无效，不能包含路径分隔符、.. 或保留名称")
    return clean_slug


_WRITABLE_SKILL_DOC_RE = re.compile(r"^(~/)?\.(gemini|agents)/skills/([^/]+)/SKILL\.md$")


def _parse_writable_skill_document(document):
    if not isinstance(document, str) or not document.strip():
        return None
    norm_doc = document.strip().replace("\\", "/")
    if norm_doc.startswith("global/"):
        norm_doc = "~/" + norm_doc[7:]
    m = _WRITABLE_SKILL_DOC_RE.fullmatch(norm_doc)
    if not m:
        raise ValueError("仅支持 ~/.gemini/skills/<slug>/SKILL.md、.gemini/skills/<slug>/SKILL.md、~/.agents/skills/<slug>/SKILL.md 或 .agents/skills/<slug>/SKILL.md 技能包")
    return ("global" if m.group(1) else "project"), "." + m.group(2), m.group(3)


def _resolve_writable_skill_dir(scope, clean_slug, project_root=None, *, document=None):
    if scope not in ("global", "project"):
        raise ValueError("scope 仅支持 global 或 project")
    explicit_root_dir = None
    if document is not None and str(document).strip():
        doc_scope, doc_root_dir, doc_slug = _parse_writable_skill_document(document)
        if doc_scope != scope:
            raise ValueError("document 路径与 scope 不一致")
        if doc_slug != clean_slug:
            raise ValueError("document 路径与 slug 不一致")
        explicit_root_dir = doc_root_dir
    if scope == "global":
        base = global_skill_root()
    else:
        if not project_root:
            raise ValueError("project 作用域需要提供有效的 project_root")
        base = canonical_root(str(project_root))
    base_resolved = base.resolve()
    ordinary_path(base_resolved)
    if explicit_root_dir is not None:
        skill_root_dir = explicit_root_dir
    else:
        gemini_candidate = base_resolved / ".gemini" / "skills" / clean_slug
        agents_candidate = base_resolved / ".agents" / "skills" / clean_slug
        if not (gemini_candidate.exists() or gemini_candidate.is_symlink()) and (
            agents_candidate.exists() or agents_candidate.is_symlink()
        ):
            skill_root_dir = ".agents"
        else:
            skill_root_dir = ".gemini"
    rel_prefix = f"~/{skill_root_dir}/skills/{clean_slug}" if scope == "global" else f"{skill_root_dir}/skills/{clean_slug}"
    cur = base_resolved
    for part in (skill_root_dir, "skills", clean_slug):
        cur = cur / part
        if cur.exists() or cur.is_symlink():
            if _is_symlink_or_reparse(cur):
                if skill_root_dir == ".agents":
                    raise ValueError("该 .agents/skills 技能为符号链接，不能直接写入或删除，请操作源目录")
                raise ValueError("技能目标路径不能经过符号链接或目录联接")
    skill_dir = cur.resolve()
    expected_parent = (base_resolved / skill_root_dir / "skills").resolve()
    if not skill_dir.is_relative_to(base_resolved) or skill_dir.parent != expected_parent:
        raise ValueError("技能目录超出允许边界")
    ordinary_path(skill_dir)
    return skill_dir, rel_prefix


def save_skill(scope, slug, skill_md=None, files=None, project_root=None, *, content=None, scripts=None, references=None, overwrite=True, document=None):
    """Write a standard SKILL.md package to .gemini/skills/<slug>/ or existing .agents/skills/<slug>/
    with strict slug, symlink/junction, and path-traversal protection."""
    if type(overwrite) is not bool:
        raise ValueError("overwrite 需要布尔值")
    body = skill_md if skill_md is not None else content
    if (not slug or not scope) and isinstance(document, str) and document.strip():
        doc_scope, _doc_root_dir, doc_slug = _parse_writable_skill_document(document)
        scope = scope or doc_scope
        slug = slug or doc_slug
    clean_slug = _validate_skill_slug(slug)
    if not isinstance(body, str) or not body.strip() or len(body) > 128_000 or "\0" in body:
        raise ValueError("skill_md 需要 1–128000 个有效字符")
    merged_files = _merge_skill_subfiles(files, scripts=scripts, references=references)
    skill_dir, rel_prefix = _resolve_writable_skill_dir(scope, clean_slug, project_root=project_root, document=document)
    if not overwrite and (skill_dir / "SKILL.md").exists():
        raise ValueError(f"技能 {clean_slug} 已存在；如需覆盖请传 overwrite=true")

    validated_files = []
    if merged_files:
        for raw_rel, file_content in merged_files.items():
            if not isinstance(raw_rel, str) or not raw_rel.strip() or "\0" in raw_rel:
                raise ValueError("技能附带文件路径无效")
            if not isinstance(file_content, str) or len(file_content) > 256_000 or "\0" in file_content:
                raise ValueError(f"技能附带文件内容无效：{raw_rel}")
            norm_rel = raw_rel.strip().replace("\\", "/")
            if norm_rel.startswith("/") or re.match(r"^[A-Za-z]:", norm_rel):
                raise ValueError(f"技能附带文件禁止使用绝对路径：{raw_rel}")
            rel_parts = norm_rel.split("/")
            if any(p in ("", ".", "..") or p.startswith(".") or p.endswith((" ", ".")) or Path(p).is_reserved()
                   or p.casefold() in (".ssh", ".aws", ".git")
                   or any(c in '<>:"|?*' or ord(c) < 32 for c in p) for p in rel_parts):
                raise ValueError(f"技能附带文件路径包含非法片段：{raw_rel}")
            full_ref = f"{rel_prefix}/{norm_rel}"
            if not is_skill_resource(full_ref):
                raise ValueError(f"不支持的技能附带文件类型或目录：{raw_rel}")
            probe = skill_dir
            for part in rel_parts:
                probe = probe / part
                if probe.exists() or probe.is_symlink():
                    if _is_symlink_or_reparse(probe):
                        raise ValueError(f"技能附带文件路径不能经过符号链接：{raw_rel}")
            dest = probe.resolve()
            if not dest.is_relative_to(skill_dir):
                raise ValueError(f"技能附带文件越界：{raw_rel}")
            ordinary_path(dest)
            validated_files.append((norm_rel, dest, file_content))

    skill_dir.mkdir(parents=True, exist_ok=True)
    if scope == "global":
        _set_builtin_skill_hidden(clean_slug, False)
        b_root = builtin_skills_root()
        if b_root is not None:
            try:
                b_skill_dir = _safe_builtin_chain(b_root, [clean_slug])
                if b_skill_dir.is_dir():
                    for sub, items in _list_skill_resources_raw(b_skill_dir, f"~/.gemini/skills/{clean_slug}").items():
                        for cand_ref in items:
                            rel_sub = "/".join(cand_ref.split("/")[5:])
                            if not rel_sub:
                                continue
                            dst_sub = (skill_dir / sub / rel_sub).resolve()
                            if dst_sub.is_relative_to(skill_dir) and not dst_sub.exists():
                                src_sub = _safe_builtin_chain(b_skill_dir, [sub, *rel_sub.split("/")])
                                _atomic_write_skill_file(dst_sub, src_sub.read_text(encoding="utf-8"))
            except (OSError, ValueError, UnicodeError):
                pass
    skill_md_path = skill_dir / "SKILL.md"
    if (skill_md_path.exists() or skill_md_path.is_symlink()) and _is_symlink_or_reparse(skill_md_path):
        raise ValueError("SKILL.md 不能是符号链接")
    _atomic_write_skill_file(skill_md_path, body)
    written = ["SKILL.md"]
    for norm_rel, dest, file_content in validated_files:
        _atomic_write_skill_file(dest, file_content)
        written.append(norm_rel)

    doc_ref = f"{rel_prefix}/SKILL.md"
    return {
        "ok": True,
        "scope": scope,
        "slug": clean_slug,
        "document": doc_ref,
        "skill_dir": str(skill_dir),
        "files_written": written,
        "skill_resources": _list_skill_resources(skill_dir, doc_ref),
    }


def _safe_remove_skill_tree(skill_dir):
    """Remove a validated skill directory bottom-up without following symlinks or junctions."""
    for current, dirnames, filenames in os.walk(skill_dir, topdown=False, followlinks=False):
        cur_p = Path(current)
        if _is_symlink_or_reparse(cur_p):
            raise ValueError("技能目录包含符号链接，已拒绝删除")
        for fname in filenames:
            fp = cur_p / fname
            if _is_symlink_or_reparse(fp):
                raise ValueError("技能文件包含符号链接，已拒绝删除")
            for attempt in range(6):
                try:
                    fp.unlink()
                    break
                except PermissionError as exc:
                    if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                        raise
                    time.sleep(0.015 * (attempt + 1))
        for dname in dirnames:
            dp = cur_p / dname
            if _is_symlink_or_reparse(dp):
                raise ValueError("技能子目录包含符号链接，已拒绝删除")
            for attempt in range(6):
                try:
                    dp.rmdir()
                    break
                except PermissionError as exc:
                    if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                        raise
                    time.sleep(0.015 * (attempt + 1))
    for attempt in range(6):
        try:
            skill_dir.rmdir()
            break
        except PermissionError as exc:
            if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                raise
            time.sleep(0.015 * (attempt + 1))


def delete_skill(scope=None, slug=None, project_root=None, *, document=None):
    """Delete a standard SKILL.md package under .{gemini,agents}/skills/<slug>/
    with strict slug, symlink/junction, and .ssh/.aws/.git traversal protection."""
    norm_doc = None
    if isinstance(document, str) and document.strip():
        doc_scope, _doc_root_dir, doc_slug = _parse_writable_skill_document(document)
        if scope and scope != doc_scope:
            raise ValueError("document 路径与 scope 不一致")
        if slug and slug.strip() != doc_slug:
            raise ValueError("document 路径与 slug 不一致")
        scope = scope or doc_scope
        slug = slug or doc_slug
        norm_doc = document.strip().replace("\\", "/")

    clean_slug = _validate_skill_slug(slug)
    skill_dir, rel_prefix = _resolve_writable_skill_dir(scope, clean_slug, project_root=project_root, document=norm_doc)
    doc_ref = f"{rel_prefix}/SKILL.md"
    b_root = builtin_skills_root() if scope == "global" else None
    has_builtin = False
    if b_root is not None:
        try:
            has_builtin = _safe_builtin_chain(b_root, [clean_slug, "SKILL.md"]).is_file()
        except (OSError, ValueError):
            has_builtin = False
    if not skill_dir.exists():
        if has_builtin and normalized(clean_slug) not in _read_hidden_builtin_slugs():
            _set_builtin_skill_hidden(clean_slug, True)
            return {
                "ok": True,
                "deleted": True,
                "existed": True,
                "builtin_hidden": True,
                "scope": scope,
                "slug": clean_slug,
                "document": doc_ref,
                "skill_dir": str(skill_dir),
            }
        return {
            "ok": True,
            "deleted": False,
            "existed": False,
            "scope": scope,
            "slug": clean_slug,
            "document": doc_ref,
            "skill_dir": str(skill_dir),
        }
    if not skill_dir.is_dir():
        raise ValueError("技能路径不是普通目录")
    _safe_remove_skill_tree(skill_dir)
    if has_builtin:
        _set_builtin_skill_hidden(clean_slug, True)
    return {
        "ok": True,
        "deleted": True,
        "existed": True,
        "scope": scope,
        "slug": clean_slug,
        "document": doc_ref,
        "skill_dir": str(skill_dir),
    }


def ranked_skills(root, query, *, include_global=True, revisions=False):
    terms = [word for word in re.split(r"[\s,，、;；]+", query) if word]
    entries = []
    seen_paths = set()
    seen_slugs = set()
    if root is not None:
        for ref, path, stamp in catalog_entries(root, file_catalog(root)):
            norm = os.path.normcase(str(path))
            slug_key = normalized(ref.split("/")[-2])
            if norm in seen_paths or (slug_key and slug_key in seen_slugs):
                continue
            seen_paths.add(norm)
            if slug_key:
                seen_slugs.add(slug_key)
            entries.append((ref, path, stamp, False))
    if include_global:
        home = global_skill_root()
        for ref, path, stamp in catalog_entries(home, global_file_catalog(), prefix="~/"):
            norm = os.path.normcase(str(path))
            slug_key = normalized(ref.split("/")[-2])
            # Strictly enforce Project > Global override precedence by slug (and .gemini > .agents within scope).
            if norm in seen_paths or (slug_key and slug_key in seen_slugs):
                continue
            seen_paths.add(norm)
            if slug_key:
                seen_slugs.add(slug_key)
            entries.append((ref, path, stamp, True))
        for ref, path, stamp in builtin_catalog_entries():
            norm = os.path.normcase(str(path))
            slug_key = normalized(ref.split("/")[-2])
            if norm in seen_paths or (slug_key and slug_key in seen_slugs):
                continue
            seen_paths.add(norm)
            if slug_key:
                seen_slugs.add(slug_key)
            entries.append((ref, path, stamp, True))
    ranked = []
    for ref, path, stamp, is_global in entries:
        label = catalog_label(path, stamp)
        if is_global:
            label = {**label, "scope": "global"}
        if _skill_has_scripts(path):
            label = {**label, "has_scripts": True}
        if revisions:
            label = {**label, "revision": digest(stamp)}
        if not terms:
            ranked.append((0, ref, label))
            continue
        aliases = [normalized(value) for value in (ref, ref.split("/")[-2], label.get("name", "")) if value]
        triggers = [normalized(value) for value in label.get("triggers", [])]
        names_and_triggers = aliases + triggers
        description = normalized(label.get("description", ""))
        if query in aliases:
            score = 4
        elif query in triggers or any(len(value) > 1 and value in query for value in aliases[1:] + triggers):
            score = 3
        elif all(any(word in value for value in names_and_triggers) for word in terms):
            score = 2
        elif all(word in description or any(word in value for value in names_and_triggers) for word in terms):
            score = 1
        else:
            continue
        ranked.append((score, ref, label))
    ranked.sort(key=lambda row: (-row[0], row[1].startswith("~/"), row[1].casefold()))
    return ranked


def find_skills(root, query, offset, limit):
    if not isinstance(query, str) or not query.strip() or len(query) > 256:
        raise ValueError("skill_query 需要 1–256 个字符的技能名称或任务关键词")
    query = normalized(query).lstrip("@").strip()
    if not re.search(r"[^\s,，、;；]", query):
        raise ValueError("请输入要查找的技能名称或关键词")
    ranked = ranked_skills(root, query, include_global=True)
    answer = {"root": str(root if root is not None else global_skill_root()),
              "matches": [{"document": ref, **label} for _, ref, label in ranked[offset:offset + limit]]}
    if offset + limit < len(ranked):
        answer["matches_next_offset"] = offset + limit
    project_overrides_global = (
        len(ranked) >= 2
        and ranked[0][0] == 4
        and not ranked[0][1].startswith("~/")
        and ranked[1][1].startswith("~/")
    )
    if offset == 0 and ranked and (len(ranked) == 1 or (ranked[0][0] == 4 and ranked[1][0] < 4) or project_overrides_global):
        _, ref, _ = ranked[0]
        # Resolve again at the point of reading, including junctions changed since discovery.
        target, skill_dir = resolve_skill_path(root, ref)
        answer["document"] = ref
        answer["skill_dir"] = str(skill_dir)
        resources = _list_skill_resources(skill_dir, ref)
        if resources:
            answer["skill_resources"] = resources
        answer.update(read_page(target, 0, 6000))
    return answer


def skill_library(root, request):
    key = bound_folder_key(root) if root is not None else ""
    if request.get("key", "") != key:
        raise ValueError("项目文件夹已改变，请重新打开技能页")
    offset = request.get("offset", 0)
    if type(offset) is not int or not 0 <= offset <= 10_000_000:
        raise ValueError("技能读取位置无效")
    if "document" in request:
        document = request["document"]
        if not is_skill_document(document):
            raise ValueError("请选择项目中的 SKILL.md")
        path, skill_dir = resolve_skill_path(root, document)
        revision = digest(file_stamp(path.stat()))
        if offset and request.get("revision") != revision:
            raise ValueError("技能文件已更新，请重新打开预览")
        page = read_page(path, offset, 6000)
        if digest(file_stamp(path.stat())) != revision:
            raise ValueError("技能文件已更新，请重新打开预览")
        return {"ok": True, "key": key, "document": document, "skill_dir": str(skill_dir), "revision": revision, **page}
    query = request.get("query", "")
    if not isinstance(query, str) or len(query) > 256:
        raise ValueError("技能关键词最多 256 个字符")
    ranked = ranked_skills(root, normalized(query).lstrip("@").strip(),
                           include_global=request.get("include_global") is not False, revisions=root is None)
    limit = 128 if root is None else 24
    answer = {"ok": True, "key": key, "total": len(ranked),
              "matches": [{"document": ref, **label} for _, ref, label in ranked[offset:offset + limit]]}
    if root is None:
        answer["skills_revision"] = digest([(ref, label["revision"]) for _, ref, label in ranked])
        g = describe_global_skills()
        if "global_instructions" in g:
            answer["global_instructions"] = g["global_instructions"]
            answer["instructions"] = g["global_instructions"]
            answer["instructions_revision"] = g.get("instructions_revision")
    if offset + limit < len(ranked):
        answer["next_offset"] = offset + limit
    return answer


def _check_skill_write_allowed():
    if workstation_mode() == "readonly":
        raise ValueError("当前电脑权限为只读，无法保存或删除技能")
    if (Path(__file__).resolve().parents[1] / "desktop-stop.txt").exists():
        raise ValueError("桌面操作已急停")


def run_skill(slug, *, scope="project", script_name="run.py", params=None, project_root=None, timeout_seconds=120):
    """Execute a saved deterministic Python skill script (<skill_dir>/scripts/<script_name> or <skill_dir>/<script_name>)."""
    import subprocess
    import sys
    import time

    clean_slug = str(slug or "").strip()
    if not clean_slug or "/" in clean_slug or "\\" in clean_slug or ".." in clean_slug:
        raise ValueError("技能 slug 无效")
    clean_script = str(script_name or "run.py").strip().replace("\\", "/")
    if not clean_script.endswith(".py") or clean_script.startswith("/") or ".." in clean_script.split("/"):
        raise ValueError("script_name 必须是技能目录内的相对 .py 文件名")

    candidates = []
    if project_root and scope in ("project", None, ""):
        proj_p = Path(project_root).resolve()
        candidates.append(proj_p / ".gemini" / "skills" / clean_slug)
        candidates.append(proj_p / ".agents" / "skills" / clean_slug)
    home_root = global_skill_root()
    candidates.append(home_root / ".gemini" / "skills" / clean_slug)
    candidates.append(home_root / ".agents" / "skills" / clean_slug)
    candidates.append(home_root / clean_slug)
    candidates.append(Path.home() / ".agents" / "skills" / clean_slug)
    b_root = builtin_skills_root()
    if b_root is not None and normalized(clean_slug) not in _read_hidden_builtin_slugs():
        try:
            candidates.append(_safe_builtin_chain(b_root, [clean_slug]))
        except (OSError, ValueError):
            pass

    existing_dirs = []
    seen_dirs = set()
    for d in candidates:
        try:
            if d.is_dir():
                dr = d.resolve()
                dk = os.path.normcase(str(dr))
                if dk not in seen_dirs:
                    seen_dirs.add(dk)
                    existing_dirs.append(dr)
        except OSError:
            continue
    if not existing_dirs:
        raise ValueError(f"未找到技能目录：{clean_slug}")

    skill_dir_res = existing_dirs[0]
    target_script = None
    for cand_dir in existing_dirs:
        for cand in ((cand_dir / "scripts" / clean_script).resolve(), (cand_dir / clean_script).resolve()):
            try:
                cand.relative_to(cand_dir)
            except ValueError:
                continue
            if cand.is_file():
                target_script = cand
                skill_dir_res = cand_dir
                break
        if target_script is not None:
            break
    if target_script is None:
        raise ValueError(f"技能 {clean_slug} 中未找到可执行脚本 {clean_script}（请先通过 save_skill 的 scripts 参数保存）")

    timeout_val = max(5, min(300, int(timeout_seconds or 120)))
    env = dict(os.environ)
    env["SKILL_SLUG"] = clean_slug
    env["SKILL_DIR"] = str(skill_dir_res)
    env["SKILL_PARAMS_JSON"] = json.dumps(params or {}, ensure_ascii=False)
    office_dir = str(Path(__file__).resolve().parent)
    prev_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = office_dir + (os.pathsep + prev_pp if prev_pp else "")
    cwd = str(Path(project_root).resolve()) if project_root and Path(project_root).is_dir() else str(skill_dir_res)

    started = time.perf_counter()
    try:
        proc = subprocess.run(
            [sys.executable, str(target_script)],
            cwd=cwd,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_val,
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "slug": clean_slug,
            "script": str(target_script),
            "timed_out": True,
            "error": f"技能脚本执行超时（>{timeout_val}s）",
        }

    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    stdout = (proc.stdout or "")[:64000]
    stderr = (proc.stderr or "")[:16000]
    parsed_json = None
    stripped = stdout.strip()
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            parsed_json = json.loads(stripped)
        except Exception:
            pass
    return {
        "ok": proc.returncode == 0,
        "slug": clean_slug,
        "script": str(target_script),
        "exit_code": proc.returncode,
        "elapsed_ms": elapsed_ms,
        "stdout": stdout,
        **({"stderr": stderr} if stderr else {}),
        **({"data": parsed_json} if parsed_json is not None else {}),
    }


def _resolve_rules_base(root, scope):
    if scope == "global":
        return global_skill_root(), "global"
    if root is not None:
        return Path(root).resolve(), "project"
    return global_skill_root(), "global"


def list_rules(root, args=None):
    args = args or {}
    items = []
    global_base = global_skill_root()
    for fname in ("GEMINI.md", "AGENTS.md"):
        gp = global_base / ".gemini" / fname if not (global_base / fname).is_file() else (global_base / fname)
        if gp.is_file() and not _is_symlink_or_reparse(gp):
            try:
                txt = read_page(gp, 0, 16000)["text"]
                items.append({"scope": "global", "slug": fname, "path": str(gp), "kind": "instruction", "content": txt, "chars": len(txt)})
            except Exception:
                pass
    g_rules = global_base / ".gemini" / "rules"
    if g_rules.is_dir() and not _is_symlink_or_reparse(g_rules):
        for rf in sorted(g_rules.glob("*.md"), key=lambda p: p.name.casefold())[:24]:
            if rf.is_file() and not _is_symlink_or_reparse(rf):
                try:
                    txt = read_page(rf, 0, 16000)["text"]
                    items.append({"scope": "global", "slug": rf.stem, "path": str(rf), "kind": "rule", "content": txt, "chars": len(txt)})
                except Exception:
                    pass

    proj_base = Path(root).resolve() if root is not None else (Path(args["project_root"]).resolve() if args.get("project_root") else None)
    if proj_base and proj_base.is_dir():
        for fname in ("GEMINI.md", "AGENTS.md", "CLAUDE.md", ".cursorrules"):
            fp = proj_base / fname
            if fp.is_file() and not _is_symlink_or_reparse(fp):
                try:
                    txt = read_page(fp, 0, 16000)["text"]
                    items.append({"scope": "project", "slug": fname, "path": str(fp), "kind": "instruction", "content": txt, "chars": len(txt)})
                except Exception:
                    pass
        p_rules = proj_base / ".gemini" / "rules"
        if p_rules.is_dir() and not _is_symlink_or_reparse(p_rules):
            for rf in sorted(p_rules.glob("*.md"), key=lambda p: p.name.casefold())[:32]:
                if rf.is_file() and not _is_symlink_or_reparse(rf):
                    try:
                        txt = read_page(rf, 0, 16000)["text"]
                        items.append({"scope": "project", "slug": rf.stem, "path": str(rf), "kind": "rule", "content": txt, "chars": len(txt)})
                    except Exception:
                        pass
    return {"ok": True, "rules": items, "total": len(items)}


def save_rule(root, args):
    _check_skill_write_allowed()
    proj_root = Path(root).resolve() if root is not None else (Path(args["project_root"]).resolve() if args.get("project_root") else None)
    scope = str(args.get("scope") or ("project" if proj_root else "global")).strip().lower()
    base, eff_scope = _resolve_rules_base(proj_root, scope)
    raw_slug = str(args.get("slug") or args.get("document") or "GEMINI.md").strip()
    content = str(args.get("content") if args.get("content") is not None else (args.get("skill_md") or ""))
    if len(content) > 128000:
        raise ValueError("规则内容不能超过 128 KB")

    if raw_slug in ("GEMINI.md", "AGENTS.md", "CLAUDE.md", ".cursorrules"):
        target = (base / ".gemini" / raw_slug) if (eff_scope == "global" and not (base / raw_slug).exists()) else (base / raw_slug)
    else:
        clean_slug = raw_slug[:-3] if raw_slug.lower().endswith(".md") else raw_slug
        if not SKILL_SLUG_RE.fullmatch(clean_slug):
            raise ValueError("规则名称仅支持中英文、数字、点、下划线或短横线")
        target = base / ".gemini" / "rules" / f"{clean_slug}.md"

    target.parent.mkdir(parents=True, exist_ok=True)
    if _is_symlink_or_reparse(target.parent) or ((target.exists() or target.is_symlink()) and _is_symlink_or_reparse(target)):
        raise ValueError("目标规则路径不能是符号链接")
    _atomic_write_skill_file(target, content)
    return {"ok": True, "scope": eff_scope, "slug": raw_slug, "path": str(target), "chars": len(content)}


def delete_rule(root, args):
    _check_skill_write_allowed()
    proj_root = Path(root).resolve() if root is not None else (Path(args["project_root"]).resolve() if args.get("project_root") else None)
    scope = str(args.get("scope") or ("project" if proj_root else "global")).strip().lower()
    base, eff_scope = _resolve_rules_base(proj_root, scope)
    raw_slug = str(args.get("slug") or "").strip()
    if not raw_slug or raw_slug in ("GEMINI.md", "AGENTS.md", "CLAUDE.md", ".cursorrules"):
        raise ValueError("仅支持删除 .gemini/rules/ 下的自定义规则文件；主说明文件请直接编辑清空")
    clean_slug = raw_slug[:-3] if raw_slug.lower().endswith(".md") else raw_slug
    if not SKILL_SLUG_RE.fullmatch(clean_slug):
        raise ValueError("规则名称无效")
    target = base / ".gemini" / "rules" / f"{clean_slug}.md"
    if target.is_file() and not _is_symlink_or_reparse(target):
        target.unlink()
    return {"ok": True, "scope": eff_scope, "slug": clean_slug, "deleted": True}


def append_memory(root, args):
    _check_skill_write_allowed()
    proj_root = Path(root).resolve() if root is not None else (Path(args["project_root"]).resolve() if args.get("project_root") else None)
    scope = str(args.get("scope") or ("project" if proj_root else "global")).strip().lower()
    base, eff_scope = _resolve_rules_base(proj_root, scope)
    note = str(args.get("note") or args.get("content") or "").strip()
    if not note:
        raise ValueError("请提供要记录的项目经验或规则内容")
    if len(note) > 4000:
        raise ValueError("单条经验记忆最多 4000 字")
    slug = str(args.get("slug") or "learned-memories").strip()
    clean_slug = slug[:-3] if slug.lower().endswith(".md") else slug
    if not SKILL_SLUG_RE.fullmatch(clean_slug):
        clean_slug = "learned-memories"
    target = base / ".gemini" / "rules" / f"{clean_slug}.md"
    target.parent.mkdir(parents=True, exist_ok=True)
    if _is_symlink_or_reparse(target.parent) or ((target.exists() or target.is_symlink()) and _is_symlink_or_reparse(target)):
        raise ValueError("目标经验规则路径不能是符号链接")
    existing = target.read_text(encoding="utf-8") if target.is_file() else "# 项目经验与持续记忆\n"
    bullet = f"- {note}"
    if bullet not in existing:
        sep = "" if existing.endswith("\n") else "\n"
        existing = f"{existing}{sep}{bullet}\n"
        _atomic_write_skill_file(target, existing)
    return {"ok": True, "scope": eff_scope, "slug": clean_slug, "path": str(target), "appended": note}


def project_context(root, args):
    op_action = args.get("action") or args.get("mode")
    if op_action == "list_rules":
        return list_rules(root, args)
    if op_action == "save_rule":
        return save_rule(root, args)
    if op_action == "delete_rule":
        return delete_rule(root, args)
    if op_action == "append_memory":
        return append_memory(root, args)
    if op_action == "save_skill":
        _check_skill_write_allowed()
        scope = args.get("scope") or (None if args.get("document") else ("project" if root is not None else "global"))
        return save_skill(
            scope,
            args.get("slug"),
            skill_md=args.get("skill_md"),
            content=args.get("content"),
            files=args.get("files"),
            scripts=args.get("scripts"),
            references=args.get("references"),
            project_root=str(root) if root is not None else (args.get("project_root") or None),
            overwrite=args.get("overwrite", True),
            document=args.get("document"),
        )
    if op_action == "delete_skill":
        _check_skill_write_allowed()
        scope = args.get("scope") or (None if args.get("document") else ("project" if root is not None else "global"))
        return delete_skill(
            scope=scope,
            slug=args.get("slug"),
            project_root=str(root) if root is not None else (args.get("project_root") or None),
            document=args.get("document"),
        )
    if op_action == "run_skill":
        _check_skill_write_allowed()
        scope = args.get("scope") or None
        return run_skill(
            slug=args.get("slug"),
            scope=scope,
            script_name=args.get("script_name") or "run.py",
            params=args.get("params") if isinstance(args.get("params"), dict) else {},
            project_root=str(root) if root is not None else (args.get("project_root") or None),
            timeout_seconds=args.get("timeout_seconds", 120),
        )
    offset = args.get("offset", 0)
    limit = args.get("limit", 30)
    if type(offset) is not int or not 0 <= offset <= 10_000_000:
        raise ValueError("offset 超出范围")
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("limit 应为 1–100")
    if root is None:
        # Allow discovering and reading global ~/.gemini/GEMINI.md and ~/.gemini/skills & ~/.agents/skills even without a bound project.
        if "skill_query" in args and not any(k in args for k in ("document", "directory", "search")):
            return find_skills(None, args["skill_query"], offset, args.get("limit", 8))
        if "document" in args and is_global_instruction_path(args["document"]) and not any(k in args for k in ("directory", "search", "skill_query")):
            document = args["document"]
            target = _resolve_global_instruction(document)
            return {"root": str(global_skill_root()), "scope": "global", "document": document, **read_page(target, offset, 6000)}
        if "document" in args and is_global_skill_path(args["document"]) and not any(k in args for k in ("directory", "search", "skill_query")):
            document = args["document"]
            target, skill_dir = resolve_skill_path(None, document)
            result = {"root": str(global_skill_root()), "document": document, "skill_dir": str(skill_dir),
                      **read_page(target, offset, 6000)}
            if offset == 0 and is_skill_document(document):
                resources = _list_skill_resources(skill_dir, document)
                if resources:
                    result["skill_resources"] = resources
            return result
        if "directory" in args and not any(k in args for k in ("document", "skill_query")):
            with path_access_scope("read"):
                target_dir = authorized_unbound_path(args["directory"], recursive=bool("search" in args), access="read")
                if not target_dir.is_dir():
                    raise ValueError("找不到指定的本机文件夹")
                if "search" in args:
                    if any(k in args for k in ("name_contains", "offset")):
                        raise ValueError("目录检索可搭配 directory、search_in、regex、glob、context_lines 和 limit")
                    from project_search import search_project
                    res = search_project(target_dir, {**args, "directory": "."}, args.get("limit", 12))
                    res["root"] = str(target_dir)
                    res["directory"] = str(target_dir)
                    return res
                if "search_in" in args:
                    raise ValueError("请同时指定 search 关键词")
                query = str(args.get("name_contains", "")).casefold()
                entries = []
                with os.scandir(target_dir) as children:
                    matches = (e for e in children if query in e.name.casefold() and not is_protected_path(e.path, access="read"))
                    for e in islice(matches, offset, offset + limit + 1):
                        entries.append({"name": e.name, "kind": "folder" if e.is_dir(follow_symlinks=False) else "file"})
                answer = {"root": str(target_dir), "directory": str(target_dir), "entries": entries[:limit]}
                if len(entries) > limit:
                    answer["next_offset"] = offset + limit
                return answer
        if "search" in args:
            raise ValueError("未绑定项目时请传 directory 指定要搜索的本机文件夹路径")
        if not any(k in args for k in ("document", "directory", "skill_query")):
            global_info = describe_global_skills()
            if "global_instructions" in global_info:
                return {
                    "root": str(global_skill_root()),
                    "scope": "global",
                    "instructions": global_info["global_instructions"],
                    "global_instructions": global_info["global_instructions"],
                    "instructions_revision": global_info.get("instructions_revision"),
                    "global_skills": global_info["global_skills"],
                    "global_skill_labels": global_info["global_skill_labels"],
                    "global_skill_dirs": global_info["global_skill_dirs"],
                }
        raise ValueError("请传入此对话绑定的 project_root")
    if "instructions_for" in args:
        target_sub = args["instructions_for"]
        if not isinstance(target_sub, str) or not target_sub.strip():
            raise ValueError("instructions_for 需要项目内子目录路径")
        inst, issue, _ = load_nested_instructions(root, target_sub.strip())
        global_inst, _, _ = _load_global_instructions()
        if global_inst is not None:
            inst = _layer_global_and_project_instructions(global_inst, inst)
        out = {"root": str(root), "directory": target_sub.strip(), "instructions": inst}
        if issue:
            out["instructions_issue"] = issue
        return out
    if "search" in args:
        if any(k in args for k in ("document", "skill_query", "name_contains", "offset")):
            raise ValueError("项目检索可搭配 directory、search_in 和 limit")
        from project_search import search_project
        with path_access_scope("read"):
            return search_project(root, args, args.get("limit", 12))
    if "search_in" in args:
        raise ValueError("请同时指定 search 关键词")
    nested_inst_combo = (
        "directory" in args and "document" in args and "skill_query" not in args
        and args.get("document") in ("AGENTS.md", "GEMINI.md")
    )
    if nested_inst_combo:
        inst, issue, _ = load_nested_instructions(root, args["directory"])
        out = {"root": str(root), "directory": args["directory"], "document": args["document"], "instructions": inst}
        if inst:
            out["text"] = inst.get("text", "")
            if "files" in inst:
                out["files"] = inst["files"]
            if "layers" in inst:
                out["layers"] = inst["layers"]
        if issue:
            out["instructions_issue"] = issue
        return out
    if sum(name in args for name in ("document", "directory", "skill_query")) > 1:
        raise ValueError("每次请选择目录、说明文件或技能检索中的一项")
    if "skill_query" in args:
        return find_skills(root, args["skill_query"], offset, args.get("limit", 8))
    if "document" in args:
        document = args["document"]
        if document in ("GEMINI.md", "AGENTS.md"):
            return {"root": str(root), "document": document, **read_page(within(root, document), offset, 6000)}
        if is_global_instruction_path(document):
            target = _resolve_global_instruction(document)
            return {"root": str(global_skill_root()), "scope": "global", "document": document, **read_page(target, offset, 6000)}
        if isinstance(document, str) and document.replace("\\", "/").endswith(("/AGENTS.md", "/GEMINI.md")):
            rel_doc = document.replace("\\", "/").lstrip("/")
            if ".." not in rel_doc.split("/"):
                return {"root": str(root), "document": rel_doc, **read_page(within(root, rel_doc), offset, 6000)}
        if is_skill_resource(document):
            target, skill_dir = resolve_skill_path(root, document)
            result = {"root": str(root), "document": document, "skill_dir": str(skill_dir),
                      **read_page(target, offset, 6000)}
            if offset == 0 and is_skill_document(document):
                resources = _list_skill_resources(skill_dir, document)
                if resources:
                    result["skill_resources"] = resources
            return result
        raise ValueError("请选择项目说明或技能清单中的 SKILL.md、references/*.md 或 scripts/*")
    if "directory" not in args:
        return describe(root)
    with path_access_scope("read"):
        directory = working_path(root, args["directory"], access="read")
        if not directory.is_dir():
            raise ValueError("找不到项目子文件夹")
        query = str(args.get("name_contains", "")).casefold()
        entries = []
        # Native directory order permits paging without traversing the whole tree.
        with os.scandir(directory) as children:
            matches = (e for e in children if query in e.name.casefold() and not is_protected_path(e.path, access="read"))
            for e in islice(matches, offset, offset + limit + 1):
                entries.append({"name": e.name, "kind": "folder" if e.is_dir(follow_symlinks=False) else "file"})
    answer = {"root": str(root), "directory": display_path(root, directory), "entries": entries[:limit]}
    if args.get("include_instructions") is True and directory.is_relative_to(root):
        inst, issue, _ = load_nested_instructions(root, directory)
        if inst is not None:
            answer["instructions"] = inst
        if issue:
            answer["instructions_issue"] = issue
    if len(entries) > limit:
        answer["next_offset"] = offset + limit
    return answer


def native_request(request):
    try:
        if request.get("operation") == "global_skills":
            g = describe_global_skills()
            out = {"ok": True, "global_skills": g["global_skills"],
                   "global_skill_labels": g["global_skill_labels"],
                   "global_skill_dirs": g["global_skill_dirs"]}
            if "global_instructions" in g:
                out["global_instructions"] = g["global_instructions"]
                out["instructions"] = g["global_instructions"]
                out["instructions_revision"] = g.get("instructions_revision")
            return out
        if request.get("operation") == "save_skill":
            raw_proj = request.get("project_root") or request.get("path") or None
            if raw_proj in ("", "global"):
                raw_proj = None
            return save_skill(
                request.get("scope", "global") if not request.get("document") else request.get("scope"),
                request.get("slug"),
                skill_md=request.get("skill_md"),
                content=request.get("content"),
                files=request.get("files"),
                scripts=request.get("scripts"),
                references=request.get("references"),
                project_root=raw_proj,
                overwrite=request.get("overwrite", True),
                document=request.get("document"),
            )
        if request.get("operation") == "delete_skill":
            raw_proj = request.get("project_root") or request.get("path") or None
            if raw_proj in ("", "global"):
                raw_proj = None
            return delete_skill(
                scope=request.get("scope"),
                slug=request.get("slug"),
                project_root=raw_proj,
                document=request.get("document"),
            )
        if request.get("path") in ("", "global"):
            if request.get("operation") == "skill_library":
                return skill_library(None, request)
            if request.get("operation") == "skill_documents":
                return read_named_documents(None, request.get("documents"))
        directory = canonical_root(request["path"])
        if request.get("operation") == "skill_library":
            result = skill_library(directory, request)
        elif "named_inputs" in request:
            from received_files import remember_named_inputs
            result = remember_named_inputs(directory, request["named_inputs"], request.get("named_outputs"))
        elif "add_link" in request or "remove_link" in request:
            add = "add_link" in request
            result = {"ok": True, **change_link(directory, request["add_link" if add else "remove_link"], add)}
        elif "documents" in request:
            result = read_named_documents(directory, request["documents"])
        elif "paths" in request:
            from worker import DESKTOP
            result = {"ok": True, **resolve_work_paths(directory, request["paths"], request.get("read_inputs") is True, DESKTOP)}
        else:
            result = {"ok": True, **describe(directory)}
            if request.get("bind") is True:
                bind_folder(directory)
    except (OSError, ValueError, RuntimeError, KeyError, TypeError) as error:
        result = {"ok": False, "error": str(error)[:320]}
    return result


if __name__=="__main__":
    sys.path.insert(0,str(Path(__file__).resolve().parent))
    sys.stdout.buffer.write(json.dumps(native_request(json.load(sys.stdin.buffer)),ensure_ascii=False).encode("utf-8"))
