"""Run one office program with a Windows AppContainer token and explicitly inherited stdio only."""
import ctypes
import msvcrt
import os
import shutil
import subprocess
import sys
import uuid
import zipfile
from contextlib import contextmanager
from ctypes import wintypes as w
from pathlib import Path

import pywintypes
import win32api
import win32con
import win32security


kernel = ctypes.WinDLL("kernel32",use_last_error=True)
accounts = ctypes.WinDLL("userenv",use_last_error=True)
security = ctypes.WinDLL("advapi32",use_last_error=True)
ole = ctypes.OleDLL("ole32")
P = ctypes.c_void_p
SIZE = ctypes.c_size_t


def bind(lib,name,ret,*args):
    fn=getattr(lib,name)
    fn.restype,fn.argtypes=ret,list(args)
    return fn


create_profile=bind(accounts,"CreateAppContainerProfile",w.LONG,w.LPCWSTR,w.LPCWSTR,w.LPCWSTR,P,w.DWORD,ctypes.POINTER(P))
delete_profile=bind(accounts,"DeleteAppContainerProfile",w.LONG,w.LPCWSTR)
get_folder=bind(accounts,"GetAppContainerFolderPath",w.LONG,w.LPCWSTR,ctypes.POINTER(P))
free_sid=bind(security,"FreeSid",P,P)
free_string=bind(ole,"CoTaskMemFree",None,P)
init_list=bind(kernel,"InitializeProcThreadAttributeList",w.BOOL,P,w.DWORD,w.DWORD,ctypes.POINTER(SIZE))
update=bind(kernel,"UpdateProcThreadAttribute",w.BOOL,P,w.DWORD,SIZE,P,SIZE,P,P)
delete_list=bind(kernel,"DeleteProcThreadAttributeList",None,P)
token_info=bind(security,"GetTokenInformation",w.BOOL,w.HANDLE,w.DWORD,P,w.DWORD,ctypes.POINTER(w.DWORD))
equal_sid=bind(security,"EqualSid",w.BOOL,P,P)
sid_to_string=bind(security,"ConvertSidToStringSidW",w.BOOL,P,ctypes.POINTER(P))
string_to_sid=bind(security,"ConvertStringSidToSidW",w.BOOL,w.LPCWSTR,ctypes.POINTER(P))
free_local=bind(kernel,"LocalFree",P,P)
create_console=bind(kernel,"CreatePseudoConsole",w.LONG,w.DWORD,w.HANDLE,w.HANDLE,w.DWORD,ctypes.POINTER(P))
close_console=bind(kernel,"ClosePseudoConsole",None,P)

_SE_GROUP_ENABLED = 0x00000004
_LOOPBACK_CAPABILITY_SIDS = (
    "S-1-15-3-3",  # privateNetworkClientServer (local / loopback)
    "S-1-15-3-1",  # internetClient (required alongside loopback on Windows)
)


class SidAndAttributes(ctypes.Structure):
    _fields_=[("sid",P),("attributes",w.DWORD)]


def loopback_capability_sids():
    """Return the well-known Windows AppContainer capability SID strings used for optional loopback networking."""
    return _LOOPBACK_CAPABILITY_SIDS


class Startup(ctypes.Structure):
    _fields_=[("cb",w.DWORD),("reserved",P),("desktop",w.LPWSTR),("title",w.LPWSTR),
              ("x",w.DWORD),("y",w.DWORD),("width",w.DWORD),("height",w.DWORD),
              ("cols",w.DWORD),("rows",w.DWORD),("fill",w.DWORD),("flags",w.DWORD),
              ("show",w.WORD),("reserved_size",w.WORD),("reserved2",P),
              ("stdin",w.HANDLE),("stdout",w.HANDLE),("stderr",w.HANDLE)]


class ExtendedStartup(ctypes.Structure):
    _fields_=[("base",Startup),("attributes",P)]


class Capabilities(ctypes.Structure):
    _fields_=[("package",P),("capabilities",P),("count",w.DWORD),("reserved",w.DWORD)]


