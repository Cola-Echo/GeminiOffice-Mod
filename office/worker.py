"""Job receipts survive page reloads. Only the local service can publish its files."""
import ctypes
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import uuid
from collections import OrderedDict
from contextlib import closing, ExitStack
from pathlib import Path
from threading import Lock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from reports import SPREADSHEETS, build, checked, digest, input_path, inspect, normalize_recipe, pageable_result, resolved, validate_doc_name
from job_lock import Busy, locked
from received_files import allowed_named_output, recent_files
from record_lookup import lookup_records
from record_flow import resolve_record
from web_form import form_batch
from project_space import (binding_file, canonical_path_locks, current_root, folder_key,
                           folder_scope, job_scope, ordinary_write_path, path_access_scope,
                           project_context, resolve_work_paths, state_directory)


def desktop_folder():
    override=os.getenv("GEMINI_OFFICE_DESKTOP")
    if override:
        return Path(override).resolve()
    buf=ctypes.create_unicode_buffer(32768)
    checked(ctypes.windll.shell32.SHGetFolderPathW(None,0x10,None,0,buf)==0,"Windows 未返回桌面路径")
    return Path(buf.value).resolve()


DESKTOP = desktop_folder()
_INITIAL_STATE = state_directory()
STATE = _INITIAL_STATE


def now():
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def state_dir():
    base = state_directory() if STATE == _INITIAL_STATE else STATE
    root = current_root.get()
    return base / ".projects" / folder_key(root) if root is not None else base


def job_root(job):
    checked(isinstance(job,str) and re.fullmatch(r"[\w-]{1,64}",job) and not Path(job).is_reserved(),"job_id 使用 1–64 个汉字、字母、数字、下划线或短横线")
    return state_dir()/job


def read_json(file):
    return json.loads(file.read_text(encoding="utf-8"))


def atomic_json(file,data):
    file.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile("w",encoding="utf-8",dir=file.parent,delete=False,suffix=".tmp") as out:
        tmp=Path(out.name)
        try:
            json.dump(data,out,ensure_ascii=False,separators=(",",":"),allow_nan=False)
            out.flush()
            os.fsync(out.fileno())
        except BaseException:
            out.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        for attempt in range(6):
            try:
                os.replace(tmp,file)
                break
            except PermissionError as exc:
                if attempt == 5 or exc.winerror not in (5,32,33):
                    raise
                time.sleep(0.015 * (attempt + 1))
    finally:
        tmp.unlink(missing_ok=True)


def canonical_digest(value):
    raw=json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(",",":"),allow_nan=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def output_dir(recipe,job):
    parent=resolved(recipe["output_parent"],DESKTOP) if recipe.get("output_parent") else (current_root.get() or DESKTOP)/"Gemini办公成果"
    return resolved(str(parent/job),DESKTOP)


def check_receipt(record):
    base=Path(record["folder"])
    changed=[]
    for item in record["outputs"]:
        p=resolved(str(base/item["filename"]),DESKTOP)
        if not p.is_file() or p.stat().st_size!=item["bytes"] or digest(p)!=item["sha256"]:
            changed.append(item["filename"])
    return changed


def public(record,verify=False):
    result={k:record[k] for k in ("job_id","phase","updated","folder","row_counts","template_summary","error") if k in record}
    if "outputs" in record and record["phase"] in ("verified","publishing"):
        result["files"]=[{**item,"path":str(Path(record["folder"])/item["filename"])} for item in record["outputs"]]
        if verify and record["phase"]=="verified":
            changed=check_receipt(record)
            if changed:
                result.update(phase="output_changed",changed=changed,help="成品已变更或移走；现有版本受保护，可用新 job_id 生成另一份")
    return result


def save(root,record,phase,**extra):
    record.update(extra,phase=phase,updated=now())
    atomic_json(root/"report.json",record)


def _stat_sig(path):
    try:
        st = path.stat()
        return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
    except OSError:
        return None


def _copy_and_hash(src, dst):
    hasher = hashlib.sha256()
    total = 0
    with src.open("rb") as inp, dst.open("wb") as out:
        while True:
            chunk = inp.read(131072)
            if not chunk:
                break
            out.write(chunk)
            hasher.update(chunk)
            total += len(chunk)
    return hasher.hexdigest(), total


def run_report(job,recipe=None,delivery=None,*,defer_readback=False):
    root=job_root(job)
    with locked(root):
        path=root/"report.json"
        old=read_json(path) if path.exists() else {}
        if recipe is None:
            checked(bool(old),"没有这项报表作业。一般桌面任务请查看 office.status 的下一步记录")
            if old["phase"]=="verified":
                stored=old.get("delivery")
                recipe_key=canonical_digest(old["recipe"])
                checked((stored["signature"]==old["signature"] and stored["recipe_key"]==recipe_key) if stored
                        else old["signature"]==recipe_key,"无法核实原作业配方，请先查看状态")
                return {**public(old,True),"reused":True}
            recipe=old["recipe"]
            if old.get("delivery"):
                prior = old["delivery"]
                _,recipe,delivery = prepare_delivery({**recipe,"job_id":job,
                    **({"output_path":prior["output_path"]} if prior.get("output_path") else {})})
        sig=delivery["signature"] if delivery else canonical_digest(recipe)
        matches=not old or old["signature"]==sig
        if old and delivery:
            matches=delivery_matches(root,old,delivery)
        if old and not matches:
            checked(old["phase"]=="needs_input" and not Path(old["folder"]).exists(),"该 job_id 已有不同的任务定义。请先查看状态，新版本使用新的 job_id")
        elif old and old["phase"]=="verified":
            return {**public(old,True),"reused":True}
        dest=output_dir(recipe,job)
        if old.get("phase")=="publishing" and dest.is_dir() and not check_receipt(old):
            save(root,old,"verified")
            return {**public(old,True),"recovered":True}
        if isinstance(recipe.get("summary"), dict) and recipe["summary"].get("require_single_sheet"):
            conflicts = [Path(target).name for target in delivery["targets"] if Path(target).exists()]
            checked(not conflicts, "交付目录已有同名文件，请明确新名称：" + "、".join(conflicts))
        checked(not dest.exists(),f"目标已存在，已保留原内容。请选择新 job_id：{dest}")
        record={"job_id":job,"signature":sig,"recipe":recipe,"folder":str(dest)}
        if delivery:
            record["delivery"]=delivery
        save(root,record,"working")
        expected_excel=None
        try:
            dest.parent.mkdir(parents=True,exist_ok=True)
            # Build and verify all files before a single same-volume rename.
            with tempfile.TemporaryDirectory(prefix=".gemini-office-",dir=dest.parent) as temporary:
                staging=Path(temporary)/"ready"
                staging.mkdir()
                if "template_fill" in recipe:
                    from template_fill import fill_template
                    built=fill_template(recipe["template_fill"],DESKTOP,staging)
                else:
                    built=build(recipe,DESKTOP,staging,defer_readback=defer_readback)
                    expected_excel=built.pop("_expected_excel",None)
                    if delivery:
                        built_versions={os.path.normcase(src["path"]):src["sha256"] for src in built["sources"] if src.get("path")}
                        checked(built_versions==delivery["versions"],"输入文件在配方核对与生成之间已变化，请重新核对原文件")
                save(root,record,"publishing",**built)
                staging.rename(dest)
            save(root,record,"verified")
            if defer_readback:
                out=public(record,False)
                fresh_stats={}
                for item in record.get("outputs",[]):
                    p=dest/item["filename"]
                    sig_stat=_stat_sig(p)
                    if sig_stat is not None:
                        fresh_stats[os.path.normcase(str(p))]=(sig_stat,item["sha256"])
                out["_fresh_stats"]=fresh_stats
                if expected_excel:
                    out["_expected_excel"]=expected_excel
                return out
            return public(record,True)
        except Exception as e:
            if record["phase"]=="publishing" and dest.exists():
                raise
            save(root,record,"needs_input",error=str(e)[:650])
            return public(record)


def publication_path(value):
    try:
        return resolved(value, DESKTOP)
    except ValueError:
        if current_root.get() is None or not isinstance(value,str) or not Path(value).is_absolute():
            raise
        return allowed_named_output(current_root.get(), value)


def normalize_report_destinations(args):
    outputs = {k:v for k,v in args.items() if k in ("summary","xlsx","docx","pptx") and isinstance(v, dict)}
    absolute = {k:v["filename"] for k,v in outputs.items()
                if isinstance(v.get("filename"), str) and Path(v["filename"]).is_absolute()}
    if not absolute:
        return args
    root = current_root.get()
    checked(root is not None and len(absolute) == len(outputs),
            "filename 可填文件名，并用 output_path 指定发布目录；完整路径须全部指向已绑定项目")
    paths = {k:publication_path(v) for k,v in absolute.items()}
    parents = {p.parent for p in paths.values()}
    checked(len(parents) == 1 and all(p.is_relative_to(root) and ".." not in Path(absolute[k]).parts for k,p in paths.items()),
            "请将本次成品指定到同一个已绑定项目目录，或分别用 publish 发布")
    parent = parents.pop()
    explicit = args.get("output_path") or args.get("output_dir")
    if explicit:
        dest = publication_path(explicit)
        checked(dest == parent or (len(paths) == 1 and dest in paths.values()), "filename 与 output_path 指向不同位置")
    result = {**args, "output_path": explicit or str(parent)}
    for k,path in paths.items():
        result[k] = {**outputs[k], "filename": path.name}
    return result


def prepare_delivery(args, recorded_sources=None):
    """Canonical identity shared by direct delivery, batch preflight and legacy replay."""
    args=normalize_report_destinations(normalize_recipe(args))
    allowed={"job_id","output_path","output_dir","overwrite","output_parent","summary","sources","queries","engine","xlsx","docx","pptx"}
    checked(not args.keys()-allowed,"报表参数包含未知字段："+", ".join(sorted(args.keys()-allowed)))
    summary = args.get("summary")
    if isinstance(summary, dict) and "require_single_sheet" in summary:
        checked(type(summary["require_single_sheet"]) is bool, "require_single_sheet 需要布尔值")
        if summary["require_single_sheet"]:
            checked(isinstance(args.get("docx"), dict) and summary.get("allow_partial") is True
                    and not any(args.get(k) for k in ("xlsx", "sources", "queries", "engine", "output_parent"))
                    and (args.get("output_path") or args.get("output_dir")),
                    "单表双文件交付需要金额汇总、允许标明待核项、Word 简报与发布目录")
            root = current_root.get()
            checked(root is not None, "单表交付需要已绑定的项目")
            key = folder_key(root)
            record = binding_file(key[:20])
            binding = json.loads(record.read_text(encoding="utf-8")) if record.is_file() else {}
            checked(binding.get("key") == key and binding.get("root") == str(root), "请先绑定本次输出项目")
            checked(isinstance(summary.get("path"), str), "单表交付需要明确的源工作簿")
            source = input_path(summary["path"], DESKTOP).resolve()
            checked(source.is_relative_to(root) and source.suffix.lower() == ".xlsx" and source.is_file(),
                    "单表交付要求项目内存在点名的 XLSX")
            validate_doc_name(summary.get("filename"), ".xlsx")
            validate_doc_name(args["docx"].get("filename"), ".docx")
            checked(not args.get("overwrite") and all(publication_path(args[k]) == root
                    for k in ("output_path", "output_dir") if args.get(k)),
                    "单表交付仅发布到已绑定项目，且不能覆盖已有文件")
    if args.get("output_dir"):
        if args.get("output_path"):
            checked(publication_path(args["output_path"])==publication_path(args["output_dir"]),"output_dir 与 output_path 目标不同")
        args["output_path"]=args.pop("output_dir")
    if "overwrite" in args:
        checked(args.get("output_path") and type(args["overwrite"]) is bool,"overwrite 需要与 output_path 同传")
    recipe={k:v for k,v in args.items() if k not in ("job_id","output_path","overwrite")}
    versions={}
    saved={os.path.normcase(s["path"]):s.get("sha256") for s in (recorded_sources or []) if s.get("path")}
    bindings=[*recipe.get("sources",[])]
    if isinstance(recipe.get("summary"),dict):
        bindings.append(recipe["summary"])
    for source in bindings:
        if "path" not in source: continue
        path=input_path(source["path"],DESKTOP)
        source["path"]=str(path)
        key=os.path.normcase(path)
        if key not in versions:
            versions[key]=saved.get(key) if recorded_sources is not None else digest(path) if path.is_file() else None
    if recipe.get("output_parent"):
        recipe["output_parent"]=str(resolved(recipe["output_parent"], DESKTOP))
    target=None
    targets=[]
    if args.get("output_path"):
        target=publication_path(args["output_path"])
        directory=target.is_dir() or not (target.exists() or target.suffix)
        for kind in ("summary","xlsx","docx","pptx"):
            spec=recipe.get(kind)
            if isinstance(spec,dict) and isinstance(spec.get("filename"),str):
                targets.append(os.path.normcase(target/spec["filename"] if directory else target))
    recipe_key=canonical_digest(recipe)
    sig=canonical_digest({"version":2,"recipe":recipe_key,"sources":versions,"targets":targets})
    identity={"signature":sig,"recipe_key":recipe_key,"versions":versions,"targets":targets,
              "output_path":str(target) if target else None}
    if "job_id" not in args or args["job_id"] in ("",None):
        args["job_id"]="job_"+sig[:24]
    return args,recipe,identity


def delivery_matches(root, old, identity):
    if any(version is None for version in identity["versions"].values()):
        return False
    if old.get("delivery"):
        return old["signature"]==identity["signature"]
    if "template_fill" in old.get("recipe",{}):
        return False
    # Raw recipes, verified source hashes and separate publication journals predate v2.
    _,_,legacy=prepare_delivery(old["recipe"], recorded_sources=old.get("sources",[]))
    if legacy["recipe_key"]!=identity["recipe_key"] or legacy["versions"]!=identity["versions"]:
        return False
    if not identity["targets"]:
        return True
    prior_targets={os.path.normcase(p["path"]) for file in (root/"publications").glob("*.json")
                   for p in [read_json(file)] if isinstance(p.get("path"),str)}
    return all(p in prior_targets for p in identity["targets"])


class PublicationConflict(ValueError):
    def __init__(self, message, item):
        super().__init__(message)
        self.filename = item["filename"]
        self.source_sha256 = item["sha256"]


