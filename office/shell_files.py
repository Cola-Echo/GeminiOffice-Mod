"""Look up visible Windows files, folders and shortcuts by name using the user's real shell folders."""
import fnmatch
import os
import stat
from collections import deque
from pathlib import Path
from time import monotonic

from win32com.shell import shell, shellcon

from office.project_space import local_path, ordinary_path


def search(args):
    location=args.get("directory","desktop")
    query=args.get("match","")
    if not isinstance(query,str) or len(query)>240:
        raise ValueError("match 使用名称片段或通配符")
    if location=="desktop":
        roots=[Path(shell.SHGetFolderPath(0,n,0,0)) for n in (shellcon.CSIDL_DESKTOPDIRECTORY,shellcon.CSIDL_COMMON_DESKTOPDIRECTORY)]
    elif location=="downloads":
        from received_files import downloads_folder
        roots=[downloads_folder()]
    else:
        directory=local_path(location)
        if not directory.is_absolute(): raise ValueError("directory 使用 desktop、downloads 或本机文件夹完整路径")
        roots=[ordinary_path(directory)]
    folders=list(dict.fromkeys(p.resolve() for p in roots if p.is_dir()))
    if not folders: raise ValueError("找不到所选文件夹")
    types=args.get("extensions",[])
    if not isinstance(types,list) or len(types)>32 or not all(isinstance(e,str) and 1<=len(e)<=24 and e.strip(".").isalnum() for e in types):
        raise ValueError("extensions 传文件扩展名列表")
    types={"."+e.lower().lstrip(".") for e in types}
    query=query.strip().casefold()
    pattern=any(c in query for c in "*?[")
    recurse=args.get("recursive",bool(query or types))
    if not isinstance(recurse,bool): raise ValueError("recursive 使用布尔值")
    limit=args.get("limit",40)
    if type(limit) is not int or not 1<=limit<=120: raise ValueError("limit 使用 1 至 120 的整数")
    pending=deque(folders)
    items=[]
    skipped=visited=matched=0
    until=monotonic()+18
    timed_out=False
    top_only=False
    checked_roots=set(folders)
    protected=set()
    # The starting folders are canonical and reparse points are never traversed.
    # Comparing ordinary children by path avoids opening every directory twice on NTFS.
    from office.project_space import _protected_locations,state_directory
    protected.update(_protected_locations(Path(os.environ["LOCALAPPDATA"]),Path(os.environ["APPDATA"]),state_directory()))
    while pending and not timed_out:
        folder=pending.popleft()
        if folder not in checked_roots and items and "recursive" not in args:
            top_only=all(p in checked_roots for p in (Path(item[1]["path"]).parent for item in items))
            if top_only: break
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    visited+=1
                    if visited%256==0 and monotonic()>until:
                        timed_out=True
                        break
                    try:
                        info=entry.stat(follow_symlinks=False)
                        if info.st_file_attributes & (stat.FILE_ATTRIBUTE_SYSTEM|stat.FILE_ATTRIBUTE_HIDDEN|stat.FILE_ATTRIBUTE_REPARSE_POINT):
                            continue
                        path=Path(entry.path)
                        directory=stat.S_ISDIR(info.st_mode)
                        if directory:
                            if recurse and path not in protected:
                                pending.append(path)
                        elif not stat.S_ISREG(info.st_mode):
                            continue
                        name=entry.name.casefold()
                        if (types and (directory or path.suffix.lower() not in types) or
                                not (fnmatch.fnmatchcase(name,query) if pattern else query in name)):
                            continue
                        matched+=1
                        rank=(name!=query,len(path.parts),name,str(path).casefold())
                        record={"name":entry.name,"path":str(path),"kind":"folder" if directory else
                                "shortcut" if path.suffix.lower() in {".lnk",".url"} else "file"}
                        if not directory: record["bytes"]=info.st_size
                        items.append((rank,record))
                        if len(items)>=2*limit: items=sorted(items,key=lambda pair:pair[0])[:limit]
                    except OSError:
                        skipped+=1
        except OSError:
            skipped+=1
    hits=[row for _,row in sorted(items,key=lambda pair:pair[0])[:limit]]
    complete=not timed_out and not skipped
    return {"ok":True,"phase":"found" if hits else "not_found" if complete else "partial",
            "matches":hits,"matched_count":matched,"complete":complete,"result_truncated":matched>len(hits),
            "searched":[str(p) for p in folders],"scope":"top_level" if top_only or not recurse else "recursive",
            "visited":visited,"unreadable_entries":skipped}
