// Unified disk-first workspace registry shared across Chrome & Edge instances.
// Persists office-jobs/.workspace/registry.json atomically and emits workspace_changed events.
import {randomUUID} from 'node:crypto';
import {renameSync} from 'node:fs';
import {mkdir,open,readdir,readFile,rename,stat,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const defaultRuntime=fileURLToPath(new URL('../',import.meta.url));
const RUN_ID_RE=/^[a-zA-Z0-9._-]{1,80}$/;
const registryLocks=new Map();
export const WORKSPACE_LOCK_STALE_MS=15_000;
export const WORKSPACE_LOCK_TIMEOUT_MS=20_000;

async function retryFs(op) {
  for (let attempt=0;;attempt++) {
    try {return await op();}
    catch(error) {
      if (attempt>=5 || !['EPERM','EBUSY','EACCES'].includes(error?.code)) throw error;
      await delay(15*(attempt+1));
    }
  }
}

function normalizePathKey(raw) {
  if (typeof raw!=='string') return '';
  return raw.trim().replace(/[\\/]+/g,'\\').replace(/\\+$/,'').toLowerCase();
}

function normalizeStringArray(arr,max=64,maxLen=320) {
  if (!Array.isArray(arr)) return [];
  const seen=new Set();
  const out=[];
  for (const item of arr) {
    if (typeof item!=='string') continue;
    const cleaned=item.trim().slice(0,maxLen);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length>=max) break;
    }
  }
  return out;
}

function safeBrand(raw) {
  const cleaned=String(raw || 'browser').trim().toLowerCase().replace(/[^a-z0-9_-]/g,'');
  return cleaned.slice(0,24) || 'browser';
}

function safeSourceInstance(args={}) {
  const raw=args?.source_instance ?? args?.sourceInstance ?? args?.browser_instance ?? args?.browserInstance ?? null;
  if (typeof raw!=='string') return null;
  const trimmed=raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._:-]{1,95}$/.test(trimmed)?trimmed:null;
}

function emptyRegistry() {
  return {
    schema_version:1,
    rev:0,
    updated_at:0,
    projects:[],
    deleted_projects:{},
    chat_bindings:{},
    task_threads:{},
    preferences:{}
  };
}

function sanitizeDeletedProjects(raw) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return {};
  const entries=[];
  for (const [k,v] of Object.entries(raw)) {
    const id=String(k || '').trim().slice(0,120);
    const ts=Number(v);
    if (id && Number.isFinite(ts) && ts>0) entries.push([id,Math.round(ts)]);
  }
  entries.sort((a,b)=>a[1]-b[1]);
  return Object.fromEntries(entries.slice(-128));
}

function projectIdentityKeys(p) {
  const keys=[];
  if (!p || typeof p!=='object') return keys;
  const fk=typeof p.folder_key==='string' && p.folder_key.trim()?p.folder_key.trim().toLowerCase():'';
  if (fk) keys.push('fk:'+fk);
  const pathKey=normalizePathKey(p.root || p.path || p.folder || '');
  if (pathKey) keys.push('path:'+pathKey);
  const id=typeof (p.id ?? p.project_id)==='string' && String(p.id ?? p.project_id).trim()
    ? String(p.id ?? p.project_id).trim() : '';
  if (id) keys.push('id:'+id);
  if (Array.isArray(p.aliases)) {
    for (const a of p.aliases) {
      if (typeof a==='string' && a.trim()) keys.push('id:'+a.trim());
    }
  }
  return keys;
}

function sanitizeProject(raw,now=Date.now()) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return null;
  const id=String(raw.id ?? raw.project_id ?? '').trim().slice(0,120) || ('proj_'+randomUUID().replace(/-/g,'').slice(0,12));
  const root=typeof (raw.root ?? raw.path ?? raw.folder)==='string'
    ? String(raw.root ?? raw.path ?? raw.folder).trim().slice(0,1024) : '';
  const folderKey=typeof (raw.folder_key ?? raw.folderKey)==='string'
    ? String(raw.folder_key ?? raw.folderKey).trim().toLowerCase().slice(0,128) : '';
  const name=typeof raw.name==='string'?raw.name.trim().slice(0,200):'';
  const body=typeof (raw.body ?? raw.description ?? raw.instructions)==='string'
    ? String(raw.body ?? raw.description ?? raw.instructions).slice(0,32000) : '';
  const updatedAt=Number.isFinite(Number(raw.updated_at ?? raw.updatedAt))
    ? Math.round(Number(raw.updated_at ?? raw.updatedAt)) : now;
  const createdAt=Number.isFinite(Number(raw.created_at ?? raw.createdAt))
    ? Math.round(Number(raw.created_at ?? raw.createdAt)) : updatedAt;
  const out={
    id,
    name:name || (root?root.split(/[\\/]/).filter(Boolean).pop() || id:id),
    ...(root?{root}:{}),
    ...(folderKey?{folder_key:folderKey}:{}),
    ...(body?{body}:{}),
    ...(typeof raw.description==='string' && raw.description.trim()?{description:raw.description.trim().slice(0,4000)}:{}),
    linked_folders:normalizeStringArray(raw.linked_folders ?? raw.linkedFolders,32,1024),
    skills:normalizeStringArray(raw.skills,64,240),
    pinned_skills:normalizeStringArray(raw.pinned_skills ?? raw.pinnedSkills,64,240),
    ...(raw.policy_profile && typeof raw.policy_profile==='object' && !Array.isArray(raw.policy_profile)
      ? {policy_profile:raw.policy_profile} : {}),
    ...(typeof raw.output_dir==='string' && raw.output_dir.trim()?{output_dir:raw.output_dir.trim().slice(0,1024)}:{}),
    archived:raw.archived===true,
    created_at:createdAt,
    updated_at:updatedAt
  };
  if (Array.isArray(raw.aliases) && raw.aliases.length) {
    out.aliases=normalizeStringArray(raw.aliases,16,120).filter(a=>a!==id);
    if (!out.aliases.length) delete out.aliases;
  }
  return out;
}