def publish_file(args,*,fresh_stats=None,defer_final_digest=False):
    job = args["job_id"]
    root = job_root(job)
    dest = publication_path(args["output_path"])
    overwrite = args.get("overwrite", False)
    checked(type(overwrite) is bool, "overwrite 需要布尔值")
    record = read_json(root / "report.json")
    checked(record["phase"] == "verified", "作业还没有已经核验的成品")
    choices = [item for item in record["outputs"] if Path(item["filename"]).suffix.lower() == dest.suffix.lower()
               and ("filename" not in args or item["filename"] == args["filename"])]
    checked(len(choices) == 1, "请指定回执中的唯一 filename，并使用同类型的目标文件扩展名")
    item = choices[0]
    source = resolved(str(Path(record["folder"]) / item["filename"]), DESKTOP)
    wanted = item["sha256"]
    source_fresh = False
    if fresh_stats:
        cached = fresh_stats.get(os.path.normcase(str(source)))
        if cached is not None and cached[1] == wanted and cached[0] == _stat_sig(source):
            source_fresh = True
    checked(source.is_file() and (source_fresh or digest(source) == wanted), "作业中的原始成品已改变，请先核对任务")
    key = folder_key(dest)
    journal = root / "publications" / (key + ".json")
    with canonical_path_locks([dest], lock_fn=locked, wait_seconds=12.0, busy_message="目标文件正在发布，请稍后重试"):
        prior = read_json(journal) if journal.is_file() else {}
        current = digest(dest) if dest.is_file() else None
        ticket = {"job_id":job, "filename":item["filename"], "path":str(dest), "sha256":wanted}
        if prior.get("backup"):
            ticket["backup"] = prior["backup"]
        if current == wanted:
            ticket["phase"] = "verified"
            if prior.get("phase") != "verified":
                atomic_json(journal, ticket)
            return {**ticket, "reused":True}
        if prior.get("phase") == "verified":
            raise PublicationConflict("发布后的文件已被编辑或移走，请使用新的输出位置或新 job_id", item)
        if current and not overwrite:
            message = "同名文件已存在。明确更新时传 overwrite:true，可在回执中取得旧版备份"
            if prior.get("phase") != "publishing":
                # A conflict has no verified destination digest. Keep the source digest distinct.
                atomic_json(journal, {"job_id":job, "filename":item["filename"], "path":str(dest),
                                      "phase":"conflict", "source_sha256":wanted, "error":message})
            raise PublicationConflict(message, item)
        if prior.get("phase") == "publishing" and (prior["previous"] != current or prior["sha256"] != wanted):
            raise PublicationConflict("上次发布后目标已改变，请先核对已有文件", item)
        dest.parent.mkdir(parents=True, exist_ok=True)
        from file_ops import _attach_prewrite_after_snapshot, _save_prewrite_bak_checkpoint
        ckpt_id, _ = _save_prewrite_bak_checkpoint(dest, args, reason="deliver_publish", record_create=True)
        if current and not ticket.get("backup"):
            backup_dir = dest.parent / ".gemini-office-backups"
            checked(backup_dir.resolve().parent == dest.parent and backup_dir.resolve() == backup_dir, "备份目录指向其他位置")
            backup_dir.mkdir(exist_ok=True)
            ticket["backup"] = str(backup_dir / (uuid.uuid4().hex + dest.suffix))
        with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=".gemini-publish-", suffix=".tmp", delete=False) as out:
            staged = Path(out.name)
        try:
            copied_sha, copied_size = _copy_and_hash(source, staged)
            checked(copied_sha == wanted, "成品复制核验失败")
            atomic_json(journal, {**ticket, "phase":"publishing", "previous":current})
            if current:
                checked(dest.is_file() and digest(dest) == current, "发布期间目标文件已变化，请核对版本")
                # ReplaceFileW commits the old-file backup and the verified replacement together.
                replace = ctypes.WinDLL("kernel32", use_last_error=True).ReplaceFileW
                replace.argtypes = [ctypes.c_wchar_p]*3 + [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p]
                if not replace(str(dest), str(staged), ticket["backup"], 0, None, None):
                    raise ctypes.WinError(ctypes.get_last_error())
            else:
                staged.rename(dest)  # Windows refuses to replace a file created since the check.
            if defer_final_digest:
                checked(dest.is_file() and dest.stat().st_size == copied_size, "发布后文件已变化，请先核对现有版本")
            else:
                checked(digest(dest) == wanted, "发布后文件已变化，请先核对现有版本")
            ticket["phase"] = "verified"
            if ckpt_id:
                ticket["checkpoint_id"] = ckpt_id
                if copied_size <= 512 * 1024:
                    _attach_prewrite_after_snapshot(ckpt_id, dest, dest.read_bytes(), wanted)
            atomic_json(journal, ticket)
            return ticket
        finally:
            staged.unlink(missing_ok=True)


def publish_report_outputs(op, args, report, *, fresh_stats=None, defer_final_digest=False):
    try:
        dest = publication_path(args["output_path"])
        if dest.is_dir() or (not dest.exists() and not dest.suffix):
            targets = [(str(dest / item["filename"]), item["filename"]) for item in report["files"]]
        else:
            targets = [(str(dest), args.get("filename"))]
    except (ValueError, OSError) as err:
        receipts = [{"phase":"publication_pending", "path":args["output_path"], "error":str(err)[:700]}]
    else:
        receipts = []
        for target, filename in targets:
            publication = {"job_id":report["job_id"], "output_path":target, "overwrite":args.get("overwrite", False)}
            if filename:
                publication["filename"] = filename
            try:
                receipts.append(publish_file(publication, fresh_stats=fresh_stats, defer_final_digest=defer_final_digest))
            except (Busy, OSError, ValueError) as err:
                receipt = {"path":target, "phase":"publication_pending", "error":str(err)[:700]}
                if filename:
                    receipt["filename"] = filename
                if isinstance(err, PublicationConflict):
                    receipt.update(phase="conflict", filename=err.filename, source_sha256=err.source_sha256)
                receipts.append(receipt)
    if len(receipts) == 1:
        report["publication"] = receipts[0]
        if receipts[0].get("checkpoint_id"):
            report["checkpoint_id"] = receipts[0]["checkpoint_id"]
    else:
        report["publications"] = receipts
        cp_ids = [r["checkpoint_id"] for r in receipts if r.get("checkpoint_id")]
        if cp_ids:
            report["checkpoint_id"] = cp_ids[-1]
    errors = [receipt for receipt in receipts if receipt["phase"] != "verified"]
    if errors:
        report.update(ok=False, phase="publication_pending", error=errors[0]["error"],
                      next=f"请根据各文件回执处理失败项，再用同一 job_id 和原报表参数调用 office.{op}。"
                           "已发布的文件会核验并复用，也可更改 output_path 另存。")


def checkpoint(args):
    job=args["job_id"]
    root=job_root(job)
    with locked(root):
        note={"job_id":job,"updated":now(),"state":args["state"],"goal":args["goal"][:2000],
              "completed":args.get("completed","")[:4000],"next":args.get("next","")[:2000]}
        atomic_json(root/"note.json",note)
        return {"saved":True,"checkpoint":note}


def status(args):
    job=args.get("job_id")
    if not job:
        state = state_dir()
        if not state.exists():
            return {"jobs":[]}
        entries=[]
        for root in state.iterdir():
            if not root.is_dir() or root.name.startswith("."):
                continue
            latest=None
            for name in ("report.json","note.json"):
                path=root/name
                try:
                    stamp=path.stat().st_mtime_ns
                except OSError:
                    continue
                if latest is None or stamp>latest[0]:
                    latest=(stamp,path)
            if latest:
                entries.append(latest)
        entries.sort(key=lambda entry:entry[0],reverse=True)
        jobs=[]
        for _,path in entries:
            try:
                data=read_json(path)
                jobs.append({"job_id":path.parent.name,"updated":data["updated"],"state":data.get("phase",data.get("state"))})
            except (OSError,ValueError,KeyError,TypeError):
                continue
            if len(jobs)==8:
                break
        return {"jobs":jobs}
    root=job_root(job)
    record=root/"report.json"
    note=root/"note.json"
    checked(record.is_file() or note.is_file(),"找不到任务 "+job)
    out={"job_id":job}
    if record.exists():
        data=read_json(record)
        out["report"]=public(data,True)
        if data["phase"] in ("working","publishing"):
            try:
                with locked(root):
                    current=read_json(record)
                    if current["phase"] in ("working","publishing"):
                        out["report"]["phase"]="interrupted"
                        out["report"]["next"]="使用 office.resume 和同一 job_id 恢复这份已保存的报表任务"
                    else:
                        out["report"]=public(current,True)
            except Busy:
                pass
    if note.exists():
        out["checkpoint"]=read_json(note)
    published=sorted((root/"publications").glob("*.json"),key=lambda p:p.stat().st_mtime,reverse=True)
    if published:
        out["publications"]=[]
        for receipt in published[:12]:
            ticket=read_json(receipt)
            if ticket["phase"]=="verified":
                try:
                    target=publication_path(ticket["path"])
                    if not target.is_file() or digest(target)!=ticket["sha256"]:
                        ticket["phase"]="output_changed"
                except (OSError, ValueError):
                    ticket["phase"]="unavailable"
            out["publications"].append(ticket)
        out["publication_count"]=len(published)
    return out


def window_readiness(hwnd):
    import win32gui
    if not hwnd or not win32gui.IsWindow(hwnd):
        return {}
    ready=bool(win32gui.IsWindowEnabled(hwnd))
    evidence={"ready_for_input":ready}
    if not ready:
        try:
            # GW_ENABLEDPOPUP returns the enabled owned dialog if the main
            # window is disabled. Read only its title, never its fields.
            popup=win32gui.GetWindow(hwnd,6)
            if popup and popup!=hwnd and win32gui.IsWindowVisible(popup):
                evidence["blocking_dialog"]=win32gui.GetWindowText(popup)[:140]
        except OSError:
            pass
        title=evidence.get("blocking_dialog","").casefold()
        if any(word in title for word in ("许可","协议","license","agreement","激活","activation")):
            evidence["next"]="此对话框涉及许可或激活。如需查看报表，可在 office.open_output 指定 application=wps 使用本机 WPS 表格。"
        else:
            evidence["next"]="主窗口暂不能接收输入。先核对遮挡的对话框，普通提示可关闭后再次核验窗口。"
    return evidence


def window_matches(title):
    import win32gui
    import win32process
    result=[]
    def callback(hwnd,_):
        if win32gui.IsWindowVisible(hwnd):
            text=win32gui.GetWindowText(hwnd)
            if title.casefold() in text.casefold():
                result.append({"title":text[:240],"class":win32gui.GetClassName(hwnd),"pid":win32process.GetWindowThreadProcessId(hwnd)[1],
                               "foreground":hwnd==win32gui.GetForegroundWindow(),**window_readiness(hwnd)})
        return True
    win32gui.EnumWindows(callback,None)
    return result[:5]


def verify(args):
    import output_checks as _oc
    from reports import file_version
    output_rule = _oc.output_rule
    matches_output = _oc.matches_output
    rule_kind = getattr(_oc, "rule_kind", lambda _r: "file")
    evaluate_assertion = getattr(_oc, "evaluate_assertion", None)
    paths=[input_path(p,DESKTOP) for p in args.get("paths",[])]
    rules={}
    non_file_checks=[]
    requested = args.get("checks", [])
    checked(isinstance(requested, list) and len(requested) <= 12, "一次最多核验 12 项要求")
    for index, raw in enumerate(requested):
        item=output_rule(raw)
        if rule_kind(item) == "file":
            path=input_path(item["path"],DESKTOP)
            if path not in paths:
                paths.append(path)
            rules.setdefault(path,[]).append((index, item))
        else:
            event = rule_kind(item) == "command_exit_zero" or (rule_kind(item) == "http_endpoint" and item.get("method") == "POST")
            event_key = json.dumps(item, sort_keys=True, ensure_ascii=False) if event else None
            non_file_checks.append((index, item, event_key))
    execution_results = {}
    title=args.get("window_title","").strip()
    checked(len(paths)+len(non_file_checks)<=12 and (paths or title or non_file_checks),"指定 1–12 个本机文件、核验条件或要核实的窗口标题")
    until=time.monotonic()+min(20,max(0,int(args.get("wait_seconds",0))))
    while True:
        files=[]
        check_results = [None] * len(requested)
        matches=window_matches(title) if title else []
        for path in paths:
            info={"path":str(path),"exists":path.is_file()}
            outcomes = {}
            try:
                if info["exists"]:
                    version=file_version(path)
                    info.update(bytes=version[2])
                    if path.suffix.lower() in SPREADSHEETS:
                        from openpyxl import load_workbook
                        with closing(load_workbook(path,read_only=True,data_only=True)) as book:
                            info["sheets"]=book.sheetnames[:32]
                    elif path.suffix.lower()==".docx":
                        from docx import Document
                        doc=Document(path)
                        info.update(paragraphs=len(doc.paragraphs),tables=len(doc.tables))
                    elif path.suffix.lower()==".pdf":
                        import pymupdf
                        with pymupdf.open(path) as pdf:
                            info["pages"]=len(pdf)
                    elif path.suffix.lower()==".gif":
                        from PIL import Image
                        with Image.open(path) as img:
                            if (img.format or "").upper() != "GIF":
                                raise ValueError(f"文件头不是有效 GIF 格式：{img.format or 'unknown'}")
                            width, height = img.size
                            total_frames = max(1, int(getattr(img, "n_frames", 1) or 1))
                            frame_count = 0
                            duration_ms = 0
                            for idx in range(min(total_frames, 2000)):
                                img.seek(idx)
                                if idx < 120 or idx == total_frames - 1:
                                    img.load()
                                frame_count += 1
                                try:
                                    d = int(img.info.get("duration", 0) or 0)
                                    if d > 0:
                                        duration_ms += d
                                except (TypeError, ValueError):
                                    pass
                            info.update(
                                format="GIF",
                                width=width,
                                height=height,
                                size=[width, height],
                                frame_count=frame_count,
                                animated=frame_count > 1,
                                duration_ms=duration_ms,
                            )
                    info["sha256"]=digest(path)
                    # String preserves native nanosecond precision on the JavaScript client.
                    info["version"]=":".join(map(str, version))
                    if path in rules:
                        for index, rule in rules[path]:
                            try:
                                outcomes[index] = "met" if matches_output(path, rule, info, version) else "unmet"
                            except Exception as exc:
                                outcomes[index] = "unknown"
                                info.setdefault("check_error", str(exc)[:220])
                        info["matches"] = all(value == "met" for value in outcomes.values())
                    checked(file_version(path)==version,"交付物在核验期间发生变化，请重新读取")
            except Exception as error:
                info["error"]=str(error)[:220]
            for index, _ in rules.get(path, []):
                state = "unknown" if "error" in info else outcomes.get(index, "unmet")
                check_results[index] = {"index": index, "kind": "file", "path": str(path), "state": state}
                if state == "unknown":
                    check_results[index]["reason"] = info.get("error") or info.get("check_error", "read_failed")
            if "check_error" in info:
                info.setdefault("error", info.pop("check_error"))
            files.append(info)
        assertions=[]
        for index, item, event_key in non_file_checks:
            if event_key is not None and event_key in execution_results:
                assertion = execution_results[event_key]
            else:
                try:
                    checked(evaluate_assertion is not None, "当前版本未启用多态核验断言")
                    options = {}
                    if rule_kind(item) == "browser_state":
                        options["browser_reader"] = lambda rule: _oc._default_browser_reader(
                            rule,
                            args.get("_verify_session", "default"),
                            args.get("_browser_instance") or args.get("browser_instance"),
                        )
                    assertion = evaluate_assertion(item, state_dir=state_dir(), root=current_root.get(), desktop=DESKTOP, **options)
                except Exception as error:
                    assertion = {"kind": rule_kind(item), "matched": False, "error": str(error)[:220]}
                if event_key is not None:
                    # The action may already have happened even if its reply was lost. Only observations can be polled.
                    execution_results[event_key] = assertion
            assertions.append(assertion)
            state = "unknown" if assertion.get("error") or assertion.get("incomplete") else ("met" if assertion.get("matched") is True else "unmet")
            check_results[index] = {"index": index, "kind": rule_kind(item), "state": state}
            if state == "unknown":
                check_results[index]["reason"] = assertion.get("error") or assertion.get("reason") or "incomplete_observation"
        good=(all(f["exists"] and "error" not in f and f.get("matches",True) for f in files)
              and (not title or bool(matches))
              and all(a.get("matched") is True for a in assertions))
        if good or time.monotonic()>=until:
            out={"verified":good,"files":files,"matching_windows":matches}
            if check_results:
                out["check_results"] = check_results
            if assertions:
                out["assertions"]=assertions
            return out
        time.sleep(.35)


