"""Publish a versioned, read-only interpreter for isolated office jobs."""
import base64
import hashlib
import importlib.metadata as metadata
import json
import os
import re
import shutil
import stat
import sys
import sysconfig
import tempfile
import time
from pathlib import Path

import ntsecuritycon as rights
import win32api
import win32con
import win32event
import win32security as security

from app_container import python_runtime


PACKAGES = {
    "openpyxl": ("openpyxl",), "et-xmlfile": ("et_xmlfile",), "Pillow": ("PIL","pillow.libs"),
    "python-docx": ("docx",), "python-pptx": ("pptx",), "lxml": ("lxml","lxml.libs"),
    "PyMuPDF": ("fitz","pymupdf","pymupdf.libs"), "XlsxWriter": ("xlsxwriter",),
    "typing-extensions": ("typing_extensions.py",),
    "numpy": ("numpy","numpy.libs"), "duckdb": ("duckdb","_duckdb"+sysconfig.get_config_var("EXT_SUFFIX")),
    "PyYAML": ("yaml","_yaml"), "beautifulsoup4": ("bs4",), "soupsieve": ("soupsieve",),
    "scipy": ("scipy","scipy.libs"),
    "pandas": ("pandas","pandas.libs"), "matplotlib": ("matplotlib","mpl_toolkits","matplotlib.libs","pylab.py"),
    "python-dateutil": ("dateutil",), "pytz": ("pytz",), "tzdata": ("tzdata",), "six": ("six.py",),
    "fonttools": ("fontTools",), "contourpy": ("contourpy","contourpy.libs"), "cycler": ("cycler",),
    "kiwisolver": ("kiwisolver",), "packaging": ("packaging",), "pyparsing": ("pyparsing",),
}

# Office packages use Python's MIME registry. Keep its built-in suffix table
# local to the job so importing a workbook library needs no machine registry access.
RUN_OFFICE_FILE = """import mimetypes, runpy, sys
read_registry = mimetypes.MimeTypes.read_windows_registry
try:
    mimetypes.MimeTypes.read_windows_registry = lambda self, strict=True: None
    mimetypes.init(files=[])
finally:
    mimetypes.MimeTypes.read_windows_registry = read_registry
del sys.argv[0]
runpy.run_path(sys.argv[0], run_name='__main__')
"""


def readonly_packages_acl(folder):
    # The ACL applies only to freshly built, redistributable runtime files. The
    # package SID receives read/execute access. Each job keeps a private writable profile.
    handle=security.OpenProcessToken(win32api.GetCurrentProcess(),win32con.TOKEN_QUERY)
    try:
        owner=security.GetTokenInformation(handle,security.TokenUser)[0]
    finally:
        handle.Close()
    inherit=win32con.OBJECT_INHERIT_ACE|win32con.CONTAINER_INHERIT_ACE
    acl=security.ACL()
    for sid in (owner,security.ConvertStringSidToSid("S-1-5-18"),security.ConvertStringSidToSid("S-1-5-32-544")):
        acl.AddAccessAllowedAceEx(security.ACL_REVISION,inherit,rights.FILE_ALL_ACCESS,sid)
    acl.AddAccessAllowedAceEx(security.ACL_REVISION,inherit,rights.FILE_GENERIC_READ|rights.FILE_GENERIC_EXECUTE,
                              security.ConvertStringSidToSid("S-1-15-2-1"))
    security.SetNamedSecurityInfo(str(folder),security.SE_FILE_OBJECT,
        security.DACL_SECURITY_INFORMATION|security.PROTECTED_DACL_SECURITY_INFORMATION,None,None,acl,None)


def copy_distribution(dist, names, destination):
    source=Path(dist.locate_file("")).resolve(strict=True)
    allowed={(Path(prefix)/"Lib"/"site-packages").resolve() for prefix in (sys.prefix,sys.base_prefix)}
    if source not in allowed: raise ValueError("办公依赖不在受管 Python 的软件包目录")
    directories=set()
    for item in dist.files or ():
        if not item.parts or ".." in item.parts or item.is_absolute() or "__pycache__" in item.parts: continue
        top=item.parts[0]
        if top not in names and not (top.endswith(".dist-info") and item.name in ("METADATA","WHEEL","top_level.txt")):
            continue
        if item.suffix.lower() in {".pyc",".pth"}: continue
        if not item.hash and top.endswith(".dist-info"): continue
        file=Path(dist.locate_file(item)).resolve(strict=True)
        if not file.is_relative_to(source): raise ValueError("办公依赖的文件路径无效")
        data=file.read_bytes()
        digest=base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        if not item.hash or item.hash.mode!="sha256" or digest!=item.hash.value:
            raise ValueError("已安装的办公库与包清单不一致 "+str(item))
        target=destination.joinpath(*item.parts)
        if target.parent not in directories:
            target.parent.mkdir(parents=True,exist_ok=True)
            directories.add(target.parent)
        target.write_bytes(data)


