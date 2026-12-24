import {createHash,randomUUID} from 'node:crypto';
import {appendFile,link,mkdir,open,readdir,readFile,rename,stat,truncate,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {recordAudit} from '../runtime-audit.mjs';

const defaultRuntime=fileURLToPath(new URL('../',import.meta.url));
const RUN_ID_RE=/^[a-zA-Z0-9._-]{1,80}$/;
const CAPSULE_ID_RE=/^[a-zA-Z0-9._-]{1,64}$/;
const CHECKPOINT_FILE_RE=/^checkpoint(?:-(\d+))?\.json$/;
const TERMINAL_PHASES=new Set(['completed','answered','closed','cancelled','failed','stopped','abandoned']);
export const SUMMARY_MAX_BYTES=8192;
export const CODING_CAPSULE_MAX_BYTES=12288;
export const PINNED_SPILLS_MAX=64;
const DISK_CAPSULE_MAX_BYTES=4*1024*1024;
const WORKING_MEMORY_KEYS=['constraints','decisions','dead_ends','key_findings'];
const journalLocks=new Map();
export const JOURNAL_LOCK_STALE_MS=15_000;
export const JOURNAL_LOCK_TIMEOUT_MS=20_000;
export const DEFAULT_OWNER_LEASE_TTL_MS=45_000;
export const DEFAULT_OWNER_HEARTBEAT_MS=15_000;
const MIN_OWNER_LEASE_TTL_MS=100;
const MAX_OWNER_LEASE_TTL_MS=300_000;
export const VALID_FORCE_TAKEOVER_REASONS=new Set([
  'user_takeover','owner_dead','lease_expired','tab_closed','manual_takeover','recovery'
]);

import '../auto-insert/native-protocol.js';
const capMutations=globalThis.GeminiOfficeProtocol.mergeMutations;

function clientStamp(source) {
  if (!source || typeof source.token!=='string' || !source.token || !Number.isSafeInteger(source.startedAt)) return null;
  return {token:source.token,startedAt:source.startedAt,saveRevision:Number.isSafeInteger(source.saveRevision)?source.saveRevision:0};
}

function isOlderStamp(next,previous) {
  if (!next || !previous) return false;
  return next.token===previous.token ? next.saveRevision<previous.saveRevision : next.startedAt<previous.startedAt;
}

async function retryFs(op) {
  for (let attempt=0;;attempt++) {
    try {return await op();}
    catch(error) {
      if (attempt>=5 || !['EPERM','EBUSY','EACCES'].includes(error?.code)) throw error;
      await delay(15*(attempt+1));
    }
  }
}

async function writeAtomic(target,text,{sync=true,exclusive=false}={}) {
  const dir=join(target,'..');
  await mkdir(dir,{recursive:true});
  const tmp=target+'.'+randomUUID().slice(0,8)+'.tmp';
  let reserved=false;
  try {
    if(exclusive){
      // Reserve before publication. A dead owner leaves the reservation on disk.
      try{const lock=await open(target+'.pending','wx',0o600);reserved=true;await lock.close();}
      catch(error){if(error.code==='EEXIST')return false;throw error;}
      try{await stat(target);return false;}catch(error){if(error.code!=='ENOENT')throw error;}
    }
    const fh=await open(tmp,'wx',0o600);
    try {
      await fh.writeFile(text,'utf8');
      if (sync) await fh.sync();
    } finally {await fh.close();}
    await retryFs(()=>rename(tmp,target));
    return true;
  } finally {
    await unlink(tmp).catch(()=>{});
    if(reserved)await unlink(target+'.pending').catch(()=>{});
  }
}

function formatWatermark(wm) {
  if (wm==null || wm==='') return '';
  if (typeof wm==='string') return wm.replace(/\s+/g,' ').slice(0,240);
  if (typeof wm==='object' && !Array.isArray(wm)) {
    const parts=[];
    if (wm.round!=null) parts.push(`round=${wm.round}`);
    if (wm.totalCalls!=null) parts.push(`calls=${wm.totalCalls}`);
    if (wm.phase!=null) parts.push(`phase=${wm.phase}`);
    if (wm.step!=null) parts.push(`step=${wm.step}`);
    if (wm.at!=null) parts.push(`at=${wm.at}`);
    const rendered=parts.length?parts.join(', '):JSON.stringify(wm);
    return rendered.replace(/\s+/g,' ').slice(0,240);
  }
  return String(wm).replace(/\s+/g,' ').slice(0,240);
}

function dedupeFaults(base=[],added=[],max=64) {
  const seen=new Set();
  const out=[];
  const combined=[...(Array.isArray(base)?base:[]),...(Array.isArray(added)?added:[])];
  for (const item of combined) {
    if (item==null) continue;
    const key=typeof item==='string'
      ? 's:'+item
      : 'o:'+JSON.stringify([item.kind || '',item.at ?? null,item.round ?? null,item.summary || item.error || '']);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.length>max?out.slice(out.length-max):out;
}

function dedupeStrings(base=[],added=[],max=128) {
  const set=new Set(Array.isArray(base)?base.filter(v=>typeof v==='string' && v):[]);
  for (const v of (Array.isArray(added)?added:[])) {
    if (typeof v==='string' && v) set.add(v);
  }
  const arr=[...set];
  return arr.length>max?arr.slice(arr.length-max):arr;
}

function dedupeNumbers(base=[],added=[],max=64) {
  const set=new Set(Array.isArray(base)?base.filter(v=>Number.isInteger(v)):[]);
  for (const v of (Array.isArray(added)?added:[])) {
    if (Number.isInteger(v)) set.add(v);
  }
  const arr=[...set];
  return arr.length>max?arr.slice(arr.length-max):arr;
}

function normalizePlan(plan) {
  const steps=Array.isArray(plan)?plan:plan?.steps;
  if (!Array.isArray(steps)) return [];
  const alias={done:'completed',todo:'pending',running:'in_progress',doing:'in_progress',wait:'waiting'};
  return steps.slice(0,256).map(item=>{
    if (typeof item==='string') return {step:item.slice(0,500),status:'pending'};
    const rawStatus=String(item?.status || 'pending').trim().toLowerCase();
    return {
      ...(typeof item?.id==='string'?{id:item.id}:{}),
      ...(Array.isArray(item?.depends_on)?{depends_on:item.depends_on.slice(0,32)}:{}),
      ...(Array.isArray(item?.checks)?{checks:item.checks.slice(0,64)}:{}),
      ...(typeof item?.optional==='boolean'?{optional:item.optional}:{}),
      ...(item?.summary?{summary:true}:{}),
      step:String(item?.step || item?.title || '').slice(0,500),
      ...(Array.isArray(item?.outputs)?{outputs:item.outputs.slice(0,64)}:{}),
      status:alias[rawStatus] || rawStatus || 'pending',
      ...(item?.note?{note:String(item.note).slice(0,200)}:{})
    };
  });
}

function terminalIds(sessions) {
  return Array.isArray(sessions)?sessions.map(s=>typeof s==='string'?s:s?.session_id):[];
}

function normalizeActiveSkills(base=[],added=null,max=32) {
  const map=new Map();
  const ingest=list=>{
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item==='string') {
        const s=item.trim().slice(0,200);
        if (s) map.set(s,s);
      } else if (item && typeof item==='object' && !Array.isArray(item)) {
        const key=String(item.id || item.document || item.slug || '').trim().slice(0,200);
        if (!key) continue;
        const compact={id:key};
        if (typeof item.document==='string' && item.document.trim()) compact.document=item.document.trim().slice(0,240);
        if (typeof item.revision==='string' && item.revision.trim()) compact.revision=item.revision.trim().slice(0,64);
        if (typeof item.scope==='string' && item.scope.trim()) compact.scope=item.scope.trim().slice(0,32);
        map.set(key,compact);
      }
    }
  };
  ingest(base);
  ingest(added);
  const arr=[...map.values()];
  return arr.length>max?arr.slice(arr.length-max):arr;
}

function normalizeTokenLedger(existing=null,incoming=null) {
  if (!incoming || typeof incoming!=='object' || Array.isArray(incoming)) {
    return existing && typeof existing==='object' ? existing : null;
  }
  const base=existing && typeof existing==='object' ? existing : {};
  const toNonNeg=v=>Number.isFinite(Number(v)) && Number(v)>=0 ? Math.round(Number(v)) : null;
  const total=toNonNeg(incoming.total) ?? toNonNeg(base.total) ?? 0;
  const highest=Math.max(toNonNeg(base.highest) ?? 0,toNonNeg(incoming.highest) ?? 0,total);
  const stepHighest=Math.max(toNonNeg(base.stepHighest ?? base.step_highest) ?? 0,toNonNeg(incoming.stepHighest ?? incoming.step_highest) ?? 0);
  const out={
    total,
    highest,
    stepHighest,
    updatedAt:toNonNeg(incoming.updatedAt ?? incoming.updated_at) ?? Date.now()
  };
  const limit=toNonNeg(incoming.limit) ?? toNonNeg(base.limit);
  if (limit!==null && limit>0) out.limit=limit;
  if (typeof incoming.route==='string' && incoming.route.trim()) out.route=incoming.route.trim().slice(0,240);
  else if (typeof base.route==='string' && base.route.trim()) out.route=base.route.trim().slice(0,240);
  const existingTurns=Array.isArray(base.turns)?base.turns:[];
  const incomingTurns=Array.isArray(incoming.turns)?incoming.turns:null;
  const incomingTurnCount=toNonNeg(incoming.turn_count ?? incoming.turnCount) ??
    (!Array.isArray(incoming.turns)?toNonNeg(incoming.turns):null);
  const existingTurnCount=toNonNeg(base.turn_count ?? base.turnCount) ??
    (!Array.isArray(base.turns)?toNonNeg(base.turns):null);
  if (incomingTurns) {
    const byId=new Map();
    const anon=[];
    const addTurn=t=>{
      if (typeof t==='number' && Number.isFinite(t) && t>=0) {
        anon.push({tokens:Math.round(t)});
        return;
      }
      if (!t || typeof t!=='object' || Array.isArray(t)) return;
      const tid=t.turn_id!=null?String(t.turn_id).slice(0,64):(typeof t.key==='string' && t.key.trim()?t.key.trim().slice(0,80):(toNonNeg(t.turn)!==null?'t'+toNonNeg(t.turn):''));
      const clean={
        ...(tid?{turn_id:tid}:{}),
        ...(typeof t.key==='string' && t.key.trim()?{key:t.key.trim().slice(0,80)}:{}),
        ...(toNonNeg(t.turn)!==null?{turn:toNonNeg(t.turn)}:{}),
        ...(toNonNeg(t.tokens)!==null?{tokens:toNonNeg(t.tokens)}:{}),
        ...(toNonNeg(t.prompt_tokens)!==null?{prompt_tokens:toNonNeg(t.prompt_tokens)}:{}),
        ...(toNonNeg(t.receipt_tokens)!==null?{receipt_tokens:toNonNeg(t.receipt_tokens)}:{}),
        ...(toNonNeg(t.response_tokens)!==null?{response_tokens:toNonNeg(t.response_tokens)}:{}),
        ...(toNonNeg(t.media_tokens)!==null?{media_tokens:toNonNeg(t.media_tokens)}:{}),
        ...(toNonNeg(t.ts)!==null?{ts:toNonNeg(t.ts)}:{})
      };
      if (!Object.keys(clean).length) return;
      if (clean.turn_id) byId.set(clean.turn_id,clean);
      else anon.push(clean);
    };
    for (const t of existingTurns) addTurn(t);
    for (const t of incomingTurns) addTurn(t);
    const merged=[...byId.values(),...anon];
    if (merged.length) out.turns=merged.slice(-64);
  } else if (existingTurns.length) {
    out.turns=existingTurns.slice(-64);
  }
  const resolvedTurnCount=Math.max(
    incomingTurnCount ?? 0,
    existingTurnCount ?? 0,
    Array.isArray(out.turns)?out.turns.length:0
  );
  if (resolvedTurnCount>0 || incomingTurnCount===0 || existingTurnCount===0) {
    out.turn_count=resolvedTurnCount;
  }
  const groupCount=Math.max(
    toNonNeg(incoming.group_count ?? incoming.groupCount) ?? 0,
    toNonNeg(base.group_count ?? base.groupCount) ?? 0,
    resolvedTurnCount
  );
  if (groupCount>0) out.group_count=groupCount;
  const stepMap=new Map();
  const EPHEMERAL_NODE_KEY_RE=/^(?:(.*)\|)?node:(\d+)$/;
  const STABLE_ROW_KEY_RE=/^(?:(.*)\|)?row:(.+)$/;
  const ingestStepPairs=(list,recordKeys=null)=>{
    if (!Array.isArray(list)) return;
    for (const item of list) {
      let sk='', cnt=null;
      if (Array.isArray(item) && typeof item[0]==='string') {
        sk=item[0].trim().slice(0,120);
        cnt=toNonNeg(item[1]);
      } else if (item && typeof item==='object' && typeof item.key==='string') {
        sk=item.key.trim().slice(0,120);
        cnt=toNonNeg(item.tokens ?? item.count);
      }
      if (!sk || cnt===null || cnt<=0) continue;
      stepMap.set(sk,Math.max(stepMap.get(sk) || 0,cnt));
      if (recordKeys) recordKeys.add(sk);
    }
  };
  const incomingStepKeys=new Set();
  const baseStepRaw=base.step_highest ?? base.row_fingerprints;
  const incomingStepRaw=incoming.step_highest ?? incoming.row_fingerprints;
  ingestStepPairs(baseStepRaw);
  ingestStepPairs(incomingStepRaw,incomingStepKeys);
  if (stepMap.size) {
    // Wave 4B: Prune migrated legacy ephemeral node:N phantom keys once corresponding row:* keys exist.
    const rowPrefixes=new Set();
    const rowIdsByPrefix=new Map();
    for (const sk of stepMap.keys()) {
      const rm=STABLE_ROW_KEY_RE.exec(sk);
      if (!rm) continue;
      const prefix=rm[1] || '';
      rowPrefixes.add(prefix);
      let idSet=rowIdsByPrefix.get(prefix);
      if (!idSet) {idSet=new Set();rowIdsByPrefix.set(prefix,idSet);}
      idSet.add(rm[2]);
    }
    const incomingProvidedSteps=Array.isArray(incomingStepRaw) && incomingStepRaw.length>0;
    if (rowPrefixes.size) {
      for (const sk of [...stepMap.keys()]) {
        const nm=EPHEMERAL_NODE_KEY_RE.exec(sk);
        if (!nm) continue;
        const prefix=nm[1] || '';
        const nodeNum=nm[2];
        const hasExactRowId=rowIdsByPrefix.get(prefix)?.has(nodeNum)===true;
        const hasRouteRow=rowPrefixes.has(prefix);
        const droppedByIncoming=incomingProvidedSteps && !incomingStepKeys.has(sk);
        const draftPromoted=(prefix==='/app' || /^\/u\/\d+\/app$/.test(prefix)) && [...rowPrefixes].some(rp=>rp.startsWith(prefix+'/'));
        if (hasExactRowId || hasRouteRow || droppedByIncoming || draftPromoted) {
          stepMap.delete(sk);
        }
      }
    }
  }
  if (stepMap.size) {
    out.step_highest=[...stepMap.entries()].slice(-128);
  }
  if (incoming.overflowed===true || (incoming.overflowed===undefined && base.overflowed===true)) {
    out.overflowed=true;
  }
  return out;
}