function mergeTwoProjects(existing,incoming,now=Date.now()) {
  const incNewer=(incoming.updated_at || 0)>(existing.updated_at || 0);
  const primary=incNewer?incoming:existing;
  const secondary=incNewer?existing:incoming;
  const aliases=normalizeStringArray([
    ...(existing.aliases || []),
    ...(incoming.aliases || []),
    ...(incoming.id && incoming.id!==existing.id?[incoming.id]:[])
  ],16,120).filter(a=>a!==existing.id);
  const merged={
    ...secondary,
    ...primary,
    id:existing.id,
    name:primary.name || secondary.name || existing.id,
    ...(primary.root || secondary.root?{root:primary.root || secondary.root}:{}),
    ...(primary.folder_key || secondary.folder_key?{folder_key:primary.folder_key || secondary.folder_key}:{}),
    ...(primary.body || secondary.body?{body:primary.body || secondary.body}:{}),
    ...(primary.description || secondary.description?{description:primary.description || secondary.description}:{}),
    linked_folders:normalizeStringArray([...(existing.linked_folders || []),...(incoming.linked_folders || [])],32,1024),
    skills:normalizeStringArray([...(existing.skills || []),...(incoming.skills || [])],64,240),
    pinned_skills:normalizeStringArray([...(existing.pinned_skills || []),...(incoming.pinned_skills || [])],64,240),
    archived:incNewer?incoming.archived===true:existing.archived===true,
    created_at:Math.min(existing.created_at || now,incoming.created_at || now),
    updated_at:Math.max(existing.updated_at || 0,incoming.updated_at || 0,now)
  };
  if (aliases.length) merged.aliases=aliases;
  else delete merged.aliases;
  return merged;
}

function normalizeBinding(raw,now=Date.now()) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return null;
  const projectId=typeof (raw.project_id ?? raw.projectId ?? raw.project)==='string'
    ? String(raw.project_id ?? raw.projectId ?? raw.project).trim().slice(0,120) : '';
  const projectRoot=typeof (raw.project_root ?? raw.projectRoot ?? raw.root)==='string'
    ? String(raw.project_root ?? raw.projectRoot ?? raw.root).trim().slice(0,1024) : '';
  const taskId=typeof (raw.task_id ?? raw.taskId)==='string'?String(raw.task_id ?? raw.taskId).trim().slice(0,120):'';
  const title=typeof raw.title==='string'?raw.title.trim().slice(0,240):'';
  const activeRunId=typeof (raw.active_run_id ?? raw.activeRunId ?? raw.run_id ?? raw.runId)==='string'
    ? String(raw.active_run_id ?? raw.activeRunId ?? raw.run_id ?? raw.runId).trim().slice(0,80) : '';
  const account=typeof raw.account==='string'?raw.account.trim().slice(0,120):'';
  const updatedAt=Number.isFinite(Number(raw.updated_at ?? raw.updatedAt))
    ? Math.round(Number(raw.updated_at ?? raw.updatedAt)) : now;
  return {
    ...(projectId?{project_id:projectId}:{}),
    ...(projectRoot?{project_root:projectRoot}:{}),
    ...(taskId?{task_id:taskId}:{}),
    ...(title?{title}:{}),
    ...(activeRunId?{active_run_id:activeRunId}:{}),
    ...(account?{account}:{}),
    updated_at:updatedAt
  };
}

function isBoundChatEntry(binding) {
  if (!binding || typeof binding!=='object' || Array.isArray(binding)) return false;
  return Boolean(
    (typeof binding.project_id==='string' && binding.project_id.trim()) ||
    (typeof binding.project_root==='string' && binding.project_root.trim()) ||
    (typeof binding.task_id==='string' && binding.task_id.trim()) ||
    (typeof binding.active_run_id==='string' && binding.active_run_id.trim())
  );
}

function pruneUnboundChatBindings(rawBindings) {
  if (!rawBindings || typeof rawBindings!=='object' || Array.isArray(rawBindings)) {
    return {bindings:{},pruned:0};
  }
  const clean={};
  let pruned=0;
  for (const [route,val] of Object.entries(rawBindings)) {
    const key=String(route || '').trim().slice(0,240);
    if (!key || !isBoundChatEntry(val)) {
      pruned++;
      continue;
    }
    clean[key]=val;
  }
  return {bindings:clean,pruned};
}

function normalizeSegment(raw,now=Date.now()) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return null;
  const chatRoute=typeof (raw.chat_route ?? raw.chatRoute ?? raw.route)==='string'
    ? String(raw.chat_route ?? raw.chatRoute ?? raw.route).trim().slice(0,240) : '';
  if (!chatRoute) return null;
  const startedAt=Number.isFinite(Number(raw.started_at ?? raw.startedAt))
    ? Math.round(Number(raw.started_at ?? raw.startedAt)) : now;
  const capsuleRev=Number.isFinite(Number(raw.capsule_rev ?? raw.capsuleRev))
    ? Math.round(Number(raw.capsule_rev ?? raw.capsuleRev)) : null;
  const tokenCount=Number.isFinite(Number(raw.token_count ?? raw.tokenCount))
    ? Math.max(0,Math.round(Number(raw.token_count ?? raw.tokenCount))) : null;
  const capsuleId=typeof (raw.capsule_id ?? raw.capsuleId)==='string' && String(raw.capsule_id ?? raw.capsuleId).trim()
    ? String(raw.capsule_id ?? raw.capsuleId).trim().slice(0,64) : null;
  const browserInstance=safeSourceInstance(raw);
  return {
    chat_route:chatRoute,
    started_at:startedAt,
    ...(capsuleRev!==null?{capsule_rev:capsuleRev}:{}),
    ...(capsuleId?{capsule_id:capsuleId}:{}),
    ...(tokenCount!==null?{token_count:tokenCount}:{}),
    ...(browserInstance?{browser_instance:browserInstance}:{})
  };
}