_VERSION_DIR_RE = re.compile(r"^[0-9a-f]{24}$")


def _parse_pyvenv_cfg(cfg_path):
    values = {}
    try:
        text = cfg_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return values
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        values[key.strip().lower()] = val.strip()
    return values


def _find_pyvenv_cfg(exe_path):
    for candidate in (exe_path.parent.parent / "pyvenv.cfg", exe_path.parent / "pyvenv.cfg"):
        try:
            if candidate.is_file():
                return candidate
        except OSError:
            continue
    return None


def resolve_direct_python(python_exe=None, env=None):
    """Resolve a Windows venv Scripts\\python.exe shim to its real base python.exe.

    Injects __PYVENV_LAUNCHER__ (honored natively by CPython even under -I isolated mode,
    and automatically unset by Py_Initialize), VIRTUAL_ENV, and venv Lib\\site-packages on
    PYTHONPATH so spawned workers run as 1 OS process instead of 2 while keeping exact venv
    sys.prefix / sys.path semantics. Falls back safely to python_exe if not a Windows venv.
    """
    raw_exe = python_exe if python_exe else sys.executable
    base_env = env if isinstance(env, dict) else os.environ
    fallback = {
        "executable": str(raw_exe),
        "env": {},
        "is_direct_venv": False,
        "venv_root": None,
        "site_packages": None,
        "original_python": str(raw_exe),
    }
    if os.name != "nt" or str(base_env.get("GEMINI_OFFICE_DISABLE_DIRECT_PYTHON", "")).strip() == "1":
        return fallback
    try:
        orig_path = Path(raw_exe)
        if not orig_path.is_file():
            return fallback
        resolved_orig = orig_path.resolve()
    except OSError:
        return fallback

    cur = resolved_orig
    outer_venv_root = None
    seen = {os.path.normcase(str(cur))}
    for _ in range(3):
        cfg_path = _find_pyvenv_cfg(cur)
        if cfg_path is None:
            break
        if outer_venv_root is None:
            outer_venv_root = cfg_path.parent
        cfg = _parse_pyvenv_cfg(cfg_path)
        candidates = []
        if cfg.get("executable"):
            candidates.append(Path(cfg["executable"]))
        if cfg.get("home"):
            home_dir = Path(cfg["home"])
            candidates.append(home_dir / cur.name)
            if cur.name.lower() != "python.exe":
                candidates.append(home_dir / "python.exe")
        next_exe = None
        for cand in candidates:
            try:
                if cand.is_file():
                    cand_resolved = cand.resolve()
                    norm = os.path.normcase(str(cand_resolved))
                    if norm not in seen:
                        next_exe = cand_resolved
                        seen.add(norm)
                        break
            except OSError:
                continue
        if next_exe is None:
            break
        cur = next_exe

    if outer_venv_root is None and python_exe is None:
        try:
            prefix = Path(sys.prefix).resolve()
            base_prefix = Path(sys.base_prefix).resolve()
            if os.path.normcase(str(prefix)) != os.path.normcase(str(base_prefix)):
                for name in (resolved_orig.name, "python.exe"):
                    cand = (base_prefix / name).resolve()
                    if cand.is_file() and os.path.normcase(str(cand)) != os.path.normcase(str(resolved_orig)):
                        cur = cand
                        outer_venv_root = prefix
                        break
        except OSError:
            pass

    if outer_venv_root is None or os.path.normcase(str(cur)) == os.path.normcase(str(resolved_orig)):
        return fallback

    site_pkg_path = outer_venv_root / "Lib" / "site-packages"
    site_packages = str(site_pkg_path) if site_pkg_path.is_dir() else None
    env_updates = {
        "__PYVENV_LAUNCHER__": str(resolved_orig),
        "VIRTUAL_ENV": str(outer_venv_root),
    }
    if site_packages:
        existing = str(base_env.get("PYTHONPATH") or "")
        parts = [p for p in existing.split(os.pathsep) if p] if existing else []
        norm_site = os.path.normcase(site_packages)
        if not any(os.path.normcase(p) == norm_site for p in parts):
            parts.insert(0, site_packages)
        env_updates["PYTHONPATH"] = os.pathsep.join(parts)
    return {
        "executable": str(cur),
        "env": env_updates,
        "is_direct_venv": True,
        "venv_root": str(outer_venv_root),
        "site_packages": site_packages,
        "original_python": str(resolved_orig),
    }