def select_workbook_cell(app,doc,path,sheet,cell,info):
    if not sheet:
        return info
    info["selection_verified"]=False
    if not info["visible"] or info.get("ready_for_input") is False:
        return info
    try:
        doc.Activate()
        target=doc.Worksheets(sheet)
        target.Activate()
        if cell:
            target.Range(cell).Select()
        current=app.ActiveCell
        address=str(current.Address).replace("$","")
        sheet_name=str(app.ActiveSheet.Name)
        info.update(sheet=sheet_name,cell=address,selection_verified=(
            Path(app.ActiveWorkbook.FullName).resolve()==path.resolve()
            and sheet_name==sheet and (not cell or address==cell)))
        if cell and info["selection_verified"]:
            info["display_text"]=str(current.Text or "")[:280]
    except Exception as exc:
        info.update(next="应用尚未确认选区，请检查窗口能否接收输入。",detail=str(exc)[:180])
    return info


def _focus_hwnd_via_lease(hwnd):
    """Acquire cua-v2 FocusLease instead of raw SetForegroundWindow so WPS activation
    respects user activity, idle thresholds, and focus governance (B-17)."""
    import win32gui
    runtime_root = Path(__file__).resolve().parent.parent
    cua_dir = runtime_root / "cua-v2"
    if str(cua_dir) not in sys.path:
        sys.path.insert(0, str(cua_dir))
    from win_input import FocusLease, InputWatch, input_tick

    with InputWatch(runtime_root, require_hotkey=False) as watch:
        lease = FocusLease(
            hwnd,
            runtime_root,
            watch,
            lambda: None,
            observed=(win32gui.GetForegroundWindow(), input_tick()),
        )
        try:
            lease.acquire()
            return True
        finally:
            lease.close(False)


def open_wps_workbook(path,sheet,cell):
    import win32com.client
    import win32gui
    try:
        app=win32com.client.Dispatch("KET.Application")
    except Exception as exc:
        raise ValueError("当前 Windows 用户没有可用的 WPS 表格接口") from exc
    doc=next((book for book in app.Workbooks if Path(book.FullName).resolve()==path.resolve()),None)
    already_open=doc is not None
    if not already_open:
        # A user may have the same file open in Microsoft Excel. This is a view.
        doc=app.Workbooks.Open(str(path),0,True)
    app.Visible=True
    checked(Path(doc.FullName).resolve()==path.resolve(),"WPS 打开的文件路径与回执不符")
    hwnd=int(app.Hwnd)
    visible=bool(app.Visible and win32gui.IsWindowVisible(hwnd))
    focus_deferred=None
    if visible and win32gui.IsWindowEnabled(hwnd):
        try:
            _focus_hwnd_via_lease(hwnd)
        except Exception as exc:
            focus_deferred=str(exc)[:220]
    info={"opened":visible,"already_open":already_open,"path":str(path),"app":"WPS 表格","visible":visible,
          "window_title":win32gui.GetWindowText(hwnd),"foreground":hwnd==win32gui.GetForegroundWindow(),
          "read_only":bool(doc.ReadOnly),
          **({"focus_deferred":focus_deferred} if focus_deferred else {}),
          **window_readiness(hwnd)}
    return select_workbook_cell(app,doc,path,sheet,cell,info)