function mergeSegments(existing=[],incoming=[]) {
  const byRoute=new Map();
  for (const seg of [...(Array.isArray(existing)?existing:[]),...(Array.isArray(incoming)?incoming:[])]) {
    const clean=normalizeSegment(seg);
    if (!clean) continue;
    const prev=byRoute.get(clean.chat_route);
    if (!prev) {
      byRoute.set(clean.chat_route,clean);
    } else {
      byRoute.set(clean.chat_route,{
        ...prev,
        ...clean,
        started_at:Math.min(prev.started_at,clean.started_at),
        token_count:Math.max(prev.token_count || 0,clean.token_count || 0) || prev.token_count || clean.token_count || 0
      });
    }
  }
  const arr=[...byRoute.values()].sort((a,b)=>(a.started_at || 0)-(b.started_at || 0));
  return arr.slice(-64);
}

async function writeAtomicSyncRename(target,text) {
  const dir=join(target,'..');
  await mkdir(dir,{recursive:true});
  const tmp=target+'.'+randomUUID().slice(0,8)+'.tmp';
  try {
    await writeFile(tmp,text,'utf8');
    for (let attempt=0;;attempt++) {
      try {
        renameSync(tmp,target);
        return;
      } catch(error) {
        if (attempt>=5 || !['EPERM','EBUSY','EACCES'].includes(error?.code)) throw error;
        await delay(15*(attempt+1));
      }
    }
  } finally {
    await unlink(tmp).catch(()=>{});
  }
}

