"""Broker declared office files and run one program with a verified Windows AppContainer token."""
import json
import msvcrt
import os
import shutil
import stat
import tempfile
import threading
import time
import uuid
from contextlib import ExitStack, contextmanager, nullcontext
from pathlib import Path

import win32api
import win32con
import win32event
import win32file
import win32job
import win32process

from app_container import launch_suspended, private_console, private_profile
from project_space import (HIGH_SENSITIVITY_CREDENTIAL_DIRS, access_revision, global_skill_root,
                           is_blocked_reparse, is_controlled_skill_path, is_credential_path, is_full_access,
                           is_revision_downgraded, local_path, ordinary_path, workstation_mode)
from received_files import JOB_FILE_TYPES, explicit_office_file, explicit_output, is_document, named_file


MAX_FILE = 128 * 1024 * 1024
MAX_TOTAL = 256 * 1024 * 1024
FILE_READ_ATTRIBUTES = 0x80
OPEN_REPARSE_POINT = 0x00200000
BACKUP_SEMANTICS = 0x02000000
BASE = Path(__file__).resolve().parent.parent


def authorized(spec):
    stop_file = BASE / "desktop-stop.txt"
    try:
        stop_file.stat()
        return False
    except FileNotFoundError:
        pass
    except OSError:
        return False
    return is_full_access() and not is_revision_downgraded(spec["access_revision"], access_revision())


@contextmanager
def publishing_authority(spec):
    gate = win32event.CreateMutex(None,False,r"Local\GeminiOffice-DesktopHandoff")
    try:
        if win32event.WaitForSingleObject(gate,3500) not in (0,128):
            raise ValueError("本地权限正在变更")
        try:
            if not authorized(spec):
                raise ValueError("mode_changed：电脑权限已更改")
            yield
        finally:
            win32event.ReleaseMutex(gate)
    finally:
        gate.Close()


def office_name(name):
    if (not isinstance(name,str) or local_path(name).name != name or not is_document(name, JOB_FILE_TYPES)
            or name.lower() in {"credentials.json","credentials.txt","secrets.json","secrets.yaml","secrets.yml"}):
        raise ValueError("请指定普通办公文档文件名")
    return name


def _has_forbidden_dot_segment(path):
    return any(
        p.casefold() in HIGH_SENSITIVITY_CREDENTIAL_DIRS or p.casefold() == ".git"
        for p in path.parts
    )


def _is_verified_agents_skill_path(path, root=None):
    """True ONLY when path is a project_space-verified .agents/skills entry whose resolved
    target stays strictly inside workspace / controlled skill roots and never touches .ssh/.aws/.git."""
    if not isinstance(path, Path):
        return False
    low_parts = tuple(p.casefold() for p in path.parts)
    has_agents_skills = any(
        low_parts[i] == ".agents" and low_parts[i + 1] == "skills"
        for i in range(len(low_parts) - 1)
    )
    if not has_agents_skills or _has_forbidden_dot_segment(path):
        return False
    if not is_controlled_skill_path(path, root):
        return False
    try:
        resolved = path.resolve(strict=True)
        if _has_forbidden_dot_segment(resolved) or is_credential_path(resolved):
            return False
        ordinary_path(resolved)
        allowed_roots = [global_skill_root()]
        if root is not None:
            allowed_roots.append(Path(root).resolve())
        extra = os.environ.get("GEMINI_OFFICE_SKILL_ROOTS", "")
        for item in extra.split(os.pathsep):
            cleaned = item.strip()
            if cleaned:
                try:
                    p = Path(cleaned).resolve()
                    if p.is_dir():
                        allowed_roots.append(p)
                except OSError:
                    continue
        return any(resolved.is_relative_to(base) for base in allowed_roots)
    except (OSError, ValueError):
        return False


