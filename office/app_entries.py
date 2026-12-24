"""Resolve local application entries and remember verified display names."""
import ctypes
import hashlib
import json
import os
import re
import unicodedata
from pathlib import Path

from .project_space import is_full_access, local_path, state_directory, workstation_mode


_UNINSTALL_EXE_RE = re.compile(r"^unins(?:t(?:all(?:er)?)?)?[\d_.-]*$", re.I)
_UNINSTALL_NAME_RE = re.compile(
    r"(?:^|[\s_.-])(?:unins(?:t(?:all(?:er)?)?)?\d*|uninstall(?:er)?)(?:$|[\s_.-])|卸[载載]",
    re.I,
)
_UNINSTALL_ARG_RE = re.compile(r"(?:^|[=\s/-])(?:run_)?uninstall(?:er)?(?:$|[\s=])", re.I)
_MSIEXEC_UNINSTALL_RE = re.compile(r"(?:^|\s)[/-]x(?:\s|$)", re.I)


def is_uninstaller_name(label):
    text = str(label or "").strip()
    if not text:
        return False
    return bool(_UNINSTALL_EXE_RE.fullmatch(text) or _UNINSTALL_NAME_RE.search(text))


def is_uninstaller(exe_path, arguments=""):
    stem = Path(exe_path).stem if exe_path else ""
    name = Path(exe_path).name.casefold() if exe_path else ""
    if stem and is_uninstaller_name(stem):
        return True
    arg_text = " ".join(arguments) if isinstance(arguments, (list, tuple)) else str(arguments or "")
    if arg_text:
        if _UNINSTALL_ARG_RE.search(arg_text):
            return True
        if name == "msiexec.exe" and _MSIEXEC_UNINSTALL_RE.search(arg_text):
            return True
    return False


def split_windows_args(raw):
    text = (raw or "").strip()
    if not text:
        return []
    try:
        shell32 = ctypes.windll.shell32
        kernel32 = ctypes.windll.kernel32
        shell32.CommandLineToArgvW.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_int)]
        shell32.CommandLineToArgvW.restype = ctypes.POINTER(ctypes.c_wchar_p)
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p
        argc = ctypes.c_int(0)
        argv_ptr = shell32.CommandLineToArgvW(text, ctypes.byref(argc))
        if argv_ptr:
            try:
                return [argv_ptr[i] for i in range(argc.value)]
            finally:
                kernel32.LocalFree(argv_ptr)
    except Exception:
        pass
    import shlex
    try:
        return shlex.split(text, posix=False)
    except ValueError:
        return text.split()