class ProcessInfo(ctypes.Structure):
    _fields_=[("process",w.HANDLE),("thread",w.HANDLE),("pid",w.DWORD),("tid",w.DWORD)]


create_process=bind(kernel,"CreateProcessW",w.BOOL,w.LPCWSTR,w.LPWSTR,P,P,w.BOOL,w.DWORD,P,w.LPCWSTR,
                    ctypes.POINTER(ExtendedStartup),ctypes.POINTER(ProcessInfo))


def check(value):
    if not value:
        raise ctypes.WinError(ctypes.get_last_error())


@contextmanager
def private_profile():
    name="GeminiOffice.Job."+uuid.uuid4().hex
    sid=P()
    status=create_profile(name,"Gemini Office job","Temporary isolated office program",None,0,ctypes.byref(sid))
    if status < 0:
        raise OSError(f"Windows 无法创建独立作业身份 0x{status&0xffffffff:08x}")
    body_exc=None
    try:
        text=P()
        check(sid_to_string(sid,ctypes.byref(text)))
        try:
            folder=P()
            status=get_folder(ctypes.wstring_at(text),ctypes.byref(folder))
            if status < 0:
                raise OSError(f"Windows 无法解析作业目录 0x{status&0xffffffff:08x}")
            try:
                base=Path(ctypes.wstring_at(folder))
            finally:
                free_string(folder)
        finally:
            free_local(text)
        # Only this freshly created package profile is ever removed by this module.
        yield sid,base
    except BaseException as exc:
        body_exc=exc
        raise
    finally:
        free_sid(sid)
        status=delete_profile(name)
        if status < 0 and body_exc is None:
            raise OSError(f"Windows 未确认临时作业配置清理 0x{status&0xffffffff:08x}")


def python_runtime(folder):
    """Copy only interpreter binaries and the standard library; user site hooks and settings stay outside."""
    base=Path(sys.base_prefix)
    version=f"python{sys.version_info.major}{sys.version_info.minor}"
    folder.mkdir()
    for src in [base/"python.exe",base/(version+".dll"),base/"python3.dll",*base.glob("vcruntime*.dll")]:
        shutil.copyfile(src,folder/src.name)
    native=folder/"DLLs"
    native.mkdir()
    for src in (base/"DLLs").iterdir():
        if src.is_file() and src.suffix.lower() in {".pyd",".dll"}:
            shutil.copyfile(src,native/src.name)
    library=base/"Lib"
    with zipfile.ZipFile(folder/(version+".zip"),"w",zipfile.ZIP_STORED) as data:
        for directory,entries,files in os.walk(library):
            entries[:]=[entry for entry in entries if entry not in {"site-packages","__pycache__","test","tests","idlelib","ensurepip"}]
            for name in files:
                src=Path(directory)/name
                if src.suffix==".py" and name not in {"sitecustomize.py","usercustomize.py"}:
                    data.write(src,src.relative_to(library).as_posix())
    (folder/(version+"._pth")).write_text(version+".zip\nDLLs\n",encoding="ascii")
    return folder/"python.exe"


def token_bytes(token,kind):
    length=w.DWORD()
    token_info(int(token),kind,None,0,ctypes.byref(length))
    if not length.value:
        raise ctypes.WinError(ctypes.get_last_error())
    buffer=ctypes.create_string_buffer(length.value)
    check(token_info(int(token),kind,buffer,length,ctypes.byref(length)))
    return buffer


def verify_token(process,expected_sid,*,expected_capabilities=0):
    token=win32security.OpenProcessToken(process,win32con.TOKEN_QUERY)
    try:
        isolated=w.DWORD.from_buffer(token_bytes(token,29)).value==1
        package=token_bytes(token,31)
        capabilities=w.DWORD.from_buffer(token_bytes(token,30)).value
        if not isolated or not equal_sid(P.from_buffer(package),expected_sid) or capabilities!=int(expected_capabilities):
            raise ValueError("作业令牌未满足独立身份及能力隔离条件")
    finally:
        token.Close()