def broker_path(value, root, desktop, output=False):
    if not isinstance(value,str):
        raise ValueError("文件路径需要是文本")
    if not output and value.lower().startswith(("downloads:","desktop:","wechat:")):
        place,relative=value.split(":",1)
        path=named_file(place.lower(),relative.lstrip("/\\"),desktop,JOB_FILE_TYPES)
    else:
        norm_slash = value.strip().replace("\\", "/")
        if not output and norm_slash.startswith(("~/.gemini/skills/", "~/.agents/skills/")):
            path = global_skill_root() / norm_slash[2:]
        else:
            path = local_path(value)
            if not path.is_absolute():
                if ".." in path.parts: raise ValueError("请选择项目内文件或完整本机路径")
                path = root / path
    office_name(path.name)
    has_dot_part = any(part.startswith(".") for part in path.parts[1:])
    controlled_skill = (not output) and is_controlled_skill_path(path, root)
    allowed_agents_link = controlled_skill and _is_verified_agents_skill_path(path, root)
    if not path.is_absolute() or ".." in path.parts or (has_dot_part and not controlled_skill):
        raise ValueError("作业文件需要普通本机路径")
    if _has_forbidden_dot_segment(path):
        raise ValueError("作业文件不能访问敏感凭证或 .git 目录")
    resolved_target = ordinary_path(path)
    if resolved_target != path and not allowed_agents_link:
        raise ValueError("作业文件目录含有重定向")
    locations=("SystemRoot","ProgramFiles","ProgramFiles(x86)","ProgramData","LOCALAPPDATA","APPDATA")
    temp_root = Path(tempfile.gettempdir()).resolve()
    check_paths = (path, resolved_target) if resolved_target != path else (path,)
    for candidate in check_paths:
        if any(
            candidate.is_relative_to(Path(os.environ[k]).resolve())
            and not (controlled_skill and k == "LOCALAPPDATA" and candidate.is_relative_to(temp_root))
            for k in locations if os.environ.get(k)
        ):
            raise ValueError("请选择用户的普通文档目录")
    if output:
        return explicit_output(str(path), root=root)
    if controlled_skill:
        resolved = path.resolve(strict=True)
        if _has_forbidden_dot_segment(resolved) or is_credential_path(resolved):
            raise ValueError("技能文件不能指向敏感凭证或 .git 目录")
        info = resolved.lstat()
        if not stat.S_ISREG(info.st_mode) or is_blocked_reparse(info):
            raise ValueError("技能文件需要是普通本机文件")
        return resolved
    return explicit_office_file(str(path), JOB_FILE_TYPES, root=root)


@contextmanager
def stable_directory_chain(directory):
    with ExitStack() as handles:
        for path in reversed((directory,*directory.parents)):
            if path == Path(path.anchor): continue
            h=win32file.CreateFile(str(path),FILE_READ_ATTRIBUTES,win32con.FILE_SHARE_READ|win32con.FILE_SHARE_WRITE,
                                   None,win32con.OPEN_EXISTING,BACKUP_SEMANTICS|OPEN_REPARSE_POINT,None)
            handles.callback(h.Close)
            info=win32file.GetFileInformationByHandle(h)
            if not info[0] & stat.FILE_ATTRIBUTE_DIRECTORY or (
                info[0] & stat.FILE_ATTRIBUTE_REPARSE_POINT and is_blocked_reparse(os.lstat(path))
            ):
                raise ValueError("作业目录已发生变化")
        yield