function normalizeWorkingMemory(existing=null,incoming=null,{replace=false}={}) {
  if (incoming==null) return existing && typeof existing==='object' ? existing : null;
  if (typeof incoming!=='object' || Array.isArray(incoming)) return existing && typeof existing==='object' ? existing : null;
  const base=(!replace && existing && typeof existing==='object')?existing:{};
  const out={};
  let hasAny=false;
  for (const field of WORKING_MEMORY_KEYS) {
    const seen=new Set();
    const list=[];
    const ingest=src=>{
      const items=typeof src==='string'?[src]:(Array.isArray(src)?src:[]);
      for (const raw of items) {
        if (typeof raw!=='string') continue;
        const cleaned=raw.trim().slice(0,280);
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          list.push(cleaned);
        }
      }
    };
    if (!replace) ingest(base[field]);
    ingest(incoming[field]);
    out[field]=list.slice(-24);
    if (out[field].length) hasAny=true;
  }
  const cursor=typeof incoming.next_cursor==='string' && incoming.next_cursor.trim()
    ? incoming.next_cursor.trim().slice(0,240)
    : (!replace && typeof base.next_cursor==='string' && base.next_cursor.trim()?base.next_cursor.trim().slice(0,240):null);
  if (cursor) {out.next_cursor=cursor;hasAny=true;}
  if (!hasAny) return null;
  out.updated_at=Date.now();
  return out;
}

function trimCapsuleValue(val,maxStr=120,maxArr=6,depth=0) {
  if (val==null) return null;
  if (typeof val==='string') return val.replace(/\s+/g,' ').trim().slice(0,maxStr);
  if (typeof val==='number' || typeof val==='boolean') return val;
  if (Array.isArray(val)) {
    if (depth>=2) return val.slice(-maxArr).map(x=>typeof x==='string'?x.slice(0,maxStr):String(x).slice(0,maxStr));
    return val.slice(-maxArr).map(x=>trimCapsuleValue(x,maxStr,Math.max(2,Math.floor(maxArr/2)),depth+1)).filter(x=>x!=null && x!=='');
  }
  if (typeof val==='object') {
    const out={};
    for (const [k,v] of Object.entries(val).slice(0,12)) {
      const cleaned=depth>=2?String(v ?? '').slice(0,maxStr):trimCapsuleValue(v,maxStr,Math.max(2,Math.floor(maxArr/2)),depth+1);
      if (cleaned!=null && cleaned!=='') out[String(k).slice(0,40)]=cleaned;
    }
    return out;
  }
  return String(val).slice(0,maxStr);
}

const CODING_CAPSULE_LEGACY_KEYS=['git_state','last_checks','dev_servers','checkpoints','py_repl_vars'];
const CODING_CAPSULE_EXTENDED_KEYS=['edited_files','last_test_cmd','open_symbols','repl_vars','repl_stale','pty_stale','read_files','capsule_index'];
const CODING_CAPSULE_KEYS=[...CODING_CAPSULE_LEGACY_KEYS,...CODING_CAPSULE_EXTENDED_KEYS];

function normalizeReadFilesList(existing=null,incoming=null,maxItems=8) {
  const byPath=new Map();
  const ingest=list=>{
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (typeof raw==='string' && raw.trim()) {
        const p=raw.trim().replaceAll('\\','/').slice(0,120);
        const key=p.toLowerCase();
        const prev=byPath.get(key) || {};
        byPath.delete(key);
        byPath.set(key,{...prev,path:p,status:prev.dirty?'STALE':(prev.status || 'unchanged'),dirty:Boolean(prev.dirty)});
        continue;
      }
      if (!raw || typeof raw!=='object' || Array.isArray(raw)) continue;
      const rawPath=typeof raw.path==='string'?raw.path.trim():'';
      if (!rawPath) continue;
      const p=rawPath.replaceAll('\\','/').slice(0,120);
      const key=p.toLowerCase();
      const prev=byPath.get(key) || {};
      const rawSha=typeof (raw.sha256 ?? raw.sha ?? raw.hash)==='string'?String(raw.sha256 ?? raw.sha ?? raw.hash).trim():'';
      const sha=/^[a-f0-9]{6,64}$/i.test(rawSha)?rawSha.slice(0,16).toLowerCase():(prev.sha256 || '');
      const rawLines=typeof raw.lines==='string' && raw.lines.trim()?raw.lines.trim().slice(0,24):(prev.lines || '');
      const mtimeMs=Number.isFinite(Number(raw.mtime_ms ?? raw.mtimeMs)) && Number(raw.mtime_ms ?? raw.mtimeMs)>0
        ? Math.round(Number(raw.mtime_ms ?? raw.mtimeMs))
        : (prev.mtime_ms || null);
      const rawStatus=typeof raw.status==='string'?raw.status.trim().toLowerCase():'';
      let dirty=raw.dirty===true || raw.stale===true || rawStatus==='stale' || rawStatus==='dirty';
      if (raw.dirty===false || raw.stale===false || rawStatus==='unchanged' || rawStatus==='fresh') {
        dirty=false;
      } else if (raw.dirty===undefined && raw.stale===undefined && !rawStatus && prev.dirty===true) {
        dirty=true;
      }
      const status=dirty?'STALE':'unchanged';
      const rawHunk=typeof (raw.diff_hunk ?? raw.diffHunk)==='string'
        ? String(raw.diff_hunk ?? raw.diffHunk).replace(/\s+/g,' ').trim().slice(0,160)
        : (dirty && prev.diff_hunk ? prev.diff_hunk : '');
      const round=Number.isInteger(raw.round) && raw.round>0 ? raw.round : (prev.round || null);
      const entry={
        path:p,
        ...(rawLines?{lines:rawLines}:{}),
        ...(sha?{sha256:sha}:{}),
        ...(mtimeMs?{mtime_ms:mtimeMs}:{}),
        status,
        dirty,
        ...(dirty && rawHunk?{diff_hunk:rawHunk}:{}),
        ...(round?{round}:{})
      };
      byPath.delete(key);
      byPath.set(key,entry);
    }
  };
  ingest(existing);
  ingest(incoming);
  const items=[...byPath.values()];
  if (items.length<=maxItems) return items;
  // Prioritize keeping dirty/STALE entries alongside newest unchanged entries.
  const dirtyItems=items.filter(x=>x.dirty);
  const cleanItems=items.filter(x=>!x.dirty);
  const keepDirty=dirtyItems.slice(-Math.min(dirtyItems.length,Math.max(2,Math.ceil(maxItems/2))));
  const keepClean=cleanItems.slice(-Math.max(0,maxItems-keepDirty.length));
  const keptSet=new Set([...keepDirty,...keepClean]);
  return items.filter(x=>keptSet.has(x)).slice(-maxItems);
}

function normalizeCapsuleIndexList(existing=null,incoming=null,maxItems=8) {
  const byId=new Map();
  const ingest=list=>{
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (typeof raw==='string' && raw.trim()) {
        const cid=raw.trim().slice(0,64);
        if (!CAPSULE_ID_RE.test(cid)) continue;
        const prev=byId.get(cid) || {};
        byId.delete(cid);
        byId.set(cid,{capsule_id:cid,...(prev.run_id?{run_id:prev.run_id}:{}),...(prev.topic?{topic:prev.topic}:{})});
        continue;
      }
      if (!raw || typeof raw!=='object' || Array.isArray(raw)) continue;
      const cid=String(raw.capsule_id ?? raw.capsuleId ?? raw.id ?? '').trim().slice(0,64);
      if (!cid || !CAPSULE_ID_RE.test(cid)) continue;
      const prev=byId.get(cid) || {};
      const rid=String(raw.run_id ?? raw.runId ?? prev.run_id ?? '').trim().slice(0,80);
      const topic=String(raw.topic ?? raw.summary ?? raw.goal ?? prev.topic ?? '').replace(/\s+/g,' ').trim().slice(0,96);
      const savedAt=Number.isFinite(Number(raw.saved_at ?? raw.savedAt)) && Number(raw.saved_at ?? raw.savedAt)>0
        ? Math.round(Number(raw.saved_at ?? raw.savedAt))
        : (prev.saved_at || null);
      const round=Number.isInteger(raw.round) && raw.round>0 ? raw.round : (prev.round || null);
      const entry={
        capsule_id:cid,
        ...(rid && RUN_ID_RE.test(rid)?{run_id:rid}:{}),
        ...(topic?{topic}:{}),
        ...(round?{round}:{}),
        ...(savedAt?{saved_at:savedAt}:{})
      };
      byId.delete(cid);
      byId.set(cid,entry);
    }
  };
  ingest(existing);
  ingest(incoming);
  return [...byId.values()].slice(-maxItems);
}

export async function verifyReadFilesOnDisk(readFiles,{projectRoot=null}={}) {
  if (!Array.isArray(readFiles) || !readFiles.length) return [];
  const results=[];
  for (const item of readFiles.slice(-12)) {
    const entry=typeof item==='string'?{path:item}:item;
    if (!entry || typeof entry.path!=='string' || !entry.path.trim()) continue;
    const rawPath=entry.path.trim();
    const isAbs=/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(rawPath);
    const absPath=isAbs ? rawPath : (projectRoot ? join(projectRoot,rawPath) : rawPath);
    try {
      const info=await stat(absPath);
      if (!info.isFile()) {
        results.push({...entry,status:'STALE',dirty:true,reason:'not_file'});
        continue;
      }
      const recordedSha=typeof (entry.sha256 ?? entry.sha)==='string'?String(entry.sha256 ?? entry.sha).trim().toLowerCase():'';
      const recordedMtime=Number(entry.mtime_ms ?? entry.mtimeMs ?? 0);
      let dirty=entry.dirty===true || String(entry.status || '').toLowerCase()==='stale';
      let currentSha=recordedSha;
      if (recordedSha && info.size<=2*1024*1024) {
        const content=await readFile(absPath);
        const fullSha=createHash('sha256').update(content).digest('hex');
        currentSha=fullSha.slice(0,Math.max(12,Math.min(16,recordedSha.length)));
        dirty=!fullSha.startsWith(recordedSha);
      } else if (Number.isFinite(recordedMtime) && recordedMtime>0) {
        dirty=Math.abs(Math.round(info.mtimeMs)-Math.round(recordedMtime))>1000;
      }
      results.push({
        ...entry,
        ...(currentSha?{sha256:currentSha}:{}),
        mtime_ms:Math.round(info.mtimeMs),
        status:dirty?'STALE':'unchanged',
        dirty
      });
    } catch {
      results.push({...entry,status:'STALE',dirty:true,reason:'missing'});
    }
  }
  return results;
}

function normalizeCodingCapsule(existing=null,incoming=null,maxBytes=CODING_CAPSULE_MAX_BYTES) {
  if (incoming==null) return existing && typeof existing==='object' ? existing : null;
  if (typeof incoming!=='object' || Array.isArray(incoming)) return existing && typeof existing==='object' ? existing : null;
  const base=(existing && typeof existing==='object' && !Array.isArray(existing))?existing:{};
  const merged={};
  for (const key of CODING_CAPSULE_KEYS) {
    if (key==='read_files') {
      const rf=normalizeReadFilesList(base.read_files,incoming.read_files,8);
      if (rf.length) merged.read_files=rf;
      continue;
    }
    if (key==='capsule_index') {
      const ci=normalizeCapsuleIndexList(base.capsule_index,incoming.capsule_index,8);
      if (ci.length) merged.capsule_index=ci;
      continue;
    }
    const val=incoming[key]!==undefined?incoming[key]:base[key];
    if (val!==undefined && val!==null) merged[key]=val;
  }
  if (!Object.keys(merged).length) return null;
  const hasExtended=CODING_CAPSULE_EXTENDED_KEYS.some(k=>merged[k]!==undefined);
  const trimTarget=hasExtended?maxBytes:Math.min(1200,maxBytes);
  if (Buffer.byteLength(JSON.stringify(merged),'utf8')<=trimTarget) return merged;
  const tiers=hasExtended
    ? [[240,12],[180,10],[140,8],[96,6],[64,4],[40,2],[24,1]]
    : [[96,4],[64,3],[40,2],[24,1]];
  for (const [strCap,arrCap] of tiers) {
    const candidate={};
    for (const [k,v] of Object.entries(merged)) {
      candidate[k]=trimCapsuleValue(v,strCap,arrCap,0);
    }
    if (Buffer.byteLength(JSON.stringify(candidate),'utf8')<=trimTarget) return candidate;
  }
  // Final deterministic hard bound <= trimTarget keeping priority order.
  const minimal={};
  for (const key of CODING_CAPSULE_KEYS) {
    if (merged[key]===undefined) continue;
    const probe={...minimal,[key]:trimCapsuleValue(merged[key],20,1,1)};
    if (Buffer.byteLength(JSON.stringify(probe),'utf8')<=trimTarget) minimal[key]=probe[key];
  }
  return Object.keys(minimal).length?minimal:null;
}