@contextmanager
def private_console(stdout):
    reader,writer=os.pipe()
    console=P()
    try:
        status=create_console((28<<16)|100,msvcrt.get_osfhandle(reader),stdout,0,ctypes.byref(console))
        if status<0: raise OSError(f"Windows 未创建独立控制台 0x{status&0xffffffff:08x}")
        yield console
    finally:
        os.close(writer);os.close(reader)
        if console: close_console(console)


def _alloc_capability_array(sid_strings):
    allocated=[]
    try:
        arr=(SidAndAttributes*len(sid_strings))()
        for idx,sid_str in enumerate(sid_strings):
            ptr=P()
            check(string_to_sid(sid_str,ctypes.byref(ptr)))
            allocated.append(ptr)
            arr[idx].sid=ptr
            arr[idx].attributes=_SE_GROUP_ENABLED
        return arr,allocated
    except BaseException:
        for ptr in allocated:
            free_local(ptr)
        raise


def launch_suspended(sid,argv,env,cwd,stdin,stdout,console=None,*,stderr=None,job_children=False,redirect_console_io=False,allow_loopback=False):
    # The caller assigns the suspended process to its Windows Job before any code runs.
    # Ordinary Python helpers inherit the same AppContainer and bounded job tree.
    cap_array=None
    cap_ptrs=[]
    try:
        if allow_loopback:
            cap_array,cap_ptrs=_alloc_capability_array(_LOOPBACK_CAPABILITY_SIDS)
            caps=Capabilities(sid,ctypes.cast(cap_array,P),len(cap_ptrs),0)
        else:
            caps=Capabilities(sid,None,0,0)
        err_handle=stdout if stderr is None else stderr
        if stderr is None or stderr == stdout:
            handles=(w.HANDLE*2)(stdin,stdout)
        else:
            handles=(w.HANDLE*3)(stdin,stdout,err_handle)
        no_children=w.DWORD(1)
        pairs=[(0x20009,ctypes.byref(caps),ctypes.sizeof(caps))]
        if not job_children:
            pairs.append((0x2000e,ctypes.byref(no_children),ctypes.sizeof(no_children)))
        if console:
            pairs.append((0x20016,console,ctypes.sizeof(P)))
        redirect=not console or redirect_console_io
        if redirect:
            pairs.append((0x20002,ctypes.byref(handles),ctypes.sizeof(handles)))
        size=SIZE()
        init_list(None,len(pairs),0,ctypes.byref(size))
        if not size.value:
            raise ctypes.WinError(ctypes.get_last_error())
        attrs=ctypes.create_string_buffer(size.value)
        check(init_list(attrs,len(pairs),0,ctypes.byref(size)))
        try:
            for key,value,length in pairs:
                check(update(attrs,0,key,value,length,None,None))
            si=ExtendedStartup();si.base.cb=ctypes.sizeof(si);si.attributes=ctypes.addressof(attrs)
            if redirect:
                si.base.flags=0x101;si.base.stdin=stdin;si.base.stdout=stdout;si.base.stderr=err_handle
            cmd=ctypes.create_unicode_buffer(subprocess.list2cmdline([str(arg) for arg in argv]))
            block=ctypes.create_unicode_buffer("\0".join(f"{k}={v}" for k,v in sorted(env.items(),key=lambda kv:kv[0].upper()))+"\0\0")
            info=ProcessInfo()
            # The job has explicit pipes. A detached console program does not need to start a console-host child.
            flags=win32con.CREATE_SUSPENDED|win32con.CREATE_UNICODE_ENVIRONMENT|0x80000|(0 if console else 0x8)
            check(create_process(str(argv[0]),cmd,None,None,redirect,flags,block,str(cwd),ctypes.byref(si),ctypes.byref(info)))
            proc=pywintypes.HANDLE(info.process);thread=pywintypes.HANDLE(info.thread)
            try:
                verify_token(proc,sid,expected_capabilities=len(cap_ptrs))
            except BaseException:
                win32api.TerminateProcess(proc,1);thread.Close();proc.Close();raise
            return proc,thread,info.pid,info.tid
        finally:
            delete_list(attrs)
    finally:
        for ptr in cap_ptrs:
            free_local(ptr)
