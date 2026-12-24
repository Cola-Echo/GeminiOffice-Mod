import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstat,open,readdir,readFile,rename,rm,rmdir,stat,unlink} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const execFileAsync=promisify(execFile);
const defaultRuntime=fileURLToPath(new URL('../',import.meta.url));
const HOUR=3600*1000;
const DAY=24*HOUR;
// Aligned with office/worker.py SPILL_TTL_SECONDS (24h) and cua-v2/native-gateway.mjs.
export const SPILL_TTL_MS=DAY;
export const ZOMBIE_RUN_TTL_MS=48*HOUR;
// Wave 5 (C1-16/17): TTLs and allowlist patterns for scoped request dirs, companion receipts, backups, and host binaries.
export const WORK_BROWSER_EMPTY_DIR_TTL_MS=DAY;
export const DEFAULT_COMPANION_RECEIPT_TTL_MS=DAY;
export const DEFAULT_HOST_BINARY_TTL_MS=DAY;
export const MANAGED_BACKUP_DIR_RE=/^(?:pre-|reverse-|before-|SuperAssistant-|retired-staging-|office-\d+\.\d+\.\d+-before-|project-appearance-|backends-before-driver-migration-)|-\d{8}-\d{6,9}(?:-\d{3})?$/i;
export const HASHED_HOST_BINARY_RE=/^ProjectFolderHost-(?:[0-9a-f]{12}-[0-9a-f]{12}|[0-9a-f]{8,64})\.exe$/i;
const TERMINAL_RUN_PHASES=new Set(['completed','answered','closed','cancelled','failed','stopped','abandoned']);
const QA_ROUTE_RE=/(?:^|\/)skill-ui-qa(?:\/|$)/i;
const QA_PROJECT_ROOT_RE=/(?:^|[\\/])gemini-skill-ui-[^\\/]*(?:[\\/]|$)/i;
const TERMINAL_WATCH_STATUSES=new Set(['settled','completed','needs_intervention','stalled','failed','cancelled','timed_out']);
const CODE_BUCKETS=new Set(['office-scripts','commands','edits','checks']);
const DEFAULT_MAX_EVENTS_BYTES=2*1024*1024;
const DEFAULT_KEEP_EVENTS_BYTES=256*1024;
const DEFAULT_MAX_ARCHIVE_BYTES=5*1024*1024;
const DEFAULT_KEEP_ARCHIVE_BYTES=1024*1024;
// Wave 3 (SC2-12): Disk bloat governance quotas for backups/, .runs/ total bytes, and Chromium pure cache dirs.
export const DEFAULT_MAX_BACKUPS=5;
export const DEFAULT_MAX_BACKUP_BYTES=256*1024*1024;
export const DEFAULT_MAX_RUNS_BYTES=256*1024*1024;
export const DEFAULT_MAX_BROWSER_CACHE_BYTES=64*1024*1024;
export const DEFAULT_BROWSER_CACHE_TTL_MS=7*DAY;
// Wave 6C: Swarm state retention, symbol index 64 MiB FIFO quota, and staged user inputs GC.
export const DEFAULT_SWARM_RETENTION_MS=7*DAY;
export const DEFAULT_MAX_SYMIDX_BYTES=64*1024*1024;
export const DEFAULT_INPUTS_TTL_MS=7*DAY;
export const DEFAULT_MAX_INPUTS_FILES=200;
const SYMIDX_FILE_RE=/^symidx-.+\.(?:json|sqlite3)$/i;
const SYMIDX_SIDECAR_RE=/^symidx-.+\.sqlite3-(?:wal|shm|journal)$/i;
const SYMIDX_TMP_RE=/^symidx-.+\.tmp$/i;
const SWARM_SPILL_ID_RE=/^swarm_([a-z0-9][a-z0-9_-]{2,47})_\d+$/i;
export const SAFE_CHROMIUM_CACHE_DIR_NAMES=new Set([
  'cache',
  'code cache',
  'gpucache',
  'grshadercache',
  'shadercache',
  'dawncache',
  'dawngraphitecache',
  'dawnd3d12cache',
  'media cache',
  'component_crx_cache',
  'extensions_crx_cache'
]);
const SAFE_SERVICE_WORKER_CACHE_NAMES=new Set(['cachestorage','scriptcache']);
export const PROTECTED_BROWSER_STATE_NAMES=new Set([
  'cookies',
  'cookies-journal',
  'cookies-wal',
  'cookies-shm',
  'login data',
  'login data-journal',
  'login data for account',
  'login data for account-journal',
  'local storage',
  'indexeddb',
  'preferences',
  'secure preferences',
  'local state',
  'web data',
  'web data-journal',
  'history',
  'history-journal',
  'bookmarks',
  'bookmarks.bak',
  'sessions',
  'session storage',
  'sync data',
  'extension cookies',
  'extensions',
  'local extension settings',
  'sync extension settings',
  'network',
  'passwords',
  'storage',
  'extension state',
  'databases',
  'webstorage',
  'sharedstorage',
  'gcm store',
  'accounts',
  'trust tokens'
]);

export function isQaPollutedManifest(manifest) {
  if (!manifest || typeof manifest!=='object' || Array.isArray(manifest)) return false;
  if (typeof manifest.active_route==='string' && QA_ROUTE_RE.test(manifest.active_route)) return true;
  if (typeof manifest.chat_route==='string' && QA_ROUTE_RE.test(manifest.chat_route)) return true;
  if (Array.isArray(manifest.chat_routes) && manifest.chat_routes.some(r=>typeof r==='string' && QA_ROUTE_RE.test(r))) {
    return true;
  }
  if (typeof manifest.project_root==='string' && QA_PROJECT_ROOT_RE.test(manifest.project_root)) return true;
  if (typeof manifest.output_root==='string' && QA_PROJECT_ROOT_RE.test(manifest.output_root)) return true;
  return false;
}

async function writeAtomicJson(target,obj) {
  const tmp=target+'.'+randomUUID().slice(0,8)+'.gc.tmp';
  try {
    const fh=await open(tmp,'wx',0o600);
    try {
      await fh.writeFile(JSON.stringify(obj,null,2),'utf8');
      await fh.sync();
    } finally {await fh.close();}
    await retryFs(()=>rename(tmp,target));
    return true;
  } finally {
    await unlink(tmp).catch(()=>{});
  }
}

async function retryFs(op) {
  for (let attempt=0;;attempt++) {
    try {return await op();}
    catch(error) {
      if (attempt>=4 || !['EPERM','EBUSY','EACCES'].includes(error?.code)) throw error;
      await delay(15*(attempt+1));
    }
  }
}

async function safeReaddir(dir) {
  try {return await readdir(dir,{withFileTypes:true});}
  catch {return [];}
}

function stripUtf8Bom(text) {
  return typeof text==='string' ? text.replace(/^\uFEFF/,'') : '';
}

async function readJsonNoBom(filePath) {
  return JSON.parse(stripUtf8Bom(await readFile(filePath,'utf8')));
}

async function entryMtimeMs(full) {
  const info=await stat(full).catch(()=>null);
  return info?info.mtimeMs:null;
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid<=0) return false;
  try {process.kill(pid,0);return true;}
  catch(error) {return error?.code==='EPERM';}
}

async function rotateJsonlTail(filePath,maxBytes,keepBytes,{dryRun=false}={}) {
  const info=await stat(filePath).catch(()=>null);
  if (!info || !info.isFile() || info.size<=maxBytes) return 0;
  const readLen=Math.min(info.size,Math.max(4096,keepBytes));
  let tailBuf;
  const fh=await open(filePath,'r').catch(()=>null);
  if (!fh) return 0;
  try {
    const buf=Buffer.alloc(readLen);
    const {bytesRead}=await fh.read(buf,0,readLen,info.size-readLen);
    const slice=buf.subarray(0,bytesRead);
    const firstNl=slice.indexOf(0x0a);
    tailBuf=(firstNl>=0 && firstNl+1<slice.length) ? slice.subarray(firstNl+1) : slice;
  } finally {
    await fh.close().catch(()=>{});
  }
  const reclaimed=Math.max(0,info.size-tailBuf.length);
  if (reclaimed<=0) return 0;
  if (!dryRun) {
    const tmp=filePath+'.'+randomUUID().slice(0,8)+'.rot.tmp';
    try {
      const out=await open(tmp,'wx',0o600);
      try {
        await out.writeFile(tailBuf);
        await out.sync();
      } finally {await out.close();}
      const latest=await stat(filePath).catch(()=>null);
      if (!latest || latest.size!==info.size || latest.mtimeMs!==info.mtimeMs) {
        await unlink(tmp).catch(()=>{});
        return 0;
      }
      await retryFs(()=>rename(tmp,filePath));
    } catch {
      await unlink(tmp).catch(()=>{});
      return 0;
    } finally {
      await unlink(tmp).catch(()=>{});
    }
  }
  return reclaimed;
}

async function dirSize(dir) {
  let total=0;
  for (const ent of await safeReaddir(dir)) {
    const full=join(dir,ent.name);
    if (ent.isDirectory()) total+=await dirSize(full);
    else {
      const info=await stat(full).catch(()=>null);
      if (info) total+=info.size;
    }
  }
  return total;
}

async function newestDescendantMtimeMs(dir,depth=0) {
  let newest=await entryMtimeMs(dir) || 0;
  if (depth>4) return newest;
  for (const ent of await safeReaddir(dir)) {
    const full=join(dir,ent.name);
    if (ent.isDirectory()) {
      newest=Math.max(newest,await newestDescendantMtimeMs(full,depth+1));
    } else {
      const m=await entryMtimeMs(full);
      if (m!==null) newest=Math.max(newest,m);
    }
  }
  return newest;
}