function trimToBytes(text,maxBytes) {
  if (Buffer.byteLength(text,'utf8')<=maxBytes) return text;
  let lo=0,hi=text.length;
  while (lo<hi) {
    const mid=Math.ceil((lo+hi)/2);
    if (Buffer.byteLength(text.slice(0,mid),'utf8')<=maxBytes-24) lo=mid;
    else hi=mid-1;
  }
  return text.slice(0,lo).trimEnd()+'\n…(truncated)\n';
}

export function renderSummaryMarkdown(manifest,recentJournal=[]) {
  const watermarkText=formatWatermark(manifest.progress_watermark);
  const activeRoute=manifest.active_route || (Array.isArray(manifest.chat_routes) && manifest.chat_routes.length?manifest.chat_routes[manifest.chat_routes.length-1]:null);
  const skillNames=Array.isArray(manifest.active_skills)
    ? manifest.active_skills.slice(-8).map(s=>typeof s==='string'?s:(s?.id || s?.document || '')).filter(Boolean)
    : [];
  const tokenText=manifest.token_ledger && typeof manifest.token_ledger==='object'
    ? `total=${manifest.token_ledger.total ?? 0}, highest=${manifest.token_ledger.highest ?? 0}${manifest.token_ledger.limit?`/${manifest.token_ledger.limit}`:''}${Number.isSafeInteger(manifest.token_ledger.turn_count)?`, turns=${manifest.token_ledger.turn_count}`:''}`
    : '';
  const lines=[
    `# Run Capsule: ${manifest.run_id}`,
    `- **Phase**: ${manifest.phase} | **Round**: ${manifest.round ?? 0} | **Rev**: ${manifest.revision}`,
    manifest.project_root?`- **Project**: \`${manifest.project_root}\``:null,
    activeRoute?`- **Active Route**: \`${String(activeRoute).slice(0,160)}\``:null,
    manifest.intent?`- **Intent**: ${String(manifest.intent).replace(/\s+/g,' ').slice(0,320)}`:null,
    watermarkText?`- **Watermark**: ${watermarkText}`:null,
    tokenText?`- **Tokens**: ${tokenText}`:null,
    skillNames.length?`- **Active Skills**: ${skillNames.join(', ').slice(0,220)}`:null,
  ].filter(Boolean);

  if (Array.isArray(manifest.plan) && manifest.plan.length) {
    const done=manifest.plan.filter(s=>s.status==='completed').length;
    lines.push('',`## Plan (${done}/${manifest.plan.length} completed)`);
    const interesting=manifest.plan.filter(s=>s.status!=='completed').slice(0,12);
    const shown=interesting.length?interesting:manifest.plan.slice(-6);
    for (const s of shown) lines.push(`- [${s.status}] ${s.step.slice(0,140)}`);
  }

  const resources=[];
  if (manifest.active_watches?.length) resources.push(`watches: ${manifest.active_watches.slice(-8).join(', ')}`);
  if (manifest.work_tab_ids?.length) resources.push(`work_tabs: ${manifest.work_tab_ids.slice(-8).join(', ')}`);
  if (manifest.active_pty_sessions?.length) resources.push(`pty: ${manifest.active_pty_sessions.slice(-6).join(', ')}`);
  if (manifest.pinned_spills?.length) resources.push(`spills: ${manifest.pinned_spills.slice(-16).join(', ')}`);
  if (manifest.pinned_artifacts?.length) resources.push(`artifacts: ${manifest.pinned_artifacts.slice(-8).join(', ')}`);
  if (manifest.window_anchors?.length) {
    const winDesc=manifest.window_anchors.slice(-4).map(a=>{
      if (!a || typeof a!=='object') return '';
      const proc=typeof a.process==='string' && a.process.trim() ? a.process.trim().slice(0,32) : 'win';
      const title=typeof a.title==='string' && a.title.trim() ? a.title.trim().slice(0,30) : '';
      const hwndText=Number.isSafeInteger(a.hwnd) && a.hwnd>0
        ? `hwnd=${a.hwnd}`
        : (typeof a.hwnd==='string' && a.hwnd.trim() ? `hwnd=${a.hwnd.trim().slice(0,24)}` : '');
      const inner=title || hwndText;
      if (!inner) return proc!=='win' ? `${proc}()` : '';
      return `${proc}(${inner})`;
    }).filter(Boolean).join('; ');
    if (winDesc) resources.push(`windows: ${winDesc}`);
  }
  if (resources.length) {
    lines.push('','## Active Handles & Pinned IDs',...resources.map(r=>`- ${r}`));
  }

  const mutations=manifest.issued_mutations && typeof manifest.issued_mutations==='object'
    ? Object.entries(manifest.issued_mutations).slice(-8) : [];
  if (mutations.length) {
    lines.push('','## Issued Mutations (Do Not Duplicate)');
    for (const [key,val] of mutations) {
      const desc=typeof val==='string'?val:JSON.stringify(val);
      lines.push(`- \`${key.slice(0,48)}\`: ${desc.slice(0,120)}`);
    }
  }

  if (Array.isArray(recentJournal) && recentJournal.length) {
    lines.push('','## Recent Progress');
    for (const entry of recentJournal.slice(-8)) {
      lines.push(`- [r${entry.round ?? manifest.round ?? 0}/${entry.kind || 'event'}] ${String(entry.summary || '').replace(/\s+/g,' ').slice(0,160)}`);
    }
  }

  if (Array.isArray(manifest.fault_history) && manifest.fault_history.length) {
    lines.push('','## Recent Faults');
    for (const f of manifest.fault_history.slice(-4)) {
      const details=typeof f==='object' && f!==null
        ? [f.round!=null?'round='+f.round:'', f.callsDone!=null?'callsDone='+f.callsDone:'', f.missingPair?'missingPair=true':'', f.blank?'blank=true':''].filter(Boolean).join(', ') : '';
      const text=typeof f==='string'?f:[f?.kind || 'fault',f?.summary || f?.reason || f?.error || details].filter(Boolean).join(': ');
      lines.push(`- ${text.replace(/\s+/g,' ').slice(0,140)}`);
    }
  }

  // Append compact Working Memory & Coding Capsule within remaining SUMMARY_MAX_BYTES headroom
  // so existing core sections above are never displaced.
  const baseText=lines.join('\n')+'\n';
  const extraLines=[];
  const wm=manifest.working_memory;
  if (wm && typeof wm==='object') {
    const wmRows=[];
    for (const field of WORKING_MEMORY_KEYS) {
      if (Array.isArray(wm[field]) && wm[field].length) {
        wmRows.push(`- ${field}: ${wm[field].slice(-4).join('; ').replace(/\s+/g,' ').slice(0,150)}`);
      }
    }
    if (typeof wm.next_cursor==='string' && wm.next_cursor.trim()) {
      wmRows.push(`- next_cursor: ${wm.next_cursor.replace(/\s+/g,' ').slice(0,120)}`);
    }
    if (wmRows.length) extraLines.push('','## Working Memory',...wmRows);
  }
  const cc=manifest.coding_capsule;
  if (cc && typeof cc==='object') {
    const ccRows=[];
    for (const field of CODING_CAPSULE_KEYS) {
      if (cc[field]==null) continue;
      if (field==='read_files' && Array.isArray(cc.read_files) && cc.read_files.length) {
        const renderedRf=cc.read_files.slice(-8).map(rf=>{
          if (typeof rf==='string') return rf;
          if (!rf || typeof rf!=='object' || !rf.path) return '';
          const tag=rf.dirty===true || String(rf.status || '').toLowerCase()==='stale' ? 'STALE' : 'unchanged';
          const sha=typeof rf.sha256==='string' && rf.sha256 ? '#'+rf.sha256.slice(0,8) : '';
          const linesPart=typeof rf.lines==='string' && rf.lines ? ':'+rf.lines : '';
          return `${rf.path}${linesPart}${sha}[${tag}]`;
        }).filter(Boolean).join(', ').replace(/\s+/g,' ').slice(0,220);
        if (renderedRf) ccRows.push(`- READ_FILES: ${renderedRf}`);
        continue;
      }
      if (field==='capsule_index' && Array.isArray(cc.capsule_index) && cc.capsule_index.length) {
        const renderedCi=cc.capsule_index.slice(-6).map(ci=>{
          if (typeof ci==='string') return ci;
          if (!ci || typeof ci!=='object' || !ci.capsule_id) return '';
          return ci.topic ? `${ci.capsule_id}(${String(ci.topic).slice(0,36)})` : ci.capsule_id;
        }).filter(Boolean).join(', ').replace(/\s+/g,' ').slice(0,180);
        if (renderedCi) ccRows.push(`- CAPSULE_INDEX: ${renderedCi} (search_capsules)`);
        continue;
      }
      const rendered=(typeof cc[field]==='string'?cc[field]:JSON.stringify(cc[field])).replace(/\s+/g,' ').slice(0,150);
      if (rendered && rendered!=='{}' && rendered!=='[]') ccRows.push(`- ${field}: ${rendered}`);
    }
    if (ccRows.length) extraLines.push('','## Coding Capsule',...ccRows);
  }
  if ((!cc || !Array.isArray(cc.capsule_index) || !cc.capsule_index.length) && Array.isArray(manifest.capsule_index) && manifest.capsule_index.length) {
    const renderedCi=manifest.capsule_index.slice(-6).map(ci=>{
      if (typeof ci==='string') return ci;
      if (!ci || typeof ci!=='object' || !ci.capsule_id) return '';
      return ci.topic ? `${ci.capsule_id}(${String(ci.topic).slice(0,36)})` : ci.capsule_id;
    }).filter(Boolean).join(', ').replace(/\s+/g,' ').slice(0,180);
    if (renderedCi) extraLines.push('','## Capsule Index',`- CAPSULE_INDEX: ${renderedCi} (office.project_context{action:"search_capsules"})`);
  }
  if (!extraLines.length) return trimToBytes(baseText,SUMMARY_MAX_BYTES);
  const full=lines.concat(extraLines).join('\n')+'\n';
  return trimToBytes(full,SUMMARY_MAX_BYTES);
}