def _control_full_access():
    return is_full_access(workstation_mode(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT")))


def known_folder(csidl):
    path = ctypes.create_unicode_buffer(32768)
    if ctypes.windll.shell32.SHGetFolderPathW(None, csidl, None, 0, path) == 0:
        return path.value


def fingerprint(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def normalized(name):
    return " ".join(unicodedata.normalize("NFKC", name).casefold().split())


def entry_path(value):
    path = local_path(value)
    if not path.is_absolute():
        raise ValueError("请使用本机程序的完整路径")
    path = path.resolve(strict=True)
    local_path(str(path))
    if not path.is_file() or ctypes.windll.kernel32.GetDriveTypeW(path.anchor) not in (2, 3, 5, 6):
        raise ValueError("请选择本机磁盘上的应用入口")
    return path


def state_file(kind, key):
    return state_directory() / ".applications" / kind / (fingerprint(key) + ".json")


def recorded(file):
    try:
        return json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def store(file, value):
    from .worker import atomic_json
    atomic_json(file, value)


def version(path):
    st = path.stat()
    return [st.st_size, st.st_mtime_ns, st.st_ino]


def remember(name, path):
    if isinstance(name, str) and 0 < len(name.strip()) <= 256:
        mode = workstation_mode(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT"))
        store(
            state_file("names", normalized(name)),
            {"path": str(path), "version": version(path), "mode": mode},
        )


def remembered(name, *, full_access=None):
    item = recorded(state_file("names", normalized(name)))
    try:
        path = entry_path(item["path"])
        if item["version"] != version(path):
            return None
        full = _control_full_access() if full_access is None else bool(full_access)
        ext = path.suffix.lower()
        if ext in (".lnk", ".exe"):
            from .app_launch import application_executable
            exe, args, game_dir = resolve_entry(path, allow_arguments=full)
            if is_uninstaller(exe, args):
                return None
            if not game_dir and not application_executable(exe, full_access=full):
                return None
        return {"name": name, "path": str(path), "exact": True, "source": "verified_launch"}
    except (ValueError, OSError, KeyError):
        return None
    except Exception as exc:
        try:
            import pywintypes
            if isinstance(exc, pywintypes.com_error):
                return None
        except ImportError:
            pass
        raise


def steam_id(path):
    with path.open("rb") as stream:
        raw = stream.read(16385)
    if len(raw) > 16384:
        return None
    body = raw.decode("utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig", errors="replace")
    urls = re.findall(r"(?im)^URL=([^\r\n]+)", body)
    match = len(urls) == 1 and re.fullmatch(r"steam://(?:rungameid|run)/([0-9]{1,20})/?", urls[0].strip(), re.I)
    return match[1] if match else None


def steam_target(app_id):
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam") as key:
            exe = entry_path(winreg.QueryValueEx(key, "SteamExe")[0])
    except (OSError, ValueError) as exc:
        raise ValueError("未找到本机已注册的 Steam 客户端") from exc
    if exe.name.lower() != "steam.exe":
        raise ValueError("Steam 注册路径未指向客户端")
    libraries = [exe.parent]
    index = exe.parent / "steamapps/libraryfolders.vdf"
    if index.is_file() and index.stat().st_size < 1_000_000:
        for text in re.findall(r'(?im)^\s*"path"\s+"([^"\n]+)"', index.read_text(encoding="utf-8-sig", errors="replace"))[:64]:
            try:
                lib = local_path(text.replace("\\\\", "\\"))
                if lib.is_absolute() and ctypes.windll.kernel32.GetDriveTypeW(lib.anchor) in (2, 3):
                    libraries.append(lib)
            except ValueError:
                continue
    for lib in libraries:
        manifest = lib / "steamapps" / ("appmanifest_" + app_id + ".acf")
        if manifest.is_file() and manifest.stat().st_size <= 1_000_000:
            data = manifest.read_text(encoding="utf-8-sig", errors="replace")
            install = re.search(r'(?im)^\s*"installdir"\s+"([^"\r\n]+)"', data)
            if install and Path(install[1]).name == install[1] and install[1] not in ("", ".", ".."):
                common = (lib / "steamapps/common").resolve()
                directory = (common / local_path(install[1])).resolve()
                if directory.is_relative_to(common) and directory.is_dir():
                    return exe, ["-silent", "-applaunch", app_id], directory
    raise ValueError("已找到 Steam 快捷方式，但本机游戏库中未核实该游戏的安装目录")


def resolve_entry(path, *, allow_arguments=None):
    """Resolve an application entry (.exe, .lnk, or Steam .url).
    In autonomous/full modes (allow_arguments=True), non-uninstaller .lnk arguments are preserved."""
    ext = path.suffix.lower()
    if ext == ".url":
        app_id = steam_id(path)
        if not app_id:
            raise ValueError("此链接没有本地游戏启动项")
        return steam_target(app_id)
    if ext == ".lnk":
        import pythoncom
        from win32com.shell import shell
        try:
            pythoncom.CoInitialize()
        except pythoncom.com_error:
            pass
        link = pythoncom.CoCreateInstance(shell.CLSID_ShellLink, None, pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IShellLink)
        link.QueryInterface(pythoncom.IID_IPersistFile).Load(str(path))
        target, _ = link.GetPath(shell.SLGP_RAWPATH)
        if not target:
            raise ValueError("此快捷方式由 Windows 外壳管理。请用 find 查已注册的 app_id 或程序入口。")
        path = entry_path(os.path.expandvars(target))
        arguments = link.GetArguments().strip()
        if is_uninstaller(path, arguments):
            raise ValueError("不自动执行卸载入口")
        if arguments and not re.fullmatch(r"--source-shortcut-location=[\w-]{1,64}", arguments, re.ASCII):
            steam = re.fullmatch(r"(?:-applaunch\s+|steam://(?:rungameid|run)/)(\d{1,20})/?", arguments, re.I)
            if path.name.lower() == "steam.exe" and steam:
                return steam_target(steam[1])
            can_pass_args = _control_full_access() if allow_arguments is None else bool(allow_arguments)
            if can_pass_args:
                return path, split_windows_args(arguments), None
            raise ValueError("此快捷方式指定了专用启动参数。要打开主界面，可使用 find 返回的程序 EXE。")
    if path.suffix.lower() != ".exe":
        raise ValueError("请选择本机图形程序的 EXE 或应用快捷方式")
    if is_uninstaller(path):
        raise ValueError("不自动执行卸载入口")
    return path, [], None


def desktop_application(label):
    """Resolve the shell's displayed name, including collisions with folders and documents."""
    import win32com.client
    import pythoncom
    from win32com.shell import shell
    from .app_launch import application_executable
    try:
        try:
            pythoncom.CoInitialize()
        except pythoncom.com_error:
            pass
        items = win32com.client.Dispatch("Shell.Application").NameSpace(0).Items()
        matches = {item.Path for item in items if normalized(item.Name)==normalized(label)}
        if len(matches)!=1: return None
        path = entry_path(matches.pop())
        folders = {Path(shell.SHGetFolderPath(0,n,0,0)).resolve() for n in (16,25)}
        if path.parent not in folders or path.suffix.casefold() not in (".lnk",".exe"):
            return None
        full = _control_full_access()
        exe, args, directory = resolve_entry(path, allow_arguments=full)
        if (full or not args) and not directory and application_executable(exe, full_access=full):
            return {"path":str(path),"version":version(path),"executable":str(exe),"exe_version":version(exe)}
    except (OSError, ValueError, TypeError, pythoncom.com_error):
        return None