def copy_document(src,dst,remaining,*,root=None):
    target_src = src
    if _is_verified_agents_skill_path(src, root):
        resolved_src = src.resolve(strict=True)
        if _has_forbidden_dot_segment(resolved_src) or is_credential_path(resolved_src):
            raise ValueError("技能文件不能指向敏感凭证或 .git 目录")
        ordinary_path(resolved_src)
        target_src = resolved_src
    with stable_directory_chain(target_src.parent):
        h=win32file.CreateFile(str(target_src),win32con.GENERIC_READ,win32con.FILE_SHARE_READ,None,
                               win32con.OPEN_EXISTING,OPEN_REPARSE_POINT,None)
        try:
            info=win32file.GetFileInformationByHandle(h)
            final=win32file.GetFinalPathNameByHandle(h,0)
            blocked_reparse = bool(info[0] & stat.FILE_ATTRIBUTE_REPARSE_POINT) and is_blocked_reparse(os.lstat(target_src))
            if (Path(final.removeprefix("\\\\?\\"))!=target_src or info[7]!=1 or blocked_reparse or
                    info[0] & (stat.FILE_ATTRIBUTE_DIRECTORY|stat.FILE_ATTRIBUTE_SYSTEM|stat.FILE_ATTRIBUTE_HIDDEN)):
                raise ValueError("请选择单一普通文件，路径和文件身份必须一致")
            size=(info[5]<<32)|info[6]
            if size>min(MAX_FILE,remaining): raise ValueError("本次声明文件超过作业容量")
            with dst.open("xb") as out:
                while data:=win32file.ReadFile(h,1024*1024)[1]:
                    out.write(data)
                if out.tell()!=size: raise ValueError("文件长度已变化")
            return size
        finally:
            h.Close()


def prepare(args,python,root,desktop,folder,command=None):
    if args.get("interactive") or args.get("action","start")!="start":
        raise ValueError("此批量脚本使用非交互式入口")
    language="cli" if command is not None else args.get("language","python" if python else "powershell")
    if command is None and language not in ({"python"} if python else {"python","powershell"}):
        raise ValueError("请选择 python 或 powershell")
    script=args.get("script")
    if command is not None:
        local_path(command[0])
        if script is not None or "language" in args:
            raise ValueError("请选择 argv 或脚本正文")
    elif not python and "argv" in args:
        argv=args["argv"]
        if script is not None or not isinstance(argv,list) or len(argv)!=3 or not all(isinstance(x,str) for x in argv):
            raise ValueError("使用 language 和 script，或 python -c / powershell -Command")
        language={"python":"python","python.exe":"python","powershell":"powershell","powershell.exe":"powershell"}.get(argv[0].casefold())
        if (language,argv[1].casefold()) not in {("python","-c"),("powershell","-command")}:
            raise ValueError("此入口支持 Python 和 PowerShell 脚本")
        script=argv[2]
    if command is None and (not isinstance(script,str) or not 1<=len(script)<=65000): raise ValueError("请提供 1–65000 字符的脚本")
    inputs,outputs=args.get("inputs",[]),args.get("outputs",[])
    if not isinstance(inputs,list) or len(inputs)>16 or not isinstance(outputs,list) or len(outputs)>16:
        raise ValueError("最多 16 份输入及成品")
    outputs=list(map(office_name,outputs))
    if len(set(n.casefold() for n in outputs))!=len(outputs): raise ValueError("成品名称重复")
    input_names=list(inputs)
    destination=str(broker_path(args["output_path"],root,desktop,True)) if args.get("output_path") else None
    if destination and sum(Path(name).suffix.casefold()==Path(destination).suffix.casefold() for name in outputs)!=1:
        raise ValueError("另存目标需要一份扩展名对应的声明成品")
    if command is not None:
        for token in command[1:]:
            value=token.partition("=")[2] if token.startswith("--") and "=" in token else token
            if value in input_names or value in outputs or value==destination or Path(value).suffix.lower() not in JOB_FILE_TYPES:
                continue
            try:
                path=local_path(value)
            except ValueError:
                continue
            if (root/path).is_file():
                input_names.append(value)
        if len(input_names)>16:
            raise ValueError("最多 16 份输入文件")
    inputs=[str(broker_path(v,root,desktop)) for v in input_names]
    if type(args.get("overwrite",False)) is not bool: raise ValueError("overwrite 需要布尔值")
    request=folder/"request.json"
    revision=access_revision()
    if request.is_file():
        stored=json.loads(request.read_text("utf8"))["spec"]
        if not stored.get("isolated_program"): raise ValueError("该编号已用于其他运行方式")
        revision=stored["access_revision"]
    spec={"target":"office:"+language,"argv":command or [],"isolated_program":language,
          "inputs":inputs,"outputs":outputs,"output_path":destination,"overwrite":args.get("overwrite",False),
          "access_revision":revision}
    if command is None:
        spec["script"]=script
    else:
        spec["input_names"]=input_names
    return spec