export function createRunJournal({stateDir=null,compactThresholdBytes=512*1024,onCancelRun=null,onPauseRun=null,onResumeRun=null,onRebindRun=null,watchEngine=null,lockStaleMs=JOURNAL_LOCK_STALE_MS,lockTimeoutMs=JOURNAL_LOCK_TIMEOUT_MS,ownerLeaseTtlMs=DEFAULT_OWNER_LEASE_TTL_MS,nowFn=Date.now}={}) {
  const rootDir=()=>join(stateDir || process.env.GEMINI_OFFICE_STATE || join(defaultRuntime,'office-jobs'),'.runs');
  const tailCache=new Map(); // runId -> last 12 journal entries
  const appendCounts=new Map();
  const sha256Text=s=>createHash('sha256').update(s,'utf8').digest('hex');
  const defaultLeaseTtlMs=Math.min(MAX_OWNER_LEASE_TTL_MS,Math.max(MIN_OWNER_LEASE_TTL_MS,Number(ownerLeaseTtlMs) || DEFAULT_OWNER_LEASE_TTL_MS));
  const resolveLeaseTtlMs=raw=>{
    const n=Number(raw);
    if (!Number.isFinite(n) || n<=0) return defaultLeaseTtlMs;
    return Math.min(MAX_OWNER_LEASE_TTL_MS,Math.max(MIN_OWNER_LEASE_TTL_MS,Math.round(n)));
  };
  const normalizeOwnerInstance=raw=>{
    if (typeof raw!=='string') return null;
    const trimmed=raw.trim().toLowerCase();
    return /^[a-z0-9][a-z0-9._:-]{1,95}$/.test(trimmed)?trimmed:null;
  };
  const isLeaseExpired=(ownerRec,now)=>{
    if (!ownerRec || typeof ownerRec!=='object') return true;
    const exp=Number(ownerRec.expires_at);
    if (Number.isFinite(exp) && exp>0) return now>exp;
    const hb=Number(ownerRec.heartbeat_at);
    const ttl=resolveLeaseTtlMs(ownerRec.lease_ttl_ms);
    if (Number.isFinite(hb) && hb>0) return now>hb+ttl;
    return false;
  };
  const publicOwnerTicket=rec=>rec?{id:rec.id,epoch:rec.epoch}:null;

  async function appendDurable(target,text) {
    const fh=await open(target,'a',0o600);
    try {
      await fh.writeFile(text,'utf8');
      await fh.sync();
    } finally {await fh.close();}
  }

  async function pruneOldCheckpoints(dir,keepName) {
    let entries=[];
    try {entries=await readdir(dir,{withFileTypes:true});} catch {return;}
    for (const ent of entries) {
      if (!ent.isFile() || !CHECKPOINT_FILE_RE.test(ent.name) || ent.name===keepName) continue;
      await unlink(join(dir,ent.name)).catch(()=>{});
    }
  }

  function assertRunId(runId) {
    if (typeof runId!=='string' || !RUN_ID_RE.test(runId) || runId.endsWith('.')) throw Error('run_id 无效（仅支持 1-80 位字母数字._-）');
    return runId;
  }

  function runDir(runId) {
    return join(rootDir(),assertRunId(runId));
  }

  // Content-addressed UTF-8 parts keep both directions below the native messaging frame limit.
  function partPath(runId,digest) {
    if (typeof digest!=='string' || !/^[a-f0-9]{64}$/.test(digest)) throw Error('无效的检查点分块摘要');
    return join(runDir(runId),'blobs',digest);
  }

  const MAX_PART_BYTES=512*1024;
  const STORE_PART_TARGET_BYTES=240*1024;

  async function putPart({run_id,sha256,text}) {
    const file=partPath(run_id,sha256);
    if (typeof text!=='string' || Buffer.byteLength(text)>MAX_PART_BYTES || sha256Text(text)!==sha256) throw Error('检查点分块校验失败');
    try {await stat(file);}
    catch(error) {
      if(error.code!=='ENOENT')throw error;
      await writeAtomic(file,text);
    }
    return {ok:true,sha256};
  }

  async function getPart({run_id,sha256}) {
    const text=await retryFs(()=>readFile(partPath(run_id,sha256),'utf8'));
    if(sha256Text(text)!==sha256)throw Error('检查点分块摘要不符');
    return {ok:true,sha256,text};
  }

  async function readRef(runId,ref) {
    if(ref?.v!==1 || !Array.isArray(ref.parts) || ref.parts.length>8192 || !Number.isSafeInteger(ref.bytes) || ref.bytes<0)throw Error('无效的检查点引用');
    const parts=[];
    let bytes=0;
    for(const sha256 of ref.parts){
      const part=(await getPart({run_id:runId,sha256})).text;
      bytes+=Buffer.byteLength(part);
      if(bytes>ref.bytes)throw Error('检查点分块超过声明长度');
      parts.push(part);
    }
    const text=parts.join('');
    if(Buffer.byteLength(text)!==ref.bytes || sha256Text(text)!==ref.sha256)throw Error('检查点引用内容不完整');
    return text;
  }

  async function storeText(runId,text) {
    const parts=[];
    for(let start=0;start<text.length;){
      let end=Math.min(start+STORE_PART_TARGET_BYTES,text.length);
      if(end<text.length && /[\uD800-\uDBFF]/.test(text[end-1]))end--;
      let part=text.slice(start,end);
      while(Buffer.byteLength(part,'utf8')>STORE_PART_TARGET_BYTES && end>start+1){
        end=start+Math.max(1,Math.floor((end-start)*STORE_PART_TARGET_BYTES/Buffer.byteLength(part,'utf8'))-1);
        if(end<text.length && /[\uD800-\uDBFF]/.test(text[end-1]))end--;
        part=text.slice(start,end);
      }
      const sha256=sha256Text(part);
      await putPart({run_id:runId,sha256,text:part});
      parts.push(sha256);
      start=end;
    }
    return {v:1,parts,bytes:Buffer.byteLength(text),sha256:sha256Text(text)};
  }

  function imagePath(runId,id) {
    if(typeof id!=='string' || !/^[a-f0-9-]{36}$/.test(id))throw Error('无效的图像回执编号');
    return join(runDir(runId),'images',id+'.json');
  }

  async function putImage({run_id,image,blob_ref,image_id}) {
    const file=imagePath(run_id,image?.id);
    const hostImageId=typeof image_id==='string' && image_id.trim()
      ? image_id.trim()
      : (typeof image?.image_id==='string' && image.image_id.trim() ? image.image_id.trim() : '');
    if (hostImageId && !blob_ref) {
      if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(hostImageId)) throw Error('无效的宿主图像引用编号');
      const {data,...meta}=image;
      const storedMeta={...meta,image_id:hostImageId};
      if(!await writeAtomic(file,JSON.stringify({image:storedMeta,image_id:hostImageId}),{exclusive:true})){
        const prior=JSON.parse(await readFile(file,'utf8'));
        const sameHash=prior.image?.sha256 && image?.sha256 && prior.image.sha256===image.sha256;
        const sameHostRef=(prior.image_id || prior.image?.image_id)===hostImageId;
        if(!sameHash && !sameHostRef)throw Error('图像编号已绑定其他回执');
      }
      return {ok:true,id:image.id,image_id:hostImageId,ref_only:true};
    }
    const encoded=await readRef(run_id,blob_ref);
    const bytes=Buffer.from(encoded,'base64');
    if(!bytes.length || bytes.length!==image.bytes || createHash('sha256').update(bytes).digest('hex')!==image.sha256)throw Error('图像回执的原始字节或摘要不符');
    const {data,...meta}=image;
    if(!await writeAtomic(file,JSON.stringify({image:meta,blob_ref,...(hostImageId?{image_id:hostImageId}:{})}),{exclusive:true})){
      const prior=JSON.parse(await readFile(file,'utf8'));
      if(prior.image.sha256!==image.sha256)throw Error('图像编号已绑定其他回执');
    }
    return {ok:true,id:image.id,...(hostImageId?{image_id:hostImageId}:{})};
  }

  // Publish the fully synced claim under an exclusive reservation. A process death never
  // releases a claim: only a receipt or an independent lookup can resolve it.
  function operationFile(spec) {
    if(typeof spec.operation_id!=='string'||!spec.operation_id||spec.operation_id.length>160)throw Error('操作编号无效');
    return join(runDir(spec.run_id),'operations',sha256Text(spec.operation_id));
  }

  async function operationStatus(spec) {
    const file=operationFile(spec);
    let claim;
    try {claim=JSON.parse(await retryFs(()=>readFile(file+'.json','utf8')));}
    catch(error){
      if(error.code!=='ENOENT')throw error;
      try{await stat(file+'.json.pending');return {phase:'claim_pending'};}
      catch(missing){if(missing.code!=='ENOENT')throw missing;}
      return {phase:'not_dispatched'};
    }
    if(claim.run_id!==spec.run_id || claim.signature!==spec.signature || claim.tool!==spec.tool)return {phase:'operation_conflict'};
    try {
      const receipt=JSON.parse(await retryFs(()=>readFile(file+'.receipt.json','utf8')));
      return {phase:'receipt_recorded',receipt};
    }catch(error){if(error.code!=='ENOENT')throw error;}
    return {phase:'needs_verification',claim};
  }

  async function claimOperation(spec) {
    const manifest=await readManifest(spec.run_id);
    if(manifest?.closed_at)return {phase:'run_closed'};
    const won=await writeAtomic(operationFile(spec)+'.json',JSON.stringify({...spec,at:Date.now()}),{exclusive:true});
    return won?{phase:'claimed'}:operationStatus(spec);
  }

  async function finishOperation(spec,receipt,{verified=false}={}) {
    const file=operationFile(spec)+'.receipt.json';
    const won=await writeAtomic(file,JSON.stringify(receipt),{exclusive:true});
    if(won)return receipt;
    const existing=await operationStatus(spec);
    if(existing.receipt)return existing.receipt;
    if(verified&&existing.phase==='needs_verification'){
      // A receipt writer may have died holding its reservation. An independent server lookup
      // for this exact claim can publish the confirmed receipt without running the action.
      await writeAtomic(file,JSON.stringify(receipt));
      return receipt;
    }
    throw Error('原操作回执正在提交');
  }

  async function staleFileLock(lockPath,staleMs) {
    const fh=await open(lockPath,'r');
    try {
      const info=await fh.stat();
      let owner;
      try {owner=JSON.parse(await fh.readFile('utf8'));}
      catch(error) {if (!(error instanceof SyntaxError)) throw error;}
      const created=owner?.created_at ?? owner?.acquired_at;
      const since=Number.isFinite(created)?Math.min(created,info.mtimeMs):info.mtimeMs;
      if (Date.now()-since<staleMs) return false;
      if (!Number.isInteger(owner?.pid) || owner.pid<=0) return true; // Partial legacy lock.
      try {process.kill(owner.pid,0);return false;}
      catch(error) {return error.code==='ESRCH';} // EPERM still denotes a live process.
    } finally {await fh.close();}
  }

  async function acquireFileLock(dir,name='.journal.lock',deadline=null) {
    const lockPath=join(dir,name);
    const token=randomUUID();
    const candidate=join(dir,`${name}.${token}.tmp`);
    const staleMs=Math.max(100,Number(lockStaleMs) || JOURNAL_LOCK_STALE_MS);
    const timeoutMs=Math.max(staleMs+2000,Number(lockTimeoutMs) || JOURNAL_LOCK_TIMEOUT_MS);
    deadline??=Date.now()+timeoutMs;
    let backoffMs=8;
    let prepared=false;
    try {
      for (;;) {
        try {
          if (!prepared) {
            await mkdir(dir,{recursive:true});
            await writeFile(candidate,JSON.stringify({pid:process.pid,created_at:Date.now(),token}),{mode:0o600});
            prepared=true;
          }
          // Publish complete ownership metadata without replacing an existing owner.
          await link(candidate,lockPath);
          return async function releaseFileLock() {
            try {
              const owner=JSON.parse(await retryFs(()=>readFile(lockPath,'utf8')));
              if (owner?.token===token) await retryFs(()=>unlink(lockPath));
            } catch(error) {
              if (error.code!=='ENOENT' && !(error instanceof SyntaxError)) throw error;
            }
          };
        } catch(err) {
          if (err.code==='ENOENT') prepared=false;
          else if (err.code==='EEXIST') {
            try {
              if (await staleFileLock(lockPath,staleMs)) {
                // Serialize reapers and check again: another reaper may have admitted a new writer.
                const release=await acquireFileLock(dir,name+'.reap',deadline);
                try {
                  if (await staleFileLock(lockPath,staleMs)) await unlink(lockPath);
                } finally {await release();}
              }
            } catch(error) {
              if (!['ENOENT','EPERM','EBUSY','EACCES'].includes(error.code)) throw error;
            }
          } else if (!['EPERM','EBUSY','EACCES'].includes(err.code)) {
            throw err;
          }
        }
        const remaining=deadline-Date.now();
        if (remaining<=0) {
          throw Object.assign(Error(`等待运行日志跨进程锁超时 (${lockPath})`),{code:'EJOURNALLOCKTIMEOUT'});
        }
        const jitter=Math.floor(Math.random()*7);
        await delay(Math.min(backoffMs+jitter,remaining));
        backoffMs=Math.min(100,Math.round(backoffMs*1.6));
      }
    } finally {await unlink(candidate).catch(()=>{});}
  }

  async function withLock(runId,fn) {
    const key=runDir(runId);
    const prev=journalLocks.get(key) || Promise.resolve();
    const job=prev.catch(()=>{}).then(async()=>{
      const releaseFileLock=await acquireFileLock(key);
      try {
        return await fn();
      } finally {
        await releaseFileLock();
      }
    });
    journalLocks.set(key,job);
    try {return await job;} finally {if (journalLocks.get(key)===job) journalLocks.delete(key);}
  }

  const OWNER_TOUCH_THROTTLE_MS=5000;

  async function readOwner(runId) {
    try {return JSON.parse(await retryFs(()=>readFile(join(runDir(runId),'owner.json'),'utf8')));}
    catch(error){if(error.code==='ENOENT')return null;throw error;}
  }

  async function touchOwnerHeartbeat(runId,ticket) {
    if (!ticket || typeof ticket.id!=='string' || !Number.isSafeInteger(ticket.epoch)) return false;
    const current=await readOwner(runId);
    if (!current || current.id!==ticket.id || current.epoch!==ticket.epoch) return false;
    const now=nowFn();
    const lastHb=Number.isFinite(Number(current.heartbeat_at))?Number(current.heartbeat_at):0;
    if (now-lastHb<OWNER_TOUCH_THROTTLE_MS) return false;
    const ttlMs=resolveLeaseTtlMs(current.lease_ttl_ms);
    const updated={
      ...current,
      lease_ttl_ms:ttlMs,
      heartbeat_at:now,
      expires_at:now+ttlMs
    };
    await writeAtomic(join(runDir(runId),'owner.json'),JSON.stringify(updated));
    return true;
  }

  async function checkOwner(runId,ticket) {
    const current=await readOwner(runId);
    if(!current&&!ticket)return {ok:true};
    if(current&&ticket?.id===current.id&&ticket.epoch===current.epoch)return {ok:true};
    // B-02: Never expose current owner_epoch on conflict (prevents blind lease hijacking).
    return {ok:false,leaseLost:true,error:'run_owner_conflict'};
  }

  async function bindBrowserInstance(runId,instance,ticket){
    if(typeof instance!=='string'||!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(instance))return null;
    return withLock(runId,async()=>{
      const owner=await checkOwner(runId,ticket);
      if(!owner.ok)throw Object.assign(Error(owner.error),owner);
      const manifest=await readManifest(runId);
      if(!manifest)return null;
      if(manifest.closed_at||TERMINAL_PHASES.has(manifest.phase))throw Error('run_closed');
      if(manifest.browser_instance)return manifest.browser_instance;
      manifest.browser_instance=instance;
      await saveManifestAndSummary(manifest);
      return instance;
    });
  }

  async function acquireOwner({
    run_id,
    owner_id,
    expected_epoch,
    lease_ttl_ms,
    force=false,
    force_reason,
    reason,
    browser_instance,
    tab_id,
    include_checkpoint=false,
    prefer_refs=false
  }) {
    if(typeof owner_id!=='string'||!/^[-\w.]{1,100}$/.test(owner_id))throw Error('任务执行者编号无效');
    return withLock(run_id,async()=>{
      const manifest=await readManifest(run_id);
      if(manifest?.closed_at||TERMINAL_PHASES.has(manifest?.phase))return {ok:false,closed:true,error:'run_closed'};
      const current=await readOwner(run_id);
      const now=nowFn();
      const ttlMs=resolveLeaseTtlMs(lease_ttl_ms);
      const normInst=normalizeOwnerInstance(browser_instance);
      const cleanTabId=Number.isInteger(tab_id)?tab_id:null;
      let record=current;
      if(!current){
        if(expected_epoch!==undefined&&expected_epoch!==0){
          return {ok:false,leaseLost:true,error:'run_owner_conflict'};
        }
        record={
          id:owner_id,
          epoch:1,
          lease_ttl_ms:ttlMs,
          heartbeat_at:now,
          expires_at:now+ttlMs,
          ...(normInst?{browser_instance:normInst}:{}),
          ...(cleanTabId!==null?{tab_id:cleanTabId}:{})
        };
        await writeAtomic(join(runDir(run_id),'owner.json'),JSON.stringify(record));
      } else if (current.id===owner_id) {
        if (expected_epoch!==undefined && current.epoch!==expected_epoch) {
          return {ok:false,leaseLost:true,error:'run_owner_conflict'};
        }
        const nextEpoch=expected_epoch!==undefined ? (current.epoch || 0)+1 : current.epoch;
        record={
          ...current,
          id:owner_id,
          epoch:nextEpoch,
          lease_ttl_ms:ttlMs,
          heartbeat_at:now,
          expires_at:now+ttlMs,
          ...(normInst?{browser_instance:normInst}:{}),
          ...(cleanTabId!==null?{tab_id:cleanTabId}:{})
        };
        await writeAtomic(join(runDir(run_id),'owner.json'),JSON.stringify(record));
      } else {
        // B-02: Different owner. Takeover is allowed ONLY when previous lease TTL has expired
        // OR caller provides explicit force:true with a validated takeover reason.
        const expired=isLeaseExpired(current,now);
        const rawReason=typeof (force_reason ?? reason)==='string' ? String(force_reason ?? reason).trim().toLowerCase() : '';
        if (force===true && !VALID_FORCE_TAKEOVER_REASONS.has(rawReason)) {
          return {ok:false,leaseLost:true,error:'invalid_force_takeover_reason'};
        }
        const forceAllowed=force===true && VALID_FORCE_TAKEOVER_REASONS.has(rawReason);
        if (!expired && !forceAllowed) {
          return {
            ok:false,
            leaseLost:true,
            error:'run_owner_conflict',
            lease_active:true,
            ...(Number.isFinite(Number(current.expires_at))?{expires_at:Number(current.expires_at)}:{})
          };
        }
        if (expected_epoch!==undefined && current.epoch!==expected_epoch) {
          return {ok:false,leaseLost:true,error:'run_owner_conflict'};
        }
        record={
          id:owner_id,
          epoch:(current.epoch || 0)+1,
          lease_ttl_ms:ttlMs,
          heartbeat_at:now,
          expires_at:now+ttlMs,
          takeover_via:forceAllowed ? ('force:'+rawReason) : 'ttl_expired',
          ...(normInst?{browser_instance:normInst}:{}),
          ...(cleanTabId!==null?{tab_id:cleanTabId}:{})
        };
        await writeAtomic(join(runDir(run_id),'owner.json'),JSON.stringify(record));
      }
      const ticket=publicOwnerTicket(record);
      const leaseMeta={
        lease_ttl_ms:record.lease_ttl_ms,
        heartbeat_at:record.heartbeat_at,
        expires_at:record.expires_at,
        heartbeat_interval_ms:DEFAULT_OWNER_HEARTBEAT_MS
      };
      if(include_checkpoint&&manifest){
        const saved=await get({run_id,include_checkpoint:true,prefer_refs,tail_lines:0},true);
        return {...saved,run_owner:ticket,...leaseMeta};
      }
      return {ok:true,run_owner:ticket,...leaseMeta};
    });
  }

  async function renewOwner({run_id,run_owner,owner_id,epoch,lease_ttl_ms,browser_instance,tab_id}={}) {
    const runId=assertRunId(run_id);
    return withLock(runId,async()=>{
      const manifest=await readManifest(runId);
      if(manifest?.closed_at||TERMINAL_PHASES.has(manifest?.phase))return {ok:false,closed:true,error:'run_closed'};
      const current=await readOwner(runId);
      const ticket=run_owner && typeof run_owner==='object'
        ? run_owner
        : (typeof owner_id==='string' && Number.isSafeInteger(epoch) ? {id:owner_id,epoch} : null);
      if(!current || !ticket || ticket.id!==current.id || ticket.epoch!==current.epoch){
        return {ok:false,leaseLost:true,error:'run_owner_conflict'};
      }
      const now=nowFn();
      const ttlMs=resolveLeaseTtlMs(lease_ttl_ms ?? current.lease_ttl_ms);
      const normInst=normalizeOwnerInstance(browser_instance);
      const cleanTabId=Number.isInteger(tab_id)?tab_id:null;
      const refreshed={
        ...current,
        id:current.id,
        epoch:current.epoch,
        lease_ttl_ms:ttlMs,
        heartbeat_at:now,
        expires_at:now+ttlMs,
        ...(normInst?{browser_instance:normInst}:{}),
        ...(cleanTabId!==null?{tab_id:cleanTabId}:{})
      };
      await writeAtomic(join(runDir(runId),'owner.json'),JSON.stringify(refreshed));
      return {
        ok:true,
        run_owner:publicOwnerTicket(refreshed),
        lease_ttl_ms:refreshed.lease_ttl_ms,
        heartbeat_at:refreshed.heartbeat_at,
        expires_at:refreshed.expires_at,
        heartbeat_interval_ms:DEFAULT_OWNER_HEARTBEAT_MS
      };
    });
  }

  async function readManifest(runId) {
    const file=join(runDir(runId),'manifest.json');
    try {
      const manifest=JSON.parse(await retryFs(()=>readFile(file,'utf8')));
      manifest.plan=normalizePlan(manifest.plan);
      manifest.issued_mutations=capMutations({},manifest.issued_mutations);
      return manifest;
    }
    catch(error) {if (error.code==='ENOENT') return null;throw error;}
  }

  async function readJournalTail(runId,limit=20) {
    const file=join(runDir(runId),'journal.jsonl');
    let raw;
    try {raw=await retryFs(()=>readFile(file,'utf8'));}
    catch(error) {if (error.code==='ENOENT') return [];throw error;}
    const lines=raw.split('\n').filter(Boolean);
    const slice=limit>0?lines.slice(-limit):lines;
    const out=[];
    for (const line of slice) {
      try {out.push(JSON.parse(line));} catch {}
    }
    return out;
  }

  async function saveManifestAndSummary(manifest,recentJournal=null) {
    const dir=runDir(manifest.run_id);
    await mkdir(dir,{recursive:true});
    let tail=recentJournal;
    if (!tail) {
      if (tailCache.has(manifest.run_id)) tail=tailCache.get(manifest.run_id);
      else {
        tail=await readJournalTail(manifest.run_id,12);
        tailCache.set(manifest.run_id,tail);
        if (tailCache.size>64) tailCache.delete(tailCache.keys().next().value);
      }
    }
    const summaryMd=renderSummaryMarkdown(manifest,tail);
    await writeAtomic(join(dir,'manifest.json'),JSON.stringify(manifest,null,2),{sync:true});
    await writeAtomic(join(dir,'summary.md'),summaryMd,{sync:false});
    return summaryMd;
  }

  async function compactJournalFile(dir) {
    const jFile=join(dir,'journal.jsonl');
    const archiveFile=join(dir,'journal.archive.jsonl');
    const metaFile=join(dir,'journal.compact.json');
    try {
      // Phase 0: Recover from any interrupted previous compaction without duplicating archive lines.
      let pendingMeta=null;
      try {pendingMeta=JSON.parse(await retryFs(()=>readFile(metaFile,'utf8')));} catch {}
      if (pendingMeta && Number.isSafeInteger(pendingMeta.archive_size_before) &&
          Number.isSafeInteger(pendingMeta.archive_bytes) && pendingMeta.archive_bytes>0 &&
          Number.isInteger(pendingMeta.archived_count) && pendingMeta.archived_count>0 &&
          typeof pendingMeta.archive_sha==='string') {
        const archInfo=await stat(archiveFile).catch(()=>null);
        const archSize=archInfo?archInfo.size:0;
        const expectedSize=pendingMeta.archive_size_before+pendingMeta.archive_bytes;
        const allRaw=await retryFs(()=>readFile(jFile,'utf8')).catch(()=>'');
        const allLines=allRaw.split('\n').filter(Boolean);
        const prefix=allLines.slice(0,pendingMeta.archived_count);
        const prefixText=prefix.length===pendingMeta.archived_count?prefix.join('\n')+'\n':'';
        const prefixMatches=prefixText!=='' && sha256Text(prefixText)===pendingMeta.archive_sha;
        let archiveHasBatch=false;
        if (archSize===expectedSize) {
          archiveHasBatch=true;
        } else if (archSize>expectedSize) {
          const fh=await open(archiveFile,'r').catch(()=>null);
          if (fh) {
            try {
              const buf=Buffer.alloc(pendingMeta.archive_bytes);
              const {bytesRead}=await fh.read(buf,0,pendingMeta.archive_bytes,pendingMeta.archive_size_before);
              if (bytesRead===pendingMeta.archive_bytes &&
                  createHash('sha256').update(buf).digest('hex')===pendingMeta.archive_sha) {
                archiveHasBatch=true;
              }
            } finally {await fh.close().catch(()=>{});}
          }
        } else if (archSize>pendingMeta.archive_size_before && archSize<expectedSize) {
          await retryFs(()=>truncate(archiveFile,pendingMeta.archive_size_before));
        }
        if (archiveHasBatch && prefixMatches) {
          const remaining=allLines.slice(pendingMeta.archived_count);
          await writeAtomic(jFile,remaining.length?remaining.join('\n')+'\n':'',{sync:true});
        }
        await unlink(metaFile).catch(()=>{});
      } else if (pendingMeta!==null) {
        await unlink(metaFile).catch(()=>{});
      }

      const info=await stat(jFile);
      if (info.size>compactThresholdBytes) {
        const all=(await retryFs(()=>readFile(jFile,'utf8'))).split('\n').filter(Boolean);
        const archivePart=all.slice(0,Math.max(0,all.length-100));
        const keepPart=all.slice(-100);
        if (archivePart.length) {
          const archiveText=archivePart.join('\n')+'\n';
          const archiveBytes=Buffer.byteLength(archiveText,'utf8');
          const archBefore=(await stat(archiveFile).catch(()=>null))?.size ?? 0;
          await writeAtomic(metaFile,JSON.stringify({
            archive_size_before:archBefore,
            archive_bytes:archiveBytes,
            archived_count:archivePart.length,
            archive_sha:sha256Text(archiveText),
            started_at:Date.now()
          }),{sync:true});
          await retryFs(()=>appendDurable(archiveFile,archiveText));
          await writeAtomic(jFile,keepPart.join('\n')+'\n',{sync:true});
          await unlink(metaFile).catch(()=>{});
        }
      }
    } catch {}
  }

  const ROOT_DRAFT_ROUTE_RE=/^\/(?:u\/\d+\/?)?$/;
  const DRAFT_ROUTE_RE=/^\/(?:(?:u\/\d+\/)?(?:app|gem\/[\w-]+)\/?|u\/\d+\/?)?$/;
  const isDraftRoute=r=>typeof r==='string' && DRAFT_ROUTE_RE.test(r.trim());
  const routeFamily=r=>{
    const s=String(r || '').trim();
    if (ROOT_DRAFT_ROUTE_RE.test(s)) return s.replace(/\/$/,'')+'/app';
    return isDraftRoute(s) ? s.replace(/\/$/,'') : s.replace(/\/[\w-]+\/?$/,'');
  };
  const canPromoteDraftRoute=(from,to)=>isDraftRoute(from) && typeof to==='string' &&
    Boolean(to.trim()) && !isDraftRoute(to) && routeFamily(from)===routeFamily(to);

  async function writeCheckpoint(runId,file,checkpoint,ref=null) {
    checkpoint=globalThis.GeminiOfficeProtocol.packCheckpoint(checkpoint);
    if(checkpoint.catalogSnapshot){
      const {catalogSnapshot,...rest}=checkpoint;
      checkpoint={...rest,catalogSnapshotRef:await storeText(runId,JSON.stringify(catalogSnapshot))};
    }
    const text=JSON.stringify(checkpoint);
    if(ref?.sha256!==sha256Text(text))ref=null;
    if(!ref && Buffer.byteLength(text)>80*1024)ref=await storeText(runId,text);
    const saved=ref?JSON.stringify({checkpoint_format:2,runId,checkpoint_ref:ref,...clientStamp(checkpoint)}):text;
    await writeAtomic(join(runDir(runId),file),saved,{sync:true});
  }

  async function expandCheckpoint(runId,checkpoint){
    if(checkpoint?.catalogSnapshotRef){
      const {catalogSnapshotRef,...rest}=checkpoint;
      checkpoint={...rest,catalogSnapshot:JSON.parse(await readRef(runId,catalogSnapshotRef))};
    }
    return globalThis.GeminiOfficeProtocol.unpackCheckpoint(checkpoint);
  }

  async function upsert(args={}) {
    const runId=assertRunId(args.run_id);
    return withLock(runId,async()=>{
      const now=Date.now();
      const existing=await readManifest(runId);
      const ownerCheck=await checkOwner(runId,args.run_owner);
      if(!ownerCheck.ok)return ownerCheck;
      if (existing && args.expected_revision!==undefined && existing.revision!==args.expected_revision) {
        return {ok:false,error:'revision_conflict',revision:existing.revision,manifest:existing};
      }
      if (existing?.closed_at||TERMINAL_PHASES.has(existing?.phase)) return {ok:true,closed:true,manifest:existing};
      let checkpointRef=args.checkpoint_ref;
      let checkpoint=checkpointRef?JSON.parse(await readRef(runId,checkpointRef)):
        args.checkpoint?.runId===runId?args.checkpoint:null;
      if(checkpointRef && checkpoint?.runId!==runId)throw Error('检查点不属于当前任务');
      if(checkpoint)checkpoint=await expandCheckpoint(runId,checkpoint);
      const incomingQueue=args.pending_user_queue ?? args.pendingUserQueue;
      if(incomingQueue!==undefined){
        if(!Array.isArray(incomingQueue))throw Error('pending_user_queue 无效');
        if(!checkpoint && existing?.checkpoint_file){
          const saved=await get({run_id:runId,include_checkpoint:true,tail_lines:0},true);
          if(saved.checkpoint)checkpoint={...saved.checkpoint,...clientStamp(args.client_stamp)};
        }
        if(checkpoint && JSON.stringify(checkpoint.pendingUserQueue)!==JSON.stringify(incomingQueue)){
          checkpoint={...checkpoint,pendingUserQueue:incomingQueue};
          checkpointRef=null;
        }
      }
      if(existing?.paused_at && ((args.phase && args.phase!=='paused_user') || (checkpoint && checkpoint.phase!=='paused_user'))){
        return {ok:true,stale:true,manifest:existing};
      }
      const stamp=clientStamp(checkpoint || args.client_stamp);
      if (isOlderStamp(stamp,existing?.client_stamp)) return {ok:true,stale:true,manifest:existing};
      const sameStamp=stamp&&existing?.client_stamp&&stamp.token===existing.client_stamp.token&&
        stamp.startedAt===existing.client_stamp.startedAt&&stamp.saveRevision===existing.client_stamp.saveRevision;
      const checkpointDigest=checkpoint?sha256Text(JSON.stringify(checkpoint)):null;
      const clientPayload=Object.fromEntries(Object.entries(args).filter(([key])=>!['checkpoint','checkpoint_ref','run_owner','expected_revision','revision','chat_tab_id','tabId','browser_instance','browser_brand','image_ids','operation','action'].includes(key)).sort(([a],[b])=>a.localeCompare(b)));
      const payloadDigest=sha256Text(JSON.stringify([checkpointDigest,clientPayload]));
      if(stamp&&existing?.client_stamp&&stamp.token!==existing.client_stamp.token&&stamp.startedAt===existing.client_stamp.startedAt){
        return {ok:false,error:'checkpoint_revision_conflict',revision:existing.revision};
      }
      if(sameStamp&&existing.client_payload_sha256){
        return existing.client_payload_sha256===payloadDigest?{ok:true,replayed:true,manifest:existing}:
          {ok:false,error:'checkpoint_revision_conflict',revision:existing.revision};
      }
      if(sameStamp&&checkpoint){
        let previous=existing.checkpoint_sha256;
        if(!previous){
          // V1 manifests have no digest. Recover inline and chunked snapshots without rewriting them.
          const saved=await get({run_id:runId,include_checkpoint:true,tail_lines:0},true);
          if(saved.checkpoint)previous=sha256Text(JSON.stringify(saved.checkpoint));
          if(saved.checkpoint_ref)previous=sha256Text(await readRef(runId,saved.checkpoint_ref));
        }
        if(previous===checkpointDigest&&(!args.phase||args.phase===existing.phase))return {ok:true,replayed:true,manifest:existing};
        return {ok:false,error:'checkpoint_revision_conflict',revision:existing.revision};
      }
      if(sameStamp&&args.phase&&args.phase!==existing.phase)return {ok:false,error:'checkpoint_revision_conflict',revision:existing.revision};
      const nextRev=(existing?.revision || 0)+1;
      const cpFile=checkpoint?`checkpoint-${nextRev}.json`:(existing?.checkpoint_file ?? null);
      const cpRev=checkpoint?nextRev:(existing?.checkpoint_rev ?? null);
      const existingRoutes=Array.isArray(existing?.chat_routes)
        ? existing.chat_routes.filter(r=>typeof r==='string' && r.trim()).map(r=>r.trim().slice(0,240)) : [];
      const existingActiveRoute=(typeof existing?.active_route==='string' && existing.active_route.trim())
        ? existing.active_route.trim().slice(0,240)
        : (existingRoutes.length ? existingRoutes[existingRoutes.length-1] : null);
      const incomingActive=typeof args.active_route==='string' && args.active_route.trim()
        ? args.active_route.trim().slice(0,240) : null;
      const incomingChat=typeof args.chat_route==='string' && args.chat_route.trim()
        ? args.chat_route.trim().slice(0,240) : null;
      const incomingPrimary=incomingActive || incomingChat;
      const incomingList=Array.isArray(args.chat_routes)
        ? args.chat_routes.filter(r=>typeof r==='string' && r.trim()).map(r=>r.trim().slice(0,240))
        : (incomingChat ? [incomingChat] : []);
      const canPromoteDraft=canPromoteDraftRoute(existingActiveRoute,incomingPrimary);
      let mergedRoutes, activeRoute;
      if (!existing || !existingActiveRoute) {
        mergedRoutes=dedupeStrings(existingRoutes,[...incomingList,...(incomingPrimary?[incomingPrimary]:[])],32);
        activeRoute=incomingPrimary || (mergedRoutes.length?mergedRoutes[mergedRoutes.length-1]:null);
      } else if (canPromoteDraft) {
        mergedRoutes=dedupeStrings(existingRoutes,[incomingPrimary],32);
        activeRoute=incomingPrimary;
      } else {
        // Only explicit rebind_route may switch active_route or append another chat route.
        mergedRoutes=dedupeStrings(existingRoutes,[existingActiveRoute],32);
        activeRoute=existingActiveRoute;
      }
      const routeMismatch=Boolean(existing && existingActiveRoute && incomingPrimary && incomingPrimary!==activeRoute);
      if (routeMismatch) {
        // B-06: Refuse stale/foreign-route upsert completely so plan/phase/working_memory/checkpoint stay clean.
        return {ok:false,stale:true,error:'route_mismatch',active_route:existingActiveRoute,manifest:existing};
      }
      const activeTabId=Number.isInteger(args.active_tab_id)?args.active_tab_id
        :(Number.isInteger(args.chat_tab_id)?args.chat_tab_id:(existing?.active_tab_id ?? null));
      const tokenLedger=normalizeTokenLedger(existing?.token_ledger,args.token_ledger);
      const activeSkills=args.active_skills_replace!==undefined
        ? normalizeActiveSkills([],args.active_skills_replace,32)
        : normalizeActiveSkills(existing?.active_skills,args.active_skills,32);
      const workingMemory=normalizeWorkingMemory(existing?.working_memory,args.working_memory,{replace:args.working_memory_replace===true});
      const codingCapsule=normalizeCodingCapsule(existing?.coding_capsule,args.coding_capsule,CODING_CAPSULE_MAX_BYTES);
      const capsuleIndex=normalizeCapsuleIndexList(existing?.capsule_index,args.capsule_index || codingCapsule?.capsule_index,8);
      const next={
        run_id:runId,
        revision:nextRev,
        ...(existing?.browser_instance?{browser_instance:existing.browser_instance}:{}),
        account_scope:args.account_scope ?? existing?.account_scope ?? 'default',
        chat_routes:mergedRoutes,
        ...(activeRoute?{active_route:activeRoute}:{}),
        ...(activeTabId!==null?{active_tab_id:activeTabId}:{}),
        project_root:args.project_root ?? existing?.project_root ?? null,
        intent:args.intent ?? existing?.intent ?? '',
        phase:args.phase ?? existing?.phase ?? 'running',
        ...(existing?.paused_at!==undefined?{paused_at:existing.paused_at,closed_at:null}:{}),
        pending_user_queue:incomingQueue ?? checkpoint?.pendingUserQueue ?? existing?.pending_user_queue ?? [],
        round:Number.isInteger(args.round)?args.round:(existing?.round ?? 0),
        progress_watermark:args.progress_watermark!==undefined && args.progress_watermark!==null
          ? args.progress_watermark : (existing?.progress_watermark ?? ''),
        plan:args.plan!==undefined && args.plan!==null?normalizePlan(args.plan):(existing?.plan || []),
        pending_effects:args.pending_effects??existing?.pending_effects??{},
        explicit_check_receipts:args.explicit_check_receipts??existing?.explicit_check_receipts??{},
        plan_format:args.plan!=null?(Array.isArray(args.plan)?2:args.plan.format||1):existing?.plan_format||1,
        plan_revision:args.plan!=null?(args.plan.revision||null):existing?.plan_revision||null,
        pinned_artifacts:dedupeStrings(existing?.pinned_artifacts,args.pinned_artifacts,128),
        pinned_spills:dedupeStrings(existing?.pinned_spills,args.pinned_spills ?? args.pinnedSpills,Math.max(PINNED_SPILLS_MAX,256)),
        pinned_tickets:dedupeStrings(existing?.pinned_tickets,args.pinned_tickets,128),
        active_watches:args.active_watches_replace!==undefined
          ? dedupeStrings([],args.active_watches_replace,64)
          : dedupeStrings(existing?.active_watches,args.active_watches,64),
        active_pty_sessions:args.active_pty_sessions_replace!==undefined
          ? dedupeStrings([],terminalIds(args.active_pty_sessions_replace),32)
          : dedupeStrings(terminalIds(existing?.active_pty_sessions),terminalIds(args.active_pty_sessions),32),
        ...(activeSkills.length?{active_skills:activeSkills}:{}),
        ...(tokenLedger?{token_ledger:tokenLedger}:{}),
        ...(workingMemory?{working_memory:workingMemory}:{}),
        ...(codingCapsule?{coding_capsule:codingCapsule}:{}),
        ...(capsuleIndex.length?{capsule_index:capsuleIndex}:{}),
        window_anchors:Array.isArray(args.window_anchors)
          ? args.window_anchors.slice(-16)
          : (existing?.window_anchors || []),
        work_tab_ids:dedupeNumbers(existing?.work_tab_ids,args.work_tab_ids,32),
        issued_mutations:capMutations(existing?.issued_mutations,args.issued_mutations,256),
        fault_history:dedupeFaults(existing?.fault_history,args.fault_history,64),
        created_at:existing?.created_at || now,
        updated_at:now,
        ...(cpFile?{checkpoint_file:cpFile,checkpoint_rev:cpRev}:{}),
        ...(checkpointDigest?{checkpoint_sha256:checkpointDigest}:(!stamp||sameStamp)&&existing?.checkpoint_sha256?{checkpoint_sha256:existing.checkpoint_sha256}:{}),
        ...(stamp?{client_payload_sha256:payloadDigest}:existing?.client_payload_sha256?{client_payload_sha256:existing.client_payload_sha256}:{}),
        ...((stamp || existing?.client_stamp)?{client_stamp:stamp || existing.client_stamp}:{})
      };
      const dir=runDir(runId);
      if (checkpoint) {
        for(const id of new Set(args.image_ids||[]))await stat(imagePath(runId,id));
        await writeCheckpoint(runId,cpFile,checkpoint,checkpointRef);
      }
      const summaryMd=await saveManifestAndSummary(next);
      if (checkpoint) await pruneOldCheckpoints(dir,cpFile);
      await touchOwnerHeartbeat(runId,args.run_owner);
      return {ok:true,manifest:next,summary_md:summaryMd};
    });
  }

  async function get(args={},alreadyLocked=false) {
    const runId=assertRunId(args.run_id);
    const load=async()=>{
      const manifest=await readManifest(runId);
      if (!manifest) return {ok:false,phase:'not_found',run_id:runId};
      const tailLimit=Number.isInteger(args.tail_lines)?Math.min(200,Math.max(0,args.tail_lines)):20;
      const journal=tailLimit?await readJournalTail(runId,tailLimit):[];
      let summaryMd='';
      try {summaryMd=await readFile(join(runDir(runId),'summary.md'),'utf8');}
      catch {summaryMd=renderSummaryMarkdown(manifest,journal);}
      if(!manifest.plan_format)summaryMd=renderSummaryMarkdown(manifest,journal);
      let checkpoint,checkpointRef;
      if(args.include_checkpoint&&!manifest.closed_at){
        const candidates=[];
        if (typeof manifest.checkpoint_file==='string' && CHECKPOINT_FILE_RE.test(manifest.checkpoint_file)) {
          candidates.push(manifest.checkpoint_file);
        } else if (Number.isInteger(manifest.checkpoint_rev) && manifest.checkpoint_rev>0) {
          candidates.push(`checkpoint-${manifest.checkpoint_rev}.json`);
        }
        if (!candidates.includes('checkpoint.json')) candidates.push('checkpoint.json');
        for (const candidate of candidates) {
          try {
            const saved=JSON.parse(await readFile(join(runDir(runId),candidate),'utf8'));
            const stamp=clientStamp(saved), committed=manifest.client_stamp;
            if (saved?.runId===runId && (!committed || stamp?.token===committed.token &&
                stamp.saveRevision===committed.saveRevision)) {
              if(saved.checkpoint_format===2 && saved.checkpoint_ref){
                if(args.prefer_refs)checkpointRef=saved.checkpoint_ref;
                else checkpoint=JSON.parse(await readRef(runId,saved.checkpoint_ref));
              }else if(args.prefer_refs&&Buffer.byteLength(JSON.stringify(saved))>80*1024){
                checkpointRef=await storeText(runId,JSON.stringify(saved));
              }else checkpoint=saved;
              break;
            }
          } catch(error) {if(error.code!=='ENOENT' && !(error instanceof SyntaxError)) throw error;}
        }
      }
      if(checkpoint && !args.prefer_refs)checkpoint=await expandCheckpoint(runId,checkpoint);
      return {ok:true,manifest,summary_md:summaryMd,journal,...(checkpoint?{checkpoint}:{}),...(checkpointRef?{checkpoint_ref:checkpointRef}:{})};
    };
    // P1-39: Serialize include_checkpoint reads under withLock so concurrent upsert()
    // cannot prune the previous checkpoint-<rev>.json mid-read.
    return args.include_checkpoint&&!alreadyLocked ? withLock(runId,load) : load();
  }

  async function append(args={},fromClient=false) {
    const runId=assertRunId(args.run_id);
    return withLock(runId,async()=>{
      if(fromClient){const owned=await checkOwner(runId,args.run_owner);if(!owned.ok)return owned;}
      const now=Date.now();
      let manifest=await readManifest(runId);
      if (manifest?.closed_at) {
        return {ok:false,closed:true,error:'run_closed',run_id:runId,manifest};
      }
      if (!manifest) {
        manifest={
          run_id:runId,revision:1,account_scope:args.account_scope || 'default',
          chat_routes:args.chat_route?[args.chat_route]:[],project_root:args.project_root || null,
          intent:args.intent || '',phase:'running',round:args.round ?? 0,progress_watermark:'',
          plan:[],pinned_artifacts:[],pinned_spills:[],pinned_tickets:[],active_watches:[],
          active_pty_sessions:[],window_anchors:[],work_tab_ids:[],issued_mutations:{},fault_history:[],
          created_at:now,updated_at:now
        };
      } else {
        manifest.revision=(manifest.revision || 0)+1;
        manifest.updated_at=now;
      }
      if (Number.isInteger(args.round)) manifest.round=args.round;
      if (typeof args.progress_watermark==='string' || (args.progress_watermark && typeof args.progress_watermark==='object' && !Array.isArray(args.progress_watermark))) {
        manifest.progress_watermark=args.progress_watermark;
      }
      if (typeof args.phase==='string' && !manifest.paused_at) manifest.phase=args.phase;
      if (args.fault) manifest.fault_history=dedupeFaults(manifest.fault_history,[args.fault],64);
      const dir=runDir(runId);
      await mkdir(dir,{recursive:true});
      const entry={
        ts:now,
        kind:String(args.kind || 'progress').slice(0,48),
        round:manifest.round,
        summary:String(args.summary || '').slice(0,500),
        ...(args.data!==undefined?{data:args.data}:{})
      };
      await retryFs(()=>appendFile(join(dir,'journal.jsonl'),JSON.stringify(entry)+'\n','utf8'));
      const count=(appendCounts.get(runId) || 0)+1;
      appendCounts.set(runId,count);
      if (count%20===0) await compactJournalFile(dir);
      // P1-39: On tailCache miss, readJournalTail already includes the just-appended entry;
      // do not re-push by object identity or the entry is duplicated in summary.md.
      const nextTail=tailCache.has(runId)
        ? [...tailCache.get(runId),entry].slice(-12)
        : (await readJournalTail(runId,12)).slice(-12);
      tailCache.set(runId,nextTail);
      if (tailCache.size>64) tailCache.delete(tailCache.keys().next().value);
      const summaryMd=await saveManifestAndSummary(manifest,nextTail);
      await touchOwnerHeartbeat(runId,args.run_owner);
      return {ok:true,run_id:runId,revision:manifest.revision,entry,summary_md:summaryMd};
    });
  }

  async function compact(args={},fromClient=false) {
    const runId=assertRunId(args.run_id);
    return withLock(runId,async()=>{
      if(fromClient){const owned=await checkOwner(runId,args.run_owner);if(!owned.ok)return owned;}
      const manifest=await readManifest(runId);
      if (!manifest) return {ok:false,phase:'not_found',run_id:runId};
      if(manifest.closed_at)return {ok:false,closed:true,error:'run_closed',run_id:runId};
      const dir=runDir(runId);
      await compactJournalFile(dir);
      tailCache.delete(runId);
      manifest.revision=(manifest.revision || 0)+1;
      manifest.updated_at=Date.now();
      const summaryMd=await saveManifestAndSummary(manifest);
      return {ok:true,run_id:runId,revision:manifest.revision,summary_md:summaryMd,bytes:Buffer.byteLength(summaryMd,'utf8')};
    });
  }

  async function pin(args={},fromClient=false) {
    const runId=assertRunId(args.run_id);
    return withLock(runId,async()=>{
      if(fromClient){const owned=await checkOwner(runId,args.run_owner);if(!owned.ok)return owned;}
      const manifest=await readManifest(runId);
      if (!manifest) return {ok:false,phase:'not_found',run_id:runId};
      if (manifest.closed_at) return {ok:false,closed:true,error:'run_closed',run_id:runId,manifest};
      manifest.revision=(manifest.revision || 0)+1;
      manifest.updated_at=Date.now();
      if (args.spills) manifest.pinned_spills=dedupeStrings(manifest.pinned_spills,args.spills,256);
      if (args.artifacts) manifest.pinned_artifacts=dedupeStrings(manifest.pinned_artifacts,args.artifacts,128);
      if (args.tickets) manifest.pinned_tickets=dedupeStrings(manifest.pinned_tickets,args.tickets,128);
      if (args.watches) manifest.active_watches=dedupeStrings(manifest.active_watches,args.watches,64);
      if (args.pty_sessions) manifest.active_pty_sessions=dedupeStrings(manifest.active_pty_sessions,args.pty_sessions,32);
      if (args.work_tab_ids) manifest.work_tab_ids=dedupeNumbers(manifest.work_tab_ids,args.work_tab_ids,32);
      if (args.window_anchor && typeof args.window_anchor==='object') {
        const list=[...(manifest.window_anchors || [])].filter(a=>a.hwnd!==args.window_anchor.hwnd);
        list.push(args.window_anchor);
        manifest.window_anchors=list.slice(-16);
      }
      if (args.unpin_watch) manifest.active_watches=(manifest.active_watches || []).filter(id=>id!==args.unpin_watch);
      if (args.unpin_pty) manifest.active_pty_sessions=(manifest.active_pty_sessions || []).filter(id=>id!==args.unpin_pty);
      if (args.issued_mutations && typeof args.issued_mutations==='object' && !Array.isArray(args.issued_mutations)) {
        manifest.issued_mutations=capMutations(manifest.issued_mutations,args.issued_mutations,256);
      }
      if (args.active_skills) manifest.active_skills=normalizeActiveSkills(manifest.active_skills,args.active_skills,32);
      if (args.token_ledger) manifest.token_ledger=normalizeTokenLedger(manifest.token_ledger,args.token_ledger);
      if (args.working_memory) manifest.working_memory=normalizeWorkingMemory(manifest.working_memory,args.working_memory,{replace:args.working_memory_replace===true});
      if (args.coding_capsule) manifest.coding_capsule=normalizeCodingCapsule(manifest.coding_capsule,args.coding_capsule,CODING_CAPSULE_MAX_BYTES);
      if (args.capsule_index || manifest.coding_capsule?.capsule_index) {
        const mergedIdx=normalizeCapsuleIndexList(manifest.capsule_index,args.capsule_index || manifest.coding_capsule?.capsule_index,8);
        if (mergedIdx.length) manifest.capsule_index=mergedIdx;
      }
      const summaryMd=await saveManifestAndSummary(manifest);
      await touchOwnerHeartbeat(runId,args.run_owner);
      return {ok:true,manifest,summary_md:summaryMd};
    });
  }

  async function rebindRoute(args={}) {
    const runId=assertRunId(args.runId ?? args.run_id);
    const rawPrev=args.previousRoute ?? args.previous_route ?? null;
    const rawNext=args.newRoute ?? args.new_route ?? args.chat_route ?? null;
    const newRoute=typeof rawNext==='string'?rawNext.trim().slice(0,240):'';
    if (!newRoute) throw Error('rebind_route 需要有效的 newRoute');
    const previousRoute=typeof rawPrev==='string' && rawPrev.trim()?rawPrev.trim().slice(0,240):null;
    const rawTab=args.newTabId ?? args.new_tab_id ?? args.chat_tab_id;
    const newTabId=Number.isInteger(rawTab)?rawTab:null;
    const rawInst=args.browserInstance ?? args.browser_instance ?? null;
    const browserInstance=typeof rawInst==='string' && /^[a-z0-9][a-z0-9._:-]{1,95}$/i.test(rawInst.trim())
      ? rawInst.trim().toLowerCase() : null;

    const lockedResult=await withLock(runId,async()=>{
      const owned=await checkOwner(runId,args.run_owner);
      if (!owned.ok) return owned;
      const manifest=await readManifest(runId);
      if (!manifest) return {ok:false,phase:'not_found',run_id:runId};
      if (manifest.closed_at || TERMINAL_PHASES.has(manifest.phase)) {
        return {ok:false,closed:true,error:'run_closed',run_id:runId,manifest};
      }
      const prior=previousRoute || manifest.active_route || (Array.isArray(manifest.chat_routes) && manifest.chat_routes.length?manifest.chat_routes[manifest.chat_routes.length-1]:null);
      manifest.active_route=newRoute;
      manifest.chat_routes=dedupeStrings(manifest.chat_routes,[...(prior?[prior]:[]),newRoute],32);
      if (newTabId!==null) manifest.active_tab_id=newTabId;
      if (browserInstance) manifest.browser_instance=browserInstance;
      manifest.revision=(manifest.revision || 0)+1;
      manifest.route_revision=Math.max(manifest.revision,(Number.isSafeInteger(manifest.route_revision)?manifest.route_revision:0)+1);
      manifest.updated_at=Date.now();
      let promotedCpFile=null;
      if (!isDraftRoute(newRoute) && (manifest.checkpoint_file || manifest.checkpoint_rev)) {
        const existingCpRes=await get({run_id:runId,include_checkpoint:true,tail_lines:0},true).catch(()=>null);
        const cp=existingCpRes?.checkpoint;
        if (cp && cp.runId===runId && isDraftRoute(cp.route) && routeFamily(cp.route)===routeFamily(newRoute)) {
          const promoted={
            ...cp,
            route:newRoute,
            chatRoutes:dedupeStrings(cp.chatRoutes,[cp.route,...(prior?[prior]:[]),newRoute],32)
          };
          const cpText=JSON.stringify(promoted);
          const cpFile=`checkpoint-${manifest.revision}.json`;
          await writeCheckpoint(runId,cpFile,promoted);
          manifest.checkpoint_file=cpFile;
          manifest.checkpoint_rev=manifest.revision;
          manifest.checkpoint_sha256=sha256Text(cpText);
          promotedCpFile=cpFile;
        }
      }
      const summaryMd=await saveManifestAndSummary(manifest);
      if (promotedCpFile) await pruneOldCheckpoints(runDir(runId),promotedCpFile);
      await touchOwnerHeartbeat(runId,args.run_owner);
      // B-03: Synchronously propagate monotonic route_revision to watchEngine while still inside withLock(runId).
      let watchUpdate=null;
      if (typeof onRebindRun==='function') {
        watchUpdate=await Promise.resolve(onRebindRun({
          runId,
          previousRoute:prior,
          newRoute,
          newTabId,
          browserInstance:manifest.browser_instance || browserInstance,
          revision:manifest.route_revision,
          route_revision:manifest.route_revision
        })).catch(()=>null);
      } else if (watchEngine && typeof watchEngine.rebindRun==='function') {
        watchUpdate=await Promise.resolve(
          watchEngine.rebindRun(runId,newRoute,newTabId,manifest.browser_instance || browserInstance,{revision:manifest.route_revision})
        ).catch(()=>null);
      }
      return {
        ok:true,
        run_id:runId,
        previous_route:prior,
        active_route:newRoute,
        active_tab_id:manifest.active_tab_id ?? null,
        ...(manifest.browser_instance?{browser_instance:manifest.browser_instance}:{}),
        chat_routes:manifest.chat_routes,
        revision:manifest.revision,
        route_revision:manifest.route_revision,
        manifest,
        summary_md:summaryMd,
        ...(watchUpdate?{watches:watchUpdate}:{})
      };
    });
    return lockedResult;
  }

  async function activeRoute(runId) {
    try {
      const m=await readManifest(runId);
      if (!m) return null;
      const route=m.active_route || (Array.isArray(m.chat_routes) && m.chat_routes.length?m.chat_routes[m.chat_routes.length-1]:null);
      return {
        run_id:m.run_id,
        active_route:route,
        active_tab_id:Number.isInteger(m.active_tab_id)?m.active_tab_id:null,
        browser_instance:m.browser_instance || null,
        chat_routes:m.chat_routes || [],
        revision:m.revision || 0,
        route_revision:Number.isSafeInteger(m.route_revision)?m.route_revision:(m.revision || 0),
        updated_at:m.updated_at || 0
      };
    } catch {return null;}
  }

  function assertCapsuleId(capsuleId) {
    if (typeof capsuleId!=='string' || !CAPSULE_ID_RE.test(capsuleId) || capsuleId.endsWith('.')) {
      throw Error('capsule_id 无效（仅支持 1-64 位字母数字._-）');
    }
    return capsuleId;
  }

  function capsulePath(runId,capsuleId) {
    return join(runDir(runId),`capsule-${assertCapsuleId(capsuleId)}.json`);
  }

  async function capsuleSave(args={}) {
    const rawRunId=args.runId ?? args.run_id ?? '_detached';
    const runId=assertRunId(String(rawRunId));
    const rawCapId=args.capsuleId ?? args.capsule_id ?? null;
    const capsuleId=rawCapId?assertCapsuleId(String(rawCapId)):('cap_'+randomUUID().replace(/-/g,'').slice(0,16));
    const capsule=args.capsule;
    if (capsule===undefined || capsule===null) throw Error('capsule_save 缺少 capsule 数据');
    const serializedCapsule=JSON.stringify(capsule);
    const bytes=Buffer.byteLength(serializedCapsule,'utf8');
    if (bytes>DISK_CAPSULE_MAX_BYTES) throw Error('capsule 超出磁盘胶囊最大容量(4MB)');
    const sha256=sha256Text(serializedCapsule);
    const topic=String(args.topic ?? capsule?.goal ?? capsule?.intent ?? '').replace(/\s+/g,' ').trim().slice(0,120);
    const record={
      capsule_id:capsuleId,
      run_id:runId,
      saved_at:Date.now(),
      ...(topic?{topic}:{}),
      bytes,
      sha256,
      capsule
    };
    const file=capsulePath(runId,capsuleId);
    await writeAtomic(file,JSON.stringify(record),{sync:true});
    return {ok:true,run_id:runId,capsule_id:capsuleId,bytes,sha256,path:file,...(topic?{topic}:{})};
  }

  async function listCapsuleIndex(args={}) {
    const rawRunId=args.runId ?? args.run_id ?? '_detached';
    const runId=assertRunId(String(rawRunId));
    const dir=runDir(runId);
    let entries=[];
    try {entries=await readdir(dir,{withFileTypes:true});}
    catch(error) {
      if (error?.code==='ENOENT') return {ok:true,run_id:runId,capsules:[]};
      throw error;
    }
    const items=[];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.startsWith('capsule-') || !ent.name.endsWith('.json')) continue;
      try {
        const rec=JSON.parse(await retryFs(()=>readFile(join(dir,ent.name),'utf8')));
        const cid=String(rec?.capsule_id || ent.name.slice(8,-5));
        if (!CAPSULE_ID_RE.test(cid)) continue;
        const topic=String(rec?.topic ?? rec?.capsule?.goal ?? rec?.capsule?.intent ?? '').replace(/\s+/g,' ').trim().slice(0,96);
        items.push({
          capsule_id:cid,
          run_id:rec?.run_id || runId,
          ...(topic?{topic}:{}),
          saved_at:Number(rec?.saved_at) || 0,
          bytes:Number(rec?.bytes) || 0
        });
      } catch {}
    }
    items.sort((a,b)=>(b.saved_at || 0)-(a.saved_at || 0));
    const limit=Number.isInteger(args.limit) && args.limit>0 ? Math.min(32,args.limit) : 8;
    return {ok:true,run_id:runId,capsules:items.slice(0,limit)};
  }

  async function capsuleLoad(args={}) {
    const rawRunId=args.runId ?? args.run_id ?? '_detached';
    const runId=assertRunId(String(rawRunId));
    const capsuleId=assertCapsuleId(String(args.capsuleId ?? args.capsule_id ?? ''));
    const file=capsulePath(runId,capsuleId);
    let raw;
    try {raw=await retryFs(()=>readFile(file,'utf8'));}
    catch(error) {
      if (error.code==='ENOENT') return {ok:false,phase:'not_found',run_id:runId,capsule_id:capsuleId,error:'未找到该压缩胶囊'};
      throw error;
    }
    const rec=JSON.parse(raw);
    if (rec.sha256 && sha256Text(JSON.stringify(rec.capsule))!==rec.sha256) {
      throw Error('压缩胶囊完整性校验失败');
    }
    return {
      ok:true,
      run_id:rec.run_id || runId,
      capsule_id:rec.capsule_id || capsuleId,
      saved_at:rec.saved_at || null,
      bytes:rec.bytes ?? Buffer.byteLength(JSON.stringify(rec.capsule),'utf8'),
      sha256:rec.sha256 || null,
      capsule:rec.capsule
    };
  }

  async function setRunPauseState(args,paused) {
    const runId=assertRunId(args.run_id);
    return withLock(runId,async()=>{
      const owned=await checkOwner(runId,args.run_owner);
      if(!owned.ok)return owned;
      const manifest=await readManifest(runId);
      if(!manifest)return {ok:false,phase:'not_found',run_id:runId};
      if(manifest.closed_at || TERMINAL_PHASES.has(manifest.phase))return {ok:false,closed:true,error:'run_closed'};
      const promoted=canPromoteDraftRoute(manifest.active_route,args.chat_route);
      if(args.chat_route && manifest.active_route && args.chat_route!==manifest.active_route && !promoted)
        return {ok:false,stale:true,error:'route_mismatch'};
      if(args.expected_revision!==undefined && manifest.revision!==args.expected_revision)return {ok:false,error:'revision_conflict',revision:manifest.revision};
      let incoming=args.checkpoint_ref?JSON.parse(await readRef(runId,args.checkpoint_ref)):args.checkpoint;
      if(incoming && incoming.runId!==runId)throw Error('检查点不属于当前任务');
      if(incoming)incoming=await expandCheckpoint(runId,incoming);
      const stamp=clientStamp(incoming) || clientStamp(args.client_stamp);
      const prior=manifest.client_stamp;
      if(isOlderStamp(stamp,prior))return {ok:true,stale:true,manifest};
      if(stamp && prior && stamp.token!==prior.token && stamp.startedAt===prior.startedAt)return {ok:false,error:'checkpoint_revision_conflict',revision:manifest.revision};
      const phase=paused?'paused_user':'responses';
      const incomingQueue=args.pending_user_queue ?? args.pendingUserQueue;
      const digest=stamp?sha256Text(JSON.stringify([phase,incoming??null,incomingQueue??null])):null;
      const hook=paused?onPauseRun:onResumeRun;
      if(stamp && prior && stamp.token===prior.token && stamp.saveRevision===prior.saveRevision && manifest.client_payload_sha256){
        if(digest!==manifest.client_payload_sha256)return {ok:false,error:'checkpoint_revision_conflict',revision:manifest.revision};
        if(!promoted){
          await hook?.(runId,args,manifest);
          return {ok:true,replayed:true,manifest};
        }
      }
      const checkpoint=incoming || (await get({run_id:runId,include_checkpoint:true,tail_lines:0},true)).checkpoint;
      const queue=incomingQueue ?? incoming?.pendingUserQueue ?? manifest.pending_user_queue ?? checkpoint?.pendingUserQueue ?? [];
      if(!Array.isArray(queue))throw Error('pending_user_queue 无效');
      const now=nowFn();
      if(promoted){
        manifest.chat_routes=dedupeStrings(manifest.chat_routes,[manifest.active_route,args.chat_route],32);
        manifest.active_route=args.chat_route;
      }
      manifest.revision++;
      manifest.phase=phase;
      manifest.updated_at=now;
      manifest.closed_at=null;
      manifest.paused_at=paused?(manifest.paused_at ?? now):null;
      manifest.pending_user_queue=queue;
      if(stamp){
        manifest.client_stamp=stamp;
        manifest.client_payload_sha256=digest;
      }else delete manifest.client_payload_sha256;
      if(checkpoint){
        const next={...checkpoint,...stamp,phase,stopped:false,pendingUserQueue:queue,
          ...(promoted?{route:args.chat_route,chatRoutes:dedupeStrings(checkpoint.chatRoutes,manifest.chat_routes,32)}:{}),
          outcomePhase:paused?'paused_user':null,...(!paused?{userInterruptedRound:null}:{})};
        for(const id of new Set(args.image_ids||[]))await stat(imagePath(runId,id));
        manifest.checkpoint_rev=manifest.revision;
        manifest.checkpoint_file=`checkpoint-${manifest.revision}.json`;
        manifest.checkpoint_sha256=sha256Text(JSON.stringify(next));
        await writeCheckpoint(runId,manifest.checkpoint_file,next);
      }
      const summaryMd=await saveManifestAndSummary(manifest);
      if(checkpoint)await pruneOldCheckpoints(runDir(runId),manifest.checkpoint_file);
      await touchOwnerHeartbeat(runId,args.run_owner);
      await hook?.(runId,args,manifest);
      return {ok:true,manifest,summary_md:summaryMd};
    });
  }
  const pauseRun=args=>setRunPauseState(args,true);
  const resumeRun=args=>setRunPauseState(args,false);

  async function closeRun(args={}) {
    const runId=assertRunId(args.run_id);
    const result=await withLock(runId,async()=>{
      const now=Date.now();
      let manifest=await readManifest(runId);
      const ownerCheck=await checkOwner(runId,args.run_owner);
      if(!ownerCheck.ok)return ownerCheck;
      if (!manifest) {
        if(!clientStamp(args.client_stamp))return {ok:false,phase:'not_found',run_id:runId};
        manifest={run_id:runId,created_at:now,revision:0,chat_routes:args.chat_routes||[],intent:args.intent||''};
      }
      const requestedPhase=args.phase ?? args.status;
      if (manifest.closed_at) return {ok:true,closed:true,manifest};
      if(args.expected_revision!==undefined&&manifest.revision!==args.expected_revision)return {ok:false,error:'revision_conflict',revision:manifest.revision};
      const stamp=clientStamp(args.client_stamp);
      if (isOlderStamp(stamp,manifest.client_stamp)) return {ok:true,stale:true,manifest};
      if(args.run_owner&&manifest.client_stamp&&(!stamp||stamp.token===manifest.client_stamp.token&&stamp.saveRevision===manifest.client_stamp.saveRevision))
        return {ok:false,error:'checkpoint_revision_conflict',revision:manifest.revision};
      if(manifest.client_stamp&&stamp&&stamp.token!==manifest.client_stamp.token&&stamp.startedAt===manifest.client_stamp.startedAt)
        return {ok:false,error:'checkpoint_revision_conflict',revision:manifest.revision};
      if (stamp) manifest.client_stamp=stamp;
      manifest.revision=(manifest.revision || 0)+1;
      manifest.phase=TERMINAL_PHASES.has(requestedPhase)?requestedPhase:'completed';
      manifest.closed_at=now;
      manifest.updated_at=now;
      if(args.notify_success===true&&stamp?.token&&['completed','answered'].includes(requestedPhase)){
        manifest.success_notice={id:runId+':completed',turn_token:stamp.token,phase:manifest.phase};
      }
      manifest.active_watches=[];
      const summaryMd=await saveManifestAndSummary(manifest);
      tailCache.delete(runId);
      appendCounts.delete(runId);
      return {ok:true,manifest,summary_md:summaryMd};
    });
    if(result.ok&&!result.stale&&result.manifest?.closed_at&&['cancelled','stopped'].includes(result.manifest.phase)&&onCancelRun){
      await onCancelRun(runId,args,result.manifest);
    }
    return result;
  }

  async function listActive(args={},onPaused=null) {
    const base=rootDir();
    let entries=[];
    try {entries=await readdir(base,{withFileTypes:true});}
    catch(error) {if (error.code==='ENOENT') return {ok:true,runs:[]};throw error;}
    const runs=[];
    for (const ent of entries) {
      if (!ent.isDirectory() || !RUN_ID_RE.test(ent.name)) continue;
      const m=await readManifest(ent.name).catch(()=>null);
      if (!m) continue;
      if (!args.include_closed && (m.closed_at || TERMINAL_PHASES.has(m.phase))) continue;
      if (args.account_scope && m.account_scope && m.account_scope!==args.account_scope) continue;
      if (args.chat_route && !(m.chat_routes || []).includes(args.chat_route)) continue;
      if (!m.closed_at && m.phase==='paused_user')onPaused?.(m.run_id);
      runs.push({
        run_id:m.run_id,revision:m.revision,phase:m.phase,round:m.round,...(m.browser_instance?{browser_instance:m.browser_instance}:{}),
        ...(m.client_stamp?.token?{token:m.client_stamp.token}:{}),
        project_root:m.project_root,intent:String(m.intent || '').slice(0,180),
        active_route:m.active_route || (Array.isArray(m.chat_routes) && m.chat_routes.length?m.chat_routes[m.chat_routes.length-1]:null),
        chat_routes:m.chat_routes || [],active_watches:m.active_watches || [],
        ...(m.active_skills?.length?{active_skills:m.active_skills}:{}),
        updated_at:m.updated_at,created_at:m.created_at
      });
    }
    runs.sort((a,b)=>(b.updated_at || 0)-(a.updated_at || 0));
    return {ok:true,runs:runs.slice(0,64)};
  }

  async function collectPinnedIds(now=Date.now()) {
    const base=rootDir();
    const pinned={
      runs:new Set(),invalidRuns:new Set(),spills:new Set(),watches:new Set(),
      artifacts:new Set(),tickets:new Set(),pty:new Set(),workTabs:new Set()
    };
    let entries=[];
    try {entries=await readdir(base,{withFileTypes:true});}
    catch(error) {
      // ENOENT means no .runs directory exists yet; any other I/O error MUST fail-closed (P1-39)!
      if (error?.code==='ENOENT') return pinned;
      throw error;
    }
    const recentCutoff=now-24*3600*1000;
    const abandonedCutoff=now-14*24*3600*1000;
    for (const ent of entries) {
      if (!ent.isDirectory() || !RUN_ID_RE.test(ent.name)) continue;
      let m;
      try {
        m=await readManifest(ent.name);
        if (!m) continue;
        const lists=['pinned_spills','active_watches','pinned_artifacts','pinned_tickets','active_pty_sessions','work_tab_ids'];
        if (m.run_id!==ent.name || lists.some(field=>m[field]!=null && !Array.isArray(m[field]))) {
          throw new TypeError('invalid_run_manifest');
        }
      } catch(error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError) && error.code!=='EISDIR') throw error;
        pinned.runs.add(ent.name);
        pinned.invalidRuns.add(ent.name);
        await recordAudit({tool:'state_gc',action:'collect_pinned_ids',outcome:'warning',
          error_code:'invalid_run_manifest',run_id:ent.name},stateDir?{env:{GEMINI_OFFICE_STATE:stateDir}}:{})
          .catch(()=>console.warn('[state_gc] invalid_run_manifest, run_ref='+sha256Text(ent.name).slice(0,24)));
        continue;
      }
      const ts=m.updated_at || m.created_at || 0;
      const keep=(!TERMINAL_PHASES.has(m.phase) && !m.closed_at && (m.phase==='paused_user' || ts>=abandonedCutoff)) || ts>=recentCutoff;
      if (!keep) continue;
      pinned.runs.add(m.run_id);
      for (const s of m.pinned_spills || []) pinned.spills.add(s);
      for (const w of m.active_watches || []) pinned.watches.add(w);
      for (const a of m.pinned_artifacts || []) pinned.artifacts.add(a);
      for (const t of m.pinned_tickets || []) pinned.tickets.add(t);
      for (const p of m.active_pty_sessions || []) pinned.pty.add(p);
      for (const tabId of m.work_tab_ids || []) {
        if (Number.isInteger(tabId)) pinned.workTabs.add(tabId);
      }
    }
    return pinned;
  }

  async function handle(args={}) {
    const action=String(args.action || 'get').trim();
    if (action==='acquire_owner') return acquireOwner(args);
    if (action==='renew_owner' || action==='heartbeat_owner') return renewOwner(args);
    if (action==='put_part') return putPart(args);
    if (action==='get_part') return getPart(args);
    if (action==='put_image') return putImage(args);
    if (action==='get_image') return {ok:true,...JSON.parse(await readFile(imagePath(args.run_id,args.id),'utf8'))};
    if (action==='upsert') return upsert(args);
    if (action==='get') return get(args);
    if (action==='append') return append(args,true);
    if (action==='compact') return compact(args,true);
    if (action==='pin') return pin(args,true);
    if (action==='rebind_route') return rebindRoute(args);
    if (action==='capsule_save') return capsuleSave(args);
    if (action==='capsule_load') return capsuleLoad(args);
    if (action==='capsule_index') return listCapsuleIndex(args);
    if (action==='close') return closeRun(args);
    if (action==='pause') return pauseRun(args);
    if (action==='resume') return resumeRun(args);
    if (action==='list_active') return listActive(args);
    throw Error('未知 run_journal 操作：'+action);
  }

  return {handle,upsert,get,append,compact,pin,rebindRoute,activeRoute,capsuleSave,capsuleLoad,listCapsuleIndex,closeRun,pauseRun,resumeRun,listActive,collectPinnedIds,acquireOwner,renewOwner,checkOwner,bindBrowserInstance,withRunLock:withLock,
    operationStatus,claimOperation,finishOperation,isClosed:async runId=>{
      const manifest=await readManifest(runId);
      return !!manifest?.closed_at||TERMINAL_PHASES.has(manifest?.phase);
    }};
}