export function createWorkspaceRegistry({stateDir=null,onChange=null,lockStaleMs=WORKSPACE_LOCK_STALE_MS,lockTimeoutMs=WORKSPACE_LOCK_TIMEOUT_MS}={}) {
  const resolveStateDir=()=>stateDir || process.env.GEMINI_OFFICE_STATE || join(defaultRuntime,'office-jobs');
  const workspaceDir=()=>join(resolveStateDir(),'.workspace');
  const registryFile=()=>join(workspaceDir(),'registry.json');
  const backupsDir=()=>join(workspaceDir(),'migration-backups');
  const runsDir=()=>join(resolveStateDir(),'.runs');

  async function acquireRegistryFileLock(dir) {
    await mkdir(dir,{recursive:true});
    const lockPath=join(dir,'.registry.lock');
    const token=`${process.pid}:${randomUUID().slice(0,12)}`;
    const staleMs=Math.max(100,Number(lockStaleMs) || WORKSPACE_LOCK_STALE_MS);
    const timeoutMs=Math.max(staleMs+2000,Number(lockTimeoutMs) || WORKSPACE_LOCK_TIMEOUT_MS);
    const deadline=Date.now()+timeoutMs;
    let backoffMs=8;
    for (;;) {
      try {
        const fh=await open(lockPath,'wx',0o600);
        try {
          await fh.writeFile(JSON.stringify({pid:process.pid,token,acquired_at:Date.now()}),'utf8');
        } finally {
          await fh.close().catch(()=>{});
        }
        return async function releaseFileLock() {
          try {
            const raw=await readFile(lockPath,'utf8').catch(()=>null);
            if (raw!==null) {
              let parsed=null;
              try {parsed=JSON.parse(raw);} catch {}
              if (!parsed || parsed.token===token) {
                await retryFs(()=>unlink(lockPath));
              }
            }
          } catch(err) {
            if (err?.code!=='ENOENT') {
              await unlink(lockPath).catch(()=>{});
            }
          }
        };
      } catch(err) {
        if (err?.code==='ENOENT') {
          await mkdir(dir,{recursive:true});
          continue;
        }
        if (err?.code!=='EEXIST' && !['EPERM','EBUSY','EACCES'].includes(err?.code)) {
          throw err;
        }
        if (err?.code==='EEXIST') {
          try {
            const info=await stat(lockPath);
            let ageMs=Date.now()-info.mtimeMs;
            try {
              const raw=await readFile(lockPath,'utf8');
              const parsed=JSON.parse(raw);
              if (Number.isFinite(parsed?.acquired_at)) {
                ageMs=Math.max(ageMs,Date.now()-parsed.acquired_at);
              }
            } catch {}
            if (ageMs>=staleMs) {
              const tombstone=`${lockPath}.stale.${randomUUID().slice(0,8)}`;
              await rename(lockPath,tombstone).then(
                ()=>unlink(tombstone).catch(()=>{}),
                ()=>{}
              );
              continue;
            }
          } catch(stErr) {
            if (stErr?.code==='ENOENT') continue;
          }
        }
        const remaining=deadline-Date.now();
        if (remaining<=0) {
          throw Object.assign(Error(`等待工作区注册表跨进程锁超时 (${lockPath})`),{code:'EREGISTRYLOCKTIMEOUT'});
        }
        const jitter=Math.floor(Math.random()*7);
        await delay(Math.min(backoffMs+jitter,remaining));
        backoffMs=Math.min(100,Math.round(backoffMs*1.6));
      }
    }
  }

  async function withLock(fn) {
    const key=registryFile();
    const prev=registryLocks.get(key) || Promise.resolve();
    const job=prev.catch(()=>{}).then(async()=>{
      const releaseFileLock=await acquireRegistryFileLock(workspaceDir());
      try {
        return await fn();
      } finally {
        await releaseFileLock();
      }
    });
    registryLocks.set(key,job);
    try {return await job;}
    finally {if (registryLocks.get(key)===job) registryLocks.delete(key);}
  }

  async function readRegistryDisk(metaOut=null) {
    let raw;
    try {raw=await retryFs(()=>readFile(registryFile(),'utf8'));}
    catch(error) {
      if (error?.code==='ENOENT') return emptyRegistry();
      throw error;
    }
    try {
      const parsed=JSON.parse(raw);
      if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) return emptyRegistry();
      const {bindings:cleanBindings,pruned}=pruneUnboundChatBindings(parsed.chat_bindings);
      if (metaOut && typeof metaOut==='object') metaOut.prunedBindings=pruned;
      return {
        schema_version:1,
        rev:Number.isSafeInteger(parsed.rev) && parsed.rev>=0?parsed.rev:0,
        updated_at:Number.isFinite(Number(parsed.updated_at))?Number(parsed.updated_at):0,
        projects:Array.isArray(parsed.projects)?parsed.projects:[],
        deleted_projects:sanitizeDeletedProjects(parsed.deleted_projects),
        chat_bindings:cleanBindings,
        task_threads:parsed.task_threads && typeof parsed.task_threads==='object' && !Array.isArray(parsed.task_threads)?parsed.task_threads:{},
        preferences:parsed.preferences && typeof parsed.preferences==='object' && !Array.isArray(parsed.preferences)?parsed.preferences:{}
      };
    } catch {
      return emptyRegistry();
    }
  }

  async function saveRegistryDisk(reg) {
    reg.chat_bindings=pruneUnboundChatBindings(reg.chat_bindings).bindings;
    await writeAtomicSyncRename(registryFile(),JSON.stringify(reg,null,2));
  }

  function emitChanged(rev,sourceInstance) {
    if (typeof onChange!=='function') return;
    try {
      onChange({
        event:'workspace_changed',
        rev,
        source_instance:sourceInstance || null,
        ts:Date.now()
      });
    } catch {}
  }

  function publicSnapshot(reg) {
    return {
      rev:reg.rev,
      updated_at:reg.updated_at,
      projects:structuredClone(reg.projects),
      deleted_projects:structuredClone(reg.deleted_projects || {}),
      chat_bindings:structuredClone(reg.chat_bindings),
      task_threads:structuredClone(reg.task_threads),
      preferences:structuredClone(reg.preferences)
    };
  }

  async function getRegistry() {
    const meta={prunedBindings:0};
    const reg=await readRegistryDisk(meta);
    if (meta.prunedBindings>0) {
      // Silently compact bloated legacy unbound chat_bindings on disk without bumping rev.
      await withLock(async()=>{
        const freshMeta={prunedBindings:0};
        const latest=await readRegistryDisk(freshMeta);
        if (freshMeta.prunedBindings>0) await saveRegistryDisk(latest);
      }).catch(()=>{});
    }
    const snap=publicSnapshot(reg);
    return {ok:true,...snap,registry:snap};
  }

  async function mergeMigrate(rawInput={}) {
    const sourceInstance=safeSourceInstance(rawInput);
    const snapshot=(rawInput && typeof rawInput.snapshot==='object' && !Array.isArray(rawInput.snapshot))
      ? rawInput.snapshot : (rawInput || {});
    const brand=safeBrand(rawInput?.brand ?? rawInput?.browser_brand ?? snapshot?.brand ?? snapshot?.browser_brand);
    const now=Date.now();
    // Preserve raw browser export copy on disk before merging (100% non-destructive).
    const backupName=`${brand}-${now}-${randomUUID().slice(0,6)}.json`;
    const backupPath=join(backupsDir(),backupName);
    await writeAtomicSyncRename(backupPath,JSON.stringify({
      backed_up_at:now,
      brand,
      source_instance:sourceInstance,
      snapshot
    },null,2));

    let changedRev=null;
    const outcome=await withLock(async()=>{
      const reg=await readRegistryDisk();
      const indexByKey=new Map();
      const registerIndex=(idx,proj)=>{
        for (const k of projectIdentityKeys(proj)) indexByKey.set(k,idx);
      };
      reg.projects.forEach((p,idx)=>registerIndex(idx,p));

      const idRemap=new Map();
      let projectsAdded=0,projectsUpdated=0;
      const incomingProjects=Array.isArray(snapshot.projects)?snapshot.projects:[];
      for (const rawProj of incomingProjects) {
        const cleaned=sanitizeProject(rawProj,now);
        if (!cleaned) continue;
        const deletedAt=Number(reg.deleted_projects?.[cleaned.id]) || 0;
        if (deletedAt && deletedAt>(Number(rawProj?.updated_at ?? rawProj?.updatedAt) || 0)) continue;
        let matchIdx=-1;
        for (const k of projectIdentityKeys(cleaned)) {
          if (indexByKey.has(k)) {matchIdx=indexByKey.get(k);break;}
        }
        if (matchIdx>=0) {
          const prev=reg.projects[matchIdx];
          if (cleaned.id!==prev.id) idRemap.set(cleaned.id,prev.id);
          const merged=mergeTwoProjects(prev,cleaned,now);
          reg.projects[matchIdx]=merged;
          registerIndex(matchIdx,merged);
          projectsUpdated++;
        } else {
          const newIdx=reg.projects.length;
          reg.projects.push(cleaned);
          registerIndex(newIdx,cleaned);
          projectsAdded++;
        }
      }

      let bindingsMerged=0, bindingsPruned=0;
      const rawBindings=snapshot.chat_bindings ?? snapshot.chatBindings;
      if (rawBindings && typeof rawBindings==='object' && !Array.isArray(rawBindings)) {
        for (const [rawRoute,rawVal] of Object.entries(rawBindings)) {
          const routeKey=String(rawRoute || '').trim().slice(0,240);
          if (!routeKey) continue;
          const inc=typeof rawVal==='string'
            ? normalizeBinding({project_id:rawVal},now)
            : normalizeBinding(rawVal,now);
          if (!inc) continue;
          if (inc.project_id && idRemap.has(inc.project_id)) inc.project_id=idRemap.get(inc.project_id);
          if (!isBoundChatEntry(inc)) {
            bindingsPruned++;
            continue;
          }
          const prev=reg.chat_bindings[routeKey];
          if (!prev) {
            reg.chat_bindings[routeKey]=inc;
            bindingsMerged++;
          } else {
            const incWins=(inc.updated_at || 0)>(prev.updated_at || 0) || (!prev.project_id && Boolean(inc.project_id));
            reg.chat_bindings[routeKey]=incWins
              ? {...prev,...inc,updated_at:Math.max(prev.updated_at || 0,inc.updated_at || 0)}
              : {...inc,...prev,updated_at:Math.max(prev.updated_at || 0,inc.updated_at || 0)};
            bindingsMerged++;
          }
        }
      }

      let threadsMerged=0;
      const rawThreads=snapshot.task_threads ?? snapshot.taskThreads;
      if (rawThreads && typeof rawThreads==='object' && !Array.isArray(rawThreads)) {
        for (const [rawTid,rawThread] of Object.entries(rawThreads)) {
          const tid=String(rawTid || rawThread?.task_id || '').trim().slice(0,120);
          if (!tid || !rawThread || typeof rawThread!=='object') continue;
          const prev=reg.task_threads[tid];
          let projectId=rawThread.project_id ?? rawThread.projectId ?? prev?.project_id ?? null;
          if (projectId && idRemap.has(projectId)) projectId=idRemap.get(projectId);
          reg.task_threads[tid]={
            task_id:tid,
            ...(projectId?{project_id:projectId}:{}),
            ...(rawThread.title || prev?.title?{title:String(rawThread.title || prev.title).slice(0,240)}:{}),
            ...(rawThread.status || prev?.status?{status:String(rawThread.status || prev.status).slice(0,48)}:{}),
            segments:mergeSegments(prev?.segments,rawThread.segments),
            updated_at:Math.max(prev?.updated_at || 0,Number(rawThread.updated_at) || 0,now)
          };
          threadsMerged++;
        }
      }

      const rawPrefs=snapshot.preferences ?? snapshot.prefs;
      if (rawPrefs && typeof rawPrefs==='object' && !Array.isArray(rawPrefs)) {
        const nextPrefs={...reg.preferences};
        for (const [k,v] of Object.entries(rawPrefs)) {
          if (v===undefined || k==='__proto__' || k==='constructor' || k==='prototype') continue;
          if (!(k in nextPrefs) || nextPrefs[k]==null || nextPrefs[k]==='') {
            nextPrefs[k]=v;
          }
        }
        reg.preferences=nextPrefs;
      }

      reg.rev=(reg.rev || 0)+1;
      reg.updated_at=now;
      await saveRegistryDisk(reg);
      changedRev=reg.rev;
      const snap=publicSnapshot(reg);
      return {
        ok:true,
        rev:reg.rev,
        backup_path:backupPath,
        merged:{
          projects_added:projectsAdded,
          projects_updated:projectsUpdated,
          bindings_merged:bindingsMerged,
          threads_merged:threadsMerged
        },
        ...snap,
        registry:snap
      };
    });

    if (changedRev!==null) emitChanged(changedRev,sourceInstance);
    return outcome;
  }

  async function upsertProject(projectInput,opts={}) {
    const sourceInstance=safeSourceInstance(opts) || safeSourceInstance(projectInput);
    const raw=(projectInput && typeof projectInput.project==='object' && !Array.isArray(projectInput.project))
      ? projectInput.project : projectInput;
    const now=Date.now();
    const cleaned=sanitizeProject(raw,now);
    if (!cleaned) throw Error('upsert_project 需要有效的项目对象');

    let changedRev=null;
    const outcome=await withLock(async()=>{
      const reg=await readRegistryDisk();
      const incKeys=new Set(projectIdentityKeys(cleaned));
      let idx=-1;
      for (let i=0;i<reg.projects.length;i++) {
        if (projectIdentityKeys(reg.projects[i]).some(k=>incKeys.has(k))) {idx=i;break;}
      }
      let saved;
      if (idx>=0) {
        saved=mergeTwoProjects(reg.projects[idx],{...cleaned,updated_at:Math.max(cleaned.updated_at,(reg.projects[idx].updated_at || 0)+1)},now);
        // Respect explicit field updates from direct upsertProject calls (e.g. rename, archive toggle, body edit).
        if (typeof raw.name==='string' && raw.name.trim()) saved.name=raw.name.trim().slice(0,200);
        if (typeof raw.body==='string') saved.body=raw.body.slice(0,32000);
        if (typeof raw.description==='string') saved.description=raw.description.trim().slice(0,4000);
        if (typeof raw.archived==='boolean') saved.archived=raw.archived;
        if (Array.isArray(raw.linked_folders ?? raw.linkedFolders)) saved.linked_folders=cleaned.linked_folders;
        if (Array.isArray(raw.skills)) saved.skills=cleaned.skills;
        if (Array.isArray(raw.pinned_skills ?? raw.pinnedSkills)) saved.pinned_skills=cleaned.pinned_skills;
        reg.projects[idx]=saved;
      } else {
        saved=cleaned;
        reg.projects.push(saved);
      }
      if (reg.deleted_projects && typeof reg.deleted_projects==='object') {
        delete reg.deleted_projects[saved.id];
        for (const a of (saved.aliases || [])) delete reg.deleted_projects[a];
      }
      reg.rev=(reg.rev || 0)+1;
      reg.updated_at=now;
      await saveRegistryDisk(reg);
      changedRev=reg.rev;
      const snap=publicSnapshot(reg);
      return {ok:true,rev:reg.rev,project:structuredClone(saved),registry:snap};
    });
    if (changedRev!==null) emitChanged(changedRev,sourceInstance);
    return outcome;
  }

  async function deleteProject(projectIdOrArg,opts={}) {
    const isObj=projectIdOrArg && typeof projectIdOrArg==='object';
    const targetId=String(isObj?(projectIdOrArg.project_id ?? projectIdOrArg.projectId ?? projectIdOrArg.id ?? ''):(projectIdOrArg ?? '')).trim();
    const targetFk=isObj && typeof (projectIdOrArg.folder_key ?? projectIdOrArg.folderKey)==='string'
      ? String(projectIdOrArg.folder_key ?? projectIdOrArg.folderKey).trim().toLowerCase() : '';
    if (!targetId && !targetFk) throw Error('delete_project 需要有效的 project_id');
    const sourceInstance=safeSourceInstance(opts) || (isObj?safeSourceInstance(projectIdOrArg):null);

    let changedRev=null;
    const outcome=await withLock(async()=>{
      const reg=await readRegistryDisk();
      const removedIds=new Set();
      const kept=[];
      for (const p of reg.projects) {
        const matches=(targetId && (p.id===targetId || (Array.isArray(p.aliases) && p.aliases.includes(targetId)))) ||
          (targetFk && p.folder_key && p.folder_key.toLowerCase()===targetFk);
        if (matches) {
          removedIds.add(p.id);
          for (const a of (p.aliases || [])) removedIds.add(a);
        } else {
          kept.push(p);
        }
      }
      const deleted=removedIds.size>0;
      if (deleted) {
        const now=Date.now();
        reg.projects=kept;
        reg.deleted_projects=sanitizeDeletedProjects({
          ...(reg.deleted_projects || {}),
          ...Object.fromEntries([...removedIds].map(id=>[id,now]))
        });
        for (const [route,binding] of Object.entries(reg.chat_bindings)) {
          if (binding?.project_id && removedIds.has(binding.project_id)) {
            delete reg.chat_bindings[route];
          }
        }
        reg.rev=(reg.rev || 0)+1;
        reg.updated_at=now;
        await saveRegistryDisk(reg);
        changedRev=reg.rev;
      }
      const snap=publicSnapshot(reg);
      return {ok:true,rev:reg.rev,deleted,project_id:targetId || null,registry:snap};
    });
    if (changedRev!==null) emitChanged(changedRev,sourceInstance);
    return outcome;
  }

  async function bindChat(bindingInput={},opts={}) {
    const sourceInstance=safeSourceInstance(opts) || safeSourceInstance(bindingInput);
    const routeKey=String(bindingInput?.chat_route ?? bindingInput?.chatRoute ?? bindingInput?.route ?? bindingInput?.key ?? '').trim().slice(0,240);
    if (!routeKey) throw Error('bind_chat 需要有效的 chat_route');
    const now=Date.now();
    const unbind=bindingInput?.unbind===true || bindingInput?.project_id===null || bindingInput?.projectId===null;
    const explicitClearProject=!unbind && (
      bindingInput?.project_id==='' || bindingInput?.projectId==='' || bindingInput?.project===''
    );

    let changedRev=null;
    const outcome=await withLock(async()=>{
      const reg=await readRegistryDisk();
      let saved=null;
      if (unbind) {
        delete reg.chat_bindings[routeKey];
      } else {
        const inc=normalizeBinding(bindingInput,now);
        const prev=reg.chat_bindings[routeKey] || {};
        saved={...prev,...inc,updated_at:now};
        if (explicitClearProject) {
          saved.project_id='';
          delete saved.project_root;
        }
        if (isBoundChatEntry(saved)) {
          reg.chat_bindings[routeKey]=saved;
        } else {
          // Do not persist unbound ordinary chats into registry.json (prevents 77KB chat_bindings bloat).
          delete reg.chat_bindings[routeKey];
        }
      }
      reg.rev=(reg.rev || 0)+1;
      reg.updated_at=now;
      await saveRegistryDisk(reg);
      changedRev=reg.rev;
      const snap=publicSnapshot(reg);
      return {ok:true,rev:reg.rev,chat_route:routeKey,binding:saved?structuredClone(saved):null,registry:snap};
    });
    if (changedRev!==null) emitChanged(changedRev,sourceInstance);
    return outcome;
  }

  async function recordTaskSegment(segmentInput={},opts={}) {
    const sourceInstance=safeSourceInstance(opts) || safeSourceInstance(segmentInput);
    const taskId=String(segmentInput?.task_id ?? segmentInput?.taskId ?? segmentInput?.run_id ?? segmentInput?.runId ?? '').trim().slice(0,120);
    if (!taskId) throw Error('record_segment 需要有效的 task_id');
    const now=Date.now();
    const seg=normalizeSegment(segmentInput?.segment || segmentInput,now);
    if (!seg) throw Error('record_segment 需要有效的 chat_route');

    let changedRev=null;
    const outcome=await withLock(async()=>{
      const reg=await readRegistryDisk();
      const prev=reg.task_threads[taskId] || {task_id:taskId,segments:[]};
      const projectId=segmentInput?.project_id ?? segmentInput?.projectId ?? prev.project_id ?? null;
      const title=typeof segmentInput?.title==='string' && segmentInput.title.trim()
        ? segmentInput.title.trim().slice(0,240) : (prev.title || null);
      const status=typeof segmentInput?.status==='string' && segmentInput.status.trim()
        ? segmentInput.status.trim().slice(0,48) : (prev.status || 'active');
      const thread={
        task_id:taskId,
        ...(projectId?{project_id:String(projectId).trim().slice(0,120)}:{}),
        ...(title?{title}:{}),
        status,
        segments:mergeSegments(prev.segments,[seg]),
        updated_at:now
      };
      reg.task_threads[taskId]=thread;
      reg.rev=(reg.rev || 0)+1;
      reg.updated_at=now;
      await saveRegistryDisk(reg);
      changedRev=reg.rev;
      const snap=publicSnapshot(reg);
      return {ok:true,rev:reg.rev,task_id:taskId,thread:structuredClone(thread),registry:snap};
    });
    if (changedRev!==null) emitChanged(changedRev,sourceInstance);
    return outcome;
  }

  async function setPreferences(prefsInput={},opts={}) {
    const sourceInstance=safeSourceInstance(opts) || safeSourceInstance(prefsInput);
    const wrapped=prefsInput && typeof prefsInput==='object' && !Array.isArray(prefsInput) &&
      (prefsInput.preferences || prefsInput.prefs) && typeof (prefsInput.preferences || prefsInput.prefs)==='object'
      ? (prefsInput.preferences || prefsInput.prefs)
      : prefsInput;
    if (!wrapped || typeof wrapped!=='object' || Array.isArray(wrapped)) {
      throw Error('set_prefs 需要有效的对象参数');
    }
    const replace=prefsInput?.replace===true || opts?.replace===true;
    const ignored=new Set(['action','operation','op','replace','source_instance','sourceInstance','browser_instance','browserInstance','__proto__','constructor','prototype']);

    let changedRev=null;
    const outcome=await withLock(async()=>{
      const reg=await readRegistryDisk();
      const next=replace?{}:{...reg.preferences};
      for (const [k,v] of Object.entries(wrapped)) {
        if (ignored.has(k)) continue;
        if (v===undefined) delete next[k];
        else next[k]=v;
      }
      reg.preferences=next;
      reg.rev=(reg.rev || 0)+1;
      reg.updated_at=Date.now();
      await saveRegistryDisk(reg);
      changedRev=reg.rev;
      const snap=publicSnapshot(reg);
      return {ok:true,rev:reg.rev,preferences:structuredClone(reg.preferences),registry:snap};
    });
    if (changedRev!==null) emitChanged(changedRev,sourceInstance);
    return outcome;
  }

  async function searchCapsules(queryOrArgs='',projectIdArg=null,opts={}) {
    const isObj=queryOrArgs && typeof queryOrArgs==='object' && !Array.isArray(queryOrArgs);
    const rawQuery=isObj?String(queryOrArgs.query ?? queryOrArgs.search ?? ''):String(queryOrArgs ?? '');
    const query=rawQuery.trim();
    const projectId=isObj?(queryOrArgs.project_id ?? queryOrArgs.projectId ?? null):projectIdArg;
    const projectRootFilter=isObj?(queryOrArgs.project_root ?? queryOrArgs.projectRoot ?? null):(opts?.project_root ?? null);
    const rawLimit=isObj?queryOrArgs.limit:opts?.limit;
    const rawOffset=isObj?queryOrArgs.offset:opts?.offset;
    const limit=Number.isInteger(rawLimit)?Math.min(50,Math.max(1,rawLimit)):20;
    const offset=Number.isInteger(rawOffset) && rawOffset>0?rawOffset:0;

    let wantedRootNorm=projectRootFilter?normalizePathKey(projectRootFilter):'';
    if (!wantedRootNorm && typeof projectId==='string' && projectId.trim()) {
      const reg=await readRegistryDisk();
      const target=projectId.trim();
      const found=reg.projects.find(p=>p.id===target || (p.folder_key && p.folder_key.toLowerCase()===target.toLowerCase()) ||
        (Array.isArray(p.aliases) && p.aliases.includes(target)));
      if (found?.root) wantedRootNorm=normalizePathKey(found.root);
      else if (/[\\/]/.test(target)) wantedRootNorm=normalizePathKey(target);
      else return {ok:true,query,project_id:target,total:0,matches:[]};
    }

    const terms=query.toLowerCase().split(/[\s,，、;；]+/).filter(Boolean);
    const base=runsDir();
    let entries=[];
    try {entries=await readdir(base,{withFileTypes:true});}
    catch(error) {
      if (error?.code==='ENOENT') return {ok:true,query,total:0,matches:[]};
      throw error;
    }

    const matches=[];
    for (const ent of entries) {
      if (!ent.isDirectory() || !RUN_ID_RE.test(ent.name)) continue;
      const dir=join(base,ent.name);
      let manifest;
      try {manifest=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));}
      catch {continue;}
      if (!manifest || typeof manifest!=='object') continue;
      if (wantedRootNorm) {
        const mRoot=normalizePathKey(manifest.project_root || '');
        if (!mRoot || mRoot!==wantedRootNorm) continue;
      }
      let summary='';
      try {summary=await readFile(join(dir,'summary.md'),'utf8');} catch {}
      const intentText=String(manifest.intent || '');
      const wmText=manifest.working_memory?JSON.stringify(manifest.working_memory):'';
      const ccText=manifest.coding_capsule?JSON.stringify(manifest.coding_capsule):'';
      const skillsText=Array.isArray(manifest.active_skills)?JSON.stringify(manifest.active_skills):'';
      const planText=Array.isArray(manifest.plan)?manifest.plan.map(s=>s?.step || '').join(' '):'';
      const routesText=Array.isArray(manifest.chat_routes)?manifest.chat_routes.join(' '):'';
      const haystack=[intentText,wmText,ccText,skillsText,planText,summary,routesText].join('\n');
      const lowHay=haystack.toLowerCase();

      let score=0;
      if (!terms.length) {
        score=1;
      } else {
        if (!terms.every(t=>lowHay.includes(t))) continue;
        score=1;
        const lowIntent=intentText.toLowerCase();
        const lowWm=wmText.toLowerCase();
        if (query && lowIntent.includes(query.toLowerCase())) score+=4;
        if (query && lowWm.includes(query.toLowerCase())) score+=3;
        for (const t of terms) {
          if (lowIntent.includes(t)) score+=2;
          if (lowWm.includes(t)) score+=2;
          if (skillsText.toLowerCase().includes(t)) score+=1;
        }
      }

      let snippet=intentText.slice(0,180);
      if (terms.length) {
        const idx=lowHay.indexOf(terms[0]);
        if (idx>=0) {
          const start=Math.max(0,idx-40);
          snippet=haystack.slice(start,start+220).replace(/\s+/g,' ').trim();
        }
      }
      matches.push({
        run_id:manifest.run_id || ent.name,
        score,
        phase:manifest.phase || 'unknown',
        round:manifest.round ?? 0,
        project_root:manifest.project_root || null,
        active_route:manifest.active_route || (Array.isArray(manifest.chat_routes) && manifest.chat_routes.length?manifest.chat_routes[manifest.chat_routes.length-1]:null),
        chat_routes:manifest.chat_routes || [],
        intent:intentText.slice(0,220),
        ...(manifest.working_memory?{working_memory:manifest.working_memory}:{}),
        ...(manifest.active_skills?.length?{active_skills:manifest.active_skills}:{}),
        snippet,
        updated_at:manifest.updated_at || manifest.created_at || 0
      });
    }
    matches.sort((a,b)=>(b.score-a.score) || ((b.updated_at || 0)-(a.updated_at || 0)));
    return {
      ok:true,
      query,
      ...(projectId?{project_id:projectId}:{}),
      total:matches.length,
      ...(offset>0?{offset}:{}),
      matches:matches.slice(offset,offset+limit)
    };
  }

  async function listTaskThreads(args={}) {
    const reg=await readRegistryDisk();
    const taskId=typeof (args?.task_id ?? args?.taskId)==='string'?String(args.task_id ?? args.taskId).trim():'';
    const rawQuery=typeof (args?.query ?? args?.search)==='string'?String(args.query ?? args.search).trim():'';
    const statusFilter=typeof args?.status==='string'?args.status.trim().toLowerCase():'';
    const projectIdInput=typeof (args?.project_id ?? args?.projectId)==='string'?String(args.project_id ?? args.projectId).trim():'';
    const projectRootInput=typeof (args?.project_root ?? args?.projectRoot)==='string'?String(args.project_root ?? args.projectRoot).trim():'';
    const limit=Number.isInteger(args?.limit)?Math.min(100,Math.max(1,args.limit)):20;
    const offset=Number.isInteger(args?.offset) && args.offset>0?args.offset:0;

    const projectById=new Map();
    for (const p of reg.projects) {
      projectById.set(p.id,p);
      for (const alias of (p.aliases || [])) projectById.set(alias,p);
    }

    let wantedProjectIds=null;
    if (projectIdInput || projectRootInput) {
      wantedProjectIds=new Set();
      if (projectIdInput) {
        wantedProjectIds.add(projectIdInput);
        const found=projectById.get(projectIdInput) ||
          reg.projects.find(p=>p.folder_key && p.folder_key.toLowerCase()===projectIdInput.toLowerCase());
        if (found) {
          wantedProjectIds.add(found.id);
          for (const a of (found.aliases || [])) wantedProjectIds.add(a);
        }
      }
      if (projectRootInput) {
        const normRoot=normalizePathKey(projectRootInput);
        const found=reg.projects.find(p=>normalizePathKey(p.root || '')===normRoot);
        if (found) {
          wantedProjectIds.add(found.id);
          for (const a of (found.aliases || [])) wantedProjectIds.add(a);
        }
      }
    }

    const terms=rawQuery?rawQuery.toLowerCase().split(/[\s,，、;；]+/).filter(Boolean):[];
    const rows=[];
    for (const [tid,rawThread] of Object.entries(reg.task_threads || {})) {
      if (!rawThread || typeof rawThread!=='object') continue;
      const effectiveId=rawThread.task_id || tid;
      if (taskId && effectiveId!==taskId) continue;
      if (wantedProjectIds && (!rawThread.project_id || !wantedProjectIds.has(rawThread.project_id))) continue;
      if (statusFilter && String(rawThread.status || '').toLowerCase()!==statusFilter) continue;
      const segments=Array.isArray(rawThread.segments)?structuredClone(rawThread.segments):[];
      const proj=rawThread.project_id?projectById.get(rawThread.project_id):null;
      if (terms.length) {
        const hay=[
          effectiveId,
          rawThread.title || '',
          rawThread.status || '',
          proj?.name || '',
          ...segments.map(s=>`${s?.chat_route || ''} ${s?.capsule_id || ''}`)
        ].join(' ').toLowerCase();
        if (!terms.every(t=>hay.includes(t))) continue;
      }
      const latestSeg=segments.length?segments[segments.length-1]:null;
      rows.push({
        task_id:effectiveId,
        ...(rawThread.project_id?{project_id:rawThread.project_id}:{}),
        ...(proj?.name?{project_name:proj.name}:{}),
        ...(proj?.root?{project_root:proj.root}:{}),
        ...(rawThread.title?{title:rawThread.title}:{}),
        status:rawThread.status || 'active',
        segment_count:segments.length,
        latest_route:latestSeg?.chat_route || null,
        segments,
        updated_at:Number(rawThread.updated_at) || latestSeg?.started_at || 0
      });
    }
    rows.sort((a,b)=>(b.updated_at || 0)-(a.updated_at || 0));
    return {
      ok:true,
      rev:reg.rev,
      ...(rawQuery?{query:rawQuery}:{}),
      ...(projectIdInput?{project_id:projectIdInput}:{}),
      ...(taskId?{task_id:taskId}:{}),
      total:rows.length,
      offset,
      limit,
      threads:rows.slice(offset,offset+limit)
    };
  }

  async function handle(args={}) {
    const action=String(args?.action || 'get').trim();
    if (action==='get') return getRegistry();
    if (action==='merge_migrate') return mergeMigrate(args);
    if (action==='upsert_project') return upsertProject(args.project || args,args);
    if (action==='delete_project') return deleteProject(args);
    if (action==='bind_chat') return bindChat(args);
    if (action==='record_segment' || action==='record_task_segment') return recordTaskSegment(args);
    if (action==='set_prefs' || action==='set_preferences') return setPreferences(args);
    if (action==='search_capsules') return searchCapsules(args);
    if (action==='task_threads' || action==='list_task_threads') return listTaskThreads(args);
    throw Error('未知 workspace_registry 操作：'+action);
  }

  return {
    getRegistry,
    mergeMigrate,
    upsertProject,
    deleteProject,
    bindChat,
    recordTaskSegment,
    setPreferences,
    searchCapsules,
    listTaskThreads,
    handle,
    get registryPath() {return registryFile();},
    get backupsPath() {return backupsDir();}
  };
}