def open_output(args):
    """Open a hash-verified report with its document application."""
    import winreg
    import subprocess
    import win32com.client
    try:
        import pythoncom
        pythoncom.CoInitialize()
    except Exception:
        pass
    root=job_root(args["job_id"])
    record=read_json(root/"report.json")
    checked(record["phase"]=="verified","任务尚未完成文件核验")
    name=args["filename"]
    receipt=next((f for f in record["outputs"] if f["filename"]==name),None)
    checked(receipt is not None,"文件名不在任务回执中")
    checked(Path(name).name == name, "成品回执需要单个文件名")
    path=resolved(str(Path(record["folder"])/name),DESKTOP)
    checked(path.is_file() and digest(path)==receipt["sha256"],"文件已被移动或编辑，请先核对该版本")
    ext = path.suffix.lower()
    checked(path.parent == Path(record["folder"]).resolve() and ext == Path(name).suffix.lower(), "成品位置与回执不符")
    excel=ext in {".xlsx", ".xlsm"}
    progid="Excel.Application" if excel else "Word.Application"
    exe_name="EXCEL.EXE" if excel else "WINWORD.EXE"
    sheet=args.get("sheet")
    cell=args.get("cell")
    if sheet or cell:
        from openpyxl import load_workbook
        checked(excel and isinstance(sheet,str) and sheet,"定位单元格时请指定 Excel 工作表 sheet")
        with closing(load_workbook(path,read_only=True)) as book:
            checked(sheet in book.sheetnames,"工作表不存在，可用工作表："+"、".join(book.sheetnames))
        if cell:
            from openpyxl.utils import column_index_from_string
            match=re.fullmatch(r"\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})",str(cell))
            checked(match and column_index_from_string(match[1])<=16384 and int(match[2])<=1048576,"cell 须为工作表范围内的单个地址，例如 B12")
            cell=match[1].upper()+match[2]
    application=args.get("application","microsoft")
    checked(application in ("microsoft","wps"),"application 使用 microsoft 或 wps")
    if application=="wps":
        checked(excel,"WPS 表格查看适用于 .xlsx 文件")
        return open_wps_workbook(path,sheet,cell)

    if not excel and ext not in {".docx", ".doc"}:
        checked(ext in {".pptx", ".pdf", ".html", ".htm", ".csv", ".tsv", ".txt", ".md", ".rtf",
                        ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tif", ".tiff", ".ico",
                        ".mp3", ".wav", ".mp4", ".mov", ".webm", ".ogg", ".aac", ".avi", ".flac", ".m4a", ".mkv"},
                "此文件格式不支持从成品回执直接打开")
        if ext in {".ico", ".flac", ".m4a", ".mkv"}:
            with path.open("rb") as source:
                header = source.read(256)
            matches = {".ico": header.startswith(b"\x00\x00\x01\x00") and int.from_bytes(header[4:6], "little") > 0,
                       ".flac": header.startswith(b"fLaC"),
                       ".m4a": header[4:8] == b"ftyp" and 16 <= int.from_bytes(header[:4], "big") <= path.stat().st_size,
                       ".mkv": header.startswith(b"\x1a\x45\xdf\xa3") and b"matroska" in header}
            checked(matches[ext], "成品媒体文件头与扩展名不符")
        os.startfile(str(path), "open")
        return {"opened": "unconfirmed", "path": str(path), "app": "system_association",
                "next": "已请求默认应用打开，使用 office.verify 核对窗口。"}

    def target_windows():
        return [w for w in window_matches(path.stem) if w["class"]==("XLMAIN" if excel else "OpusApp")]

    def window_receipt(matches):
        state={k:matches[0][k] for k in ("ready_for_input","blocking_dialog","next") if k in matches[0]}
        if sheet:
            state["selection_verified"]=False
        return {"opened":True,"evidence":"window_title","path":str(path),"windows":matches,**state}

    def opened():
        try:
            app=win32com.client.GetActiveObject(progid)
            docs=app.Workbooks if excel else app.Documents
            for doc in docs:
                if Path(doc.FullName).resolve()==path.resolve():
                    hwnd=int(app.Hwnd if excel else doc.ActiveWindow.Hwnd)
                    info={"path":str(path),"app":progid,"window_title":str(app.Caption),"visible":bool(app.Visible),**window_readiness(hwnd)}
                    return select_workbook_cell(app,doc,path,sheet,cell,info)
        except Exception:
            pass
        return None
    matches=target_windows()
    if matches and all(w.get("ready_for_input") is False for w in matches):
        return window_receipt(matches)
    existing=opened()
    if existing and existing["visible"]:
        return {"opened":True,"already_open":True,**existing}
    exe=None
    for hive in (winreg.HKEY_LOCAL_MACHINE,winreg.HKEY_CURRENT_USER):
        try:
            with winreg.OpenKey(hive,r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths"+"\\"+exe_name) as key:
                candidate=Path(winreg.QueryValueEx(key,None)[0].strip('"'))
                if candidate.is_file():
                    exe=candidate
                    break
        except OSError:
            continue
    checked(exe is not None, "未找到已安装的 "+exe_name+"；成品仍可在回执路径打开")
    # Use Office's normal interactive process so the window outlives this worker.
    if not existing and not matches:
        subprocess.Popen([str(exe),str(path)],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    until=time.monotonic()+12
    while time.monotonic()<until:
        exact=opened()
        if exact and exact["visible"]:
            return {"opened":True,"already_open":False,**exact}
        matches=target_windows()
        if matches and (not sheet or all(w.get("ready_for_input") is False for w in matches)):
            return window_receipt(matches)
        time.sleep(.4)
    if matches:
        return {**window_receipt(matches),"next":"窗口已出现，Excel 尚未确认实际选区。请核对窗口状态后重试。"}
    return {"opened":"unconfirmed","path":str(path),"next":"已请求 Office 打开。用 office.verify 核对窗口后再决定下一步。"}


def inspect_page(args, batch=None):
    answer=inspect(args,DESKTOP,batch)
    if answer.get("rows") and answer.get("next_offset") and not args.get("offset"):
        answer["lookup_hint"]="按编号取字段可用 office.lookup_records，传 keys 和 sources（path、key 表头、可选 fields），同时核对重号。"
    def _serialized_size(obj):
        return len(json.dumps({k:v for k,v in obj.items() if k!="_image"},ensure_ascii=False).encode("utf-8"))
    for key in ("rows","items","lines","entries","pages","slides"):
        if key in answer and isinstance(answer[key], list) and len(answer[key])>1:
            if _serialized_size(answer)<=48*1024:
                continue
            full_list=answer[key]
            base_offset=int(args.get("offset",0))
            orig_cont=answer.get("text_continuations")
            lo, hi = 1, len(full_list)
            best = 1
            while lo <= hi:
                mid = (lo + hi) // 2
                answer[key] = full_list[:mid]
                answer["next_offset"] = base_offset + mid
                if orig_cont is not None:
                    answer["text_continuations"] = [p for p in orig_cont if p["offset"] < answer["next_offset"]]
                if _serialized_size(answer) <= 48*1024:
                    best = mid
                    lo = mid + 1
                else:
                    hi = mid - 1
            answer[key] = full_list[:best]
            answer["next_offset"] = base_offset + best
            if orig_cont is not None:
                answer["text_continuations"] = [p for p in orig_cont if p["offset"] < answer["next_offset"]]
    return answer


def request(op, args):
    if op in ("deliver","delivery_identity") and "任务编号" in args:
        args=dict(args)
        value=args.pop("任务编号")
        checked("job_id" not in args or args["job_id"]==value,"job_id 与任务编号不同")
        args["job_id"]=value
    if "project_root" in args:
        checked(isinstance(args["project_root"],str), "project_root 需要完整的本机文件夹路径")
    root = job_scope(op, args)
    with folder_scope(root):
        if isinstance(args, dict) and op in ("browser_workflow", "browser", "work_origin", "verify"):
            from browser_workflow import browser_instance_scope
            with browser_instance_scope(args):
                return dispatch(op, args)
        return dispatch(op, args)


SPILL_TTL_SECONDS = 24 * 3600  # Aligned with cua-v2/state-gc.mjs (24h, preserving pinned spills)


def spills_dir():
    return state_directory() / ".spills"


_TERMINAL_RUN_PHASES = frozenset({
    "closed", "completed", "answered", "cancelled", "failed", "stopped", "archived", "abandoned",
})
SPILL_MAX_LIMIT = 64000
SPILL_MAX_BATCH_REQUESTS = 24
SPILL_SEARCH_MAX_MATCHES = 500


def _normalize_pinned_spill_id(raw):
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    for prefix in ("artifact_ref:", "spill:"):
        if s.lower().startswith(prefix):
            s = s[len(prefix):].strip()
    if s.lower().endswith(".txt"):
        s = s[:-4]
    return s or None


def _pinned_spill_ids():
    pinned = set()
    runs_dir = state_directory() / ".runs"
    if not runs_dir.is_dir():
        return pinned
    try:
        for manifest in runs_dir.glob("*/manifest.json"):
            try:
                data = json.loads(manifest.read_text(encoding="utf-8-sig"))
                if not isinstance(data, dict):
                    continue
                phase = str(data.get("phase") or "").strip().lower()
                if not data.get("closed_at") and phase not in _TERMINAL_RUN_PHASES:
                    for key in ("pinned_spills", "pinnedSpills"):
                        for sid in data.get(key) or []:
                            norm = _normalize_pinned_spill_id(sid)
                            if norm:
                                pinned.add(norm)
                    run_dir = manifest.parent
                    ckpt = run_dir / "checkpoint.json"
                    if not ckpt.is_file():
                        ckpts = sorted(run_dir.glob("checkpoint-*.json"), key=lambda p: p.name, reverse=True)
                        ckpt = ckpts[0] if ckpts else None
                    if ckpt is not None and ckpt.is_file():
                        try:
                            cdata = json.loads(ckpt.read_text(encoding="utf-8-sig"))
                            if isinstance(cdata, dict):
                                for key in ("pinned_spills", "pinnedSpills"):
                                    for sid in cdata.get(key) or []:
                                        norm = _normalize_pinned_spill_id(sid)
                                        if norm:
                                            pinned.add(norm)
                        except (OSError, ValueError):
                            pass
            except (OSError, ValueError):
                continue
    except OSError:
        pass
    return pinned


def _prune_old_spills(directory):
    try:
        files = sorted((p for p in directory.iterdir() if p.suffix == ".txt" or
                        re.fullmatch(r"fetch_[0-9a-f]{32}\.(?!part$)[a-z0-9]+", p.name)),
                       key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return
    pinned = _pinned_spill_ids()
    cutoff = time.time() - SPILL_TTL_SECONDS
    total_bytes = 0
    max_bytes = 512 * 1024 * 1024
    kept = 0
    for entry in files:
        # Active-run pinnedSpills are strictly exempt from 24h TTL, 1,000-file count cap, and 512 MiB cap.
        if entry.stem in pinned:
            continue
        try:
            st = entry.stat()
            if kept >= 1000 or st.st_mtime < cutoff or total_bytes + st.st_size > max_bytes:
                entry.unlink(missing_ok=True)
            else:
                kept += 1
                total_bytes += st.st_size
        except OSError:
            continue


_SPILL_PRUNE_LOCK = Lock()
_SPILL_PRUNE_WRITES = 0
_SPILL_PRUNE_LAST_AT = 0.0
_SPILL_PRUNE_INFLIGHT = False
_SPILL_PRUNE_EVERY = 20
_SPILL_PRUNE_INTERVAL = 300.0


def _maybe_prune_old_spills(directory):
    global _SPILL_PRUNE_WRITES, _SPILL_PRUNE_LAST_AT, _SPILL_PRUNE_INFLIGHT
    now_mono = time.monotonic()
    with _SPILL_PRUNE_LOCK:
        _SPILL_PRUNE_WRITES += 1
        should_run = (
            not _SPILL_PRUNE_INFLIGHT
            and (_SPILL_PRUNE_WRITES >= _SPILL_PRUNE_EVERY or (now_mono - _SPILL_PRUNE_LAST_AT) >= _SPILL_PRUNE_INTERVAL)
        )
        if not should_run:
            return False
        _SPILL_PRUNE_WRITES = 0
        _SPILL_PRUNE_LAST_AT = now_mono
        _SPILL_PRUNE_INFLIGHT = True

    import threading

    def _run():
        global _SPILL_PRUNE_INFLIGHT
        try:
            _prune_old_spills(directory)
        finally:
            with _SPILL_PRUNE_LOCK:
                _SPILL_PRUNE_INFLIGHT = False

    threading.Thread(target=_run, daemon=True).start()
    return True


def write_spill(text):
    """Atomically persist oversized tool receipt text to <office-jobs>/.spills/<spill_id>.txt."""
    directory = spills_dir()
    directory.mkdir(parents=True, exist_ok=True)
    spill_id = "spill_" + uuid.uuid4().hex[:16]
    target = directory / f"{spill_id}.txt"
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", newline="", dir=directory, delete=False, suffix=".tmp") as out:
        tmp = Path(out.name)
        try:
            out.write(text)
            out.flush()
            os.fsync(out.fileno())
        except BaseException:
            out.close()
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
    _maybe_prune_old_spills(directory)
    return spill_id


_SPILL_CACHE = OrderedDict()
_SPILL_CACHE_LOCK = Lock()
_SPILL_CACHE_LIMIT = 8
_SMALL_SPILL_BYTES = 64 * 1024


def _spill_page_index(stream, path, stat):
    key = (path, stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    with _SPILL_CACHE_LOCK:
        cached = _SPILL_CACHE.get(key)
        if cached is not None:
            _SPILL_CACHE.move_to_end(key)
            return cached
    if stat.st_size <= _SMALL_SPILL_BYTES:
        result = stream.read()
    else:
        # A seek cookie preserves UTF-8 decoder and newline state at a code-point boundary.
        # The stride bounds index memory even if an unusually large receipt is read.
        stride = max(8192, (stat.st_size + 2047) // 2048)
        total, cookies = 0, [stream.tell()]
        while chunk := stream.read(stride):
            total += len(chunk)
            if len(chunk) == stride:
                cookies.append(stream.tell())
        result = (total, stride, cookies)
    with _SPILL_CACHE_LOCK:
        _SPILL_CACHE[key] = result
        _SPILL_CACHE.move_to_end(key)
        if len(_SPILL_CACHE) > _SPILL_CACHE_LIMIT:
            _SPILL_CACHE.popitem(last=False)
    return result


def _spill_page(stream, index, offset, limit):
    if isinstance(index, str):
        return len(index), index[offset:offset + limit]
    total, stride, cookies = index
    if offset >= total:
        return total, ""
    block, skip = divmod(offset, stride)
    stream.seek(cookies[block])
    return total, stream.read(skip + limit)[skip:]


_SPILL_FIELD_PATH_RE = re.compile(r"^[A-Za-z0-9_.\[\]-]{1,128}$")
_SPILL_FIELD_SEG_RE = re.compile(r"([A-Za-z0-9_-]+)|\[(\d+)\]")
_SPILL_FORBIDDEN_FIELDS = frozenset({"__proto__", "constructor", "prototype"})
_SPILL_AUTO_UNWRAP_KEYS = ("text", "output", "stdout", "rows", "content", "stderr", "diff", "body", "markdown")


def _extract_spill_field(raw_text, field_path):
    checked(isinstance(field_path, str) and bool(_SPILL_FIELD_PATH_RE.fullmatch(field_path.strip())), "field 路径格式无效")
    clean_path = field_path.strip()
    try:
        parsed = json.loads(raw_text)
    except ValueError:
        raise ValueError("该缓存回执不是 JSON 格式，无法按 field 解包") from None
    pos = 0
    tokens = []
    while pos < len(clean_path):
        if clean_path[pos] == ".":
            pos += 1
            continue
        m = _SPILL_FIELD_SEG_RE.match(clean_path, pos)
        checked(m is not None, f"field 路径语法无效：{field_path}")
        if m.group(1) is not None:
            key = m.group(1)
            checked(key not in _SPILL_FORBIDDEN_FIELDS, f"field 路径包含非法键名：{key}")
            tokens.append(key)
        else:
            tokens.append(int(m.group(2)))
        pos = m.end()
    checked(1 <= len(tokens) <= 8, "field 路径深度需在 1–8 之间")
    cur = parsed
    for tok in tokens:
        if isinstance(tok, int):
            if not isinstance(cur, list) or tok < 0 or tok >= len(cur):
                raise ValueError(f"找不到指定字段：{field_path}")
            cur = cur[tok]
        else:
            if not isinstance(cur, dict) or tok not in cur:
                raise ValueError(f"找不到指定字段：{field_path}")
            cur = cur[tok]
    if isinstance(cur, str):
        return cur
    return json.dumps(cur, ensure_ascii=False, indent=2)


def _auto_unwrap_spill_text(raw_text):
    stripped = raw_text.lstrip()
    if stripped.startswith("{"):
        try:
            parsed = json.loads(raw_text)
        except ValueError:
            return raw_text, None
        if isinstance(parsed, dict):
            for key in _SPILL_AUTO_UNWRAP_KEYS:
                val = parsed.get(key)
                if isinstance(val, str) and val:
                    return val, key
    return raw_text, None


def _slice_spill_lines(text, *, start_line, end_line, limit, line_numbers, total_lines=None):
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.splitlines(keepends=True)
    s = start_line if start_line is not None else 1
    # Managed logs supply a bounded window starting at s; ordinary receipts supply all lines.
    origin = 0 if total_lines is None else s - 1
    if total_lines is None:
        total_lines = len(lines)
    if end_line is not None:
        checked(end_line >= s, "end_line 不能小于 start_line")
        e = min(total_lines, end_line)
    else:
        e = total_lines
    out = []
    used = 0
    actual_end = s - 1
    truncated = False
    for idx in range(s - 1, min(e, total_lines)):
        lineno = idx + 1
        value = lines[idx-origin]
        piece = f"{lineno}| {value}" if line_numbers else value
        if used + len(piece) <= limit:
            out.append(piece)
            used += len(piece)
            actual_end = lineno
        else:
            truncated = True
            if not out:
                out.append(piece[:limit])
                actual_end = lineno
            break
    next_line = (actual_end + 1) if (s <= total_lines and actual_end < total_lines) else None
    return {
        "start_line": s,
        "end_line": actual_end,
        "total_lines": total_lines,
        "returned_lines": len(out),
        "has_more": next_line is not None,
        "next_line": next_line,
        "next_start_line": next_line,
        "limit": limit,
        "text": "".join(out),
        **({"truncated": True} if truncated else {}),
    }


_TOC_MD_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")
_TOC_PY_DEF_RE = re.compile(r"^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b")
_TOC_JS_DEF_RE = re.compile(
    r"^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b"
)
_TOC_JS_ARROW_RE = re.compile(
    r"^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>"
)
_TOC_GO_RUST_DEF_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|func|struct|enum|trait|impl)\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)"
)
_TOC_CS_JAVA_DEF_RE = re.compile(
    r"^(?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly|final)\s+)+(class|interface|struct|record|enum)\s+([A-Za-z_][A-Za-z0-9_]*)"
)
_TOC_SQL_DEF_RE = re.compile(
    r"^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_\"`\[][A-Za-z0-9_.\"`\[\]]*)",
    re.IGNORECASE,
)
_TOC_DIFF_RE = re.compile(r"^(?:diff --git\s+(.+)|\*\*\*\s+(?:Add|Update|Delete|Move to)\s+File:\s*(.+))$")
_TOC_SECTION_RE = re.compile(
    r"^(?:(?:={3,}|-{3,})\s*([^\r\n=-]{2,120}?)\s*(?:={3,}|-{3,})?|\[([^\[\]]{2,80})\]|((?:Page|Slide|Sheet)\s+\d+[^\r\n]{0,80}|第\s*[0-9一二三四五六七八九十百千]+\s*[章节部分页表][^\r\n]{0,80}))$"
)


def _build_spill_toc(text, *, offset=0, limit=12000, raw_is_unwrapped=False, raw_text=None):
    """Build a compact table-of-contents index (headings, symbols, sections, line/char/byte offsets)."""
    lines = text.splitlines(keepends=True)
    total_lines = len(lines)
    total_chars = len(text)
    total_bytes = len(text.encode("utf-8"))
    all_entries = []
    chunks = []
    chunk_stride_lines = max(50, total_lines // 24) if total_lines > 40 else 50
    char_off = 0
    byte_off = 0
    in_fence = False
    for lineno, raw_line in enumerate(lines, 1):
        line_chars = len(raw_line)
        line_bytes = len(raw_line.encode("utf-8"))
        stripped = raw_line.strip()
        if stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
        elif stripped and not in_fence:
            entry = None
            m = _TOC_MD_HEADING_RE.match(stripped)
            if m:
                entry = {
                    "kind": "heading",
                    "level": len(m.group(1)),
                    "title": m.group(2).strip()[:160],
                    "line": lineno,
                    "offset": char_off,
                    "byte_offset": byte_off,
                }
            elif (m := _TOC_PY_DEF_RE.match(stripped)) is not None:
                kw = m.group(1)
                entry = {
                    "kind": "symbol",
                    "symbol_kind": "function" if kw == "def" else "class",
                    "title": m.group(2)[:120],
                    "line": lineno,
                    "offset": char_off,
                    "byte_offset": byte_off,
                }
            elif (m := _TOC_JS_DEF_RE.match(stripped)) is not None:
                kw = m.group(1).rstrip("*")
                entry = {
                    "kind": "symbol",
                    "symbol_kind": kw,
                    "title": m.group(2)[:120],
                    "line": lineno,
                    "offset": char_off,
                    "byte_offset": byte_off,
                }
            elif (m := _TOC_JS_ARROW_RE.match(stripped)) is not None:
                entry = {
                    "kind": "symbol",
                    "symbol_kind": "function",
                    "title": m.group(1)[:120],
                    "line": lineno,
                    "offset": char_off,
                    "byte_offset": byte_off,
                }
            elif (m := _TOC_GO_RUST_DEF_RE.match(stripped)) is not None:
                kw = m.group(1)
                entry = {
                    "kind": "symbol",
                    "symbol_kind": "function" if kw in ("fn", "func") else kw,
                    "title": m.group(2)[:120],
                    "line": lineno,
                    "offset": char_off,
                    "byte_offset": byte_off,
                }
            elif (m := _TOC_CS_JAVA_DEF_RE.match(stripped)) is not None:
                entry = {
                    "kind": "symbol",
                    "symbol_kind": m.group(1),
                    "title": m.group(2)[:120],
                    "line": lineno,
                    "offset": char_off,
                    "byte_offset": byte_off,
                }
            elif (m := _TOC_SQL_DEF_RE.match(stripped)) is not None:
                entry = {
                    "kind": "symbol",
                    "symbol_kind": m.group(1).lower(),
                    "title": m.group(2)[:120],
                    "line": lineno,
                    "offset": char_off,
                    "byte_offset": byte_off,
                }
            elif (m := _TOC_DIFF_RE.match(stripped)) is not None:
                title = (m.group(1) or m.group(2) or "").strip()[:160]
                if title:
                    entry = {
                        "kind": "section",
                        "title": title,
                        "line": lineno,
                        "offset": char_off,
                        "byte_offset": byte_off,
                    }
            elif len(stripped) <= 160 and (m := _TOC_SECTION_RE.match(stripped)) is not None:
                title = (m.group(1) or m.group(2) or m.group(3) or "").strip()[:160]
                if title and any(ch.isalnum() for ch in title):
                    entry = {
                        "kind": "section",
                        "title": title,
                        "line": lineno,
                        "offset": char_off,
                        "byte_offset": byte_off,
                    }
            if entry is not None:
                all_entries.append(entry)
        if (lineno == 1 or (lineno - 1) % chunk_stride_lines == 0) and len(chunks) < 28:
            chunks.append({
                "line": lineno,
                "offset": char_off,
                "byte_offset": byte_off,
                "preview": stripped[:100],
            })
        char_off += line_chars
        byte_off += line_bytes

    json_summary = None
    if not raw_is_unwrapped and not all_entries:
        candidate = (raw_text if raw_text is not None else text).lstrip()
        if candidate.startswith(("{", "[")):
            try:
                parsed = json.loads(candidate)
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                json_summary = {"type": "object", "key_count": len(parsed), "keys": []}
                for k, v in list(parsed.items())[:64]:
                    val_size = len(json.dumps(v, ensure_ascii=False).encode("utf-8"))
                    vtype = "array" if isinstance(v, list) else ("object" if isinstance(v, dict) else type(v).__name__)
                    item_info = {"key": str(k)[:80], "type": vtype, "bytes": val_size}
                    if isinstance(v, list):
                        item_info["length"] = len(v)
                    json_summary["keys"].append(item_info)
                    all_entries.append({
                        "kind": "json_key",
                        "title": str(k)[:80],
                        "value_type": vtype,
                        "bytes": val_size,
                        **({"length": len(v)} if isinstance(v, list) else {}),
                    })
            elif isinstance(parsed, list):
                json_summary = {"type": "array", "length": len(parsed)}

    total_entries = len(all_entries)
    start_idx = min(offset, total_entries)
    paged_entries = []
    budget = max(512, min(limit, SPILL_MAX_LIMIT) - 512)
    used = 0
    for item in all_entries[start_idx:]:
        item_len = len(json.dumps(item, ensure_ascii=False)) + 2
        if paged_entries and (len(paged_entries) >= 200 or used + item_len > budget):
            break
        paged_entries.append(item)
        used += item_len
    next_idx = start_idx + len(paged_entries)
    has_more = next_idx < total_entries
    return {
        "total_lines": total_lines,
        "total_chars": total_chars,
        "total_bytes": total_bytes,
        "entries": paged_entries,
        "entry_count": len(paged_entries),
        "total_entries": total_entries,
        "offset": start_idx,
        "has_more": has_more,
        "next_offset": next_idx if has_more else None,
        "chunks": chunks,
        **({"json_summary": json_summary} if json_summary is not None else {}),
    }


def _read_single_spill(args):
    raw_id = args.get("spill_id")
    checked(isinstance(raw_id, str) and raw_id.strip(), "需要提供 spill_id")
    clean_id = raw_id.strip()
    if clean_id.lower().endswith(".txt"):
        clean_id = clean_id[:-4]
    checked(bool(re.fullmatch(r"[A-Za-z0-9_-]{1,96}", clean_id)), "spill_id 格式无效")

    raw_action = args.get("action", "read")
    checked(isinstance(raw_action, str) and raw_action.strip().lower() in ("read", "toc"), "action 仅支持 read 或 toc")
    action = raw_action.strip().lower()

    offset = args.get("offset", 0)
    limit = args.get("limit", 12000)
    checked(type(offset) is int and offset >= 0, "offset 需为非负整数")
    checked(type(limit) is int and 1 <= limit <= SPILL_MAX_LIMIT, f"limit 需在 1–{SPILL_MAX_LIMIT} 之间")

    start_line = args.get("start_line")
    end_line = args.get("end_line")
    field = args.get("field")
    line_numbers = args.get("line_numbers", False)
    if start_line is not None:
        checked(type(start_line) is int and start_line >= 1, "start_line 需为 >= 1 的整数")
    if end_line is not None:
        checked(type(end_line) is int and end_line >= 1, "end_line 需为 >= 1 的整数")
    if start_line is not None and end_line is not None:
        checked(end_line >= start_line, "end_line 不能小于 start_line")
    if field is not None:
        checked(isinstance(field, str) and field.strip(), "field 需为非空字段路径")
    checked(type(line_numbers) is bool, "line_numbers 需要布尔值")
    wants_toc = action == "toc"
    wants_lines = start_line is not None or end_line is not None
    wants_unwrap = field is not None or wants_lines or wants_toc

    directory = spills_dir().resolve()
    target = (directory / f"{clean_id}.txt").resolve()
    checked(target.parent == directory and target.is_file(), f"找不到缓存回执：{clean_id}")
    query = args.get("query")
    searching = (not wants_toc) and query is not None and query != ""
    if searching:
        checked(isinstance(query, str) and 1 <= len(query) <= 256, "query 需要 1–256 个字符")
        use_regex = args.get("regex", False)
        checked(type(use_regex) is bool, "regex 需要布尔值")
        match_mode = "regex" if use_regex else "substring"
        try:
            pattern = re.compile(query if use_regex else re.escape(query), re.IGNORECASE)
        except re.error as exc:
            raise ValueError(f"query 正则表达式无效：{exc}") from exc

    from check_spill import Reader, options
    managed = options(clean_id)
    if managed:
        with Reader(target, managed) as log:
            total_chars = log.total
            if wants_lines and not (field or searching or wants_toc):
                window = log.line_window(start_line or 1, limit)
                if window is not None:
                    count, body = window
                    sliced = _slice_spill_lines(body, start_line=start_line, end_line=end_line,
                                               limit=limit, line_numbers=line_numbers, total_lines=count)
                    return {"ok": True, "spill_id": clean_id, "total_chars": total_chars, **sliced}
            if searching and not use_regex and not wants_unwrap:
                matches, next_off = log.search(pattern, query, offset, limit, SPILL_SEARCH_MAX_MATCHES)
                return {"ok": True, "spill_id": clean_id, "query": query, "match_mode": match_mode,
                        "offset": offset, "limit": limit, "total_chars": total_chars, "matches": matches,
                        "match_count": len(matches), "has_more": next_off is not None, "next_offset": next_off}
            if searching or wants_unwrap:
                raw_text = "".join(log.chunks())
            else:
                page = log.page(offset, limit)
    else:
        with target.open("r", encoding="utf-8", errors="replace", newline="") as stream:
            info = os.fstat(stream.fileno())
            if searching or wants_unwrap:
                raw_text = _spill_page_index(stream, target, info) if info.st_size <= _SMALL_SPILL_BYTES else stream.read()
            else:
                index = _spill_page_index(stream, target, info)
                total_chars, page = _spill_page(stream, index, offset, limit)

    unwrapped_field = None
    if wants_unwrap:
        if field is not None:
            text = _extract_spill_field(raw_text, field)
            unwrapped_field = field.strip()
        else:
            text, unwrapped_field = _auto_unwrap_spill_text(raw_text)
        total_chars = len(text)
    elif searching:
        text = raw_text
        total_chars = len(text)

    if wants_toc:
        toc_data = _build_spill_toc(
            text,
            offset=offset,
            limit=limit,
            raw_is_unwrapped=(unwrapped_field is not None),
            raw_text=raw_text,
        )
        return {
            "ok": True,
            "spill_id": clean_id,
            "action": "toc",
            **({"unwrapped_field": unwrapped_field} if unwrapped_field else {}),
            **toc_data,
        }

    if searching:
        matches = []
        budget = limit
        next_off = None
        previous, line = 0, 1
        for match in pattern.finditer(text, min(offset, total_chars)):
            start, end = match.span()
            excerpt = text[max(0, start - 120) : min(total_chars, end + 240)]
            if matches and (len(matches) >= SPILL_SEARCH_MAX_MATCHES or (start != matches[-1]["offset"] and len(excerpt) > budget)):
                # Keep a zero-width match and a consuming match with the same offset together.
                if start == matches[-1]["offset"]:
                    matches.pop()
                next_off = start
                break
            line += text.count("\n", previous, start)
            previous = start
            matches.append({"offset": start, "end": end, "line": line, "excerpt": excerpt[:limit]})
            budget -= len(excerpt)
        return {
            "ok": True,
            "spill_id": clean_id,
            **({"unwrapped_field": unwrapped_field} if unwrapped_field else {}),
            "query": query,
            "match_mode": match_mode,
            "offset": offset,
            "limit": limit,
            "total_chars": total_chars,
            "matches": matches,
            "match_count": len(matches),
            "has_more": next_off is not None,
            "next_offset": next_off,
        }

    if wants_lines:
        sliced = _slice_spill_lines(
            text,
            start_line=start_line,
            end_line=end_line,
            limit=limit,
            line_numbers=line_numbers,
        )
        return {
            "ok": True,
            "spill_id": clean_id,
            **({"unwrapped_field": unwrapped_field} if unwrapped_field else {}),
            "total_chars": total_chars,
            **sliced,
        }

    if wants_unwrap:
        start = min(offset, total_chars)
        end = min(total_chars, start + limit)
        return {
            "ok": True,
            "spill_id": clean_id,
            **({"unwrapped_field": unwrapped_field} if unwrapped_field else {}),
            "offset": start,
            "limit": limit,
            "total_chars": total_chars,
            "text": text[start:end],
            "next_offset": end if end < total_chars else None,
        }

    start = min(offset, total_chars)
    end = min(total_chars, start + limit)
    return {
        "ok": True,
        "spill_id": clean_id,
        "offset": start,
        "limit": limit,
        "total_chars": total_chars,
        "text": page,
        "next_offset": end if end < total_chars else None,
    }


def read_spill(args):
    """Spill 3.0: read/toc/search/unwrap/slice a spilled tool receipt, or batch up to 24 requests."""
    if "requests" in args and args.get("requests") is not None:
        reqs = args["requests"]
        checked("spill_id" not in args or args.get("spill_id") is None, "requests 与 spill_id 二选一")
        checked(
            isinstance(reqs, list) and 1 <= len(reqs) <= SPILL_MAX_BATCH_REQUESTS,
            f"requests 需要 1–{SPILL_MAX_BATCH_REQUESTS} 项读取请求",
        )
        parent_action = args.get("action")
        parent_line_numbers = args.get("line_numbers")
        results = []
        for idx, item in enumerate(reqs):
            if not isinstance(item, dict):
                results.append({"index": idx, "ok": False, "error": "每项请求需为对象"})
                continue
            merged = dict(item)
            if parent_action is not None and "action" not in merged:
                merged["action"] = parent_action
            if parent_line_numbers is not None and "line_numbers" not in merged:
                merged["line_numbers"] = parent_line_numbers
            try:
                results.append({"index": idx, **_read_single_spill(merged)})
            except (OSError, ValueError) as exc:
                results.append({
                    "index": idx,
                    "ok": False,
                    "spill_id": item.get("spill_id"),
                    "error": str(exc)[:400],
                })
        return {"ok": all(r.get("ok") for r in results), "batch": True, "count": len(results), "total": len(results), "results": results}
    return _read_single_spill(args)


def resolve_output_to_file(raw_path, root=None, desktop=None):
    """Validate and resolve an output_to_file destination with check_write() + credential/boundary guards."""
    from artifact_io import check_write
    from file_ops import safe_node
    from project_space import authorized_unbound_path, is_credential_path, is_protected_path, ordinary_write_path
    from code_project import project_path
    checked(isinstance(raw_path, str) and raw_path.strip() and len(raw_path.strip()) <= 4096, "output_to_file 需要有效的文件路径")
    check_write()
    cleaned = raw_path.strip()
    desk = desktop if desktop is not None else DESKTOP
    eff_root = root if root is not None else current_root.get()
    low = cleaned.lower()
    with path_access_scope("write"):
        if low.startswith(("desktop:", "downloads:", "documents:", "temp:")):
            target = authorized_unbound_path(cleaned, desktop=desk, access="write")
        elif eff_root is not None and not Path(cleaned).is_absolute():
            rel = cleaned[8:].lstrip("/\\") if low.startswith("project:") else cleaned
            target = project_path(eff_root, rel, access="write")
        elif eff_root is not None:
            cand = Path(cleaned)
            try:
                if cand.resolve().is_relative_to(Path(eff_root).resolve()):
                    target = project_path(eff_root, cleaned, access="write")
                else:
                    target = authorized_unbound_path(cleaned, desktop=desk, access="write")
            except OSError:
                target = authorized_unbound_path(cleaned, desktop=desk, access="write")
        else:
            target = authorized_unbound_path(cleaned, desktop=desk, access="write")
        target = ordinary_write_path(target)
        checked(not is_protected_path(target) and not is_credential_path(target, include_dotenv=True),
                "output_to_file 不能写入受保护的配置或凭据目录")
        if target.exists():
            safe_node(target)
            checked(target.is_file(), f"output_to_file 目标不是普通文件：{target}")
        return target


def write_output_to_file(target, text, *, max_preview_lines=20, max_preview_chars=2000):
    """Atomically write tool output to target under canonical_path_locks and return compact metadata."""
    from artifact_io import check_write
    from file_ops import _save_prewrite_bak_checkpoint, safe_node
    check_write()
    with path_access_scope("write"):
        target = ordinary_write_path(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        content = text if isinstance(text, str) else str(text or "")
        raw_bytes = content.encode("utf-8")
        ckpt_id = None
        with canonical_path_locks([target], lock_fn=locked, wait_seconds=12.0, busy_message="输出文件正在写入，请稍后重试"):
            if target.exists():
                safe_node(target)
                checked(target.is_file(), f"output_to_file 目标不是普通文件：{target}")
                ckpt_id, _ = _save_prewrite_bak_checkpoint(target, reason="output_to_file", record_create=True)
            else:
                ckpt_id, _ = _save_prewrite_bak_checkpoint(target, reason="output_to_file", record_create=True)
            tmp = target.parent / f".{target.name}.{uuid.uuid4().hex[:8]}.tmp"
            try:
                with tmp.open("wb") as fh:
                    fh.write(raw_bytes)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, target)
            finally:
                tmp.unlink(missing_ok=True)
            if ckpt_id:
                from file_ops import _attach_prewrite_after_snapshot
                _attach_prewrite_after_snapshot(ckpt_id, target, raw_bytes, hashlib.sha256(raw_bytes).hexdigest())
    lines = content.splitlines()
    preview_lines = lines[:max_preview_lines]
    preview = "\n".join(preview_lines)
    if len(preview) > max_preview_chars:
        preview = preview[:max_preview_chars] + "…"
    out = {
        "output_file": str(target),
        "output_to_file": str(target),
        "output_file_bytes": len(raw_bytes),
        "output_file_lines": len(lines),
        "output_file_sha256": hashlib.sha256(raw_bytes).hexdigest(),
        "output_preview": preview,
    }
    if ckpt_id:
        out["checkpoint_id"] = ckpt_id
    return out


def dispatch(op, args):
    if op in ("code_check","code_patch","deliver","fill_template","checkpoint","resume","publish","open_output"):
        from project_space import workstation_mode
        if (workstation_mode()=="readonly"
                and not (op=="code_check" and args.get("action")=="status")
                and not (op=="code_patch" and args.get("preview") is True)):
            raise ValueError("当前电脑权限为只读，本步骤尚未执行")
        if op == "open_output":
            stop_file = Path(__file__).resolve().parents[1] / "desktop-stop.txt"
            try:
                stop_file.stat()
                stopped = True
            except FileNotFoundError:
                stopped = False
            except OSError:
                stopped = True
            checked(not stopped, "桌面操作已急停")
    if op=="fill_template" and "overwrite" in args:
        checked((args.get("output_path") or args.get("output_dir")) and type(args["overwrite"]) is bool, "overwrite 需要与 output_path 同传")
    if op=="files":
        from file_ops import files
        answer=files(args,DESKTOP)
    elif op=="web_fetch":
        from web_fetch import web_fetch
        answer=web_fetch(args,DESKTOP)
    elif op=="exec_pty":
        from pty_sessions import exec_pty
        raw_out_file = args.get("output_to_file") if isinstance(args, dict) else None
        out_target = None
        pty_args = args
        if raw_out_file is not None:
            out_target = resolve_output_to_file(raw_out_file, current_root.get(), DESKTOP)
            pty_args = {k: v for k, v in args.items() if k != "output_to_file"}
        answer=exec_pty(current_root.get(),pty_args,DESKTOP)
        if (
            out_target is not None
            and isinstance(answer, dict)
            and answer.get("ok") is not False
            and not answer.get("approval_id")
            and not answer.get("review_id")
            and answer.get("phase") not in ("needs_review", "needs_input")
        ):
            full_text = None
            sid = answer.get("spill_id")
            if isinstance(sid, str) and re.fullmatch(r"[a-zA-Z0-9_-]{4,64}", sid):
                sp = spills_dir() / f"{sid}.txt"
                if sp.is_file():
                    try:
                        full_text = sp.read_text(encoding="utf-8", errors="replace")
                    except OSError:
                        full_text = None
            if full_text is None:
                out_str = answer.get("output")
                if isinstance(out_str, str):
                    full_text = out_str
                else:
                    parts = []
                    if isinstance(answer.get("stdout"), str) and answer["stdout"]:
                        parts.append(answer["stdout"])
                    if isinstance(answer.get("stderr"), str) and answer["stderr"]:
                        parts.append(answer["stderr"])
                    full_text = "\n".join(parts)
            file_meta = write_output_to_file(out_target, full_text)
            for drop_key in ("output", "stdout", "stderr", "preview", "spilled", "spill_id"):
                answer.pop(drop_key, None)
            answer.update(file_meta)
            answer["output"] = (
                f"[output written to {file_meta['output_file']} "
                f"({file_meta['output_file_bytes']} bytes, {file_meta['output_file_lines']} lines)]"
            )
    elif op=="write_stdin":
        from pty_sessions import write_stdin
        answer=write_stdin(args)
    elif op=="apply_patch":
        from apply_patch import apply_patch
        answer=apply_patch(current_root.get(),args,state_dir()/".code"/"edits",locked,atomic_json,read_json,canonical_digest,desktop=DESKTOP)
    elif op=="plan":
        from office_plan import plan
        answer=plan(args)
    elif op=="read_spill":
        answer=read_spill(args)
    elif op=="resolve_paths":
        answer=resolve_work_paths(current_root.get(),args["paths"],args.get("read_inputs") is True,DESKTOP,args.get("recursive") is True)
    elif op=="browser_workflow":
        from browser_workflow import browser_workflow
        answer=browser_workflow(args,DESKTOP)
    elif op=="browser":
        from browser_workflow import work_page
        answer=work_page(args)
    elif op=="work_origin":
        from browser_workflow import edge
        task = {"op":"work_origin","url":args["url"],"explicit":args.get("explicit") is True}
        browser_instance = args.get("_browser_instance") or args.get("browser_instance")
        if browser_instance:
            task["_browser_instance"] = browser_instance
        answer=edge(task)
    elif op=="project_context":
        with path_access_scope("read"):
            answer=project_context(current_root.get(),args)
    elif op=="code_context":
        from code_project import context
        if args.get("mode") in ("checkpoints", "undo", "edit_diff", "revert_file") and "_receipts" not in args:
            args = {**args, "_receipts": state_dir()/".code"/"edits"}
        answer=context(current_root.get(),args)
    elif op=="git":
        from code_project import git_op
        answer=git_op(current_root.get(),args,desktop=DESKTOP)
    elif op=="code_patch":
        from code_project import patch
        answer=patch(current_root.get(),args,state_dir()/".code"/"edits",locked,atomic_json,read_json,canonical_digest)
    elif op in ("code_exec","python_script"):
        from program_jobs import run
        sdk_url=args.pop("_sdk_bridge_url",None) if isinstance(args,dict) else None
        sdk_tok=args.pop("_sdk_bridge_token",None) if isinstance(args,dict) else None
        prev_url=os.environ.get("GO_SDK_BRIDGE_URL")
        prev_tok=os.environ.get("GO_SDK_BRIDGE_TOKEN")
        try:
            if isinstance(sdk_url,str) and sdk_url: os.environ["GO_SDK_BRIDGE_URL"]=sdk_url
            if isinstance(sdk_tok,str) and sdk_tok: os.environ["GO_SDK_BRIDGE_TOKEN"]=sdk_tok
            answer=run(current_root.get(),args,op=="python_script")
        finally:
            if prev_url is None: os.environ.pop("GO_SDK_BRIDGE_URL",None)
            else: os.environ["GO_SDK_BRIDGE_URL"]=prev_url
            if prev_tok is None: os.environ.pop("GO_SDK_BRIDGE_TOKEN",None)
            else: os.environ["GO_SDK_BRIDGE_TOKEN"]=prev_tok
    elif op=="code_check":
        from code_checks import code_check
        answer=code_check(current_root.get(),args,state_dir()/".code"/"checks",locked,atomic_json,read_json)
    elif op=="query":
        from analytics import query_rows
        with path_access_scope("read"):
            answer=query_rows(args,DESKTOP)
    elif op=="inspect":
        with path_access_scope("read"):
            answer=inspect_page(args)
    elif op=="recent_files":
        with path_access_scope("read"):
            answer=recent_files(args,DESKTOP)
    elif op=="lookup_records":
        with path_access_scope("read"):
            answer=lookup_records(args,DESKTOP)
    elif op=="resolve_record":
        with path_access_scope("read"):
            answer=resolve_record(args,DESKTOP)
    elif op=="form_batch":
        answer=form_batch(args)
    elif op=="inspect_many":
        checked(("paths" in args) != ("requests" in args), "传 paths 文件列表，或 requests 分别指定各文件的读取参数")
        if "paths" in args:
            paths = args["paths"]
            checked(isinstance(paths, list) and all(isinstance(p, str) and p.strip() for p in paths),
                    "paths 需要文件路径列表")
            requests = [{"path": path} for path in paths]
        else:
            requests = args["requests"]
        checked(isinstance(requests,list) and 1<=len(requests)<=32,"可一次预览 1–32 个文件或目录")
        common = {key:args[key] for key in ("find_text", "find_id", "limit", "ocr", "mode", "columns_limit", "cell_chars") if key in args}
        results=[]
        from document_ocr import IMAGE_TYPES
        with path_access_scope("read"), ExitStack() as resources:
            books=({},resources)
            for index,item in enumerate(requests):
                try:
                    options={**common, **item}
                    if common.get("ocr") is True and "ocr" not in item and Path(item["path"]).suffix.lower() not in IMAGE_TYPES | {".pdf"}:
                        options.pop("ocr")
                    results.append({"index":index,"ok":True,**inspect_page(options,books)})
                except Exception as error:
                    results.append({"index":index,"path":item.get("path") if isinstance(item,dict) else None,
                                    "ok":False,"error":str(error)[:700]})
        answer={"results":results,"ok":all(row["ok"] for row in results)}
    elif op in ("deliver","delivery_identity"):
        stated_job=args.get("job_id")
        verify_job=args.pop("_verify_delivery_job",None) if op=="delivery_identity" else None
        verify_outputs=args.pop("_verify_delivery_outputs",False) if op=="delivery_identity" else False
        args,recipe,identity=prepare_delivery(args,recorded_sources=[] if op=="delivery_identity" and not verify_job else None)
        if op=="delivery_identity":
            if verify_job:
                root=job_root(verify_job)
                record=read_json(root/"report.json")
                checked(delivery_matches(root,record,identity),"批次报表的输入版本或发布目标已变更；请用新 request_id 和 job_id")
                if verify_outputs:
                    checked(record["phase"]=="verified" and not check_receipt(record),"批次中的原作业成品已变化，请核对原回执")
                    for target,artifact in zip(identity["targets"],record["outputs"]):
                        checked(Path(target).is_file() and digest(Path(target))==artifact["sha256"],
                                "批次中的原发布文件已变化，请核对原回执")
            return {"ok":True,"recipe":identity["recipe_key"],"targets":identity["targets"],
                    "job_id":stated_job or None,"overwrite":args.get("overwrite",False)}
        try:
            answer=run_report(args["job_id"],recipe,identity,defer_readback=True)
        except Busy as error:
            answer={"ok":True,"phase":"working","job_id":args["job_id"],"message":str(error)}
    elif op=="fill_template":
        recipe={"template_fill":{k:v for k,v in args.items() if k not in ("job_id","output_parent","output_path","overwrite")}}
        if args.get("output_parent"):
            recipe["output_parent"]=args["output_parent"]
        answer=run_report(args["job_id"],recipe)
    elif op=="resume":
        answer=run_report(args["job_id"])
    elif op=="publish":
        answer=publish_file(args)
    elif op=="status":
        answer=status(args)
    elif op=="checkpoint":
        answer=checkpoint(args)
    elif op=="verify":
        answer=verify(args)
    elif op=="open_output":
        answer=open_output(args)
    else:
        raise ValueError("未知办公工具")
    expected_excel = answer.pop("_expected_excel", None) if isinstance(answer, dict) else None
    fresh_stats = answer.pop("_fresh_stats", None) if isinstance(answer, dict) else None
    if op in ("deliver","fill_template") and args.get("output_path") and answer.get("phase")=="verified":
        publish_report_outputs(op, args, answer, fresh_stats=fresh_stats, defer_final_digest=(op == "deliver"))
    if op in ("deliver", "fill_template", "python_script", "code_exec"):
        from readback import attach_readback, readback as verify_single_file
        if expected_excel and answer.get("phase") == "publication_pending":
            # Ensure deferred Excel structural verification still runs on the job copy when publication fails.
            for item in answer.get("files") or []:
                exp = expected_excel.get(item.get("filename") or Path(item["path"]).name)
                if exp is not None:
                    verify_single_file(item, expected_sheets=exp)
        attach_readback(answer, expected_excel=expected_excel)
        if answer.get("verified_readback") and isinstance(answer.get("files"), list):
            # Keep files compact without duplicating bytes/sha256 already confirmed in verified_readback.
            checked_paths = {item["path"] for item in answer["verified_readback"]}
            answer["files"] = [
                {k: v for k, v in f.items() if k not in ("bytes", "sha256")}
                if f.get("path") in checked_paths else f
                for f in answer["files"]
            ]
    ok=(answer.get("phase") not in {"needs_input","output_changed"}
        and answer.get("verified") is not False and answer.get("opened") not in (False,"unconfirmed")
        and answer.get("selection_verified") is not False)
    return {"ok":ok,**answer}


_RESULT_PAGE_CACHE = OrderedDict()
_RESULT_PAGE_CACHE_LOCK = Lock()
_RESULT_PAGE_CACHE_LIMIT = 8
_RESULT_PAGE_TTL_SECONDS = 300.0
_RESULT_PAGE_MAX_BYTES = 24 * 1024 * 1024


def _result_page_cache_key(op, args, stamp):
    try:
        base = state_directory() if STATE == _INITIAL_STATE else STATE
        clean_args = (
            {k: v for k, v in args.items() if k not in ("_known_etags", "_force_full")}
            if isinstance(args, dict)
            else args
        )
        payload = {"state": str(base), "op": op, "args": clean_args, "sha256": stamp}
        return canonical_digest(payload)[:32]
    except Exception:
        return None


def _result_page_cache_dir():
    base = state_directory() if STATE == _INITIAL_STATE else STATE
    return base / ".read-jobs"


def _store_result_page(op, args, stamp, raw, ok_flag=True):
    key = _result_page_cache_key(op, args, stamp)
    if key is None:
        return
    raw_bytes = raw.encode("utf-8")
    if len(raw_bytes) > _RESULT_PAGE_MAX_BYTES:
        return
    now_mono = time.monotonic()
    with _RESULT_PAGE_CACHE_LOCK:
        _RESULT_PAGE_CACHE[key] = (now_mono, stamp, ok_flag, raw)
        _RESULT_PAGE_CACHE.move_to_end(key)
        while len(_RESULT_PAGE_CACHE) > _RESULT_PAGE_CACHE_LIMIT:
            _RESULT_PAGE_CACHE.popitem(last=False)
    try:
        cache_dir = _result_page_cache_dir()
        cache_dir.mkdir(parents=True, exist_ok=True)
        target = cache_dir / f"rp_{key}.txt"
        if not target.is_file():
            with tempfile.NamedTemporaryFile("wb", dir=cache_dir, delete=False, suffix=".tmp") as out:
                tmp = Path(out.name)
                try:
                    out.write(raw_bytes)
                    out.flush()
                except BaseException:
                    out.close()
                    tmp.unlink(missing_ok=True)
                    raise
            try:
                os.replace(tmp, target)
            finally:
                tmp.unlink(missing_ok=True)
    except OSError:
        pass


def _lookup_result_page(op, args, stamp):
    if not isinstance(stamp, str) or not re.fullmatch(r"[0-9a-f]{64}", stamp):
        return None
    key = _result_page_cache_key(op, args, stamp)
    if key is None:
        return None
    now_mono = time.monotonic()
    with _RESULT_PAGE_CACHE_LOCK:
        entry = _RESULT_PAGE_CACHE.get(key)
        if entry is not None:
            stored_at, cached_stamp, ok_flag, raw = entry
            if (now_mono - stored_at) <= _RESULT_PAGE_TTL_SECONDS and cached_stamp == stamp:
                _RESULT_PAGE_CACHE.move_to_end(key)
                return ok_flag, raw
            _RESULT_PAGE_CACHE.pop(key, None)
    try:
        target = _result_page_cache_dir() / f"rp_{key}.txt"
        if target.is_file():
            st = target.stat()
            if (time.time() - st.st_mtime) <= _RESULT_PAGE_TTL_SECONDS and st.st_size <= _RESULT_PAGE_MAX_BYTES:
                data = target.read_bytes()
                if hashlib.sha256(data).hexdigest() == stamp:
                    raw = data.decode("utf-8")
                    ok_flag = True
                    try:
                        parsed = json.loads(raw)
                        if isinstance(parsed, dict):
                            ok_flag = bool(parsed.get("ok", True))
                    except ValueError:
                        pass
                    with _RESULT_PAGE_CACHE_LOCK:
                        _RESULT_PAGE_CACHE[key] = (now_mono, stamp, ok_flag, raw)
                        _RESULT_PAGE_CACHE.move_to_end(key)
                        while len(_RESULT_PAGE_CACHE) > _RESULT_PAGE_CACHE_LIMIT:
                            _RESULT_PAGE_CACHE.popitem(last=False)
                    return ok_flag, raw
    except OSError:
        pass
    return None


def _slice_result_page(raw, stamp, ok_flag, page):
    page = {} if page is None else page
    checked(isinstance(page, dict), "result_page 需要 offset、limit 和可选 sha256")
    offset, limit = page.get("offset", 0), page.get("limit", 24000)
    checked(type(offset) is int and 0 <= offset <= len(raw) and type(limit) is int and 1 <= limit <= 30000, "回执分页位置或长度无效")
    checked((not offset and "sha256" not in page) or page.get("sha256") == stamp, "回执内容已变化，请从第一页重新读取")
    end = min(offset + limit, len(raw))
    return {"ok": ok_flag, "paged": True, "format": "json", "sha256": stamp, "offset": offset,
            "next_offset": end if end < len(raw) else None, "total_characters": len(raw), "text": raw[offset:end],
            "hint": "继续使用相同读取参数，在 result_page 传下一 offset 和本页 sha256。"}


def answer(op, args):
    token=pageable_result.set(op in PAGED_READS)
    try:
        args=dict(args) if isinstance(args,dict) else args
        if isinstance(args, dict):
            # Strip gateway-injected policy hint metadata before strict arg/digest checks;
            # disk runtime-policy.json v2 remains the single source of truth.
            args.pop("_policy_mode", None)
            args.pop("_policy_v2", None)
        batch_preview=args.pop("_batch_preview",False) is True
        ide_view=args.pop("_ide_view",False) is True
        page=args.pop("result_page",None)
        if page is not None and op not in PAGED_READS:
            raise ValueError("只读工具支持回执分页")
        if isinstance(page, dict) and page.get("sha256"):
            cached = _lookup_result_page(op, args, page.get("sha256"))
            if cached is not None:
                ok_flag, raw = cached
                return _slice_result_page(raw, page["sha256"], ok_flag, page)
        result = request(op, args)
        if ide_view:
            inline_limit = 4 * 1024 * 1024
        elif op == "files" and isinstance(args, dict) and args.get("action") == "read_bytes":
            inline_limit = 1024 * 1024
        elif op == "files" and isinstance(args, dict) and args.get("action") in FILES_READ_ACTIONS:
            inline_limit = 64 * 1024 if batch_preview else FILES_READ_INLINE_LIMIT_BYTES
        elif op in ("read_spill", "resolve_paths", "delivery_identity"):
            inline_limit = PAGED_READ_INLINE_LIMIT_BYTES
        elif op in PAGED_READS:
            inline_limit = 64 * 1024 if batch_preview else PAGED_READ_INLINE_LIMIT_BYTES
        else:
            inline_limit = INLINE_SPILL_LIMIT_BYTES
        return wire_answer(op, result, page, inline_limit, cache_args=args)
    except Busy as exc:
        return {"ok":True,"phase":"working","message":str(exc)}
    except Exception as exc:
        return {"ok":False,"error":str(exc)[:700],"kind":type(exc).__name__}
    finally:
        pageable_result.reset(token)

INLINE_SPILL_LIMIT_BYTES = 16 * 1024
FILES_READ_INLINE_LIMIT_BYTES = 128 * 1024
FILES_READ_ACTIONS = frozenset({"read_text", "read_ranges", "list", "find", "grep", "symbols", "archive_list"})
PAGED_READ_INLINE_LIMIT_BYTES = 190_000
PAGED_READS={"inspect","inspect_many","lookup_records","resolve_record","project_context","code_context","recent_files","form_batch","status","verify","query"}


import threading as _threading
_WIRE_PREENCODED = _threading.local()


def _take_preencoded(obj):
    cached = getattr(_WIRE_PREENCODED, "entry", None)
    _WIRE_PREENCODED.entry = None
    if cached is not None and cached[0] is obj:
        return cached[1]
    return None


def _safe_encode_json_line(obj, *, req_id=None):
    """Serialize obj to a UTF-8 JSONL frame safely; never crashes caller on NaN/non-serializable values."""
    pre = _take_preencoded(obj) if req_id is None else None
    if pre is not None:
        return pre + b"\n"
    target = ({"_req_id": req_id, **obj} if (req_id is not None and isinstance(obj, dict)) else obj)
    try:
        return json.dumps(target, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8") + b"\n"
    except (TypeError, ValueError, OverflowError) as exc:
        err_obj = {"ok": False, "error": f"回执序列化失败：{str(exc)[:300]}", "kind": type(exc).__name__}
        if req_id is not None:
            err_obj["_req_id"] = req_id
        return json.dumps(err_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"


def _isolate_protocol_stdout():
    """Duplicate fd 1 for JSONL protocol frames and redirect OS fd 1 & sys.stdout to stderr."""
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
            os.dup2(err_stream.fileno(), 1)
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
    sys.stdout = err_stream if err_stream is not None else open(os.devnull, "w", encoding="utf-8")
    return os.fdopen(proto_fd, "wb", buffering=0)


_SPILL_PRIMARY_TEXT_KEYS = ("text", "output", "stdout", "rows", "content", "stderr")
_SPILL_PRIMARY_LIST_KEYS = ("items", "matches", "rows", "files", "entries", "results")


def _build_spill_preview(result, raw, spill_id):
    """Build a native text or structured-array spill preview without double-JSON-escaping the payload."""
    head_n, tail_n = 3500, 3500
    meta_extra = {}
    if isinstance(result, dict):
        for tkey in _SPILL_PRIMARY_TEXT_KEYS:
            val = result.get(tkey)
            if isinstance(val, str) and len(val) > 1024:
                if len(val) > head_n + tail_n + 200:
                    omitted = len(val) - head_n - tail_n
                    preview = (
                        val[:head_n]
                        + f"\n... [omitted {omitted} chars -> spill:{spill_id}] ...\n"
                        + val[-tail_n:]
                    )
                else:
                    preview = val
                encoded_len = len(json.dumps(preview, ensure_ascii=False))
                if encoded_len > 12000:
                    half = max(512, int(3500 * (11000 / encoded_len)))
                    omitted = max(0, len(val) - 2 * half)
                    preview = (
                        val[:half]
                        + f"\n... [omitted {omitted} chars -> spill:{spill_id}] ...\n"
                        + val[-half:]
                    )
                meta_extra["preview_field"] = tkey
                return preview, meta_extra

        for lkey in _SPILL_PRIMARY_LIST_KEYS:
            arr = result.get(lkey)
            if isinstance(arr, list) and len(arr) > 0:
                kept_items = []
                budget = 6500
                used = 2
                for item in arr:
                    enc = json.dumps(item, ensure_ascii=False, separators=(",", ":"))
                    step = len(enc) + (1 if kept_items else 0)
                    if used + step > budget:
                        break
                    kept_items.append(item)
                    used += step
                if kept_items:
                    meta_extra["preview_field"] = lkey
                    meta_extra["items_shown"] = len(kept_items)
                    meta_extra["items_total"] = len(arr)
                    return kept_items, meta_extra

    if len(raw) > head_n + tail_n + 200:
        omitted = len(raw) - head_n - tail_n
        preview = (
            raw[:head_n]
            + f"\n... [omitted {omitted} chars -> spill:{spill_id}] ...\n"
            + raw[-tail_n:]
        )
    else:
        preview = raw
    return preview, meta_extra


def wire_answer(op, result, page=None, inline_limit=INLINE_SPILL_LIMIT_BYTES, *, cache_args=None):
    _WIRE_PREENCODED.entry = None
    # Fast path BEFORE json.dumps: multi-MB Base64 _image/_images receipts skip redundant serialization!
    if page is None and isinstance(result, dict) and op in ("inspect", "browser") and ("_image" in result or "_images" in result):
        return result
    if op == "read_spill" and page is None:
        inline_limit = max(inline_limit, PAGED_READ_INLINE_LIMIT_BYTES)
    raw=json.dumps(result,ensure_ascii=False,separators=(",",":"),allow_nan=False)
    data=raw.encode("utf-8")
    if page is None and len(data)<=inline_limit:
        _WIRE_PREENCODED.entry = (result, data)
        return result
    if op not in PAGED_READS:
        if page is not None:
            raise ValueError("只读工具支持回执分页")
        if op=="resolve_paths":
            raise ValueError("路径列表过大，请分批处理")
        spill_id = write_spill(raw)
        preview, preview_meta = _build_spill_preview(result, raw, spill_id)
        control_keys = ("ok", "job_id", "phase", "publication", "error", "status", "session_id", "run_id",
                        "approval_id", "review_id", "resume_ticket", "request_id", "kind", "surface", "origin",
                        "hwnd", "tab_id", "running", "closed", "idle_retry", "background_possible", "cwd",
                        "verified", "launched", "total", "complete", "next_offset", "offset", "sha256", "view",
                        "cancelled", "decision", "path", "output_path", "output_file", "output_to_file",
                        "output_file_bytes", "output_file_lines", "output_file_sha256", "tainted_external",
                        "continuation_hint", "has_more", "next_cursor", "app_id", "file_id", "artifact_id", "record_id",
                        "kernel_restarted", "kernel_pid", "stateful", "session_key", "root", "cols", "directory",
                        "output_truncated", "omitted_bytes", "_bypassed_gates", "policy_mode", "checkpoint_id",
                        "_edit_through", "etag_lease_hit", "post_etag", "line_shifts", "etag")
        kept = {k: result[k] for k in control_keys if k in result}
        if result.get("output_truncated") and isinstance(result.get("spill_id"), str):
            kept["output_spill_id"] = result["spill_id"]
        for key in ("message", "reason", "summary", "next", "explanation"):
            if isinstance(result.get(key), str):
                kept[key] = result[key][:220]
        if isinstance(result.get("snapshot"), dict) and result["snapshot"].get("review_id"):
            kept["snapshot"] = {k: result["snapshot"][k] for k in control_keys if k in result["snapshot"]}
        return {
            "ok": result.get("ok", True),
            **kept,
            **preview_meta,
            "spilled": True,
            "spill_id": spill_id,
            "total_chars": len(raw),
            "preview": preview,
            "hint": f'完整回执已保存至 spill_id={spill_id}，请调用 office.read_spill(spill_id="{spill_id}", offset=0, limit=12000, query=...) 翻页或搜索。',
        }
    stamp=hashlib.sha256(data).hexdigest()
    ok_flag=result.get("ok", True)
    paged = _slice_result_page(raw, stamp, ok_flag, page)
    if cache_args is not None and paged.get("next_offset") is not None:
        _store_result_page(op, cache_args, stamp, raw, ok_flag)
    return paged


def _current_rss_bytes():
    try:
        import ctypes
        from ctypes import wintypes
        class _PMC(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
            ]
        pmc = _PMC()
        pmc.cb = ctypes.sizeof(_PMC)
        h = ctypes.windll.kernel32.GetCurrentProcess()
        if ctypes.windll.psapi.GetProcessMemoryInfo(h, ctypes.byref(pmc), pmc.cb):
            return int(pmc.WorkingSetSize)
    except Exception:
        pass
    return None


def _stale_repl_kernel_pids(records):
    """Internal idle probe. Return only PIDs whose recorded identity is disproved."""
    from job_approval import _pid_creation_time
    kernel_script = os.path.normcase(str(Path(__file__).with_name("py_repl.py").resolve()))
    filetime_epoch = 116444736000000000
    stale = []
    for pid, expected, seen_ms, denied in records:
        created = _pid_creation_time(pid)
        if created is not None and expected is not None:
            if str(created) != expected:
                stale.append(pid)
            continue
        # Older workers supplied just a PID. Check its birth against the receipt and,
        # on access denial, match the actual kernel argv without returning it to Node.
        if created is not None:
            if (created - filetime_epoch) // 10000 > seen_ms:
                stale.append(pid)
                continue
            if not denied:
                continue
        try:
            import psutil
        except ImportError:
            continue
        try:
            # psutil retries with system process information when OpenProcess is denied.
            proc = psutil.Process(pid)
            born = proc.create_time()
            if expected is not None:
                mismatch = abs(born - (int(expected) - filetime_epoch) / 10_000_000) > 0.000002
            else:
                mismatch = born * 1000 >= seen_ms + 1
                if denied and not mismatch:
                    argv = proc.cmdline()[1:]
                    if argv[:4] == ["-B", "-u", "-X", "utf8"]:
                        argv = argv[4:]
                    mismatch = len(argv) < 2 or os.path.normcase(argv[0]) != kernel_script or argv[1] != "--kernel"
            if mismatch:
                stale.append(pid)
        except psutil.NoSuchProcess:
            stale.append(pid)
        except (psutil.AccessDenied, OSError):
            pass  # A transient query failure is retried at the next idle check.
    return stale


def _writer_heartbeat(stop_event, proto_out, stdout_lock, interval):
    from threading import main_thread
    main = main_thread()
    started = last_progress = time.monotonic()
    if stop_event.wait(interval):
        return
    try:
        import psutil
        process = psutil.Process()
    except ImportError:
        process = None
    previous = None
    while not stop_event.is_set():
        now_mono = time.monotonic()
        if now_mono - started > 29 * 60:
            return
        # Holding the last frame also distinguishes successive calls at the same instruction.
        frame = sys._current_frames().get(main.ident)
        if frame is None:
            return
        cpu = None
        if process is not None:
            try:
                cpu = next((t.user_time + t.system_time for t in process.threads() if t.id == main.native_id), None)
            except (psutil.Error, OSError):
                pass
        position = (frame, frame.f_lasti, cpu)
        if position != previous:
            previous = position
            last_progress = now_mono
        if now_mono - last_progress < 4 * interval:
            with stdout_lock:
                if stop_event.is_set():
                    return
                try:
                    proto_out.write(b'{"_worker_heartbeat":true}\n')
                    proto_out.flush()
                except OSError:
                    return
        stop_event.wait(interval)


def _handle_cancel_session_op(mode_flag, args):
    """Handle B-08 targeted session cancellation without terminating sibling sessions."""
    payload = args if isinstance(args, dict) else {}
    session_id = payload.get("session_id")
    chat_session_id = payload.get("chat_session_id") or payload.get("_chat_session_id")
    run_id = payload.get("run_id") or payload.get("_run_id")
    task_id = payload.get("task_id")
    target_req_id = payload.get("target_req_id")
    if mode_flag == "--pty-worker":
        stopped = []
        try:
            import pty_sessions
            owner_scope = None
            if run_id or chat_session_id:
                owner_sid = f"run:{run_id}" if run_id else f"chat:{chat_session_id}"
                owner_scope = (owner_sid, run_id, chat_session_id)
            if isinstance(session_id, str) and session_id.strip():
                sess = pty_sessions.MANAGER.get(session_id.strip())
                if sess is not None and (owner_scope is None or pty_sessions._session_matches_owner(sess, owner_scope)):
                    try:
                        pty_sessions.stop_detached_process(session_id.strip(), owner_scope=owner_scope)
                        stopped.append(session_id.strip())
                    except Exception:
                        pass
            elif owner_scope is not None:
                for row in pty_sessions.MANAGER.list_sessions(owner_scope=owner_scope):
                    sid = row.get("session_id") or row.get("process_id")
                    if sid and row.get("session_alive"):
                        try:
                            pty_sessions.stop_detached_process(sid, owner_scope=owner_scope)
                            stopped.append(sid)
                        except Exception:
                            pass
        except Exception as exc:
            return {"ok": False, "cancelled": False, "error": str(exc)[:300]}
        return {"ok": True, "cancelled": True, "target_req_id": target_req_id, "stopped_sessions": stopped}
    if mode_flag == "--check-worker":
        cancelled_jobs = []
        repl_result = None
        try:
            import code_checks
            cancelled_jobs = code_checks.cleanup_session_jobs(
                session_id=chat_session_id or session_id,
                run_id=run_id,
                unclaimed_only=False,
            )
        except Exception:
            pass
        if "py_repl" in sys.modules:
            repl_mod = sys.modules["py_repl"]
            try:
                if hasattr(repl_mod, "cancel_session_op"):
                    repl_result = repl_mod.cancel_session_op(payload)
                elif hasattr(repl_mod, "cancel_session"):
                    repl_result = repl_mod.cancel_session(
                        session_id=session_id,
                        chat_session_id=chat_session_id,
                        run_id=run_id,
                        task_id=task_id,
                    )
            except Exception as exc:
                repl_result = {"ok": False, "error": str(exc)[:200]}
        return {
            "ok": True,
            "cancelled": True,
            "target_req_id": target_req_id,
            "cancelled_jobs": cancelled_jobs,
            **({"repl": repl_result} if repl_result is not None else {}),
        }
    return {"ok": True, "cancelled": False}


if __name__=="__main__":
    if sys.argv[1] == "--probe-repl-kernels":
        print(json.dumps(_stale_repl_kernel_pids(json.load(sys.stdin))))
        sys.exit(0)
    modes={"--image-worker":{"inspect"},"--ocr-worker":{"inspect","inspect_many"},"--browser-worker":{"browser_workflow","browser","work_origin"}, "--paths":{"resolve_paths"}, "--check-worker":{"code_check","code_exec","python_script","cancel_session_op"},
           "--pty-worker":{"exec_pty","write_stdin","resume_pty_approval","cancel_session_op","pty_worker_usage"},
           "--writer":{"checkpoint","deliver","fill_template","resume","publish","code_patch","apply_patch","files","plan","web_fetch","open_output","git","code_context"},
           "--reader":PAGED_READS | {"files","web_fetch","plan","read_spill","delivery_identity","git"}}
    if sys.argv[1] in modes:
        proto_out = _isolate_protocol_stdout()
        mode_flag = sys.argv[1]
        operations = modes[mode_flag]
        if mode_flag == "--ocr-worker":
            import ctypes.wintypes
            ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x4000)
            # Optional OCR dependencies must not prevent ordinary office reads.
            try:
                from document_ocr import engine
                engine()
            except (ImportError, OSError, RuntimeError):
                pass
        if mode_flag == "--check-worker":
            import code_checks
            import job_approval
            import msvcrt
            import threading
            code_checks.IN_PERSISTENT_WORKER = True
            job_approval.REPL_APPROVAL_WORKER = True
            for _stream in (sys.stdin, proto_out, sys.stderr):
                try:
                    os.set_handle_inheritable(msvcrt.get_osfhandle(_stream.fileno()), False)
                except (OSError, ValueError, AttributeError):
                    pass
            _check_stdout_lock = threading.Lock()
            def _emit_active_jobs(count):
                try:
                    frame = json.dumps({"_worker_active_jobs": int(count)}, separators=(",", ":")).encode("utf-8") + b"\n"
                    with _check_stdout_lock:
                        proto_out.write(frame)
                        proto_out.flush()
                except OSError:
                    pass
            code_checks.set_active_jobs_callback(_emit_active_jobs)
        else:
            _check_stdout_lock = None
        if mode_flag == "--pty-worker":
            import threading
            from concurrent.futures import ThreadPoolExecutor
            PTY_FRAME_MAX_BYTES = int(3.5 * 1024 * 1024)
            PTY_CONTROL_KEYS = (
                "active_pty_count", "_worker_usage_seq", "_worker_rss_bytes", "_worker_pending_approvals",
                "ok", "session_id", "process_id", "pid", "running", "session_alive", "exit_code",
                "cwd", "log_path", "detached", "timed_out", "closed", "phase", "approval_id",
                "review_id", "resume_ticket", "error", "mode", "pty_mode", "cols", "rows", "resized",
                "output_bytes", "total_bytes", "offset", "next_offset", "has_more", "eof", "command",
                "_bypassed_gates", "policy_mode", "checkpoint_id",
            )
            try:
                from pty_sessions import cleanup_orphan_temp_dirs
                cleanup_orphan_temp_dirs()
            except Exception:
                pass
            stdout_lock = threading.Lock()
            if os.environ.pop("GEMINI_OFFICE_PTY_ANNOUNCE_PROTOCOL", None) == "1":
                proto_out.write(b'{"_worker_protocol":"multiplex"}\n')
                proto_out.flush()
            def _encode_pty_frame(result, req_id):
                base = result if isinstance(result, dict) else {"ok": True, "result": result}
                framed = ({"_req_id": req_id, **base} if req_id is not None else base)
                try:
                    payload = json.dumps(framed, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8") + b"\n"
                except (TypeError, ValueError, OverflowError) as exc:
                    return _safe_encode_json_line(
                        {"ok": False, "error": f"终端回执序列化失败：{str(exc)[:300]}", "kind": type(exc).__name__},
                        req_id=req_id,
                    )
                if len(payload) <= PTY_FRAME_MAX_BYTES:
                    return payload
                raw_str = json.dumps(base, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
                spill_id = write_spill(raw_str)
                # Keep preview strictly under 16,384-char inline cap even after outer JSON escaping (P1-05).
                head_n, tail_n = 3500, 3500
                if len(raw_str) > head_n + tail_n + 200:
                    omitted = len(raw_str) - head_n - tail_n
                    preview = (
                        raw_str[:head_n]
                        + f'\n... [omitted {omitted} chars, spill_id={spill_id}; call office.read_spill(spill_id="{spill_id}", offset=..., query=...)] ...\n'
                        + raw_str[-tail_n:]
                    )
                else:
                    preview = raw_str
                kept = {k: base[k] for k in PTY_CONTROL_KEYS if k in base}
                spilled_obj = {
                    **({"_req_id": req_id} if req_id is not None else {}),
                    "ok": base.get("ok", True),
                    **kept,
                    "spilled": True,
                    "spill_id": spill_id,
                    "total_chars": len(raw_str),
                    "preview": preview,
                    "hint": f'终端回执超过 3.5 MiB 已落盘至 spill_id={spill_id}，请调用 office.read_spill(spill_id="{spill_id}", offset=0, limit=12000, query=...) 翻页或检索。',
                }
                return _safe_encode_json_line(spilled_obj)
            def _send_pty_frame(result, req_id):
                payload = _encode_pty_frame(result, req_id)
                with stdout_lock:
                    try:
                        proto_out.write(payload)
                        proto_out.flush()
                    except OSError:
                        pass

            def _handle_pty_frame(item):
                req_id = None
                op = None
                try:
                    req_id = item.get("req_id")
                    op = item["name"]
                    checked(op in operations, "此操作不属于当前办公进程")
                    if op == "pty_worker_usage":
                        result = {"ok": True}
                    elif op == "resume_pty_approval":
                        from job_approval import resume_pty_approval
                        try:
                            result = resume_pty_approval(item["args"])
                        except (Busy, OSError, ValueError, RuntimeError) as error:
                            result = {"ok": False, "phase": "needs_review", "error": str(error)[:500]}
                    elif op == "cancel_session_op":
                        result = _handle_cancel_session_op("--pty-worker", item.get("args"))
                    else:
                        result = answer(op, item["args"])
                except Exception as error:
                    result = {"ok": False, "error": str(error)[:500]}
                if not isinstance(result, dict):
                    result = {"ok": True, "result": result}
                try:
                    from pty_sessions import MANAGER
                    if op not in ("exec_pty", "write_stdin") or "_worker_usage_seq" not in result:
                        result.update(MANAGER.worker_usage(reap=op == "pty_worker_usage"))
                    result["_worker_rss_bytes"] = _current_rss_bytes()
                except (ImportError, OSError, RuntimeError):
                    pass  # Preserve the operation receipt when worker telemetry is unavailable.
                _send_pty_frame(result, req_id)
            with ThreadPoolExecutor(max_workers=8) as data_pool, ThreadPoolExecutor(max_workers=4) as control_pool:
                try:
                    for line in sys.stdin.buffer:
                        if not line or not line.strip():
                            continue
                        try:
                            item = json.loads(line)
                        except (ValueError, RecursionError) as error:
                            _send_pty_frame({"ok": False, "error": str(error)[:500]}, None)
                            continue
                        op = item.get("name") if isinstance(item, dict) else None
                        args = item.get("args") if op == "exec_pty" else None
                        control = op in ("cancel_session_op", "resume_pty_approval", "pty_worker_usage") or (
                            isinstance(args, dict) and args.get("action") in ("stop", "logs", "status", "list", "resize")
                        )
                        pool = control_pool if control else data_pool
                        pool.submit(_handle_pty_frame, item)
                finally:
                    try:
                        from pty_sessions import MANAGER
                        MANAGER.close_all()
                    except Exception:
                        pass
        else:
            import queue as _queue
            import threading
            stdout_lock = _check_stdout_lock or threading.Lock()
            writer_hb_sec = 15.0
            if mode_flag == "--writer":
                try:
                    writer_hb_sec = max(0.05, float(os.environ.get("GEMINI_OFFICE_WRITER_HEARTBEAT_SEC", "15")))
                except ValueError:
                    writer_hb_sec = 15.0

            writer_cancelled = threading.Event() if mode_flag == "--writer" else None
            def _iter_work_items():
                if mode_flag not in ("--check-worker", "--writer"):
                    for raw_line in sys.stdin.buffer:
                        if raw_line and raw_line.strip():
                            yield (raw_line, None)
                    return
                # Conflict #16: Independent stdin reader thread for --check-worker so out-of-band
                # _oob:true cancel_session_op frames terminate ONLY the targeted child REPL/check
                # JobObject while the main thread is busy, without ever killing the shared worker!
                work_q = _queue.Queue()
                writer_request = None

                def _dispatch_oob_cancel(oob_item):
                    cancel_id = oob_item.get("_cancel_id")
                    try:
                        if mode_flag == "--writer":
                            matched = bool(writer_request and (oob_item.get("args") or {}).get("target_req_id") == writer_request)
                            if matched:
                                writer_cancelled.set()
                            res = {"ok": True, "cancelled": matched}
                        else:
                            res = _handle_cancel_session_op("--check-worker", oob_item.get("args"))
                    except Exception as exc:
                        res = {"ok": False, "cancelled": False, "error": str(exc)[:300]}
                    oob_reply = {
                        "_oob_cancel": True,
                        **({"_oob_cancel_id": cancel_id} if cancel_id is not None else {}),
                        **(res if isinstance(res, dict) else {"ok": True, "result": res}),
                    }
                    oob_payload = _safe_encode_json_line(oob_reply)
                    with stdout_lock:
                        try:
                            proto_out.write(oob_payload)
                            proto_out.flush()
                        except OSError:
                            pass

                def _stdin_reader():
                    nonlocal writer_request
                    try:
                        for raw_line in sys.stdin.buffer:
                            if not raw_line or not raw_line.strip():
                                continue
                            parsed = None
                            try:
                                parsed = json.loads(raw_line)
                            except Exception:
                                parsed = None
                            if (
                                isinstance(parsed, dict)
                                and parsed.get("_oob") is True
                                and parsed.get("name") == "cancel_session_op"
                            ):
                                if mode_flag == "--writer":
                                    _dispatch_oob_cancel(parsed)
                                else:
                                    threading.Thread(target=_dispatch_oob_cancel, args=(parsed,), daemon=True).start()
                                continue
                            if mode_flag == "--writer":
                                writer_request = (parsed or {}).get("_writer_req_id") if isinstance(parsed, dict) else None
                                writer_cancelled.clear()
                            work_q.put((raw_line, parsed))
                    except OSError:
                        pass
                    finally:
                        work_q.put(None)

                reader_thread = threading.Thread(target=_stdin_reader, daemon=True, name="CheckWorkerStdinReader")
                reader_thread.start()
                while True:
                    entry = work_q.get()
                    if entry is None:
                        break
                    yield entry

            req_count = 0
            try:
                for line, pre_parsed in _iter_work_items():
                    op = None
                    hb_stop = None
                    hb_thread = None
                    if mode_flag in ("--writer", "--check-worker"):
                        hb_stop = threading.Event()
                        hb_thread = threading.Thread(target=_writer_heartbeat,
                                                     args=(hb_stop, proto_out, stdout_lock, writer_hb_sec), daemon=True)
                        hb_thread.start()
                    try:
                        item = pre_parsed if pre_parsed is not None else json.loads(line)
                        op = item["name"]
                        args = item["args"]
                        writer_export = mode_flag == "--writer" and (
                            (op == "query" and args.get("output_to_file")) or
                            (op == "inspect" and args.get("mode") == "extract_to_file"
                             and (args.get("output_to_file") or args.get("output_path"))))
                        checked(op in operations or writer_export, "此操作不属于当前办公进程")
                        if writer_cancelled is not None and writer_cancelled.is_set():
                            result = {"ok": False, "code": "RUN_SOFT_STOPPED", "phase": "run_soft_stopped", "error": "当前任务已单窗软停"}
                        elif op == "cancel_session_op":
                            result = _handle_cancel_session_op(mode_flag, item.get("args"))
                        else:
                            result = answer(op, item["args"])
                    except Exception as error:
                        result = {"ok": False, "error": str(error)[:500]}
                    finally:
                        if hb_stop is not None:
                            hb_stop.set()
                        if hb_thread is not None:
                            hb_thread.join(timeout=0.5)
                    req_count += 1
                    if isinstance(result, dict) and (req_count % 8 == 0 or mode_flag == "--image-worker"):
                        rss = _current_rss_bytes()
                        if rss is not None:
                            _WIRE_PREENCODED.entry = None
                            result = {**result, "_worker_rss_bytes": rss}
                    if mode_flag == "--check-worker" and isinstance(result, dict):
                        if op == "python_script" and os.name == "nt" and result.get("stateful") and type(result.get("kernel_pid")) is int:
                            created = job_approval._pid_creation_time(result["kernel_pid"])
                            if created is not None:
                                result = {**result, "_worker_kernel_created": str(created)}
                        try:
                            import code_checks
                            active_jobs = code_checks.active_job_count()
                            if active_jobs > 0:
                                _WIRE_PREENCODED.entry = None
                                result = {**result, "_active_jobs": active_jobs}
                            else:
                                _WIRE_PREENCODED.entry = None
                                result = {**result, "_active_jobs": 0}
                        except Exception:
                            pass
                    payload = _safe_encode_json_line(result)
                    with stdout_lock:
                        proto_out.write(payload)
                        proto_out.flush()
            finally:
                if mode_flag == "--check-worker":
                    try:
                        import code_checks
                        code_checks.cleanup_all_local_jobs()
                    except Exception:
                        pass
                    if "py_repl" in sys.modules:
                        try:
                            sys.modules["py_repl"].shutdown_all()
                        except Exception:
                            pass
    else:
        result=answer(sys.argv[1],json.load(sys.stdin))
        sys.stdout.buffer.write(_safe_encode_json_line(result).rstrip(b"\n"))