def prune_stale_caches(root, keep_key=None, *, build_max_age_seconds=1800, keep_versions=2, version_max_age_seconds=7 * 86400):
    """Best-effort cleanup of abandoned `.build-*` temp dirs and old versioned cache dirs under `root`."""
    removed = []
    if not root.is_dir():
        return removed
    try:
        root_stat = root.lstat()
        if getattr(root_stat, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            return removed
    except OSError:
        return removed
    now = time.time()
    version_dirs = []
    try:
        entries = list(root.iterdir())
    except OSError:
        return removed
    for entry in entries:
        try:
            info = entry.lstat()
            if stat.S_ISLNK(info.st_mode) or (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                continue
            if not stat.S_ISDIR(info.st_mode):
                continue
            age = max(0.0, now - info.st_mtime)
            if entry.name.startswith(".build-"):
                if age >= build_max_age_seconds:
                    shutil.rmtree(entry, ignore_errors=True)
                    if not entry.exists():
                        removed.append(entry.name)
            elif _VERSION_DIR_RE.fullmatch(entry.name) and entry.name != keep_key:
                version_dirs.append((info.st_mtime, age, entry))
        except OSError:
            continue
    # Retain up to `keep_versions` newest prior versions (excluding active `keep_key`) unless past max age.
    version_dirs.sort(key=lambda item: item[0], reverse=True)
    for idx, (_, age, entry) in enumerate(version_dirs):
        if (idx >= keep_versions and age >= build_max_age_seconds) or age >= version_max_age_seconds:
            shutil.rmtree(entry, ignore_errors=True)
            if not entry.exists():
                removed.append(entry.name)
    return removed


def managed_runtime():
    started=time.perf_counter()
    versions={}
    for name,names in PACKAGES.items():
        try: dist=metadata.distribution(name)
        except metadata.PackageNotFoundError: continue
        versions[name]={"version":dist.version,"record":hashlib.sha256((dist.read_text("RECORD") or "").encode()).hexdigest()}
    base=Path(sys.base_prefix)
    stamp=(base/("python"+str(sys.version_info.major)+str(sys.version_info.minor)+".dll")).stat()
    wheel=Path(__file__).with_name("vendor")/"xlrd-2.0.2-py2.py3-none-any.whl"
    wheel_data=wheel.read_bytes()
    wheel_hash=hashlib.sha256(wheel_data).hexdigest()
    if wheel_hash!="ea762c3d29f4cca48d82df517b6d89fbce4db3107f9d78713e48cd321d5c9aa9":
        raise ValueError("xlrd 发布包哈希不一致")
    helper=Path(__file__).with_name("gemini_office.py").read_bytes()
    identity={"layout":3,"python":sys.version,"interpreter":[stamp.st_size,stamp.st_mtime_ns],"packages":versions,"xlrd_wheel":wheel_hash,
              "gemini_office_sha256":hashlib.sha256(helper).hexdigest()}
    key=hashlib.sha256(json.dumps(identity,sort_keys=True).encode()).hexdigest()[:24]
    root=Path(__file__).resolve().parents[1]/"office-python-cache"
    root.mkdir(exist_ok=True)
    if root.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT: raise ValueError("办公依赖缓存位置无效")
    folder=root/key
    lock_name=hashlib.sha256(str(folder).encode()).hexdigest()
    lock=win32event.CreateMutex(None,False,"Local\\GeminiOffice.OfficePython."+lock_name)
    acquired=False
    try:
        acquired=win32event.WaitForSingleObject(lock,60000) in (0,128)
        if not acquired: raise TimeoutError("等待受管办公依赖准备超时")
        cold=not folder.exists()
        if cold:
            temp=Path(tempfile.mkdtemp(prefix=".build-",dir=root))
            try:
                readonly_packages_acl(temp)
                exe=python_runtime(temp/"runtime")
                deps=exe.parent/"packages"
                deps.mkdir()
                for name in versions: copy_distribution(metadata.distribution(name),PACKAGES[name],deps)
                (deps/"gemini_office.py").write_bytes(helper)
                (exe.parent/wheel.name).write_bytes(wheel_data)
                pth=next(exe.parent.glob("python*._pth"))
                with pth.open("a",encoding="ascii") as out: out.write("packages\n"+wheel.name+"\n")
                (temp/"manifest.json").write_text(json.dumps(identity,sort_keys=True),encoding="utf8")
                temp.rename(folder)
            finally:
                if temp.exists() and temp.resolve().parent==root.resolve() and temp.name.startswith(".build-"):
                    shutil.rmtree(temp)
        if folder.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT or json.loads((folder/"manifest.json").read_text("utf8"))!=identity:
            raise ValueError("受管办公依赖缓存未能核对")
        exe=folder/"runtime"/"python.exe"
        if hashlib.sha256((exe.parent/"packages"/"gemini_office.py").read_bytes()).hexdigest()!=identity["gemini_office_sha256"]:
            raise ValueError("办公辅助库缓存哈希不一致")
        try:
            prune_stale_caches(root, keep_key=key)
        except OSError:
            pass
        return exe,{"version":key,"prepared_ms":round((time.perf_counter()-started)*1000,1),
                    "cache":"built" if cold else "reused","packages":{**{n:v["version"] for n,v in versions.items()},"xlrd":"2.0.2"}}
    finally:
        if acquired: win32event.ReleaseMutex(lock)
        lock.Close()