def staged_command(spec, inputs, dest):
    """Resolve named file operands while preserving each native argument and its order."""
    paths={}
    for raw,source,staged in zip(spec["input_names"],spec["inputs"],inputs):
        paths[os.path.normcase(raw)]=paths[os.path.normcase(source)]=staged
    names=[Path(source).name.casefold() for source in spec["inputs"]]
    paths.update({name:staged for name,staged in zip(names,inputs) if names.count(name)==1})
    if spec["output_path"]:
        output=Path(spec["output_path"])
        name=next(n for n in spec["outputs"] if Path(n).suffix.casefold()==output.suffix.casefold())
        paths[os.path.normcase(str(output))]=str(dest/name)
    argv=[spec["argv"][0]]
    for arg in spec["argv"][1:]:
        option,separator,value=arg.partition("=") if arg.startswith("--") and "=" in arg else ("","",arg)
        key=os.path.normcase(value)
        absolute=os.path.normpath(os.path.join(spec["directory"],key))
        argv.append(option+separator+paths.get(key,paths.get(os.path.normcase(absolute),value)))
    return argv


def supervise_isolated(folder,spec,output,save,*,parent_cancelled=lambda force=False: False):
    start=time.monotonic()
    def stopped():
        return (folder/"cancel").exists() or parent_cancelled() or not authorized(spec)
    if stopped():
        save("cancelled",reason="mode_changed_or_cancelled")
        return
    phase="cancelled"
    receipt={"isolation":"windows_appcontainer","capabilities":0}
    with private_profile() as (sid,base), ExitStack() as scope:
        work=base/"LocalState"/"work"
        work.mkdir(parents=True)
        dest=work/"outputs"
        dest.mkdir()
        inputs=[]
        remaining=MAX_TOTAL
        for index,name in enumerate(spec["inputs"]):
            sub=work/"inputs"/str(index)
            sub.mkdir(parents=True)
            src=Path(name)
            staged=sub/src.name
            remaining-=copy_document(src,staged,remaining)
            inputs.append(str(staged))
        system=Path(os.environ["SystemRoot"])
        env={"SystemRoot":str(system),"WINDIR":str(system),"SystemDrive":system.drive,"PATH":str(system/"System32"),
             "TEMP":str(work),"TMP":str(work),"USERPROFILE":str(work),"APPDATA":str(work),"LOCALAPPDATA":str(work),
             "GEMINI_INPUTS":json.dumps(inputs,ensure_ascii=False),"GEMINI_OUTPUT_DIR":str(dest)}
        shell=spec["isolated_program"]=="powershell"
        if spec["isolated_program"]=="cli":
            argv=staged_command(spec,inputs,dest)
            env["PATH"]=str(Path(argv[0]).parent)+os.pathsep+env["PATH"]
        elif shell:
            exe=system/"System32/WindowsPowerShell/v1.0/powershell.exe"
            env["PSModulePath"]=str(exe.parent/"Modules")
            ps_script = spec["script"].replace("\r\n", "\n")
            if len(ps_script) > 16384:
                ps_source = work / "program.ps1"
                ps_source.write_text(ps_script + "\n", encoding="utf-8-sig", newline="\n")
                argv=[exe,"-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",ps_source]
            else:
                argv=[exe,"-NoLogo","-NoProfile","-NonInteractive","-Command",spec["script"]]
        else:
            from office_python_env import RUN_OFFICE_FILE, managed_runtime
            env.update(OPENBLAS_NUM_THREADS="1",OMP_NUM_THREADS="1",MKL_NUM_THREADS="1")
            exe,receipt["python_runtime"]=managed_runtime()
            source=work/"program.py"
            source.write_text(spec["script"].replace("\r\n", "\n"),encoding="utf8",newline="\n")
            argv=[exe,"-I","-B","-u","-X","utf8","-c",RUN_OFFICE_FILE,source]
        job=win32job.CreateJobObject(None,"GeminiOffice.Program."+uuid.uuid4().hex)
        scope.callback(job.Close)
        limits=win32job.QueryInformationJobObject(job,win32job.JobObjectExtendedLimitInformation)
        limits["BasicLimitInformation"].update(ActiveProcessLimit=8,LimitFlags=win32job.JOB_OBJECT_LIMIT_ACTIVE_PROCESS|
                win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE|win32job.JOB_OBJECT_LIMIT_PROCESS_MEMORY|win32job.JOB_OBJECT_LIMIT_JOB_MEMORY)
        limits["ProcessMemoryLimit"]=768*1024*1024
        limits["JobMemoryLimit"]=1024*1024*1024
        win32job.SetInformationJobObject(job,win32job.JobObjectExtendedLimitInformation,limits)
        r,w=os.pipe()
        reader=os.fdopen(r,"rb",buffering=0)
        drain=threading.Thread(target=output.read,args=(reader,folder/"output.log"),daemon=True)
        drain.start()
        scope.callback(drain.join,3)
        with os.fdopen(w,"wb",buffering=0) as writer,open(os.devnull,"rb") as inp:
            a,b=msvcrt.get_osfhandle(inp.fileno()),msvcrt.get_osfhandle(writer.fileno())
            os.set_handle_inheritable(a,True)
            os.set_handle_inheritable(b,True)
            # The pseudoconsole's display repaint sequences are separate from the
            # program's actual stdout and stderr. Only the latter belong in the log.
            display=scope.enter_context(open(os.devnull,"wb",buffering=0)) if shell else None
            with (private_console(msvcrt.get_osfhandle(display.fileno())) if shell else nullcontext()) as console:
                # Windows PowerShell needs a console to start in this token, but its
                # stdout and stderr must use the inherited pipe for short commands.
                proc,thread,pid,_=launch_suspended(sid,argv,env,dest,a,b,console,job_children=not shell,redirect_console_io=shell)
                try:
                    win32job.AssignProcessToJobObject(job,proc)
                    with publishing_authority(spec):
                        if (folder/"cancel").exists() or parent_cancelled(force=True):
                            save("cancelled",**receipt)
                            return
                        win32process.ResumeThread(thread)
                    receipt.update(pid=pid,token_verified=True)
                    save("running",**receipt)
                    last=start
                    while win32job.QueryInformationJobObject(job,win32job.JobObjectBasicAccountingInformation)["ActiveProcesses"]:
                        time.sleep(0.05)
                        now=time.monotonic()
                        if stopped(): break
                        if now-start >= spec["timeout_seconds"]:
                            phase="timed_out"
                            break
                        if now-last>=1:
                            save("running",**receipt)
                            last=now
                    else:
                        receipt["exit_code"]=win32process.GetExitCodeProcess(proc)
                        phase="passed" if receipt["exit_code"]==0 else "failed"
                finally:
                    win32job.TerminateJobObject(job,1)
                    win32event.WaitForSingleObject(proc,3000)
                    thread.Close()
                    proc.Close()
        drain.join(3)
        if stopped(): phase="cancelled"
        if phase=="passed" and spec["outputs"]:
            from program_jobs import verified_outputs
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                artifacts=Path(tmp)/"artifacts"
                artifacts.mkdir()
                remaining=MAX_TOTAL
                for name in spec["outputs"]:
                    remaining-=copy_document(dest/name,artifacts/name,remaining)
                receipt["files"]=verified_outputs(artifacts,spec["outputs"])
                with publishing_authority(spec):
                    if (folder/"cancel").exists() or parent_cancelled(force=True): phase="cancelled"
                    else: artifacts.rename(folder/"verified-files")
    save(phase,**receipt)