export async function sweepState({
  stateDir=null,
  runtimeDir=null,
  runJournal=null,
  watchEngine=null,
  swarmBoard=null,
  activeWorkTabs=null,
  activeDownloadDirs=null,
  isWorkBrowserActive=null,
  now=Date.now(),
  dryRun=false,
  maxEventsBytes=DEFAULT_MAX_EVENTS_BYTES,
  keepEventsBytes=DEFAULT_KEEP_EVENTS_BYTES,
  maxArchiveBytes=DEFAULT_MAX_ARCHIVE_BYTES,
  keepArchiveBytes=DEFAULT_KEEP_ARCHIVE_BYTES,
  maxBackups=DEFAULT_MAX_BACKUPS,
  maxBackupBytes=DEFAULT_MAX_BACKUP_BYTES,
  preserveBackups=false,
  maxRunsBytes=DEFAULT_MAX_RUNS_BYTES,
  maxBrowserCacheBytes=DEFAULT_MAX_BROWSER_CACHE_BYTES,
  browserCacheTtlMs=DEFAULT_BROWSER_CACHE_TTL_MS,
  swarmRetentionMs=DEFAULT_SWARM_RETENTION_MS,
  maxSymidxBytes=DEFAULT_MAX_SYMIDX_BYTES,
  inputsTtlMs=DEFAULT_INPUTS_TTL_MS,
  maxInputsFiles=DEFAULT_MAX_INPUTS_FILES,
  profileDirs=null,
  pruneActiveBrowserCaches=false,
  processLogTtlMs=DAY,
  zombieRunTtlMs=ZOMBIE_RUN_TTL_MS,
  workBrowserEmptyDirTtlMs=WORK_BROWSER_EMPTY_DIR_TTL_MS,
  companionReceiptTtlMs=DEFAULT_COMPANION_RECEIPT_TTL_MS,
  hostBinaryTtlMs=DEFAULT_HOST_BINARY_TTL_MS,
  isHostBinaryLocked=null,
  isPidAlive=defaultIsPidAlive
}={}) {
  const root=stateDir || process.env.GEMINI_OFFICE_STATE || join(defaultRuntime,'office-jobs');
  const resolvedRuntime=runtimeDir || (stateDir===null ? defaultRuntime : null);
  const report={
    ok:true,removed_files:0,removed_dirs:0,rotated_files:0,reclaimed_bytes:0,
    skipped_pinned:0,archived_zombies:0,qa_cleaned_runs:0,
    pruned_backups:0,evicted_runs_lru:0,cleaned_browser_cache_dirs:0,
    pruned_work_browser_request_dirs:0,pruned_companion_receipts:0,pruned_host_binaries:0,
    pruned_swarms:0,pruned_swarm_worktrees:0,pruned_symidx_files:0,pruned_staged_inputs:0
  };
  let watchRestoreFailed=false;
  if (typeof watchEngine?.restore==='function') {
    try {await watchEngine.restore();}
    catch {watchRestoreFailed=true;}
  }
  // P1-39: Strict Fail-Closed when collectPinnedIds fails! Never delete ANY pinned spill,
  // watch, ticket, artifact, plan, pty, run, or work-page if pin discovery throws.
  let pinned=null;
  if (runJournal) {
    try {
      pinned=await runJournal.collectPinnedIds(now);
      if (!pinned || typeof pinned!=='object') throw Error('collectPinnedIds returned invalid result');
    } catch(error) {
      return {
        ...report,
        ok:false,
        pinned_scan_failed:true,
        error:String(error?.message || error)
      };
    }
  }
  const liveWatches=new Set(watchEngine?.activeWatchIds?.() || []);
  async function hasActiveWatch(watchIds) {
    if (!Array.isArray(watchIds) || !watchIds.length) return false;
    for (const rawW of watchIds) {
      const wid=typeof rawW==='string'?rawW:(rawW && typeof rawW==='object' && typeof rawW.id==='string'?rawW.id:'');
      if (wid && liveWatches.has(wid)) return true;
      if (rawW && typeof rawW==='object') {
        const exp=Number(rawW.expires_at || rawW.deadline_at || 0);
        if (Number.isFinite(exp) && exp>now && !TERMINAL_WATCH_STATUSES.has(rawW.status)) return true;
      }
      if (wid) {
        try {
          const wObj=await readJsonNoBom(join(root,'.watches',wid+'.json'));
          if (wObj && !TERMINAL_WATCH_STATUSES.has(wObj.status)) {
            const deadline=Number(wObj.deadline_at || wObj.expires_at || 0);
            if (!deadline || deadline>now) return true;
          }
        } catch {}
      }
    }
    return false;
  }

  async function removeFile(full,size=0) {
    if (!dryRun) await unlink(full).catch(()=>{});
    report.removed_files++;
    report.reclaimed_bytes+=size;
  }
  async function removeDir(full) {
    const bytes=await dirSize(full).catch(()=>0);
    if (!dryRun) {
      try {await rm(full,{recursive:true,force:true});} catch {return false;}
    }
    report.removed_dirs++;
    report.reclaimed_bytes+=bytes;
    return !dryRun;
  }

  // 0. Quarantine/clean QA-polluted runs (/app/skill-ui-qa, Temp\gemini-skill-ui-*) and archive >48h idle
  //    zombie non-terminal runs as phase='abandoned' so their 14-day spill/artifact pin locks release immediately
  //    without ever harming active runs (<=48h or holding live watches).
  {
    const runsBase=join(root,'.runs');
    let pinsReleased=false;
    for (const ent of await safeReaddir(runsBase)) {
      if (!ent.isDirectory() || pinned?.invalidRuns?.has(ent.name)) continue;
      const full=join(runsBase,ent.name);
      const manifestFile=join(full,'manifest.json');
      let m=null;
      try {m=await readJsonNoBom(manifestFile);}
      catch {continue;}
      if (!m || typeof m!=='object' || Array.isArray(m)) continue;
      if (isQaPollutedManifest(m)) {
        const cleanQa=async()=>{
          if (dryRun) {
            report.qa_cleaned_runs++;
            report.removed_dirs++;
            report.reclaimed_bytes+=await dirSize(full).catch(()=>0);
            return;
          }
          if (await removeDir(full)) {
            report.qa_cleaned_runs++;
            pinsReleased=true;
          }
        };
        if (typeof runJournal?.withRunLock==='function' && /^[a-zA-Z0-9._-]{1,80}$/.test(ent.name)) {
          await runJournal.withRunLock(ent.name,cleanQa).catch(()=>{});
        } else {
          await cleanQa();
        }
        continue;
      }
      const isTerminal=!!m.closed_at || TERMINAL_RUN_PHASES.has(m.phase);
      if (isTerminal || m.phase==='paused_user') continue;
      const lastTs=Number(m.updated_at || m.created_at || 0);
      if (!lastTs || now-lastTs<=zombieRunTtlMs) continue;
      if (await hasActiveWatch(m.active_watches)) continue;
      const archiveZombie=async()=>{
        let fresh=m;
        try {fresh=await readJsonNoBom(manifestFile);} catch {return;}
        if (!fresh || !!fresh.closed_at || fresh.phase==='paused_user' || TERMINAL_RUN_PHASES.has(fresh.phase)) return;
        const freshTs=Number(fresh.updated_at || fresh.created_at || 0);
        if (!freshTs || now-freshTs<=zombieRunTtlMs) return;
        if (await hasActiveWatch(fresh.active_watches)) return;
        if (!dryRun) {
          const archived={
            ...fresh,
            previous_phase:fresh.phase || 'running',
            phase:'abandoned',
            abandoned_at:now,
            closed_at:fresh.closed_at || now,
            active_watches:[]
          };
          await writeAtomicJson(manifestFile,archived);
          pinsReleased=true;
        }
        report.archived_zombies++;
      };
      if (typeof runJournal?.withRunLock==='function' && /^[a-zA-Z0-9._-]{1,80}$/.test(ent.name)) {
        await runJournal.withRunLock(ent.name,archiveZombie).catch(()=>{});
      } else {
        await archiveZombie();
      }
    }
    if (pinsReleased && !dryRun && runJournal) {
      try {
        pinned=await runJournal.collectPinnedIds(now);
        if (!pinned || typeof pinned!=='object') throw Error('collectPinnedIds returned invalid result');
      } catch(error) {
        return {
          ...report,
          ok:false,
          pinned_scan_failed:true,
          error:String(error?.message || error)
        };
      }
    }
  }

  const pinnedRuns=new Set(pinned?.runs || []);
  const pinnedSpills=new Set(pinned?.spills || []);
  const pinnedArtifacts=new Set(pinned?.artifacts || []);
  const pinnedWorkTabs=new Set(pinned?.workTabs || []);
  const pinnedWatches=new Set([...(pinned?.watches || []),...liveWatches]);
  const pinnedTickets=new Set(pinned?.tickets || []);
  const pinnedPty=new Set(pinned?.pty || []);

  const liveWorkTabs=new Set();
  if (typeof activeWorkTabs==='function') {
    try {for (const t of (await activeWorkTabs()) || []) if (Number.isInteger(t)) liveWorkTabs.add(t);} catch {}
  } else if (activeWorkTabs) {
    for (const t of activeWorkTabs) if (Number.isInteger(t)) liveWorkTabs.add(t);
  }
  const liveDownloadDirs=new Set();
  if (typeof activeDownloadDirs==='function') {
    try {for (const d of (await activeDownloadDirs()) || []) if (typeof d==='string' && d) liveDownloadDirs.add(resolve(d).toLowerCase());} catch {}
  } else if (activeDownloadDirs) {
    for (const d of activeDownloadDirs) if (typeof d==='string' && d) liveDownloadDirs.add(resolve(d).toLowerCase());
  }
  let workBrowserAlive=false;
  if (typeof isWorkBrowserActive==='function') {
    try {workBrowserAlive=Boolean(await isWorkBrowserActive());} catch {workBrowserAlive=true;}
  } else if (typeof isWorkBrowserActive==='boolean') {
    workBrowserAlive=isWorkBrowserActive;
  }
  const hasActiveBrowserDownloadWatch=(()=>{
    if (watchRestoreFailed) return true;
    try {
      const listed=watchEngine?.list?.({active_only:true});
      return Boolean(listed?.watches?.some(w=>w?.kind==='download_browser'));
    } catch {return false;}
  })();

  const activeSwarmIds=new Set();
  if (typeof swarmBoard?.activeSwarmIds==='function') {
    try {
      for (const sid of swarmBoard.activeSwarmIds() || []) {
        if (typeof sid==='string' && sid.trim()) activeSwarmIds.add(sid.trim());
      }
    } catch {}
  }
  {
    const swarmsRoot=join(root,'.swarms');
    for (const ent of await safeReaddir(swarmsRoot)) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const rosterFile=join(swarmsRoot,ent.name,'roster.json');
      try {
        const roster=await readJsonNoBom(rosterFile);
        if (roster && typeof roster==='object' && roster.status==='active' && !roster.closed_at) {
          activeSwarmIds.add(ent.name);
          if (typeof roster.swarm_id==='string' && roster.swarm_id.trim()) activeSwarmIds.add(roster.swarm_id.trim());
        }
      } catch {}
    }
  }

  // 1. .spills (preserve pinned spills and active swarm board spills; 24h TTL; cap 1000 files / 512MB)
  {
    const dir=join(root,'.spills');
    const kept=[];
    for (const ent of await safeReaddir(dir)) {
      if (!ent.isFile() || !(ent.name.endsWith('.txt') || /^ext_(?:res|audio|img)_[0-9a-f-]{36}\.[a-z0-9]{1,6}$/.test(ent.name))) continue;
      const id=ent.name.slice(0,ent.name.lastIndexOf('.'));
      const full=join(dir,ent.name);
      const info=await stat(full).catch(()=>null);
      if (!info) continue;
      const swarmSpillMatch=SWARM_SPILL_ID_RE.exec(id);
      if (pinnedSpills.has(id) || pinnedArtifacts.has(full) || (swarmSpillMatch && activeSwarmIds.has(swarmSpillMatch[1]))) {
        report.skipped_pinned++;
        continue;
      }
      if (now-info.mtimeMs>SPILL_TTL_MS) await removeFile(full,info.size);
      else kept.push({full,mtime:info.mtimeMs,size:info.size});
    }
    kept.sort((a,b)=>a.mtime-b.mtime);
    let totalBytes=kept.reduce((sum,x)=>sum+x.size,0);
    while (kept.length>1000 || totalBytes>512*1024*1024) {
      const oldest=kept.shift();
      if (!oldest) break;
      totalBytes-=oldest.size;
      await removeFile(oldest.full,oldest.size);
    }
  }

  // 2. Simple file-age directories
  const simpleFileRules=[
    {sub:'.read-jobs',maxAge:DAY,ext:'.txt'},
    {sub:'.batches',maxAge:7*DAY,ext:null},
    {sub:'.window-views',maxAge:15*60*1000,ext:'.json',keepNewest:48},
    {sub:'.window-reviews',maxAge:2*HOUR,ext:'.json'},
    {sub:'.rpc-cancellations',maxAge:HOUR,ext:null},
    {sub:'.clipboard-restore',maxAge:DAY,ext:null},
    {sub:'.work-sessions',maxAge:30*DAY,ext:null},
  ];
  for (const rule of simpleFileRules) {
    const dir=join(root,rule.sub);
    const alive=[];
    for (const ent of await safeReaddir(dir)) {
      if (!ent.isFile()) continue;
      if (rule.ext && !ent.name.endsWith(rule.ext)) continue;
      const full=join(dir,ent.name);
      const info=await stat(full).catch(()=>null);
      if (!info) continue;
      if (now-info.mtimeMs>rule.maxAge) await removeFile(full,info.size);
      else alive.push({full,mtime:info.mtimeMs,size:info.size});
    }
    if (rule.keepNewest && alive.length>rule.keepNewest) {
      alive.sort((a,b)=>a.mtime-b.mtime);
      for (const old of alive.slice(0,alive.length-rule.keepNewest)) await removeFile(old.full,old.size);
    }
  }

  // 2b. .work-pages (protect live work tabs, pinned work_tab_ids, live owner PIDs, and active work browser records)
  {
    const dir=join(root,'.work-pages');
    const alive=[];
    for (const ent of await safeReaddir(dir)) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full=join(dir,ent.name);
      const info=await stat(full).catch(()=>null);
      if (!info) continue;
      const numMatch=/^(\d+)\.json$/.exec(ent.name);
      let tabId=numMatch?-Number(numMatch[1]):null;
      let ownerPidAlive=false;
      if (numMatch || pinnedWorkTabs.size>0 || liveWorkTabs.size>0) {
        try {
          const parsed=await readJsonNoBom(full);
          if (Number.isInteger(parsed?.tab_id)) tabId=parsed.tab_id;
          if (Number.isInteger(parsed?.pid) && parsed.pid>0) {
            ownerPidAlive=Boolean(await isPidAlive(parsed.pid,parsed));
          }
        } catch {}
      }
      const isLiveRecord=(tabId!==null && (pinnedWorkTabs.has(tabId) || liveWorkTabs.has(tabId))) ||
        ownerPidAlive || (workBrowserAlive && Boolean(numMatch));
      if (isLiveRecord) {
        report.skipped_pinned++;
        continue;
      }
      if (now-info.mtimeMs>7*DAY) await removeFile(full,info.size);
      else alive.push({full,mtime:info.mtimeMs,size:info.size});
    }
    if (alive.length>32) {
      alive.sort((a,b)=>a.mtime-b.mtime);
      for (const old of alive.slice(0,alive.length-32)) await removeFile(old.full,old.size);
    }
  }

  // 3. .work-browser-requests* (children: 7 days; stale .tmp >24h; empty/orphan scoped dirs: 24h TTL;
  //    NEVER delete active/non-empty in-flight request dirs or base .work-browser-requests container)
  {
    const emptyDirTtl=Number.isFinite(Number(workBrowserEmptyDirTtlMs)) && Number(workBrowserEmptyDirTtlMs)>0
      ? Number(workBrowserEmptyDirTtlMs) : WORK_BROWSER_EMPTY_DIR_TTL_MS;
    for (const ent of await safeReaddir(root)) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || !ent.name.startsWith('.work-browser-requests')) continue;
      const dir=join(root,ent.name);
      const dirInfoBefore=await stat(dir).catch(()=>null);
      let remaining=0;
      for (const child of await safeReaddir(dir)) {
        const full=join(dir,child.name);
        const info=await stat(full).catch(()=>null);
        if (!info) continue;
        const childTtl=(!child.isDirectory() && child.name.endsWith('.tmp')) ? emptyDirTtl : 7*DAY;
        if (now-info.mtimeMs>childTtl) {
          if (child.isDirectory()) await removeDir(full);
          else await removeFile(full,info.size);
        } else remaining++;
      }
      if (remaining===0 && ent.name!=='.work-browser-requests') {
        if (dirInfoBefore && now-dirInfoBefore.mtimeMs>emptyDirTtl) {
          if (dryRun) {
            report.removed_dirs++;
            report.pruned_work_browser_request_dirs++;
          } else if (await removeDir(dir)) {
            report.pruned_work_browser_request_dirs++;
          }
        }
      }
    }
  }

  // 4. .window-actions orphaned .resume / .cancel / .handoff older than 24h (preserve pinned tickets)
  {
    const dir=join(root,'.window-actions');
    for (const ent of await safeReaddir(dir)) {
      if (!ent.isFile()) continue;
      if (!/\.(?:resume|cancel|handoff)$/.test(ent.name)) continue;
      const ticket=ent.name.replace(/\.(?:resume|cancel|handoff)$/,'');
      if (pinnedTickets.has(ticket)) {report.skipped_pinned++;continue;}
      const full=join(dir,ent.name);
      const info=await stat(full).catch(()=>null);
      if (info && now-info.mtimeMs>DAY) await removeFile(full,info.size);
    }
  }

  // 5. .pty-logs (24h, preserve active/pinned pty sessions)
  {
    const dir=join(root,'.pty-logs');
    for (const ent of await safeReaddir(dir)) {
      if (!ent.isFile()) continue;
      const base=ent.name.replace(/\.[^.]+$/,'');
      if (pinnedPty.has(base)) {report.skipped_pinned++;continue;}
      const full=join(dir,ent.name);
      const info=await stat(full).catch(()=>null);
      if (info && now-info.mtimeMs>DAY) await removeFile(full,info.size);
    }
  }

  // 6. .watches (delete terminal >24h; protect ALL non-terminal watches until deadline_at + 1d;
  //    rotate large events.jsonl ONLY for terminal watches to prevent concurrent-append event loss)
  if (!watchRestoreFailed) {
    const dir=join(root,'.watches');
    for (const ent of await safeReaddir(dir)) {
      if (!ent.isDirectory()) continue;
      const full=join(dir,ent.name);
      const stateFile=join(full,'state.json');
      if (pinnedWatches.has(ent.name)) {
        report.skipped_pinned++;
        if (!liveWatches.has(ent.name)) {
          let terminalPinned=false;
          try {
            const st=await readJsonNoBom(stateFile);
            terminalPinned=TERMINAL_WATCH_STATUSES.has(st?.status);
          } catch {}
          if (terminalPinned) {
            const saved=await rotateJsonlTail(join(full,'events.jsonl'),maxEventsBytes,keepEventsBytes,{dryRun});
            if (saved>0) {report.rotated_files++;report.reclaimed_bytes+=saved;}
          }
        }
        continue;
      }
      const info=await stat(stateFile).catch(()=>stat(full).catch(()=>null));
      let removable=false;
      let record=null;
      let isTerminal=false;
      if (info) {
        try {
          const st=record=await readJsonNoBom(stateFile);
          isTerminal=TERMINAL_WATCH_STATUSES.has(st?.status);
          if (!isTerminal) {
            // Non-terminal watch: NEVER delete by 48h mtime — protect until deadline_at + 1d!
            if (liveWatches.has(ent.name)) {
              removable=false;
            } else if (Number.isFinite(st?.deadline_at)) {
              removable=now>st.deadline_at+DAY;
            } else {
              removable=now-info.mtimeMs>14*DAY;
            }
          } else {
            removable=now-info.mtimeMs>DAY;
          }
        } catch {
          removable=now-info.mtimeMs>DAY;
        }
      }
      if (removable) {
        if (await removeDir(full) && record) watchEngine?.forgetRecord?.(record);
      } else if (isTerminal && !liveWatches.has(ent.name)) {
        const saved=await rotateJsonlTail(join(full,'events.jsonl'),maxEventsBytes,keepEventsBytes,{dryRun});
        if (saved>0) {report.rotated_files++;report.reclaimed_bytes+=saved;}
      }
    }
  }

  // 7. .runs (delete closed >30d OR abandoned non-terminal runs idle >30d; rotate large journal.archive.jsonl;
  //    enforce total .runs/ byte quota via LRU eviction of oldest completed unpinned runs)
  {
    const dir=join(root,'.runs');
    const survivingRuns=[];
    for (const ent of await safeReaddir(dir)) {
      if (!ent.isDirectory()) continue;
      const full=join(dir,ent.name);
      if (pinned?.invalidRuns?.has(ent.name)) {
        report.skipped_pinned++;
        survivingRuns.push({name:ent.name,closed:false,bytes:await dirSize(full)});
        continue;
      }
      const manifestFile=join(full,'manifest.json');
      let removed=false;
      let closed=false;
      let manifestPinned=false;
      let lastUsedMs=0;
      let watchIds=[];
      const toEpochMs=v=>{
        if (typeof v==='number' && Number.isFinite(v)) return v;
        if (typeof v==='string' && v.trim()) {
          const n=Number(v);
          if (Number.isFinite(n)) return n;
          const p=Date.parse(v);
          if (Number.isFinite(p)) return p;
        }
        return 0;
      };
      try {
        const m=await readJsonNoBom(manifestFile);
        const phaseVal=m.phase || m.status;
        closed=!!m.closed_at || TERMINAL_RUN_PHASES.has(phaseVal);
        manifestPinned=m.pinned===true;
        const isAbandoned=phaseVal==='abandoned';
        lastUsedMs=isAbandoned
          ? (toEpochMs(m.updated_at) || toEpochMs(m.created_at) || toEpochMs(m.abandoned_at) || toEpochMs(m.closed_at))
          : (closed
              ? (toEpochMs(m.closed_at) || toEpochMs(m.updated_at) || toEpochMs(m.created_at))
              : (toEpochMs(m.updated_at) || toEpochMs(m.created_at)));
        watchIds=Array.isArray(m.active_watches)?m.active_watches:[];
        const age=now-lastUsedMs;
        if (phaseVal!=='paused_user' && lastUsedMs>0 && age>30*DAY) removed=await removeDir(full);
      } catch {
        const info=await stat(full).catch(()=>null);
        lastUsedMs=info?.mtimeMs || 0;
        if (info && now-info.mtimeMs>30*DAY) removed=await removeDir(full);
      }
      if (!removed) {
        // P1-39: Serialize journal.archive.jsonl rotation under runJournal.withRunLock so it
        // NEVER races with compactJournalFile WAL offsets and truncates/corrupts the archive!
        const rotateUnderGuard=async()=>{
          const compactMeta=await stat(join(full,'journal.compact.json')).catch(()=>null);
          if (compactMeta) return;
          const saved=await rotateJsonlTail(join(full,'journal.archive.jsonl'),maxArchiveBytes,keepArchiveBytes,{dryRun});
          if (saved>0) {report.rotated_files++;report.reclaimed_bytes+=saved;}
        };
        const archive=await lstat(join(full,'journal.archive.jsonl')).catch(()=>null);
        if(archive?.isFile() && archive.size>maxArchiveBytes){
          if (typeof runJournal?.withRunLock==='function' && /^[a-zA-Z0-9._-]{1,80}$/.test(ent.name)) {
            await runJournal.withRunLock(ent.name,rotateUnderGuard).catch(()=>{});
          } else await rotateUnderGuard();
        }
        const bytes=await dirSize(full).catch(()=>0);
        const infoMtime=lastUsedMs || (await entryMtimeMs(full)) || 0;
        survivingRuns.push({
          name:ent.name,
          full,
          manifestFile,
          closed,
          pinned:manifestPinned,
          lastUsedMs:infoMtime,
          bytes,
          watchIds
        });
      }
    }
    const runsCap=Number.isFinite(Number(maxRunsBytes)) && Number(maxRunsBytes)>0 ? Number(maxRunsBytes) : 0;
    if (runsCap>0 && survivingRuns.length) {
      let totalRunsBytes=survivingRuns.reduce((sum,r)=>sum+r.bytes,0);
      if (totalRunsBytes>runsCap) {
        const candidates=[];
        for (const r of survivingRuns) {
          if (!r.closed) continue;
          if (r.pinned || pinnedRuns.has(r.name)) {report.skipped_pinned++;continue;}
          if (await hasActiveWatch(r.watchIds)) {report.skipped_pinned++;continue;}
          candidates.push(r);
        }
        candidates.sort((a,b)=>a.lastUsedMs-b.lastUsedMs);
        for (const cand of candidates) {
          if (totalRunsBytes<=runsCap) break;
          const evictRun=async()=>{
            // Re-verify terminal state inside lock so a concurrent activation is never deleted.
            try {
              const fresh=await readJsonNoBom(cand.manifestFile);
              const freshPhase=fresh?.phase || fresh?.status;
              const stillClosed=!!fresh?.closed_at || TERMINAL_RUN_PHASES.has(freshPhase);
              if (!stillClosed || fresh?.pinned===true || await hasActiveWatch(fresh?.active_watches)) return false;
            } catch {return false;}
            if (dryRun) {
              report.removed_dirs++;
              report.reclaimed_bytes+=cand.bytes;
              report.evicted_runs_lru++;
              return true;
            }
            const ok=await removeDir(cand.full);
            if (ok) report.evicted_runs_lru++;
            return ok;
          };
          let evicted=false;
          if (typeof runJournal?.withRunLock==='function' && /^[a-zA-Z0-9._-]{1,80}$/.test(cand.name)) {
            evicted=await runJournal.withRunLock(cand.name,evictRun).catch(()=>false);
          } else {
            evicted=await evictRun();
          }
          if (evicted) totalRunsBytes=Math.max(0,totalRunsBytes-cand.bytes);
        }
      }
    }
  }

  // 8. .code, .projects/*/.code/* leaf dirs, & .delivery-jobs (delete stale entries >7 days unless pinned;
  //    symbol indexes are managed by the dedicated 64 MiB FIFO quota in step 8b)
  const symidxEntries=[];
  async function symidxSidecars(full) {
    return Promise.all(['-wal','-shm','-journal'].map(suffix=>lstat(full+suffix).catch(error=>{
      if (error.code==='ENOENT') return null;
      throw error;
    }))).catch(()=>null);
  }
  const pinnedPaths=[...pinnedArtifacts].filter(path=>typeof path==='string' && isAbsolute(path));
  async function expiredScriptTree(dir,depth=0){
    const info=await lstat(dir).catch(()=>null);
    if(!info?.isDirectory() || depth>4 || now-info.mtimeMs<=7*DAY)return false;
    const entries=await readdir(dir,{withFileTypes:true}).catch(()=>null);
    if(!entries)return false;
    for(const entry of entries){
      if(entry.isSymbolicLink() || ['.keep','.pinned'].includes(entry.name))return false;
      const path=join(dir,entry.name);
      if(entry.isDirectory()){if(!await expiredScriptTree(path,depth+1))return false;}
      else if(!entry.isFile() || now-((await lstat(path).catch(()=>null))?.mtimeMs??now)<=7*DAY)return false;
    }
    return true;
  }
  async function pruneCodeRoot(codeDir) {
    if(!(await lstat(codeDir).catch(()=>null))?.isDirectory())return;
    for (const ent of await safeReaddir(codeDir)) {
      const full=join(codeDir,ent.name);
      // Sidecars belong to the database group even beyond the ordinary seven-day file TTL.
      if (SYMIDX_SIDECAR_RE.test(ent.name)) continue;
      if (ent.isFile() && SYMIDX_FILE_RE.test(ent.name)) {
        const info=await stat(full).catch(()=>null);
        if (info) {
          const sqlite=/\.sqlite3$/i.test(ent.name);
          const sidecars=sqlite ? await symidxSidecars(full) : [];
          const busy=sidecars===null || sidecars.some(Boolean);
          const size=info.size+(sidecars || []).reduce((bytes,part)=>bytes+(part?.size || 0),0);
          symidxEntries.push({full,mtimeMs:info.mtimeMs,size,busy,sqlite});
        }
        continue;
      }
      if (ent.isFile() && SYMIDX_TMP_RE.test(ent.name)) {
        const info=await stat(full).catch(()=>null);
        if (info && now-info.mtimeMs>HOUR) {
          await removeFile(full,info.size);
          report.pruned_symidx_files++;
        }
        continue;
      }
      if (ent.isDirectory() && CODE_BUCKETS.has(ent.name)) {
        for (const leaf of await safeReaddir(full)) {
          if(leaf.isSymbolicLink())continue;
          const leafId=leaf.name.replace(/\.[^.]+$/,'');
          if (pinnedRuns.has(leaf.name) || pinnedRuns.has(leafId) || pinnedArtifacts.has(leaf.name) || pinnedArtifacts.has(leafId)) {
            report.skipped_pinned++;
            continue;
          }
          const leafPath=join(full,leaf.name);
          if(ent.name==='office-scripts' && leaf.isDirectory() && leaf.name.startsWith('run_')){
            const containsPin=pinnedPaths.some(path=>{
              const rel=relative(leafPath,path);
              return !isAbsolute(rel) && rel!=='..' && !/^\.\.[\\/]/.test(rel);
            });
            if(containsPin || await lstat(join(leafPath,'.pinned')).catch(()=>null) || await lstat(join(leafPath,'.keep')).catch(()=>null)){
              report.skipped_pinned++;continue;
            }
            if(!await expiredScriptTree(leafPath))continue;
            if(await lstat(join(leafPath,'job.lock')).catch(()=>null) && !await unlinkStaleLock(join(leafPath,'job.lock'),7*DAY))continue;
          }
          const mtime=await entryMtimeMs(leafPath);
          if (mtime===null || now-mtime<=7*DAY) continue;
          if (leaf.isDirectory()) await removeDir(leafPath);
          else {
            const lInfo=await stat(leafPath).catch(()=>null);
            await removeFile(leafPath,lInfo?.size || 0);
          }
        }
        continue;
      }
      const id=ent.name.replace(/\.[^.]+$/,'');
      if (pinnedRuns.has(ent.name) || pinnedRuns.has(id) || pinnedArtifacts.has(ent.name) || pinnedArtifacts.has(id)) {
        report.skipped_pinned++;
        continue;
      }
      const mtime=await entryMtimeMs(full);
      if (mtime===null || now-mtime<=7*DAY) continue;
      if (ent.isDirectory()) await removeDir(full);
      else {
        const info=await stat(full).catch(()=>null);
        await removeFile(full,info?.size || 0);
      }
    }
  }

  await pruneCodeRoot(join(root,'.code'));
  for (const proj of await safeReaddir(join(root,'.projects'))) {
    if (!proj.isDirectory()) continue;
    await pruneCodeRoot(join(root,'.projects',proj.name,'.code'));
  }

  // 8b. Legacy JSON and SQLite indexes share one 64 MiB FIFO quota across all .code roots.
  {
    const symidxCap=Number.isFinite(Number(maxSymidxBytes)) && Number(maxSymidxBytes)>=0
      ? Number(maxSymidxBytes) : DEFAULT_MAX_SYMIDX_BYTES;
    if (symidxEntries.length) {
      let totalSymidxBytes=symidxEntries.reduce((sum,e)=>sum+e.size,0);
      if (totalSymidxBytes>symidxCap) {
        symidxEntries.sort((a,b)=>(a.mtimeMs-b.mtimeMs) || a.full.localeCompare(b.full));
        for (const item of symidxEntries) {
          if (totalSymidxBytes<=symidxCap) break;
          if (item.busy) continue;
          if (item.sqlite) {
            // SQLite owns -wal/-shm. Skip a live database; Windows denies unlink during a concurrent open.
            const sidecars=await symidxSidecars(item.full);
            if (sidecars===null || sidecars.some(Boolean)) continue;
          }
          if (!dryRun) {
            try { await unlink(item.full); } catch { continue; }
          }
          report.removed_files++;
          report.reclaimed_bytes+=item.size;
          report.pruned_symidx_files++;
          totalSymidxBytes=Math.max(0,totalSymidxBytes-item.size);
        }
      }
    }
  }

  {
    const dir=join(root,'.delivery-jobs');
    for (const ent of await safeReaddir(dir)) {
      const id=ent.name.replace(/\.[^.]+$/,'');
      if (pinnedRuns.has(ent.name) || pinnedRuns.has(id) || pinnedArtifacts.has(ent.name) || pinnedArtifacts.has(id)) {
        report.skipped_pinned++;
        continue;
      }
      const full=join(dir,ent.name);
      const mtime=await entryMtimeMs(full);
      if (mtime===null || now-mtime<=7*DAY) continue;
      if (ent.isDirectory()) await removeDir(full);
      else {
        const info=await stat(full).catch(()=>null);
        await removeFile(full,info?.size || 0);
      }
    }
  }

  // 9. .local-actions (7 days, preserve pinned tickets/runs)
  {
    const dir=join(root,'.local-actions');
    for (const ent of await safeReaddir(dir)) {
      const id=ent.name.replace(/\.[^.]+$/,'');
      if (pinnedTickets.has(ent.name) || pinnedTickets.has(id) || pinnedRuns.has(ent.name)) {
        report.skipped_pinned++;
        continue;
      }
      const full=join(dir,ent.name);
      const mtime=await entryMtimeMs(full);
      if (mtime===null || now-mtime<=7*DAY) continue;
      if (ent.isDirectory()) await removeDir(full);
      else {
        const info=await stat(full).catch(()=>null);
        await removeFile(full,info?.size || 0);
      }
    }
  }

  // 10. .publish-locks, .publication-locks, .canonical-path-locks & .git-repo-locks (24h stale lock dirs/files; active OS locks fail safely)
  async function sweepJobLocks(base){
    if(!(await lstat(base).catch(()=>null))?.isDirectory())return;
    await sweepPathLocks(join(base,'.path-locks'));
    for(const entry of await safeReaddir(base)){
      if(!entry.isDirectory() || !/^[\p{L}\p{N}_-]{1,64}$/u.test(entry.name) ||
         pinnedRuns.has(entry.name) || pinnedArtifacts.has(entry.name))continue;
      await unlinkStaleLock(join(base,entry.name,'job.lock'),7*DAY);
    }
  }
  async function unlinkStaleLock(file,ttl){
    const info=await lstat(file).catch(()=>null);
    if(!info?.isFile() || now-info.mtimeMs<=ttl)return false;
    // Python opens job.lock without FILE_SHARE_DELETE. Unlink is the atomic unlocked check.
    if(process.platform!=='win32')return false;
    if(!dryRun){try{await unlink(file);}catch{return false;}}
    report.removed_files++;report.reclaimed_bytes+=info.size;return true;
  }
  await sweepJobLocks(root);
  const projectsDir=join(root,'.projects');
  if((await lstat(projectsDir).catch(()=>null))?.isDirectory()){
    for(const entry of await safeReaddir(projectsDir))if(entry.isDirectory())await sweepJobLocks(join(projectsDir,entry.name));
  }
  async function pruneLockDir(full,ttl){
    await unlinkStaleLock(join(full,'job.lock'),ttl);
    if(!dryRun)await rmdir(full).then(()=>{report.removed_dirs++;},()=>{});
  }
  async function sweepPathLocks(pathLocks){
    if(!(await lstat(pathLocks).catch(()=>null))?.isDirectory())return;
    for(const entry of await safeReaddir(pathLocks)){
      const full=join(pathLocks,entry.name);
      if(entry.isFile()){
        // Swarm releases its PID-owned file itself; it doesn't keep an OS handle open.
        if(!entry.name.endsWith('.swarm.lock'))await unlinkStaleLock(full,DAY);
        continue;
      }
      if(!entry.isDirectory() || now-(await entryMtimeMs(full))<=DAY)continue;
      await pruneLockDir(full,DAY);
    }
  }
  for (const sub of ['.publish-locks','.publication-locks','.canonical-path-locks','.git-repo-locks']) {
    await sweepPathLocks(join(root,sub));
  }

  // 11. .program-review & .command-reviews (resolved >24h, pending >7d, stale .locks >24h; preserve permanent remembered/ & trusted-projects/ grants)
  for (const sub of ['.program-review','.command-reviews']) {
    const dir=join(root,sub);
    for (const ent of await safeReaddir(dir)) {
      const full=join(dir,ent.name);
      if (ent.isDirectory() && (ent.name==='remembered' || ent.name==='trusted-projects')) {
        continue;
      }
      if (ent.isDirectory() && ent.name==='.locks') {
        await sweepPathLocks(full);
        continue;
      }
      const id=ent.name.replace(/\.[^.]+$/,'');
      if (pinnedTickets.has(ent.name) || pinnedTickets.has(id)) {
        report.skipped_pinned++;
        continue;
      }
      if (ent.isDirectory()) {
        const mtime=await entryMtimeMs(full);
        if (mtime!==null && now-mtime>7*DAY) await removeDir(full);
        continue;
      }
      const info=await stat(full).catch(()=>null);
      if (!info) continue;
      let maxAge=7*DAY;
      if (ent.name.endsWith('.json')) {
        try {
          const parsed=await readJsonNoBom(full);
          if (['done','cancelled','denied','approved_done'].includes(parsed?.phase) || parsed?.decision==='cancel') {
            maxAge=DAY;
          }
        } catch {}
      }
      if (now-info.mtimeMs>maxAge) await removeFile(full,info.size);
    }
  }

  // 12. .process-logs (detached exec_pty metadata/script/log files; preserve live PIDs & pinned sessions)
  {
    const dir=join(root,'.process-logs');
    const groups=new Map();
    for (const ent of await safeReaddir(dir)) {
      if (!ent.isFile()) continue;
      const full=join(dir,ent.name);
      const info=await stat(full).catch(()=>null);
      if (!info) continue;
      if (ent.name.endsWith('.tmp')) {
        if (now-info.mtimeMs>HOUR) await removeFile(full,info.size);
        continue;
      }
      const match=/^([\w-]{1,64})\.(json|log|ps1|cmd|sh)$/i.exec(ent.name);
      if (!match) {
        if (now-info.mtimeMs>processLogTtlMs) await removeFile(full,info.size);
        continue;
      }
      const procId=match[1];
      const ext=match[2].toLowerCase();
      let grp=groups.get(procId);
      if (!grp) {grp={metaFile:null,files:[]};groups.set(procId,grp);}
      if (ext==='json') grp.metaFile=full;
      grp.files.push({full,size:info.size,mtimeMs:info.mtimeMs});
    }
    for (const [procId,grp] of groups) {
      if (pinnedPty.has(procId)) {report.skipped_pinned++;continue;}
      let alive=false;
      if (grp.metaFile) {
        try {
          const meta=await readJsonNoBom(grp.metaFile);
          const explicitlyExited=(meta?.exit_code!==null && meta?.exit_code!==undefined) || Number.isFinite(meta?.exited_at);
          if (!explicitlyExited && Number.isInteger(meta?.pid) && meta.pid>0) {
            alive=Boolean(await isPidAlive(meta.pid,meta));
          }
        } catch {}
      }
      if (alive) continue;
      const newestMtime=grp.files.reduce((max,f)=>Math.max(max,f.mtimeMs),0);
      if (now-newestMtime>processLogTtlMs) {
        for (const f of grp.files) await removeFile(f.full,f.size);
      }
    }
  }

  // 13. .work-downloads-tmp (prune abandoned staging files/dirs > 24h; NEVER delete active
  //     work-browser download dirs >24h old or directories with live downloads/recent writes!)
  {
    const dir=join(root,'.work-downloads-tmp');
    for (const ent of await safeReaddir(dir)) {
      const full=join(dir,ent.name);
      if (ent.isDirectory()) {
        if (workBrowserAlive || hasActiveBrowserDownloadWatch || liveDownloadDirs.has(resolve(full).toLowerCase())) {
          report.skipped_pinned++;
          continue;
        }
        // Protect directories whose owner PID marker is still alive or whose descendant files were touched within 24h.
        let pidAlive=false;
        try {
          const pidRaw=stripUtf8Bom(await readFile(join(full,'.owner.pid'),'utf8'));
          const pidNum=Number(pidRaw.trim());
          if (Number.isInteger(pidNum) && pidNum>0) pidAlive=Boolean(await isPidAlive(pidNum));
        } catch {}
        if (pidAlive) {
          report.skipped_pinned++;
          continue;
        }
        const newest=await newestDescendantMtimeMs(full);
        if (!newest || now-newest<=DAY) continue;
        await removeDir(full);
      } else {
        if (hasActiveBrowserDownloadWatch && /\.(?:crdownload|part|tmp|opdownload|download)$/i.test(ent.name)) {
          report.skipped_pinned++;
          continue;
        }
        const info=await stat(full).catch(()=>null);
        if (!info || now-info.mtimeMs<=DAY) continue;
        await removeFile(full,info.size);
      }
    }
  }

  // 14. .plans (stale .locks > 24h; unpinned stale plan JSON files > 30d)
  {
    const dir=join(root,'.plans');
    for (const ent of await safeReaddir(dir)) {
      const full=join(dir,ent.name);
      if (ent.isDirectory() && ent.name==='.locks') {
        await sweepPathLocks(full);
        continue;
      }
      if (!ent.isFile()) continue;
      const id=ent.name.replace(/\.[^.]+$/,'');
      if (pinnedRuns.has(ent.name) || pinnedRuns.has(id)) {report.skipped_pinned++;continue;}
      const info=await stat(full).catch(()=>null);
      if (info && now-info.mtimeMs>30*DAY) await removeFile(full,info.size);
    }
  }

  // 15. .pty-approvals (stale approval dirs/files > 7d, preserving pinned tickets)
  {
    const dir=join(root,'.pty-approvals');
    for (const ent of await safeReaddir(dir)) {
      const id=ent.name.replace(/^approval_id-/,'').replace(/\.[^.]+$/,'');
      if (pinnedTickets.has(ent.name) || pinnedTickets.has(id)) {report.skipped_pinned++;continue;}
      const full=join(dir,ent.name);
      const mtime=await entryMtimeMs(full);
      if (mtime===null || now-mtime<=7*DAY) continue;
      if (ent.isDirectory()) await pruneLockDir(full,7*DAY);
      else {
        const info=await stat(full).catch(()=>null);
        await removeFile(full,info?.size || 0);
      }
    }
  }

  // 16. .applications (prune stale entries inside sessions > 7d, names/packages > 14d; keep container dirs)
  {
    const dir=join(root,'.applications');
    const bucketTtls={sessions:7*DAY,names:14*DAY,packages:14*DAY};
    for (const ent of await safeReaddir(dir)) {
      const full=join(dir,ent.name);
      if (ent.isDirectory() && Object.hasOwn(bucketTtls,ent.name)) {
        const ttl=bucketTtls[ent.name];
        for (const child of await safeReaddir(full)) {
          const childPath=join(full,child.name);
          const mtime=await entryMtimeMs(childPath);
          if (mtime===null || now-mtime<=ttl) continue;
          if (child.isDirectory()) await removeDir(childPath);
          else {
            const info=await stat(childPath).catch(()=>null);
            await removeFile(childPath,info?.size || 0);
          }
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const info=await stat(full).catch(()=>null);
      if (info && now-info.mtimeMs>7*DAY) await removeFile(full,info.size);
    }
  }

  // 17. office-python-cache (prune orphaned .build-* temp dirs > 1h and stale older builds > 24h, always keeping newest build)
  if (resolvedRuntime) {
    const cacheDir=join(resolvedRuntime,'office-python-cache');
    const builds=[];
    for (const ent of await safeReaddir(cacheDir)) {
      if (!ent.isDirectory()) continue;
      const full=join(cacheDir,ent.name);
      const mtime=await entryMtimeMs(full);
      if (mtime===null) continue;
      if (ent.name.startsWith('.build-')) {
        if (now-mtime>HOUR) await removeDir(full);
      } else if (/^[a-f0-9]{16,64}$/i.test(ent.name)) {
        const manifestMtime=await entryMtimeMs(join(full,'manifest.json'));
        builds.push({full,mtime:Math.max(mtime,manifestMtime || 0)});
      }
    }
    if (builds.length>1) {
      builds.sort((a,b)=>b.mtime-a.mtime);
      // Always keep the newest build (index 0); prune older superseded builds past 24h (active locks fail safely).
      for (const old of builds.slice(1)) {
        if (now-old.mtime>DAY) await removeDir(old.full);
      }
    }
  }

  // 18. backups/ (SC2-12 + Wave 5 C1-17: manage pre-*, reverse-*, before-*, SuperAssistant-*, and legacy dated backups;
  //     retain up to maxBackups & maxBackupBytes while PERMANENTLY exempting:
  //     (1) the newest backup directory,
  //     (2) the latest cross-version safe rollback baseline where old_version !== new_version,
  //     (3) any directory containing .keep or .pinned marker!)
  if (resolvedRuntime && !preserveBackups && Number.isFinite(Number(maxBackups)) && Number(maxBackups)>0) {
    const backupsDir=join(resolvedRuntime,'backups');
    const keepCount=Math.max(1,Math.floor(Number(maxBackups)));
    const byteCap=Number.isFinite(Number(maxBackupBytes)) && Number(maxBackupBytes)>0 ? Number(maxBackupBytes) : 0;
    const entries=[];
    for (const ent of await safeReaddir(backupsDir)) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      if (!MANAGED_BACKUP_DIR_RE.test(ent.name)) continue;
      const full=join(backupsDir,ent.name);
      const relInfo=await stat(join(full,'release.json')).catch(()=>null);
      const dirInfo=await stat(full).catch(()=>null);
      const mtime=Math.max(relInfo?.mtimeMs || 0,dirInfo?.mtimeMs || 0);
      let record=null;
      try {record=await readJsonNoBom(join(full,'release.json'));} catch {}
      const oldVer=typeof record?.old_version==='string'?record.old_version.trim():'';
      const newVer=typeof record?.new_version==='string'?record.new_version.trim():'';
      const isCrossVersionBaseline=Boolean(oldVer && newVer && oldVer!==newVer && record?.guarded_existing_gateway!==true);
      const isPre=ent.name.toLowerCase().startsWith('pre-');
      const hasPinMarker=Boolean(
        await stat(join(full,'.keep')).then(()=>true,()=>false) ||
        await stat(join(full,'.pinned')).then(()=>true,()=>false)
      );
      entries.push({name:ent.name,full,mtime,isPre,isCrossVersionBaseline,hasPinMarker,bytes:0});
    }
    if (entries.length>0) {
      entries.sort((a,b)=>(b.mtime-a.mtime) || b.name.localeCompare(a.name));
      const protectedSet=new Set();
      // Always protect newest backup (index 0)
      protectedSet.add(entries[0].full);
      // Always protect the most recent cross-version safe rollback baseline (preferring pre-* upgrade baselines)!
      const latestSafeBaseline=entries.find(e=>e.isPre && e.isCrossVersionBaseline) || entries.find(e=>e.isCrossVersionBaseline);
      if (latestSafeBaseline) protectedSet.add(latestSafeBaseline.full);
      for (const e of entries) if (e.hasPinMarker) protectedSet.add(e.full);

      const kept=new Set(protectedSet);
      for (const e of entries) {
        if (kept.size>=keepCount) break;
        kept.add(e.full);
      }
      const toPrune=[];
      const surviving=[];
      for (const e of entries) {
        if (kept.has(e.full)) surviving.push(e);
        else toPrune.push(e);
      }
      // If surviving backups still exceed maxBackupBytes, prune oldest non-protected backups only.
      if (byteCap>0 && surviving.length>protectedSet.size) {
        for (const e of surviving) e.bytes=await dirSize(e.full).catch(()=>0);
        let totalBytes=surviving.reduce((sum,e)=>sum+e.bytes,0);
        // surviving is newest-first; iterate oldest-first to evict non-protected entries.
        for (let i=surviving.length-1;i>=0 && totalBytes>byteCap;i--) {
          const cand=surviving[i];
          if (protectedSet.has(cand.full)) continue;
          totalBytes-=cand.bytes;
          toPrune.push(cand);
        }
      }
      for (const e of toPrune) {
        if (dryRun) {
          const bytes=e.bytes || await dirSize(e.full).catch(()=>0);
          report.removed_dirs++;
          report.reclaimed_bytes+=bytes;
          report.pruned_backups++;
        } else if (await removeDir(e.full)) {
          report.pruned_backups++;
        }
      }
    }
  }

  // 19. office/companion-receipts/ (Wave 5 C1-17/C2-04: 24h TTL, ALWAYS preserving the newest
  //     receipt set per browser brand/instance so deploy.ps1 dual-browser alignment remains accurate)
  if (resolvedRuntime) {
    const receiptsDir=join(resolvedRuntime,'office','companion-receipts');
    const receiptTtl=Number.isFinite(Number(companionReceiptTtlMs)) && Number(companionReceiptTtlMs)>0
      ? Number(companionReceiptTtlMs) : DEFAULT_COMPANION_RECEIPT_TTL_MS;
    const guidReceiptRe=/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(loaded|page)\.json$/i;
    const parsedReceipts=[];
    for (const ent of await safeReaddir(receiptsDir)) {
      if (!ent.isFile() || ent.isSymbolicLink()) continue;
      const full=join(receiptsDir,ent.name);
      const info=await stat(full).catch(()=>null);
      if (!info) continue;
      if (ent.name.endsWith('.tmp')) {
        if (now-info.mtimeMs>HOUR) {
          await removeFile(full,info.size);
          report.pruned_companion_receipts++;
        }
        continue;
      }
      if (!ent.name.endsWith('.json')) continue;
      let obj=null;
      try {obj=await readJsonNoBom(full);} catch {}
      const guidMatch=guidReceiptRe.exec(ent.name);
      const isGuidInstanceFile=Boolean(guidMatch);
      const kind=guidMatch
        ? guidMatch[2].toLowerCase()
        : (/-loaded\.json$/i.test(ent.name) ? 'loaded' : (/-page\.json$/i.test(ent.name) ? 'page' : 'other'));
      const rawBrand=typeof obj?.browser_brand==='string' ? obj.browser_brand.trim().toLowerCase() : '';
      const brand=rawBrand || (obj ? 'unknown' : '');
      const rawInst=typeof obj?.browser_instance==='string' ? obj.browser_instance.trim().toLowerCase() : '';
      const instance=rawInst || (guidMatch ? guidMatch[1].toLowerCase() : '');
      const utcMs=typeof obj?.utc==='string' ? Date.parse(obj.utc) : NaN;
      const ts=Number.isFinite(utcMs) ? Math.min(info.mtimeMs,utcMs) : info.mtimeMs;
      parsedReceipts.push({
        name:ent.name,
        full,
        size:info.size,
        mtimeMs:info.mtimeMs,
        ts,
        valid:Boolean(obj && typeof obj==='object' && !Array.isArray(obj)),
        brand,
        instance,
        kind,
        isGuidInstanceFile
      });
    }
    const protectedReceipts=new Set();
    const byBrand=new Map();
    for (const r of parsedReceipts) {
      if (!r.valid || !r.brand) continue;
      let list=byBrand.get(r.brand);
      if (!list) {list=[];byBrand.set(r.brand,list);}
      list.push(r);
    }
    for (const [brand,list] of byBrand) {
      if (brand==='unknown' && byBrand.size>1) continue;
      const guidList=list.filter(r=>r.isGuidInstanceFile);
      const pool=guidList.length ? guidList : list;
      pool.sort((a,b)=>(b.ts-a.ts) || b.name.localeCompare(a.name));
      const newestInst=pool[0]?.instance || '';
      const instPool=newestInst ? pool.filter(r=>r.instance===newestInst) : pool;
      const seenKinds=new Set();
      for (const r of instPool) {
        if (!seenKinds.has(r.kind)) {
          seenKinds.add(r.kind);
          protectedReceipts.add(r.full);
        }
      }
    }
    for (const r of parsedReceipts) {
      if (protectedReceipts.has(r.full)) continue;
      if (now-r.ts>receiptTtl) {
        await removeFile(r.full,r.size);
        report.pruned_companion_receipts++;
      }
    }
  }

  // 20. office/ProjectFolderHost-*.exe (Wave 5 C1-16/17: safe GC for old unused hashed native host binaries
  //     and matching .sha256 sidecars; STRICTLY keeps active binary referenced by com.gemini_office.folders.json
  //     plus newest hashed fallback binary if different, and NEVER touches running/locked binaries or plain ProjectFolderHost.exe!)
  if (resolvedRuntime) {
    const officeDir=join(resolvedRuntime,'office');
    const hostManifestPath=join(officeDir,'com.gemini_office.folders.json');
    let activeExeLower='';
    let manifestValid=false;
    try {
      const manifest=await readJsonNoBom(hostManifestPath);
      if (typeof manifest?.path==='string' && manifest.path.trim()) {
        activeExeLower=basename(manifest.path.trim()).toLowerCase();
        manifestValid=Boolean(activeExeLower);
      }
    } catch {}
    if (manifestValid) {
      const binTtl=Number.isFinite(Number(hostBinaryTtlMs)) && Number(hostBinaryTtlMs)>=0
        ? Number(hostBinaryTtlMs) : DEFAULT_HOST_BINARY_TTL_MS;
      const hashedExes=[];
      const sidecars=new Map();
      for (const ent of await safeReaddir(officeDir)) {
        if (!ent.isFile() || ent.isSymbolicLink()) continue;
        const lower=ent.name.toLowerCase();
        const full=join(officeDir,ent.name);
        if (HASHED_HOST_BINARY_RE.test(ent.name)) {
          const info=await stat(full).catch(()=>null);
          if (info) hashedExes.push({name:ent.name,lower,full,mtimeMs:info.mtimeMs,size:info.size});
        } else if (lower.endsWith('.sha256')) {
          const baseExe=ent.name.slice(0,-7);
          if (HASHED_HOST_BINARY_RE.test(baseExe)) {
            const info=await stat(full).catch(()=>null);
            if (info) sidecars.set(baseExe.toLowerCase(),{name:ent.name,full,mtimeMs:info.mtimeMs,size:info.size});
          }
        }
      }
      hashedExes.sort((a,b)=>(b.mtimeMs-a.mtimeMs) || b.name.localeCompare(a.name));
      const protectedExes=new Set([activeExeLower]);
      if (hashedExes.length>0) protectedExes.add(hashedExes[0].lower);
      const existingExeSet=new Set(hashedExes.map(e=>e.lower));
      for (const exe of hashedExes) {
        if (protectedExes.has(exe.lower)) continue;
        if (now-exe.mtimeMs<=binTtl) continue;
        let locked=false;
        if (typeof isHostBinaryLocked==='function') {
          try {locked=Boolean(await isHostBinaryLocked(exe.full,exe.name));} catch {locked=true;}
        }
        if (locked) {
          report.skipped_pinned++;
          continue;
        }
        let removedExe=false;
        if (dryRun) {
          removedExe=true;
          report.removed_files++;
          report.reclaimed_bytes+=exe.size;
          report.pruned_host_binaries++;
        } else {
          try {
            await unlink(exe.full);
            removedExe=true;
            report.removed_files++;
            report.reclaimed_bytes+=exe.size;
            report.pruned_host_binaries++;
          } catch {
            // Running or locked by an active browser native port — leave binary and sidecar untouched!
            report.skipped_pinned++;
            continue;
          }
        }
        if (removedExe) {
          existingExeSet.delete(exe.lower);
          const sc=sidecars.get(exe.lower);
          if (sc) {
            await removeFile(sc.full,sc.size);
            sidecars.delete(exe.lower);
          }
        }
      }
      for (const [exeLower,sc] of sidecars) {
        if (protectedExes.has(exeLower) || existingExeSet.has(exeLower)) continue;
        if (now-sc.mtimeMs<=binTtl) continue;
        await removeFile(sc.full,sc.size);
      }
    }
  }

  // 21. .work-profile & edge-work-profile safe Chromium cache-only cleanup (SC2-12 + Hard Red Line 4):
  //     Strictly allowlisted pure cache subdirs ONLY (Cache, Code Cache, GPUCache, GrShaderCache, ShaderCache, DawnCache, etc.).
  //     NEVER touches Cookies, Login Data, Local Storage, IndexedDB, Preferences, Secure Preferences, Local State, Web Data, Network, or Sync Data!
  {
    const rawProfileRoots=Array.isArray(profileDirs)
      ? profileDirs
      : [
          join(root,'.work-profile'),
          join(root,'edge-work-profile'),
          ...(resolvedRuntime ? [join(resolvedRuntime,'edge-work-profile'),join(resolvedRuntime,'.work-profile')] : [])
        ];
    const seenRoots=new Set();
    const uniqueRoots=[];
    for (const r of rawProfileRoots) {
      if (typeof r!=='string' || !r.trim()) continue;
      const norm=resolve(r).toLowerCase();
      if (seenRoots.has(norm)) continue;
      seenRoots.add(norm);
      uniqueRoots.push(r);
    }
    const cacheTargets=[];
    function hasProtectedRelativeSegment(rootPath,targetPath) {
      const rel=relative(rootPath,targetPath);
      if (!rel || rel.startsWith('..')) return true;
      for (const seg of rel.split(/[\\/]+/)) {
        if (!seg) continue;
        if (PROTECTED_BROWSER_STATE_NAMES.has(seg.toLowerCase())) return true;
      }
      return false;
    }
    async function collectSafeChromiumCaches(rootPath,dirPath,depth=0,parentLower='') {
      if (depth>4) return;
      for (const ent of await safeReaddir(dirPath)) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        const lower=ent.name.toLowerCase();
        // Defense-in-depth (Hard Red Line 4): NEVER descend into or touch any login/profile state directory!
        if (PROTECTED_BROWSER_STATE_NAMES.has(lower)) continue;
        const full=join(dirPath,ent.name);
        const isSafeCache=SAFE_CHROMIUM_CACHE_DIR_NAMES.has(lower) ||
          (parentLower==='service worker' && SAFE_SERVICE_WORKER_CACHE_NAMES.has(lower));
        if (isSafeCache) {
          if (hasProtectedRelativeSegment(rootPath,full)) continue;
          const bytes=await dirSize(full).catch(()=>0);
          const newestMtime=await newestDescendantMtimeMs(full).catch(()=>0);
          cacheTargets.push({full,bytes,newestMtime});
          continue;
        }
        await collectSafeChromiumCaches(rootPath,full,depth+1,lower);
      }
    }
    for (const pRoot of uniqueRoots) {
      const pInfo=await lstat(pRoot).catch(()=>null);
      if (!pInfo || !pInfo.isDirectory() || pInfo.isSymbolicLink()) continue;
      await collectSafeChromiumCaches(pRoot,pRoot,0,'');
    }
    if (cacheTargets.length) {
      if (workBrowserAlive && !pruneActiveBrowserCaches) {
        report.skipped_pinned+=cacheTargets.length;
      } else {
        const cacheCap=Number.isFinite(Number(maxBrowserCacheBytes)) && Number(maxBrowserCacheBytes)>=0
          ? Number(maxBrowserCacheBytes) : DEFAULT_MAX_BROWSER_CACHE_BYTES;
        const cacheTtl=Number.isFinite(Number(browserCacheTtlMs)) && Number(browserCacheTtlMs)>0
          ? Number(browserCacheTtlMs) : DEFAULT_BROWSER_CACHE_TTL_MS;
        const survivingCaches=[];
        for (const t of cacheTargets) {
          if (t.newestMtime>0 && now-t.newestMtime>cacheTtl) {
            if (dryRun) {
              report.removed_dirs++;
              report.reclaimed_bytes+=t.bytes;
              report.cleaned_browser_cache_dirs++;
            } else if (await removeDir(t.full)) {
              report.cleaned_browser_cache_dirs++;
            }
          } else {
            survivingCaches.push(t);
          }
        }
        let totalCacheBytes=survivingCaches.reduce((sum,t)=>sum+t.bytes,0);
        if (totalCacheBytes>cacheCap) {
          survivingCaches.sort((a,b)=>(a.newestMtime || 0)-(b.newestMtime || 0));
          for (const t of survivingCaches) {
            if (totalCacheBytes<=cacheCap) break;
            if (dryRun) {
              report.removed_dirs++;
              report.reclaimed_bytes+=t.bytes;
              report.cleaned_browser_cache_dirs++;
              totalCacheBytes=Math.max(0,totalCacheBytes-t.bytes);
            } else if (await removeDir(t.full)) {
              report.cleaned_browser_cache_dirs++;
              totalCacheBytes=Math.max(0,totalCacheBytes-t.bytes);
            }
          }
        }
      }
    }
  }

  // 22. .swarms (Wave 6C/6D: ALWAYS preserve active swarms; prune completed/killed/orphan swarm dirs older than 7 days
  //     and clean any residual .gemini-worktrees/<swarm_id> directories/branches left by destroyed swarms)
  {
    const swarmsDir=join(root,'.swarms');
    let cleanupBoard=swarmBoard;
    const retention=Number.isFinite(Number(swarmRetentionMs)) && Number(swarmRetentionMs)>=0
      ? Number(swarmRetentionMs) : DEFAULT_SWARM_RETENTION_MS;
    const safeRunGit=(cwd,gitArgs)=>execFileAsync('git',['-c','core.longpaths=true',...gitArgs],{
      cwd,windowsHide:true,timeout:10_000,maxBuffer:4*1024*1024,
      env:{...process.env,GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'}
    }).catch(()=>null);
    const cleanupDestroyedSwarmWorktrees=async(swarmId,roster)=>{
      if (!roster || typeof roster!=='object') return;
      const repoCandidates=new Set();
      if (typeof roster.git_repo_root==='string' && roster.git_repo_root.trim()) repoCandidates.add(resolve(roster.git_repo_root.trim()));
      if (typeof roster.project_root==='string' && roster.project_root.trim()) repoCandidates.add(resolve(roster.project_root.trim()));
      const memberWorktrees=[];
      const memberBranches=new Set();
      for (const m of Object.values(roster.members || {})) {
        if (!m || typeof m!=='object') continue;
        if (typeof m.git_repo_root==='string' && m.git_repo_root.trim()) repoCandidates.add(resolve(m.git_repo_root.trim()));
        if (typeof m.worktree_path==='string' && m.worktree_path.trim()) memberWorktrees.push(resolve(m.worktree_path.trim()));
        if (typeof m.branch==='string' && m.branch.startsWith(`swarm/${swarmId}/`)) memberBranches.add(m.branch);
      }
      for (const repoRoot of repoCandidates) {
        const wtParent=join(repoRoot,'.gemini-worktrees');
        const swarmWtDir=join(wtParent,swarmId);
        const dirLs=await lstat(swarmWtDir).catch(()=>null);
        if (!dirLs || dirLs.isSymbolicLink() || !dirLs.isDirectory()) continue;
        if (basename(dirname(swarmWtDir))!=='.gemini-worktrees' || basename(swarmWtDir)!==swarmId) continue;
        if (dryRun) {
          const bytes=await dirSize(swarmWtDir).catch(()=>0);
          report.removed_dirs++;
          report.reclaimed_bytes+=bytes;
          report.pruned_swarm_worktrees++;
          continue;
        }
        const normSwarmWt=process.platform==='win32'?swarmWtDir.toLowerCase():swarmWtDir;
        for (const wt of memberWorktrees) {
          const normWt=process.platform==='win32'?wt.toLowerCase():wt;
          const rel=relative(normSwarmWt,normWt);
          if (!rel || rel==='.' || rel==='..' || isAbsolute(rel) || rel.startsWith('..\\') || rel.startsWith('../')) continue;
          const wtLs=await lstat(wt).catch(()=>null);
          if (wtLs && !wtLs.isSymbolicLink()) {
            await safeRunGit(repoRoot,['worktree','remove','--force',wt]);
          }
        }
        // Also inspect any remaining child dirs under .gemini-worktrees/<swarm_id>
        for (const child of await safeReaddir(swarmWtDir)) {
          if (!child.isDirectory() || child.isSymbolicLink()) continue;
          await safeRunGit(repoRoot,['worktree','remove','--force',join(swarmWtDir,child.name)]);
        }
        if (await removeDir(swarmWtDir)) {
          report.pruned_swarm_worktrees++;
        }
        await safeRunGit(repoRoot,['worktree','prune']);
        for (const br of memberBranches) {
          await safeRunGit(repoRoot,['branch','-D',br]);
        }
        const remainingParent=await safeReaddir(wtParent);
        if (remainingParent.length===0) {
          await rmdir(wtParent).catch(()=>{});
        }
      }
    };
    for (const ent of await safeReaddir(swarmsDir)) {
      if (ent.isSymbolicLink()) continue;
      const full=join(swarmsDir,ent.name);
      if (!ent.isDirectory()) {
        if (ent.isFile() && ent.name.endsWith('.tmp')) {
          const info=await stat(full).catch(()=>null);
          if (info && now-info.mtimeMs>HOUR) await removeFile(full,info.size);
        }
        continue;
      }
      if (activeSwarmIds.has(ent.name)) {
        report.skipped_pinned++;
        continue;
      }
      const rosterFile=join(full,'roster.json');
      let refTs=0;
      let stillActive=false;
      let parsedRoster=null;
      try {
        const roster=await readJsonNoBom(rosterFile);
        if (roster && typeof roster==='object' && !Array.isArray(roster)) {
          parsedRoster=roster;
          if (roster.status==='active' && !roster.closed_at) {
            stillActive=true;
          } else {
            const rawTs=roster.closed_at ?? roster.updated_at ?? roster.created_at ?? 0;
            const parsedTs=typeof rawTs==='number' ? rawTs : Date.parse(String(rawTs));
            if (Number.isFinite(parsedTs) && parsedTs>0) refTs=parsedTs;
          }
        }
      } catch {}
      if (stillActive) {
        report.skipped_pinned++;
        continue;
      }
      if (parsedRoster?.status==='killed' && Object.values(parsedRoster.members || {}).some(m=>m?.pending_worktree_cleanup)) {
        try {
          if (!cleanupBoard?.retryPendingWorktreeCleanup) {
            const {createSwarmBoard}=await import('./swarm-board.mjs');
            cleanupBoard=createSwarmBoard({stateDir:root});
          }
          const retry=await cleanupBoard.retryPendingWorktreeCleanup(ent.name,now,dryRun);
          report.pruned_swarm_worktrees+=retry.cleaned_worktrees.length;
          for (const warning of retry.cleanup_warnings) (report.swarm_cleanup_warnings??=[]).push({swarm_id:ent.name,...warning});
          if (retry.pending) continue;
        } catch (error) {
          (report.swarm_cleanup_warnings??=[]).push({swarm_id:ent.name,error:String(error.message || error)});
          continue;
        }
      }
      if (!refTs) refTs=await newestDescendantMtimeMs(full).catch(()=>0);
      if (refTs>0 && now-refTs>retention) {
        if (!parsedRoster?.worktree_cleanup_tracked) await cleanupDestroyedSwarmWorktrees(ent.name,parsedRoster).catch(()=>{});
        if (dryRun) {
          const bytes=await dirSize(full).catch(()=>0);
          report.removed_dirs++;
          report.reclaimed_bytes+=bytes;
          report.pruned_swarms++;
        } else if (await removeDir(full)) {
          report.pruned_swarms++;
        }
      }
    }
  }

  // 23. .inputs (Wave 6B/6C: clean stale staged user inputs >7d, stale .tmp >1h, and FIFO-trim >200 files)
  {
    const inputsDir=join(root,'.inputs');
    const ttl=Number.isFinite(Number(inputsTtlMs)) && Number(inputsTtlMs)>0
      ? Number(inputsTtlMs) : DEFAULT_INPUTS_TTL_MS;
    const cap=Number.isFinite(Number(maxInputsFiles)) && Number(maxInputsFiles)>0
      ? Math.floor(Number(maxInputsFiles)) : DEFAULT_MAX_INPUTS_FILES;
    const alive=[];
    for (const ent of await safeReaddir(inputsDir)) {
      if (!ent.isFile() || ent.isSymbolicLink()) continue;
      const full=join(inputsDir,ent.name);
      const info=await stat(full).catch(()=>null);
      if (!info) continue;
      if (ent.name.endsWith('.tmp')) {
        if (now-info.mtimeMs>HOUR) {
          await removeFile(full,info.size);
          report.pruned_staged_inputs++;
        }
        continue;
      }
      if (now-info.mtimeMs>ttl) {
        await removeFile(full,info.size);
        report.pruned_staged_inputs++;
      } else {
        alive.push({full,mtimeMs:info.mtimeMs,size:info.size});
      }
    }
    if (alive.length>cap) {
      alive.sort((a,b)=>(a.mtimeMs-b.mtimeMs) || a.full.localeCompare(b.full));
      for (const old of alive.slice(0,alive.length-cap)) {
        await removeFile(old.full,old.size);
        report.pruned_staged_inputs++;
      }
    }
  }

  return report;
}

export function startStateGc(opts={}) {
  const intervalMs=opts.intervalMs ?? 15*60*1000;
  const initialDelayMs=opts.initialDelayMs ?? 10000;
  let running=false,closed=false;
  const run=async()=>{
    if (running || closed) return null;
    running=true;
    try {return await sweepState(opts);}
    catch {return null;}
    finally {running=false;}
  };
  const initial=setTimeout(()=>void run(),initialDelayMs).unref();
  const periodic=setInterval(()=>void run(),intervalMs).unref();
  return {
    sweepNow:run,
    close(){
      closed=true;
      clearTimeout(initial);
      clearInterval(periodic);
    }
  };
}
