import {execFile,spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {existsSync,watch as fsWatch} from 'node:fs';
import {appendFile,mkdir,open,readdir,readFile,rename,stat,unlink} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {homedir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {managedPython,resolveDirectPython} from '../office/read-worker.mjs';
import {DEFAULT_WATCH_MS,MAX_WATCH_MS} from '../office/watch-options.mjs';
import {isCloudMetadataHost,isLanTargetAllowed,isLoopbackHost} from '../policy.mjs';
import {frame,pipeNameFor} from './executor-client.mjs';
import {recordAudit} from '../runtime-audit.mjs';

const execFileAsync=promisify(execFile);
const defaultRuntime=fileURLToPath(new URL('../',import.meta.url));

export const WATCH_KINDS=new Set([
  'download_http','download_fs','download_browser',
  'web_settle','window_settle',
  'pty_wait','pty_regex','process_wait','process_exit',
  'http_port_ready','file_change',
  'user_idle','composite','swarm_board'
]);
const TERMINAL_STATUSES=new Set(['settled','completed','needs_intervention','stalled','failed','cancelled','timed_out']);
const TEMP_DOWNLOAD_SUFFIXES=['.crdownload','.part','.tmp','.opdownload','.download','.!ut'];

function clampInt(val,fallback,min,max) {
  const n=Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min,Math.min(max,Math.round(n)));
}

function globToRegex(pattern) {
  if (!pattern || typeof pattern!=='string') return null;
  const escaped=pattern.replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.');
  return new RegExp('^'+escaped+'$','i');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes<=0) return '0 B';
  if (bytes<1024) return `${bytes} B`;
  if (bytes<1024*1024) return `${(bytes/1024).toFixed(1)} KB`;
  if (bytes<1024*1024*1024) return `${(bytes/(1024*1024)).toFixed(1)} MB`;
  return `${(bytes/(1024*1024*1024)).toFixed(2)} GB`;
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

async function writeAtomic(target,text,{fsync=true}={}) {
  const dir=join(target,'..');
  await mkdir(dir,{recursive:true});
  const tmp=target+'.'+randomUUID().slice(0,8)+'.tmp';
  try {
    const fh=await open(tmp,'wx',0o600);
    try {
      await fh.writeFile(text,'utf8');
      if (fsync) await fh.sync();
    } finally {await fh.close();}
    await retryFs(()=>rename(tmp,target));
  } finally {
    await unlink(tmp).catch(()=>{});
  }
}

async function killProcessTree(child) {
  const pid=child?.pid;
  if (!pid) return;
  try {
    await execFileAsync('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:2000});
  } catch {}
  try {child.kill();} catch {}
}

function normalizeBrowserInstance(value) {
  if (typeof value!=='string') return null;
  const trimmed=value.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(trimmed)) return trimmed;
  if (/^[a-z0-9][a-z0-9._:-]{1,95}$/i.test(trimmed)) return trimmed;
  return null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid<=0) return false;
  try {process.kill(pid,0);return true;}
  catch(error) {return error?.code==='EPERM';}
}

export function createWatchOrchestrator({
  stateDir=null,
  runtimeDir=defaultRuntime,
  eventsPipeName,
  workBrowser=null,
  windowProbe=null,
  windowReadText=null,
  windowClearSig=null,
  systemIdle=null,
  ptyPoll=null,
  readSwarmBoard=null,
  procStatus=null,
  processPoll=null,
  pidExitProbe=null,
  lanAllowlist=null,
  downloadsDir=null,
  webFetchScript=null,
  pythonPath=managedPython,
  heartbeatIntervalMs=20000,
  runJournal=null,
  pollIntervalScale=1
}={}) {
  const baseState=()=>stateDir || process.env.GEMINI_OFFICE_STATE || join(runtimeDir,'office-jobs');
  const watchesRoot=()=>join(baseState(),'.watches');
  const fetchScript=webFetchScript || join(runtimeDir,'office','web_fetch.py');
  const scaleMs=ms=>Math.max(20,Math.round(ms*pollIntervalScale));

  let seq=0;
  const watches=new Map(); // watch_id -> runtime entry
  const requestIndex=new Map(); // Lightweight lookup for requests in the retained watch records.
  const pendingStarts=new Map();
  let restoring;
  const eventHistory=[];   // ring buffer of last 500 compact async_job events
  const eventClients=new Set();
  const eventClientMeta=new Map(); // socket -> { browser_instance: string | null, buf: Buffer }
  const localListeners=new Set();
  const runBindings=new Map(); // run_id -> { chat_route, chat_tab_id, browser_instance, updated_at }
  const MAX_TERMINAL_IN_MEM=32;
  const MAX_REQUEST_INDEX=256;
  const MAX_EVENT_HISTORY=500;
  const STATE_CHECKPOINT_MS=10000;
  let pipeServer=null;
  let pipeServerPending=false;
  let pendingPipeSrv=null;
  let heartbeatTimer=null;
  let closing=false;
  let seqWriteChain=null,seqWriteNeeded=false,seqForceFsync=false,lastSeqFsyncAt=0;

  // P2-27: Retain terminal watch events when eventHistory reaches 500 by evicting
  // oldest non-terminal (progress/running) events first before touching terminal records.
  function pushEventHistory(ev) {
    eventHistory.push(ev);
    while (eventHistory.length>MAX_EVENT_HISTORY) {
      let dropIdx=-1;
      for (let i=0;i<eventHistory.length;i++) {
        if (!TERMINAL_STATUSES.has(eventHistory[i]?.status)) {
          dropIdx=i;
          break;
        }
      }
      if (dropIdx>=0) eventHistory.splice(dropIdx,1);
      else eventHistory.shift();
    }
  }

  const pipeName=eventsPipeName===undefined ? pipeNameFor(runtimeDir,'events') : eventsPipeName;

  function requestKey(spec,id) {
    if (spec.run_id) return JSON.stringify(['run',String(spec.run_id).trim().slice(0,80),id]);
    if (spec.chat_route) return JSON.stringify(['route',String(spec.chat_route).trim().slice(0,240),id]);
    if (spec.chat_session_id) return JSON.stringify(['chat',spec.chat_session_id,id]);
    return JSON.stringify(['unscoped',id]);
  }

  function indexRequest(record) {
    const id=record.request_id || record.spec?.request_id;
    if (!id) return;
    const key=requestKey({...record.spec,...record},id);
    const previous=requestIndex.get(key);
    if (!previous || record.started_at>previous.at ||
        (record.started_at===previous.at && record.watch_id>previous.id)) {
      requestIndex.set(key,{id:record.watch_id,at:record.started_at});
    }
  }

  function forgetRecord(record) {
    const entry=watches.get(record.watch_id);
    if (entry && !TERMINAL_STATUSES.has(entry.record.status)) return;
    watches.delete(record.watch_id);
    const id=record.request_id || record.spec?.request_id;
    if (!id) return;
    const key=requestKey({...record.spec,...record},id);
    if (requestIndex.get(key)?.id===record.watch_id) requestIndex.delete(key);
  }

  function compactEventResult(res,maxTextChars=8192) {
    if (!res || typeof res!=='object') return res;
    let out=res;
    for (const key of ['text','output_tail']) {
      if (typeof out[key]==='string' && out[key].length>maxTextChars) {
        if (out===res) out={...res};
        out[key]=out[key].slice(0,maxTextChars);
        out[key+'_truncated']=true;
        out[key+'_total_chars']=res[key].length;
      }
    }
    if (out.winner?.result && typeof out.winner.result==='object') {
      const cw=compactEventResult(out.winner.result,Math.floor(maxTextChars/2));
      if (cw!==out.winner.result) {
        if (out===res) out={...res};
        out.winner={...out.winner,result:cw};
      }
    }
    if (Array.isArray(out.children)) {
      let changed=false;
      const cc=out.children.map(ch=>{
        if (!ch?.result || typeof ch.result!=='object') return ch;
        const cr=compactEventResult(ch.result,Math.floor(maxTextChars/4));
        if (cr!==ch.result) {changed=true;return {...ch,result:cr};}
        return ch;
      });
      if (changed) {
        if (out===res) out={...res};
        out.children=cc;
      }
    }
    return out;
  }

  async function readWatchStateFromDisk(watchId) {
    if (typeof watchId!=='string' || !/^wt_[a-f0-9]{16}$/.test(watchId)) return null;
    try {
      return JSON.parse(await readFile(join(watchesRoot(),watchId,'state.json'),'utf8'));
    } catch {return null;}
  }

  function configureAutoExtend(entry) {
    const spec=entry.record.spec || {};
    const initialWindow=Math.max(1000,(entry.record.deadline_at-entry.record.started_at) || DEFAULT_WATCH_MS);
    entry.autoExtend=spec.auto_extend===true || (spec.auto_extend!==false && spec.max_wait_ms==null);
    entry.slideWindowMs=spec.extend_step_ms!=null
      ? clampInt(spec.extend_step_ms,Math.min(initialWindow,15*60*1000),500,MAX_WATCH_MS)
      : (spec.max_wait_ms==null ? 15*60*1000 : Math.min(initialWindow,15*60*1000));
    entry.slideThresholdMs=Math.max(400,Math.round(entry.slideWindowMs*0.5));
    entry.maxTotalWaitMs=Math.max(
      initialWindow,
      clampInt(spec.max_total_wait_ms,12*3600*1000,initialWindow,MAX_WATCH_MS)
    );
  }

  function maybeRenewDeadline(entry,now=Date.now()) {
    if (!entry?.autoExtend || TERMINAL_STATUSES.has(entry.record.status)) return false;
    const cap=(entry.record.started_at || now)+(entry.maxTotalWaitMs || DEFAULT_WATCH_MS);
    const remaining=(entry.record.deadline_at || now)-now;
    if (remaining<entry.slideThresholdMs && entry.record.deadline_at<cap) {
      const nextDeadline=Math.min(cap,Math.max(entry.record.deadline_at,now+entry.slideWindowMs));
      if (nextDeadline>entry.record.deadline_at) {
        entry.record.deadline_at=nextDeadline;
        entry.record.auto_extended_count=(entry.record.auto_extended_count || 0)+1;
        entry.record.updated_at=now;
        try {entry.rearmDeadline?.();} catch {}
        void persistWatchState(entry,{force:false});
        return true;
      }
    }
    return false;
  }

  function evictTerminalWatches() {
    const terminalEntries=[];
    for (const [id,entry] of watches) {
      if (TERMINAL_STATUSES.has(entry.record.status)) {
        terminalEntries.push([id,entry.record.finished_at || entry.record.updated_at || 0]);
      }
    }
    if (terminalEntries.length>MAX_TERMINAL_IN_MEM) {
      terminalEntries.sort((a,b)=>a[1]-b[1]);
      const toDrop=terminalEntries.length-MAX_TERMINAL_IN_MEM;
      for (let i=0;i<toDrop;i++) {
        const dropId=terminalEntries[i][0];
        const dropped=watches.get(dropId);
        watches.delete(dropId);
        try {dropped?.resolveDone?.(dropped.record);} catch {}
      }
    }
    // Bound requestIndex to prevent unbounded growth (evicted entries remain findable via disk fallback).
    if (requestIndex.size>MAX_REQUEST_INDEX) {
      const candidates=[];
      for (const [k,v] of requestIndex) {
        const live=watches.get(v.id);
        if (!live || TERMINAL_STATUSES.has(live.record.status)) {
          candidates.push([k,v.at || 0]);
        }
      }
      candidates.sort((a,b)=>a[1]-b[1]);
      const excess=requestIndex.size-MAX_REQUEST_INDEX;
      for (let i=0;i<Math.min(excess,candidates.length);i++) {
        requestIndex.delete(candidates[i][0]);
      }
    }
  }

  function activeCount() {
    let n=0;
    for (const w of watches.values()) {
      if (!TERMINAL_STATUSES.has(w.record.status)) n++;
    }
    return n;
  }

  function activeWatchIds() {
    const out=[];
    for (const w of watches.values()) {
      if (!TERMINAL_STATUSES.has(w.record.status)) out.push(w.record.watch_id);
    }
    return out;
  }

  const MAX_EVENT_CLIENT_BUFFER=1024*1024;
  function broadcastFrame(payload) {
    const evName=typeof payload?.event==='string'?payload.event:'';
    const isGlobalEvent=payload?.event==='workspace_changed' || payload?.event==='stop_state_changed' || payload?.event==='reload_extension';
    const isSwarmEvent=evName.startsWith('swarm_');
    const targetInstance=isGlobalEvent?null:normalizeBrowserInstance(payload?.browser_instance);
    let raw;
    try {raw=frame(payload);}
    catch {
      try {
        raw=frame(isGlobalEvent?{
          event:evName || 'workspace_changed',
          ...(payload?.rev!==undefined?{rev:payload.rev}:{}),
          ...(payload?.source_instance!==undefined?{source_instance:payload.source_instance}:{}),
          ...(payload?.version!==undefined?{version:payload.version}:{}),
          ...(payload?.update_request!==undefined?{update_request:payload.update_request}:{}),
          ...(payload?.browser_brand!==undefined?{browser_brand:payload.browser_brand}:{}),
          ts:payload?.ts || Date.now()
        }:(isSwarmEvent?{
          event:evName,
          swarm_id:payload?.swarm_id ?? null,
          ...(payload?.agent_id?{agent_id:payload.agent_id}:{}),
          ...(payload?.worker_name?{worker_name:payload.worker_name}:{}),
          ...(payload?.name?{name:payload.name}:{}),
          ...(Number.isInteger(payload?.tab_id)?{tab_id:payload.tab_id}:{}),
          ...(targetInstance?{browser_instance:targetInstance}:{}),
          truncated_for_ipc:true,
          ts:payload?.ts || Date.now()
        }:{
          event:evName || 'async_job',
          seq:payload?.seq,
          watch_id:payload?.watch_id,
          kind:payload?.kind,
          status:payload?.status,
          run_id:payload?.run_id ?? null,
          chat_route:payload?.chat_route ?? null,
          ...(targetInstance?{browser_instance:targetInstance}:{}),
          progress:payload?.progress ? {summary:String(payload.progress.summary || '').slice(0,240),elapsed_ms:payload.progress.elapsed_ms} : {},
          result:payload?.result ? {ok:Boolean(payload.result.ok),truncated_for_ipc:true} : null,
          ts:payload?.ts || Date.now()
        }));
      } catch {return;}
    }
    const liveSockets=[];
    for (const socket of eventClients) {
      if (socket.destroyed || !socket.writable) {
        eventClients.delete(socket);
        eventClientMeta.delete(socket);
        continue;
      }
      liveSockets.push(socket);
    }
    let targets=liveSockets;
    if (isSwarmEvent && !targetInstance) {
      // C04/C06 strict unicast: never broadcast swarm_* events across browser instances without browser_instance.
      targets=[];
    } else if (targetInstance) {
      const matched=[];
      for (const socket of liveSockets) {
        const clientInst=eventClientMeta.get(socket)?.browser_instance || null;
        if (clientInst===targetInstance) matched.push(socket);
      }
      // B-11: Never fall back to unregistered sockets; missed events stay in eventHistory for subscribe(since_seq).
      targets=matched;
    }
    for (const socket of targets) {
      if ((socket.writableLength || 0)+raw.length>MAX_EVENT_CLIENT_BUFFER) {
        eventClients.delete(socket);
        eventClientMeta.delete(socket);
        void recordAudit({event_type:'event_client_backpressure_disconnect',tool:'watch.events',outcome:'disconnected'},
          {env:{GEMINI_OFFICE_STATE:baseState()}}).catch(()=>{});
        try {socket.destroy();} catch {}
        continue;
      }
      try {socket.write(raw);} catch {
        eventClients.delete(socket);
        eventClientMeta.delete(socket);
      }
    }
  }

  function syncHeartbeatTimer() {
    const count=activeCount();
    if (count>0 && !heartbeatTimer && !closing) {
      heartbeatTimer=setInterval(()=>{
        const nowActive=activeCount();
        if (nowActive<=0) {
          clearInterval(heartbeatTimer);
          heartbeatTimer=null;
          return;
        }
        broadcastFrame({event:'heartbeat',seq,active_watches:nowActive,ts:Date.now()});
      },Math.max(100,heartbeatIntervalMs));
      heartbeatTimer.unref?.();
    } else if (count===0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer=null;
    }
  }

  function startPipeServer() {
    if (!pipeName || pipeServer || pipeServerPending || closing) return;
    const pipePath='\\\\.\\pipe\\'+pipeName;
    const srv=net.createServer(socket=>{
      eventClients.add(socket);
      const clientState={browser_instance:null,buf:Buffer.alloc(0)};
      eventClientMeta.set(socket,clientState);
      const cleanup=()=>{
        eventClients.delete(socket);
        eventClientMeta.delete(socket);
      };
      socket.on('data',chunk=>{
        try {
          if (!chunk || !chunk.length) return;
          if (clientState.buf.length+chunk.length>65536) {
            clientState.buf=Buffer.alloc(0);
            return;
          }
          clientState.buf=clientState.buf.length?Buffer.concat([clientState.buf,chunk]):Buffer.from(chunk);
          while (clientState.buf.length>=4) {
            const len=clientState.buf.readUInt32LE(0);
            if (len===0 || len>65536) {
              clientState.buf=Buffer.alloc(0);
              return;
            }
            if (clientState.buf.length<4+len) break;
            const text=clientState.buf.subarray(4,4+len).toString('utf8');
            clientState.buf=clientState.buf.subarray(4+len);
            let msg=null;
            try {msg=JSON.parse(text);} catch {}
            if (msg && typeof msg==='object') {
              const inst=normalizeBrowserInstance(msg.browser_instance || msg._browser_instance);
              if (inst) {
                clientState.browser_instance=inst;
                if(msg.event==='hello'&&clientState.helloInstance!==inst){
                  clientState.helloInstance=inst;
                  const since=Number.isSafeInteger(msg.since_seq)&&msg.since_seq>=0?msg.since_seq:0;
                  socket.write(frame({event:'event_pipe_resumed',browser_instance:inst,since_seq:since}));
                }
              }
            }
          }
        } catch {}
      });
      socket.on('error',cleanup);
      socket.on('close',cleanup);
      socket.on('end',cleanup);
    });
    pipeServerPending=true;
    pendingPipeSrv=srv;
    srv.once('listening',()=>{
      pipeServerPending=false;
      if (pendingPipeSrv===srv) pendingPipeSrv=null;
      if (closing) {
        try {srv.close();} catch {}
        return;
      }
      pipeServer=srv;
      srv.unref?.();
    });
    srv.on('error',()=>{
      pipeServerPending=false;
      if (pendingPipeSrv===srv) pendingPipeSrv=null;
      if (pipeServer===srv) pipeServer=null;
      try {srv.close();} catch {}
    });
    srv.on('close',()=>{
      pipeServerPending=false;
      if (pendingPipeSrv===srv) pendingPipeSrv=null;
      if (pipeServer===srv) pipeServer=null;
    });
    try {
      srv.listen(pipePath);
    } catch {
      pipeServerPending=false;
    }
  }

  function persistSeq({force=false}={}) {
    const now=Date.now();
    if (!force && now-lastSeqFsyncAt<STATE_CHECKPOINT_MS) return Promise.resolve();
    seqWriteNeeded=true;
    if (force) seqForceFsync=true;
    if (seqWriteChain) return seqWriteChain;
    seqWriteChain=(async()=>{
      while (seqWriteNeeded) {
        seqWriteNeeded=false;
        const doSync=seqForceFsync || (Date.now()-lastSeqFsyncAt>=STATE_CHECKPOINT_MS);
        seqForceFsync=false;
        const snapSeq=seq;
        try {
          await writeAtomic(join(watchesRoot(),'seq.json'),JSON.stringify({seq:snapSeq,updated_at:Date.now()}),{fsync:doSync});
          if (doSync) lastSeqFsyncAt=Date.now();
        } catch {}
      }
    })().finally(()=>{seqWriteChain=null;});
    return seqWriteChain;
  }

  async function persistWatchState(entryOrRecord,{force=true,fsync=true}={}) {
    const isEntry=Boolean(entryOrRecord && entryOrRecord.record);
    const record=isEntry?entryOrRecord.record:entryOrRecord;
    const now=Date.now();
    if (!force && isEntry && now-(entryOrRecord.lastStateSyncAt || 0)<STATE_CHECKPOINT_MS) return;
    const write=async()=>{
      try {
        const dir=join(watchesRoot(),record.watch_id);
        await writeAtomic(join(dir,'state.json'),JSON.stringify(record,null,2),{fsync});
        if (isEntry) entryOrRecord.lastStateSyncAt=Date.now();
      } catch {}
    };
    if (!isEntry) return write();
    // A slow cursor checkpoint must finish before a newer terminal record is published.
    const pending=entryOrRecord.stateWrite?entryOrRecord.stateWrite.then(write):write();
    entryOrRecord.stateWrite=pending;
    await pending;
    if (entryOrRecord.stateWrite===pending) entryOrRecord.stateWrite=null;
  }

  function broadcastEvent(payload) {
    if (!payload || typeof payload!=='object') return;
    if (pipeName && !pipeServer && !pipeServerPending && !closing) startPipeServer();
    const enriched={...payload,ts:payload.ts || Date.now()};
    broadcastFrame(enriched);
    for (const fn of localListeners) {
      try {fn(enriched);} catch {}
    }
  }

  async function rebindRun(runId,newRoute,newTabId=null,browserInstance=null,options=null) {
    const cleanRunId=typeof runId==='string'?runId.trim().slice(0,80):'';
    const cleanRoute=typeof newRoute==='string'?newRoute.trim().slice(0,240):'';
    if (!cleanRunId || !cleanRoute) {
      return {ok:false,error:'rebindRun 需要有效的 runId 与 newRoute',updated_watches:[]};
    }
    const cleanTab=Number.isInteger(newTabId)?newTabId:null;
    const normInst=normalizeBrowserInstance(browserInstance);
    const rawRev=typeof options==='number' ? options : (options?.route_revision ?? options?.revision);
    const incomingRev=Number.isSafeInteger(rawRev) && rawRev>=0 ? rawRev : null;
    const prev=runBindings.get(cleanRunId) || {};
    const prevRev=Number.isSafeInteger(prev.revision) ? prev.revision : null;
    // B-03: Reject out-of-order route rebinds whose monotonic revision regresses behind current binding.
    if (incomingRev!==null && prevRev!==null && (incomingRev<prevRev || (incomingRev===prevRev && prev.chat_route && cleanRoute!==prev.chat_route))) {
      return {
        ok:false,
        stale:true,
        rejected:true,
        error:'stale_route_revision',
        run_id:cleanRunId,
        revision:incomingRev,
        current_revision:prevRev,
        active_route:prev.chat_route || null,
        active_tab_id:prev.chat_tab_id ?? null,
        ...(prev.browser_instance?{browser_instance:prev.browser_instance}:{}),
        updated_watches:[]
      };
    }
    const nextRev=incomingRev!==null ? incomingRev : (prevRev ?? 0);
    const binding={
      chat_route:cleanRoute,
      chat_tab_id:cleanTab ?? prev.chat_tab_id ?? null,
      browser_instance:normInst || prev.browser_instance || null,
      revision:nextRev,
      updated_at:Math.max(Date.now(),(prev.updated_at || 0)+1)
    };
    runBindings.set(cleanRunId,binding);
    if (runBindings.size>256) runBindings.delete(runBindings.keys().next().value);
    const updatedWatches=[];
    for (const entry of watches.values()) {
      const rec=entry.record;
      if (rec.run_id!==cleanRunId || TERMINAL_STATUSES.has(rec.status)) continue;
      const recRev=Number.isSafeInteger(rec.route_revision) ? rec.route_revision : null;
      if (incomingRev!==null && recRev!==null && incomingRev<recRev) continue;
      rec.chat_route=cleanRoute;
      if (binding.chat_tab_id!==null) rec.chat_tab_id=binding.chat_tab_id;
      if (binding.browser_instance) rec.browser_instance=binding.browser_instance;
      if (incomingRev!==null) rec.route_revision=incomingRev;
      if (rec.spec && typeof rec.spec==='object') {
        rec.spec.chat_route=cleanRoute;
        if (binding.chat_tab_id!==null) rec.spec.chat_tab_id=binding.chat_tab_id;
        if (binding.browser_instance) rec.spec.browser_instance=binding.browser_instance;
      }
      rec.updated_at=Date.now();
      updatedWatches.push(rec.watch_id);
      await persistWatchState(entry,{force:true,fsync:true});
    }
    return {
      ok:true,
      run_id:cleanRunId,
      active_route:cleanRoute,
      active_tab_id:binding.chat_tab_id,
      ...(binding.browser_instance?{browser_instance:binding.browser_instance}:{}),
      ...(incomingRev!==null?{revision:incomingRev,route_revision:incomingRev}:{}),
      updated_watches:updatedWatches
    };
  }

  async function resolveActiveRunRouting(rec,checkJournal=false) {
    let chatRoute=rec.chat_route || null;
    let chatTabId=Number.isInteger(rec.chat_tab_id)?rec.chat_tab_id:(Number.isInteger(rec.spec?.chat_tab_id)?rec.spec.chat_tab_id:null);
    let browserInstance=normalizeBrowserInstance(rec.browser_instance || rec.spec?.browser_instance || rec.spec?._browser_instance);
    if (!rec.run_id) return {chatRoute,chatTabId,browserInstance};
    let bound=runBindings.get(rec.run_id) || null;
    if ((!bound || checkJournal) && runJournal && typeof runJournal.activeRoute==='function') {
      const fromJournal=await runJournal.activeRoute(rec.run_id).catch(()=>null);
      if (fromJournal?.active_route) {
        const journalRevRaw=fromJournal.route_revision ?? fromJournal.revision;
        const journalRev=Number.isSafeInteger(journalRevRaw)?journalRevRaw:null;
        const boundRev=Number.isSafeInteger(bound?.revision)?bound.revision:null;
        const journalTs=Number(fromJournal.updated_at || 0);
        const boundTs=Number(bound?.updated_at || 0);
        const newerByRev=journalRev!==null && (boundRev===null || journalRev>boundRev);
        const blockedByRev=journalRev!==null && boundRev!==null && journalRev<boundRev;
        if (!bound || newerByRev || (!blockedByRev && journalTs>boundTs)) {
          const journalInst=normalizeBrowserInstance(fromJournal.browser_instance);
          const journalTab=Number.isInteger(fromJournal.active_tab_id)?fromJournal.active_tab_id:null;
          bound={
            chat_route:fromJournal.active_route,
            chat_tab_id:journalTab ?? bound?.chat_tab_id ?? null,
            browser_instance:journalInst || bound?.browser_instance || null,
            ...(journalRev!==null?{revision:journalRev}:(boundRev!==null?{revision:boundRev}:{})),
            updated_at:journalTs || Date.now()
          };
          runBindings.set(rec.run_id,bound);
        }
      }
    }
    if (bound) {
      if (bound.chat_route) chatRoute=bound.chat_route;
      if (Number.isInteger(bound.chat_tab_id)) chatTabId=bound.chat_tab_id;
      if (bound.browser_instance) browserInstance=bound.browser_instance;
    }
    return {chatRoute,chatTabId,browserInstance};
  }

  async function emitEvent(entry,status,summary,progress,result=null,checkpoint=false) {
    const rec=entry.record;
    if (TERMINAL_STATUSES.has(rec.status)) return null;
    const now=Date.now();
    const isTerminal=TERMINAL_STATUSES.has(status);
    const isStart=!entry.startedEmitted && status==='running';
    if (isStart) entry.startedEmitted=true;
    rec.status=status;
    rec.updated_at=now;
    if (summary!==undefined) rec.summary=summary;
    if (progress!==undefined) rec.progress={...progress,elapsed_ms:now-rec.started_at};
    if (result!==null) rec.result=result;
    if (isTerminal) {
      rec.finished_at=now;
      delete rec.pty_cursor;
    }

    const routed=await resolveActiveRunRouting(rec,isTerminal);
    if (rec.status!==status) return null;
    rec.last_seq=++seq; // Assign in delivery order after asynchronous route resolution.
    if (routed.chatRoute) rec.chat_route=routed.chatRoute;
    if (routed.chatTabId!==null) rec.chat_tab_id=routed.chatTabId;
    if (routed.browserInstance) rec.browser_instance=routed.browserInstance;

    const fullResult=isTerminal?rec.result:null;
    const compactResult=fullResult?compactEventResult(fullResult):null;
    const browserInstance=routed.browserInstance;
    const isSwarmWatch=rec.kind==='swarm_board';
    const swarmAgentId=isSwarmWatch?(rec.spec?.agent_id || rec.spec?.worker_name || null):null;
    const ev={
      event:'async_job',
      seq,
      watch_id:rec.watch_id,
      kind:rec.kind,
      status:rec.status,
      run_id:rec.run_id || null,
      chat_route:routed.chatRoute || null,
      ...(routed.chatTabId!==null?{chat_tab_id:routed.chatTabId,...(isSwarmWatch?{tab_id:routed.chatTabId}:{})}:{}),
      ...(isSwarmWatch && rec.spec?.swarm_id?{swarm_id:rec.spec.swarm_id}:{}),
      ...(swarmAgentId?{agent_id:swarmAgentId,worker_name:swarmAgentId}:{}),
      ...(browserInstance?{browser_instance:browserInstance}:{}),
      progress:{summary:rec.summary || '',...(rec.progress || {}),elapsed_ms:now-rec.started_at},
      result:compactResult,
      ts:now
    };
    pushEventHistory(ev);
    broadcastFrame(ev);
    const localEv=fullResult!==compactResult?{...ev,result:fullResult}:ev;
    for (const fn of localListeners) {
      try {fn(localEv);} catch {}
    }
    try {
      const dir=join(watchesRoot(),rec.watch_id);
      await mkdir(dir,{recursive:true});
      await retryFs(()=>appendFile(join(dir,'events.jsonl'),JSON.stringify(ev)+'\n','utf8'));
    } catch {}
    const shouldCheckpoint=checkpoint || isStart || isTerminal || (now-(entry.lastStateSyncAt || 0)>=STATE_CHECKPOINT_MS);
    if (shouldCheckpoint) {
      await persistWatchState(entry,{force:true,fsync:true});
      // Coalesce start writes: state.json already durably stores last_seq (restored via Math.max),
      // so only force-fsync seq.json on terminal transitions or periodic checkpoints.
      void persistSeq({force:isTerminal});
    }
    if (isTerminal) {
      if (rec.run_id && runJournal) {
        void runJournal.pin({run_id:rec.run_id,unpin_watch:rec.watch_id}).catch(()=>{});
        void runJournal.append({
          run_id:rec.run_id,
          kind:'watch_'+status,
          summary:`[${rec.kind}] ${rec.summary || status}`,
          data:{watch_id:rec.watch_id,status,kind:rec.kind}
        }).catch(()=>{});
      }
      entry.resolveDone(rec);
      syncHeartbeatTimer();
      evictTerminalWatches();
    }
    return ev;
  }

  async function resolveFolderPath(folder) {
    const raw=String(folder || 'downloads:').trim();
    if (/^downloads:$/i.test(raw) || raw.toLowerCase()==='downloads') {
      if (typeof downloadsDir==='function') {
        const res=await downloadsDir();
        return typeof res==='string'?res:res?.path || join(homedir(),'Downloads');
      }
      return join(homedir(),'Downloads');
    }
    if (/^desktop:$/i.test(raw) || raw.toLowerCase()==='desktop') {
      return join(homedir(),'Desktop');
    }
    if (/^downloads:/i.test(raw)) {
      const base=await resolveFolderPath('downloads:');
      return join(base,raw.slice('downloads:'.length));
    }
    if (/^desktop:/i.test(raw)) {
      const base=await resolveFolderPath('desktop:');
      return join(base,raw.slice('desktop:'.length));
    }
    return resolve(raw);
  }

  async function canOpenNonExclusive(filePath) {
    let fh;
    try {
      fh=await open(filePath,'r');
      return true;
    } catch(error) {
      if (['EBUSY','EPERM','EACCES'].includes(error?.code)) return false;
      return false;
    } finally {
      if (fh) await fh.close().catch(()=>{});
    }
  }

  // ---- Individual Watch Runners ----

  function downloadNameMatches(name,pattern) {
    if (!pattern || pattern.test(name)) return true;
    const suffix=TEMP_DOWNLOAD_SUFFIXES.find(value=>name.toLowerCase().endsWith(value));
    return !!suffix && pattern.test(name.slice(0,-suffix.length));
  }

  async function snapshotDownloadFolder(record) {
    const folder=await resolveFolderPath(record.spec.folder || 'downloads:');
    let items;
    try {items=await readdir(folder,{withFileTypes:true});}
    catch (error) {if (error.code==='ENOENT' || error.code==='ENOTDIR') return;throw error;}
    const pattern=globToRegex(record.spec.filename_pattern || record.spec.filename);
    const baseline=new Map();
    for (const item of items) {
      if (!item.isFile() || !downloadNameMatches(item.name,pattern)) continue;
      const info=await stat(join(folder,item.name)).catch(error=>{if (error.code!=='ENOENT') throw error;});
      if (info) baseline.set(item.name,{size:info.size,mtimeMs:info.mtimeMs});
    }
    const snapshot=Object.fromEntries(baseline);
    if (baseline.size<=2000) record._baseline=snapshot;
    else {
      await writeAtomic(join(watchesRoot(),record.watch_id,'baseline.json'),JSON.stringify(snapshot));
      record._baseline_file=true;
    }
  }

  async function runDownloadFs(entry,signal) {
    const spec=entry.record.spec;
    const folder=await resolveFolderPath(spec.folder || 'downloads:');
    const folderInfo=await stat(folder).catch(()=>null);
    if (!folderInfo?.isDirectory()) {
      await emitEvent(entry,'failed',`监听目录不存在：${folder}`,{folder},{ok:false,error:'folder_not_found',folder});
      return;
    }
    const patternRe=globToRegex(spec.filename_pattern || spec.filename);
    const settleMs=clampInt(spec.settle_ms,2500,500,60000);
    const stallTimeoutMs=clampInt(spec.stall_timeout_ms,120000,2000,3600000);
    const startedAt=entry.record.started_at;

    const stored=entry.record._baseline_file
      ? JSON.parse(await readFile(join(watchesRoot(),entry.record.watch_id,'baseline.json'),'utf8'))
      : entry.record._baseline;
    const baseline=new Map(Object.entries(stored || {}));

    // Event-driven incremental filename queue driven by fs.watch (eliminates 600ms full-dir readdir storm).
    const dirtyNames=new Set();
    let needsFullScan=true;
    let watcherHealthy=false;
    let lastFullScanAt=0;
    const fallbackRescanMs=Math.max(scaleMs(1000),Math.min(10000,Math.max(settleMs*2,scaleMs(5000))));

    let wakeResolve=null,debounceTimer=null;
    const firePoke=()=>{
      debounceTimer=null;
      if (wakeResolve) {const fn=wakeResolve;wakeResolve=null;fn();}
    };
    const poke=()=>{
      if (debounceTimer) return;
      debounceTimer=setTimeout(firePoke,Math.min(120,scaleMs(120)));
      debounceTimer.unref?.();
    };
    let watcher=null;
    try {
      watcher=fsWatch(folder,{persistent:false},(_eventType,filename)=>{
        if (typeof filename==='string' && filename.trim()) {
          dirtyNames.add(filename);
        } else {
          needsFullScan=true;
        }
        poke();
      });
      watcher.on('error',()=>{
        watcherHealthy=false;
        needsFullScan=true;
        poke();
      });
      watcherHealthy=true;
    } catch {
      watcherHealthy=false;
    }

    let lastProgressEmit=0;
    // Per-file isolation (P1-35): unrelated .tmp files NEVER clear or starve another target file!
    const trackedTemps=new Map(); // cleanKey -> { name, cleanName, full, size, lastBytes, lastGrowthAt, mtimeMs }
    const stableSizes=new Map();  // filename -> { name, full, size, since, mtimeMs }

    const inspectFile=async(name,now)=>{
      const lower=name.toLowerCase();
      const tempSuffix=TEMP_DOWNLOAD_SUFFIXES.find(sfx=>lower.endsWith(sfx));
      const cleanName=tempSuffix?name.slice(0,-tempSuffix.length):name;
      if (patternRe && !patternRe.test(name) && !patternRe.test(cleanName)) return;
      const cleanKey=cleanName.toLowerCase();
      const full=join(folder,name);
      const info=await stat(full).catch(()=>null);
      if (!info?.isFile()) {
        if (tempSuffix) {
          const prev=trackedTemps.get(cleanKey);
          if (prev && prev.name===name) trackedTemps.delete(cleanKey);
        } else {
          stableSizes.delete(name);
        }
        return;
      }

      if (tempSuffix) {
        const prevTemp=baseline.get(name);
        const tempChanged=!prevTemp || info.size!==prevTemp.size || info.mtimeMs>prevTemp.mtimeMs+10;
        const tempFresh=!!stored || spec.include_existing || info.mtimeMs>=startedAt;
        if (tempChanged && tempFresh) {
          const existing=trackedTemps.get(cleanKey);
          const prevBytes=existing ? existing.lastBytes : -1;
          const grew=info.size>prevBytes;
          const changed=info.size!==prevBytes;
          if (grew) maybeRenewDeadline(entry,now);
          trackedTemps.set(cleanKey,{
            name,cleanName,full,size:info.size,
            lastBytes:info.size,
            lastGrowthAt:changed || !existing ? now : existing.lastGrowthAt,
            mtimeMs:info.mtimeMs
          });
          // Only invalidate settlement for THIS specific target file, never unrelated files!
          stableSizes.delete(cleanName);
        }
        return;
      }

      const prevBase=baseline.get(name);
      const isNew=!prevBase || info.mtimeMs>prevBase.mtimeMs+10 || info.size!==prevBase.size;
      if (isNew && (stored || info.mtimeMs>=startedAt || spec.include_existing)) {
        const prevStable=stableSizes.get(name);
        if (!prevStable || prevStable.size!==info.size) {
          maybeRenewDeadline(entry,now);
          stableSizes.set(name,{name,full,size:info.size,since:now,mtimeMs:info.mtimeMs});
        } else {
          prevStable.mtimeMs=info.mtimeMs;
        }
      }
    };

    try {
      while (!signal.aborted && Date.now()<entry.record.deadline_at) {
        const now=Date.now();
        const dueFullScan=needsFullScan || !watcherHealthy || (now-lastFullScanAt>=fallbackRescanMs);
        let namesToCheck;
        if (dueFullScan) {
          needsFullScan=false;
          lastFullScanAt=now;
          dirtyNames.clear();
          const allNames=await readdir(folder).catch(()=>[]);
          const present=new Set(allNames);
          for (const [k,t] of trackedTemps) if (!present.has(t.name)) trackedTemps.delete(k);
          for (const fname of [...stableSizes.keys()]) if (!present.has(fname)) stableSizes.delete(fname);
          namesToCheck=allNames;
        } else {
          const set=new Set(dirtyNames);
          dirtyNames.clear();
          for (const t of trackedTemps.values()) set.add(t.name);
          for (const fname of stableSizes.keys()) set.add(fname);
          namesToCheck=[...set];
        }

        for (const name of namesToCheck) {
          if (signal.aborted) break;
          await inspectFile(name,now);
        }
        if (signal.aborted) break;

        // 1. Check completed candidates first: ONLY blocked by a temp file matching THEIR OWN cleanName!
        const readyCandidates=[...stableSizes.values()]
          .filter(c=>!trackedTemps.has(c.name.toLowerCase()))
          .sort((a,b)=>b.mtimeMs-a.mtimeMs);
        let earliestSettleDue=Infinity;
        for (const cand of readyCandidates) {
          const elapsed=now-cand.since;
          if (elapsed>=settleMs) {
            const readable=await canOpenNonExclusive(cand.full);
            if (readable) {
              const result={
                ok:true,path:cand.full,filename:cand.name,
                bytes:cand.size,mtime_ms:cand.mtimeMs
              };
              await emitEvent(entry,'completed',`下载完成：${cand.name} (${formatBytes(cand.size)})`,{
                filename:cand.name,bytes_done:cand.size,bytes_total:cand.size
              },result);
              return;
            }
            earliestSettleDue=Math.min(earliestSettleDue,now+scaleMs(250));
          } else {
            earliestSettleDue=Math.min(earliestSettleDue,cand.since+settleMs);
            if (now-lastProgressEmit>=scaleMs(1200)) {
              lastProgressEmit=now;
              await emitEvent(entry,'progress',`文件已落盘，等待写入稳定：${cand.name} (${formatBytes(cand.size)})`,{
                filename:cand.name,bytes_done:cand.size,bytes_total:cand.size
              });
            }
          }
        }

        // 2. Track active temp downloads (emit progress & stall ONLY when no ready candidate completed).
        let earliestStallDue=Infinity;
        if (trackedTemps.size>0) {
          const temps=[...trackedTemps.values()].sort((a,b)=>b.mtimeMs-a.mtimeMs);
          for (const t of temps) {
            if (now-t.lastGrowthAt>=stallTimeoutMs) {
              // If another valid completed candidate is already settling, only fail on stall when no other candidate exists.
              if (readyCandidates.length===0) {
                await emitEvent(entry,'stalled',`下载停滞超过 ${Math.round(stallTimeoutMs/1000)}s：${t.cleanName}`,{
                  filename:t.cleanName,bytes_done:t.size,speed_bps:0
                },{ok:false,stalled:true,filename:t.cleanName,temp_path:t.full,bytes_done:t.size});
                return;
              }
            } else {
              earliestStallDue=Math.min(earliestStallDue,t.lastGrowthAt+stallTimeoutMs);
            }
          }
          const primaryTemp=temps[0];
          if (primaryTemp && now-lastProgressEmit>=scaleMs(1500)) {
            lastProgressEmit=now;
            const dt=Math.max(0.1,(now-startedAt)/1000);
            const speed=Math.round(primaryTemp.size/dt);
            await emitEvent(entry,'progress',`正在下载 ${primaryTemp.cleanName} (${formatBytes(primaryTemp.size)}, ${formatBytes(speed)}/s)`,{
              filename:primaryTemp.cleanName,bytes_done:primaryTemp.size,speed_bps:speed
            });
          }
        }

        // Event-driven wait: wake immediately on fs.watch event, or at next settle/stall/fallback boundary.
        if (dirtyNames.size>0 || needsFullScan) continue;
        const afterNow=Date.now();
        const deadlineRem=Math.max(20,entry.record.deadline_at-afterNow);
        const settleWait=Number.isFinite(earliestSettleDue)?Math.max(20,earliestSettleDue-afterNow):Infinity;
        const stallWait=Number.isFinite(earliestStallDue)?Math.max(50,Math.min(scaleMs(1500),earliestStallDue-afterNow)):Infinity;
        const baseWait=watcherHealthy ? fallbackRescanMs : scaleMs(600);
        const sleepMs=Math.max(20,Math.min(deadlineRem,settleWait,stallWait,baseWait));
        await Promise.race([
          new Promise(r=>{wakeResolve=r;}),
          delay(sleepMs,undefined,{signal}).catch(()=>{})
        ]);
        wakeResolve=null;
      }
      if (!signal.aborted) {
        await emitEvent(entry,'timed_out','等待文件下载超时',{folder},{ok:false,timed_out:true,folder});
      }
    } finally {
      if (debounceTimer) {clearTimeout(debounceTimer);debounceTimer=null;}
      try {watcher?.close();} catch {}
    }
  }

  async function runDownloadBrowser(entry,signal) {
    if (!workBrowser || typeof workBrowser.downloadSnapshot!=='function') {
      await emitEvent(entry,'failed','未配置工作浏览器下载监听',{}, {ok:false,error:'work_browser_unavailable'});
      return;
    }
    const spec=entry.record.spec;
    const tabId=spec.tab_id ?? null;
    const sessionId=spec.chat_session_id || spec.session_id || 'default';
    const patternRe=globToRegex(spec.filename_pattern || spec.filename);
    const stallTimeoutMs=clampInt(spec.stall_timeout_ms,120000,2000,3600000);
    const startedAt=entry.record.started_at;
    let lastBytes=-1,lastChangeAt=Date.now(),lastProgressEmit=0,trackedId=spec.download_id || null,consecutiveErrors=0;

    while (!signal.aborted && Date.now()<entry.record.deadline_at) {
      let snap;
      try {
        snap=await workBrowser.downloadSnapshot(tabId,sessionId);
        if (!snap || snap.ok===false) throw Error(snap?.error || 'download_snapshot_failed');
        consecutiveErrors=0;
      } catch(error) {
        consecutiveErrors++;
        if (consecutiveErrors>=4) {
          await emitEvent(entry,'failed',`监听浏览器下载失败：${error.message}`,{tab_id:tabId},{ok:false,error:error.message,tab_id:tabId});
          return;
        }
        await delay(scaleMs(800),undefined,{signal}).catch(()=>{});
        continue;
      }
      const list=Array.isArray(snap?.downloads)?snap.downloads:[];
      const matches=list.filter(d=>{
        if (trackedId) return d.id===trackedId;
        if (patternRe && !patternRe.test(d.filename || '')) return false;
        const ts=d.started_at || d.updated_at || startedAt;
        return ts>=startedAt-15000 || d.status==='downloading';
      });
      const item=matches[matches.length-1];
      if (item) {
        trackedId=item.id;
        const now=Date.now();
        if (item.status==='completed') {
          await emitEvent(entry,'completed',`浏览器下载完成：${item.filename} (${formatBytes(item.bytes || item.bytes_done || 0)})`,{
            filename:item.filename,bytes_done:item.bytes || item.bytes_done || 0,bytes_total:item.bytes || item.bytes_total || 0
          },{ok:true,...item});
          return;
        }
        if (item.status==='failed') {
          await emitEvent(entry,'failed',`浏览器下载失败：${item.filename}`,{filename:item.filename},{ok:false,...item});
          return;
        }
        const bytesDone=Number(item.bytes_done || 0);
        const bytesTotal=Number(item.bytes_total || 0);
        if (bytesDone!==lastBytes) {
          if (bytesDone>lastBytes) maybeRenewDeadline(entry,now);
          lastBytes=bytesDone;
          lastChangeAt=now;
        } else if (now-lastChangeAt>=stallTimeoutMs) {
          await emitEvent(entry,'stalled',`浏览器下载停滞：${item.filename}`,{
            filename:item.filename,bytes_done:bytesDone,bytes_total:bytesTotal
          },{ok:false,stalled:true,...item});
          return;
        }
        if (now-lastProgressEmit>=scaleMs(1500)) {
          lastProgressEmit=now;
          const pct=bytesTotal>0?` (${Math.min(100,Math.round(bytesDone*100/bytesTotal))}%)`:'';
          const spd=item.speed_bps?`, ${formatBytes(item.speed_bps)}/s`:'';
          await emitEvent(entry,'progress',`等待下载 ${item.filename}${pct} ${formatBytes(bytesDone)}${spd}`,{
            filename:item.filename,bytes_done:bytesDone,bytes_total:bytesTotal,speed_bps:item.speed_bps || 0
          });
        }
      }
      await delay(scaleMs(800),undefined,{signal}).catch(()=>{});
    }
    if (!signal.aborted) {
      await emitEvent(entry,'timed_out','等待浏览器下载超时',{tab_id:tabId},{ok:false,timed_out:true,tab_id:tabId});
    }
  }

  async function runDownloadHttp(entry,signal) {
    const spec=entry.record.spec;
    if (!spec.save_path || typeof spec.save_path!=='string' || !spec.save_path.trim()) {
      await emitEvent(entry,'failed','HTTP 下载需要提供目标保存路径 save_path',{},{ok:false,error:'missing_save_path'});
      return;
    }
    const watchDir=join(watchesRoot(),entry.record.watch_id);
    await mkdir(watchDir,{recursive:true});
    const progressFile=join(watchDir,'http-progress.json');
    const deadlineFile=join(watchDir,'http-deadline.json');
    const MAX_WEB_FETCH_TIMEOUT_SEC=14400; // matches web_fetch.py max_timeout for save_path
    const stallSec=Math.max(10,Math.min(3600,Math.round(clampInt(spec.stall_timeout_ms,120000,5000,3600000)/1000)));

    let finished=false,timedOut=false,deadlineTimer=null,activeChild=null;
    const writeDeadlineFile=()=>{
      void writeAtomic(deadlineFile,JSON.stringify({
        deadline_at:entry.record.deadline_at,
        extended_count:entry.record.extended_count || 0,
        updated_at:Date.now()
      }),{fsync:false}).catch(()=>{});
    };
    const rearmDeadline=()=>{
      clearTimeout(deadlineTimer);
      writeDeadlineFile();
      if (finished || signal.aborted) return;
      const waitMs=Math.min(0x7fffffff,Math.max(100,entry.record.deadline_at-Date.now()));
      deadlineTimer=setTimeout(()=>{
        if (finished || signal.aborted) return;
        if (Date.now()<entry.record.deadline_at) {rearmDeadline();return;}
        timedOut=true;
        if (activeChild) void killProcessTree(activeChild);
      },waitMs);
      deadlineTimer.unref?.();
    };
    entry.rearmDeadline=rearmDeadline;
    rearmDeadline();

    const onAbort=()=>{if (activeChild) void killProcessTree(activeChild);};
    signal.addEventListener('abort',onAbort,{once:true});

    let lastBytes=-1,lastEmit=0;
    const pollAbort=new AbortController();
    const pollLoop=(async()=>{
      while (!finished && !signal.aborted && !TERMINAL_STATUSES.has(entry.record.status)) {
        await delay(scaleMs(900),undefined,{signal:pollAbort.signal}).catch(()=>{});
        if (finished || signal.aborted || TERMINAL_STATUSES.has(entry.record.status)) break;
        try {
          const p=JSON.parse(await readFile(progressFile,'utf8'));
          if (finished || signal.aborted || TERMINAL_STATUSES.has(entry.record.status)) break;
          const now=Date.now();
          const done=Number(p.bytes_done || 0);
          const total=Number(p.bytes_total || 0);
          if (done>lastBytes) maybeRenewDeadline(entry,now);
          if (done!==lastBytes || now-lastEmit>=scaleMs(2000)) {
            lastBytes=done;lastEmit=now;
            const pct=total>0?` (${Math.min(100,Math.round(done*100/total))}%)`:'';
            const spd=p.speed_bps?`, ${formatBytes(p.speed_bps)}/s`:'';
            await emitEvent(entry,'progress',`HTTP 下载中${pct} ${formatBytes(done)}${spd}`,{
              phase:p.phase || 'downloading',bytes_done:done,bytes_total:total,speed_bps:p.speed_bps || 0,path:p.path || spec.save_path
            });
          }
        } catch {}
      }
    })();

    const py=resolveDirectPython(pythonPath);
    try {
      // P2-27: Pass full web_fetch ceiling (<=14400s) so extend() updates Node's deadlineTimer
      // without the child prematurely self-killing on an outdated initial max_wait_ms; if the
      // child still exits on its own timeout while entry.record.deadline_at was extended, resume cleanly.
      const maxAttempts=spec.resume!==false?6:1;
      for (let attempt=0;attempt<maxAttempts;attempt++) {
        if (signal.aborted || timedOut) break;
        const remainingMs=Math.max(1000,entry.record.deadline_at-Date.now());
        const childTimeoutSec=spec.resume!==false
          ? MAX_WEB_FETCH_TIMEOUT_SEC
          : Math.min(MAX_WEB_FETCH_TIMEOUT_SEC,Math.max(15,Math.round(Math.max(remainingMs,entry.maxTotalWaitMs || DEFAULT_WATCH_MS)/1000)));
        const payload={
          url:spec.url,
          method:spec.method || 'GET',
          ...(spec.headers?{headers:spec.headers}:{}),
          ...(spec.body!==undefined?{body:spec.body}:{}),
          save_path:spec.save_path,
          overwrite:spec.overwrite===true,
          resume:spec.resume!==false,
          progress_file:progressFile,
          deadline_file:deadlineFile,
          ...(spec.max_bytes?{max_bytes:spec.max_bytes}:{}),
          ...(spec.project_root?{project_root:spec.project_root}:{}),
          idle_timeout_seconds:stallSec,
          timeout_seconds:childTimeoutSec
        };
        const child=spawn(py.executable,['-I','-B','-u','-X','utf8',fetchScript],{
          windowsHide:true,
          env:py.env,
          stdio:['pipe','pipe','pipe']
        });
        activeChild=child;
        entry.child=child;
        const stdoutChunks=[],stderrChunks=[];
        child.stdin.on('error',()=>{});
        child.stdout.on('data',c=>stdoutChunks.push(c));
        child.stderr.on('data',c=>stderrChunks.push(c));
        child.stdin.end(JSON.stringify(payload));
        const {code}=await new Promise((resolveExit,rejectExit)=>{
          child.once('error',rejectExit);
          child.once('close',(exitCode,exitSig)=>resolveExit({code:exitCode,signal:exitSig}));
        });
        activeChild=null;
        entry.child=null;
        if (signal.aborted) return;
        if (timedOut) {
          finished=true;
          pollAbort.abort();
          await pollLoop.catch(()=>{});
          await emitEvent(entry,'timed_out','HTTP 下载超时',{path:spec.save_path},{ok:false,timed_out:true,path:spec.save_path});
          return;
        }
        const outText=Buffer.concat(stdoutChunks).toString('utf8').trim();
        let parsed=null;
        try {parsed=JSON.parse(outText);} catch {}
        if (code===0 && parsed?.ok) {
          finished=true;
          pollAbort.abort();
          await pollLoop.catch(()=>{});
          const bytes=Number(parsed.bytes ?? parsed.bytes_written ?? parsed.size ?? 0);
          await emitEvent(entry,'completed',`HTTP 下载完成：${basename(parsed.path || spec.save_path || 'file')} (${formatBytes(bytes)})`,{
            bytes_done:bytes,bytes_total:bytes,path:parsed.path || spec.save_path
          },parsed);
          return;
        }
        const errMsg=parsed?.error || Buffer.concat(stderrChunks).toString('utf8').trim().slice(-300) || `web_fetch_exit_${code}`;
        const isStall=/idle_timeout|stalled/i.test(errMsg);
        const isChildTimeout=!isStall && (parsed?.timed_out===true || /超时|time(?:d\s*)?out/i.test(errMsg));
        // If deadline was extended past the child's own timeout budget, seamlessly resume!
        if (isChildTimeout && spec.resume!==false && attempt+1<maxAttempts && Date.now()+1000<entry.record.deadline_at) {
          await emitEvent(entry,'progress','HTTP 下载已续期，正在断点续传',{path:spec.save_path,resume_attempt:attempt+1});
          continue;
        }
        finished=true;
        pollAbort.abort();
        await pollLoop.catch(()=>{});
        await emitEvent(entry,isStall?'stalled':'failed',`HTTP 下载未完成：${errMsg.slice(0,180)}`,{},{ok:false,error:errMsg,...(parsed || {})});
        return;
      }
      if (!signal.aborted && !TERMINAL_STATUSES.has(entry.record.status)) {
        await emitEvent(entry,'timed_out','HTTP 下载超时',{path:spec.save_path},{ok:false,timed_out:true,path:spec.save_path});
      }
    } catch(error) {
      finished=true;
      pollAbort.abort();
      if (!signal.aborted) {
        await emitEvent(entry,'failed',`HTTP 下载异常：${error.message}`,{},{ok:false,error:error.message});
      }
    } finally {
      finished=true;
      pollAbort.abort();
      clearTimeout(deadlineTimer);
      entry.rearmDeadline=null;
      signal.removeEventListener('abort',onAbort);
      activeChild=null;
      entry.child=null;
    }
  }

  async function runWebSettle(entry,signal) {
    if (!workBrowser || typeof workBrowser.probeSettle!=='function') {
      await emitEvent(entry,'failed','未配置工作浏览器响应监听',{}, {ok:false,error:'work_browser_unavailable'});
      return;
    }
    const spec=entry.record.spec;
    const tabId=spec.tab_id;
    const sessionId=spec.chat_session_id || spec.session_id || 'default';
    const settleMs=clampInt(spec.settle_ms,4000,500,120000);
    const requireChange=spec.require_change!==false;
    const noChangeGraceMs=stableContentGrace(spec,settleMs);
    let untilRegex=null;
    const safeRegexFlags=String(spec.regex_flags || '').replace(/[gy]/g,'');
    if (spec.until_regex) {
      try {untilRegex=new RegExp(spec.until_regex,safeRegexFlags);}
      catch(error) {
        await emitEvent(entry,'failed',`until_regex 格式无效：${error.message}`,{tab_id:tabId},{ok:false,error:'invalid_regex',detail:error.message,tab_id:tabId});
        return;
      }
    }
    const savedState=entry.record.settle_state && typeof entry.record.settle_state==='object' ? entry.record.settle_state : {};
    let baselineSig=savedState.baseline_sig ?? null;
    let lastSig=savedState.last_sig ?? baselineSig;
    let lastMutationCount=-1;
    let sawChange=Boolean(savedState.saw_change);
    let sawGenerating=Boolean(savedState.saw_generating);
    let quietSince=null,idleWithoutChangeSince=null,lastProgressEmit=0,consecutiveErrors=0;
    let cosmeticMutatedCount=0,cosmeticSince=null;

    async function persistWebSettleState(force=false,{fsync=false}={}) {
      entry.record.settle_state={
        baseline_sig:baselineSig,
        last_sig:lastSig,
        saw_change:sawChange,
        saw_generating:sawGenerating
      };
      await persistWatchState(entry,{force,fsync});
    }

    async function fetchFullProbe(fallbackProbe,{allowEmptyFallback=false}={}) {
      if (fallbackProbe && fallbackProbe.ok!==false && typeof fallbackProbe.text==='string') return fallbackProbe;
      const full=await workBrowser.probeSettle(tabId,{
        watch_id:entry.record.watch_id,
        container_selector:spec.container_selector || null,
        max_text:spec.max_text || 120000,
        include_text:true,
        started_at:entry.record.started_at,
        settle_ms:settleMs,
        ...(spec.until_regex?{until_regex:spec.until_regex,regex_flags:safeRegexFlags}:{})
      },sessionId);
      if (!full || full.ok===false) {
        if (allowEmptyFallback) return fallbackProbe || full;
        throw Error(full?.error || 'probe_settle_full_failed');
      }
      return full;
    }

    try {
      while (!signal.aborted && Date.now()<entry.record.deadline_at) {
        let probe;
        try {
          probe=await workBrowser.probeSettle(tabId,{
            watch_id:entry.record.watch_id,
            container_selector:spec.container_selector || null,
            max_text:spec.max_text || 120000,
            include_text:Boolean(untilRegex),
            started_at:entry.record.started_at,
            settle_ms:settleMs,
            ...(spec.until_regex?{until_regex:spec.until_regex,regex_flags:safeRegexFlags}:{}),
            ...(lastMutationCount>=0?{prev_mutation_count:lastMutationCount,prev_text_hash:lastSig,skip_hash_if_unchanged:true}:{})
          },sessionId);
          if (!probe || probe.ok===false) throw Error(probe?.error || 'probe_settle_failed');
          consecutiveErrors=0;
        } catch(error) {
          consecutiveErrors++;
          if (consecutiveErrors>=4) {
            await emitEvent(entry,'failed',`监听网页失败：${error.message}`,{tab_id:tabId},{ok:false,error:error.message,tab_id:tabId});
            return;
          }
          await delay(scaleMs(1500),undefined,{signal}).catch(()=>{});
          continue;
        }
        const now=Date.now();
        if (probe.intervention) {
          const full=await fetchFullProbe(probe,{allowEmptyFallback:true}).catch(()=>probe);
          await emitEvent(entry,'needs_intervention',`目标网页需要人工处理：${probe.intervention}`,{
            tab_id:tabId,intervention:probe.intervention,url:full.url || probe.url,text_len:full.text_len ?? probe.text_len
          },{
            ok:false,intervention:probe.intervention,tab_id:tabId,url:full.url || probe.url,title:full.title || probe.title,
            text:full.text ?? '',text_len:full.text_len ?? probe.text_len,text_sha256:full.text_sha256 || probe.text_sha256
          });
          return;
        }
        const currentMutCount=probe.mutation_count ?? (lastMutationCount>=0?lastMutationCount:0);
        const hashSkipped=probe.hash_skipped===true ||
          (probe.text_hash==null && probe.text_sha256==null && lastMutationCount>=0 && currentMutCount===lastMutationCount && lastSig!==null);
        const sig=hashSkipped ? lastSig : (probe.text_hash || probe.text_sha256 || null);
        let stateTransitioned=false;
        if (baselineSig===null) {
          baselineSig=sig;
          lastSig=sig;
          lastMutationCount=currentMutCount;
          stateTransitioned=true;
        } else if (lastMutationCount===-1) {
          // Restored watch: establish fresh observer baseline without falsely flagging a mutation.
          lastMutationCount=currentMutCount;
        }
        const textChanged=sig!==null && sig!==lastSig;
        const mutated=currentMutCount!==lastMutationCount;
        if ((sig!==baselineSig || textChanged || mutated) && !sawChange) {
          sawChange=true;
          stateTransitioned=true;
        } else if (sig!==baselineSig || textChanged || mutated) {
          sawChange=true;
        }
        if (probe.generating && !sawGenerating) {
          sawGenerating=true;
          stateTransitioned=true;
        } else if (probe.generating) {
          sawGenerating=true;
        }
        if (sig!==null) lastSig=sig;
        lastMutationCount=currentMutCount;
        if (stateTransitioned) await persistWebSettleState(true);
        else if (textChanged) await persistWebSettleState(false);

        // P1-35: Support until_regex on web_settle (check probe match flag, probe.text, or text_tail).
        if (untilRegex) {
          const probeText=typeof probe.text==='string'?probe.text:(typeof probe.text_tail==='string'?probe.text_tail:null);
          const matched=probe.until_regex_matched===true || (probeText!==null && untilRegex.test(probeText));
          if (matched) {
            try {
              const full=await fetchFullProbe(probe);
              const matchArr=typeof full.text==='string'?untilRegex.exec(full.text):null;
              const result={
                ok:true,tab_id:tabId,url:full.url || probe.url,title:full.title || probe.title,
                matched:true,
                ...(matchArr?{matched_text:matchArr[0].slice(0,200)}:(probe.matched_text?{matched_text:probe.matched_text}:{})),
                text:full.text ?? '',text_len:full.text_len ?? probe.text_len ?? (full.text?.length || 0),
                text_sha256:full.text_sha256 || probe.text_sha256,
                rehydrated:Boolean(full.rehydrated || probe.rehydrated),elapsed_ms:now-entry.record.started_at
              };
              await emitEvent(entry,'settled',`网页内容已匹配目标模式（共 ${result.text_len} 字）`,{
                tab_id:tabId,text_len:result.text_len,generating:false,matched:true
              },result);
              return;
            } catch(error) {
              consecutiveErrors++;
              if (consecutiveErrors>=4) {
                await emitEvent(entry,'failed',`读取已匹配网页内容失败：${error.message}`,{tab_id:tabId},{ok:false,error:error.message,tab_id:tabId});
                return;
              }
              await delay(scaleMs(1000),undefined,{signal}).catch(()=>{});
              continue;
            }
          }
        }

        // P1-35: Distinguish substantive generation/text activity from cosmetic CSS/class animations
        // so looping CSS spinners never renew the deadline for 12 hours or hang settlement forever.
        const substantiveBusy=Boolean(probe.generating || probe.active_sse>0 || probe.active_ws>0 || probe.active_stream>0 || textChanged);
        let cosmeticIgnored=false;
        if (substantiveBusy) {
          cosmeticMutatedCount=0;
          cosmeticSince=null;
        } else if (mutated) {
          cosmeticMutatedCount++;
          if (cosmeticSince===null) cosmeticSince=now;
          if (cosmeticMutatedCount>=3 || (now-cosmeticSince)>=Math.max(settleMs,scaleMs(1500))) {
            cosmeticIgnored=true;
          }
        }
        const busy=substantiveBusy || (mutated && !cosmeticIgnored);

        if (busy) {
          // Only renew auto-extend deadline on substantive activity (never cosmetic DOM churn).
          if (substantiveBusy) maybeRenewDeadline(entry,now);
          quietSince=null;
          idleWithoutChangeSince=null;
          if (now-lastProgressEmit>=scaleMs(2000)) {
            lastProgressEmit=now;
            await emitEvent(entry,'progress',`对方正在生成回复（已输出 ${probe.text_len} 字）`,{
              tab_id:tabId,text_len:probe.text_len,generating:probe.generating,
              generating_signals:probe.generating_signals,active_sse:probe.active_sse,
              ...(probe.active_ws?{active_ws:probe.active_ws}:{}),
              ...(probe.active_stream?{active_stream:probe.active_stream}:{})
            });
          }
        } else if (!untilRegex && (sawChange || sawGenerating || !requireChange)) {
          if (quietSince===null) quietSince=now;
          const localQuiet=now-quietSince;
          const domQuiet=cosmeticIgnored ? localQuiet : (Number.isFinite(probe.quiet_ms)?probe.quiet_ms:localQuiet);
          if (localQuiet>=settleMs && domQuiet>=Math.min(settleMs,localQuiet)) {
            let full;
            try {
              full=await fetchFullProbe(probe);
              consecutiveErrors=0;
            } catch(error) {
              consecutiveErrors++;
              if (consecutiveErrors>=4) {
                await emitEvent(entry,'failed',`读取网页最终回复失败：${error.message}`,{tab_id:tabId},{ok:false,error:error.message,tab_id:tabId});
                return;
              }
              await delay(scaleMs(1000),undefined,{signal}).catch(()=>{});
              continue;
            }
            const result={
              ok:true,tab_id:tabId,url:full.url || probe.url,title:full.title || probe.title,
              text:full.text ?? '',text_len:full.text_len ?? probe.text_len,text_sha256:full.text_sha256 || probe.text_sha256,
              rehydrated:Boolean(full.rehydrated || probe.rehydrated),elapsed_ms:now-entry.record.started_at
            };
            await emitEvent(entry,'settled',`网页回复已生成完毕（共 ${result.text_len} 字）`,{
              tab_id:tabId,text_len:result.text_len,generating:false
            },result);
            return;
          }
        } else if (!untilRegex && noChangeGraceMs!=null && (probe.text_len || 0)>0) {
          if (idleWithoutChangeSince===null) idleWithoutChangeSince=now;
          if (now-idleWithoutChangeSince>=noChangeGraceMs) {
            let full;
            try {
              full=await fetchFullProbe(probe);
              consecutiveErrors=0;
            } catch(error) {
              consecutiveErrors++;
              if (consecutiveErrors>=4) {
                await emitEvent(entry,'failed',`读取稳定网页内容失败：${error.message}`,{tab_id:tabId},{ok:false,error:error.message,tab_id:tabId});
                return;
              }
              await delay(scaleMs(1000),undefined,{signal}).catch(()=>{});
              continue;
            }
            const result={
              ok:true,tab_id:tabId,url:full.url || probe.url,title:full.title || probe.title,
              text:full.text ?? '',text_len:full.text_len ?? probe.text_len,text_sha256:full.text_sha256 || probe.text_sha256,
              already_settled:true,rehydrated:Boolean(full.rehydrated || probe.rehydrated),elapsed_ms:now-entry.record.started_at
            };
            await emitEvent(entry,'settled',`网页内容已保持稳定（共 ${result.text_len} 字）`,{
              tab_id:tabId,text_len:result.text_len,generating:false
            },result);
            return;
          }
        }
        const nextDelay=busy?scaleMs(1000):(quietSince?scaleMs(Math.min(1200,Math.max(250,settleMs/4))):scaleMs(1500));
        await delay(nextDelay,undefined,{signal}).catch(()=>{});
      }
      if (!signal.aborted) {
        await emitEvent(entry,'timed_out','等待网页回复超时',{tab_id:tabId},{ok:false,timed_out:true,tab_id:tabId});
      }
    } finally {
      if (typeof workBrowser.clearSettle==='function') {
        void workBrowser.clearSettle(tabId,{watch_id:entry.record.watch_id},sessionId).catch(()=>{});
      } else if (typeof workBrowser.call==='function') {
        void workBrowser.call({action:'_clear_settle',tab_id:tabId,watch_id:entry.record.watch_id,chat_session_id:sessionId}).catch(()=>{});
      }
    }
  }

  function stableContentGrace(spec,settleMs) {
    if (spec.require_change===true) return null;
    return spec.no_change_grace_ms!=null
      ? clampInt(spec.no_change_grace_ms,Math.max(settleMs*3,15000),settleMs,300000)
      : Math.max(settleMs*3,scaleMs(15000));
  }

  async function runWindowSettle(entry,signal) {
    if (typeof windowProbe!=='function' || typeof windowReadText!=='function') {
      await emitEvent(entry,'failed','未配置桌面窗口监听通道',{}, {ok:false,error:'window_probe_unavailable'});
      return;
    }
    const spec=entry.record.spec;
    let hwnd=spec.hwnd ?? null;
    const matchTitle=String(spec.match || spec.window_title || '').trim() || null;
    let anchor=spec.anchor || (hwnd==null && matchTitle ? {title_contains:matchTitle,title:matchTitle} : null);
    if (hwnd==null && !anchor && !matchTitle) {
      await emitEvent(entry,'failed','window_settle 需要 hwnd、anchor、match 或 window_title',{},{ok:false,error:'missing_window_target'});
      return;
    }
    const settleMs=clampInt(spec.settle_ms,1800,500,120000);
    const requireChange=spec.require_change!==false;
    const grace=stableContentGrace(spec,settleMs);
    let untilRegex=null;
    const safeRegexFlags=String(spec.regex_flags || '').replace(/[gy]/g,'');
    if (spec.until_regex) {
      try {untilRegex=new RegExp(spec.until_regex,safeRegexFlags);}
      catch(error) {
        await emitEvent(entry,'failed',`until_regex 格式无效：${error.message}`,{hwnd},{ok:false,error:'invalid_regex',detail:error.message});
        return;
      }
    }
    const savedState=entry.record.settle_state && typeof entry.record.settle_state==='object' ? entry.record.settle_state : {};
    let baselineSha=savedState.baseline_sha ?? null;
    let lastSha=savedState.last_sha ?? baselineSha;
    let idleObservedAt=null;
    let sawChange=Boolean(savedState.saw_change);
    let sawGenerating=Boolean(savedState.saw_generating);
    let quietSince=null,lastProgressEmit=0,closedMisses=0,idlePollCount=0;
    let canvasChangeEpoch=0,lastCanvasOcrEpoch=-1;

    async function persistWindowSettleState(force=false,{fsync=false}={}) {
      entry.record.settle_state={
        baseline_sha:baselineSha,
        last_sha:lastSha,
        saw_change:sawChange,
        saw_generating:sawGenerating
      };
      if (hwnd!=null) entry.record.spec.hwnd=hwnd;
      if (anchor) entry.record.spec.anchor=anchor;
      await persistWatchState(entry,{force,fsync});
    }

    try {
      while (!signal.aborted && Date.now()<entry.record.deadline_at) {
        let probe;
        try {
          probe=await windowProbe({
            action:'watch_probe',
            ...(hwnd!=null?{hwnd}:{}),
            ...(anchor?{anchor}:{}),
            ...(hwnd==null && matchTitle?{match:matchTitle,window_title:spec.window_title || matchTitle}:{}),
            watch_id:entry.record.watch_id,
            ...(spec.region_1000?{region_1000:spec.region_1000}:{}),
            ...(spec.until_regex?{until_regex:spec.until_regex,regex_flags:safeRegexFlags}:{}),
            check_pixels:spec.check_pixels!==false,
            prev_text_sha256:lastSha
          },signal);
        } catch(error) {
          if (signal.aborted) return;
          const msg=String(error?.message || error || '');
          if (/desktop_locked/i.test(msg)) {
            probe={ok:false,intervention:'desktop_locked',reason:'desktop_locked',phase:'needs_intervention',error:msg};
          } else {
            probe={ok:false,closed:true,error:msg};
          }
        }
        if (probe?.intervention || probe?.reason==='desktop_locked' || probe?.phase==='needs_intervention') {
          const iv=probe.intervention || (probe.reason==='desktop_locked'?'desktop_locked':'needs_intervention');
          const targetHwnd=probe.hwnd ?? hwnd;
          const targetAnchor=probe.anchor || anchor;
          await emitEvent(entry,'needs_intervention',`目标窗口需要人工处理：${iv}`,{
            hwnd:targetHwnd,intervention:iv,title:probe.title || null,text_len:probe.text_len || 0
          },{
            ok:false,hwnd:targetHwnd,anchor:targetAnchor,title:probe.title || null,intervention:iv,
            text_tail:probe.text_tail || '',owned_popup:probe.owned_popup || null,
            ...(probe.error?{error:probe.error}:{})
          });
          return;
        }
        if (!probe?.ok) {
          closedMisses++;
          if (closedMisses>=3) {
            await emitEvent(entry,'failed',`目标窗口不可访问或已关闭：${probe?.error || 'window_closed'}`,{hwnd},{ok:false,hwnd,error:probe?.error || 'window_closed'});
            return;
          }
          await delay(scaleMs(2000),undefined,{signal}).catch(()=>{});
          continue;
        }
        closedMisses=0;
        let stateTransitioned=false;
        if (probe.hwnd && probe.hwnd!==hwnd) {hwnd=probe.hwnd;stateTransitioned=true;}
        if (probe.anchor) anchor=probe.anchor;
        const now=Date.now();
        if (probe.minimized) {
          idleObservedAt=quietSince=null;
          await delay(scaleMs(2000),undefined,{signal}).catch(()=>{});
          continue;
        }
        if (baselineSha===null) {
          baselineSha=probe.text_sha256;
          lastSha=probe.text_sha256;
          stateTransitioned=true;
        }
        const shaChanged=Boolean(probe.text_sha256 && probe.text_sha256!==lastSha);
        const changed=Boolean(probe.changed_vs_prev || shaChanged);
        if (changed) canvasChangeEpoch++;
        if ((changed || (probe.text_sha256 && probe.text_sha256!==baselineSha)) && !sawChange) {
          sawChange=true;
          stateTransitioned=true;
        } else if (changed || (probe.text_sha256 && probe.text_sha256!==baselineSha)) {
          sawChange=true;
        }
        if (probe.generating && !sawGenerating) {
          sawGenerating=true;
          stateTransitioned=true;
        } else if (probe.generating) {
          sawGenerating=true;
        }
        if (probe.text_sha256) lastSha=probe.text_sha256;
        if (stateTransitioned) await persistWindowSettleState(true);
        else if (shaChanged) await persistWindowSettleState(false);

        const regexMatched=Boolean(untilRegex && (probe.until_regex_matched===true || (typeof probe.text_tail==='string' && untilRegex.test(probe.text_tail))));
        const busy=Boolean(probe.generating || changed);
        if(busy||!(probe.text_len>0))idleObservedAt=null;
        else if(idleObservedAt===null)idleObservedAt=now;
        const alreadyStable=grace!==null&&idleObservedAt!==null&&now-idleObservedAt>=grace;
        if (regexMatched) {
          const needOcr=!(probe.text_len>0);
          const readback=await windowReadText({
            action:'read_text',
            hwnd,
            anchor,
            ...(spec.region_1000?{region_1000:spec.region_1000}:{}),
            ...(needOcr?{use_ocr:true}:{}),
            limit:clampInt(spec.limit,65536,256,131072)
          },signal).catch(err=>({ok:false,error:err.message}));
          const finalText=readback?.ok ? (readback.text || '') : (probe.text_tail || '');
          const totalChars=readback?.ok ? (readback.total_chars ?? finalText.length) : (probe.text_len || 0);
          const result={
            ok:true,hwnd,anchor,title:probe.title,
            matched:true,
            ...(probe.matched_text?{matched_text:probe.matched_text}:{}),
            text:finalText,total_chars:totalChars,
            text_sha256:readback?.text_sha256 || probe.text_sha256,
            source:readback?.source || probe.source,
            truncated:Boolean(readback?.truncated),
            next_offset:readback?.next_offset ?? null,
            elapsed_ms:now-entry.record.started_at
          };
          await emitEvent(entry,'settled',`桌面窗口内容已匹配目标模式（共 ${totalChars} 字）`,{
            hwnd,title:probe.title,text_len:totalChars,generating:false,matched:true
          },result);
          return;
        }
        // P2-27: Canvas/UIA-empty windows have text_len===0, so run OCR when settled/changed to evaluate until_regex.
        if (untilRegex && !busy && !(probe.text_len>0) && (canvasChangeEpoch!==lastCanvasOcrEpoch) &&
            (sawChange || sawGenerating || !requireChange || lastCanvasOcrEpoch===-1)) {
          if (quietSince===null) quietSince=now;
          if (now-quietSince>=settleMs || (!requireChange && lastCanvasOcrEpoch===-1)) {
            lastCanvasOcrEpoch=canvasChangeEpoch;
            const ocrRead=await windowReadText({
              action:'read_text',
              hwnd,
              anchor,
              ...(spec.region_1000?{region_1000:spec.region_1000}:{}),
              use_ocr:true,
              limit:clampInt(spec.limit,65536,256,131072)
            },signal).catch(err=>({ok:false,error:err.message}));
            const ocrText=ocrRead?.ok ? String(ocrRead.text || '') : '';
            const matchArr=ocrText?untilRegex.exec(ocrText):null;
            if (matchArr) {
              const totalChars=ocrRead.total_chars ?? ocrText.length;
              const result={
                ok:true,hwnd,anchor,title:probe.title,
                matched:true,matched_text:matchArr[0].slice(0,200),
                text:ocrText,total_chars:totalChars,
                text_sha256:ocrRead.text_sha256 || probe.text_sha256,
                source:ocrRead.source || 'ocr',
                truncated:Boolean(ocrRead.truncated),
                next_offset:ocrRead.next_offset ?? null,
                elapsed_ms:now-entry.record.started_at
              };
              await emitEvent(entry,'settled',`桌面画布窗口内容已匹配目标模式（共 ${totalChars} 字）`,{
                hwnd,title:probe.title,text_len:totalChars,generating:false,matched:true
              },result);
              return;
            }
            quietSince=null;
          }
        }
        if (busy) {
          idlePollCount=0;
          maybeRenewDeadline(entry,now);
          quietSince=null;
          if (now-lastProgressEmit>=scaleMs(2000)) {
            lastProgressEmit=now;
            await emitEvent(entry,'progress',`桌面应用正在生成回复（已读取 ${probe.text_len || 0} 字）`,{
              hwnd,title:probe.title,text_len:probe.text_len || 0,generating:probe.generating,
              generating_signals:probe.generating_signals,pixel_diff_ratio:probe.pixel_diff_ratio
            });
          }
        } else if (!untilRegex && (sawChange || sawGenerating || !requireChange || (alreadyStable && (probe.text_len || 0)>0))) {
          idlePollCount=0;
          if (quietSince===null) quietSince=now;
          if (now-quietSince>=settleMs) {
            const needOcr=!(probe.text_len>0);
            const readback=await windowReadText({
              action:'read_text',
              hwnd,
              anchor,
              ...(spec.region_1000?{region_1000:spec.region_1000}:{}),
              ...(needOcr?{use_ocr:true}:{}),
              limit:clampInt(spec.limit,65536,256,131072)
            },signal).catch(err=>({ok:false,error:err.message}));
            const finalText=readback?.ok ? (readback.text || '') : (probe.text_tail || '');
            const totalChars=readback?.ok ? (readback.total_chars ?? finalText.length) : (probe.text_len || 0);
            const result={
              ok:true,hwnd,anchor,title:probe.title,
              ...(alreadyStable&&!sawChange&&!sawGenerating?{already_settled:true}:{}),
              text:finalText,total_chars:totalChars,
              text_sha256:readback?.text_sha256 || probe.text_sha256,
              source:readback?.source || probe.source,
              truncated:Boolean(readback?.truncated),
              next_offset:readback?.next_offset ?? null,
              elapsed_ms:now-entry.record.started_at
            };
            await emitEvent(entry,'settled',`桌面窗口回复已稳定（共 ${totalChars} 字）`,{
              hwnd,title:probe.title,text_len:totalChars,generating:false
            },result);
            return;
          }
        } else {
          idlePollCount++;
        }
        // Adaptive polling: 250 -> 500 -> 1000ms for snappy completion detection without busy-spinning.
        const idleStep=idlePollCount<=3 ? 250 : (idlePollCount<=8 ? 500 : 1000);
        const nextDelay=busy
          ? scaleMs(500)
          : (quietSince ? scaleMs(Math.min(500,Math.max(250,Math.floor(settleMs/4)))) : scaleMs(idleStep));
        await delay(nextDelay,undefined,{signal}).catch(()=>{});
      }
      if (!signal.aborted) {
        await emitEvent(entry,'timed_out','等待桌面窗口回复超时',{hwnd},{ok:false,timed_out:true,hwnd,anchor});
      }
    } finally {
      if (typeof windowClearSig==='function') {
        void windowClearSig(entry.record.watch_id).catch(()=>{});
      }
    }
  }

  async function runPtyWait(entry,signal) {
    const spec=entry.record.spec;
    const isRegexKind=entry.record.kind==='pty_regex';
    const rawPattern=spec.until_regex ?? spec.pattern ?? spec.regex ?? '';
    let regex=null;
    if (rawPattern) {
      const safeFlags=String(spec.regex_flags || '').replace(/[gy]/g,'');
      try {regex=new RegExp(String(rawPattern),safeFlags);}
      catch(error) {
        await emitEvent(entry,'failed',`until_regex 格式无效：${error.message}`,{session_id:spec.session_id},{ok:false,error:'invalid_regex',detail:error.message});
        return;
      }
    } else if (isRegexKind) {
      await emitEvent(entry,'failed','pty_regex 需要提供 until_regex 或 pattern',{session_id:spec.session_id},{ok:false,error:'missing_regex'});
      return;
    }
    const sessionId=spec.session_id || null;
    const processId=spec.process_id || spec.proc_id || null;
    const saved=entry.record.pty_cursor;
    let logOffset=Number.isSafeInteger(saved?.logOffset) ? saved.logOffset : 0;
    let ptyOffset=Number.isSafeInteger(saved?.ptyOffset) ? saved.ptyOffset : 0;
    let cumulativeLen=Number.isSafeInteger(saved?.cumulativeLen) ? saved.cumulativeLen : 0;
    let rollingTail=saved?.tail || '';
    let lastLen=logOffset || cumulativeLen,lastEmit=0,consecutiveErrors=0;
    let lastSnapshotChunk='';
    while (!signal.aborted && Date.now()<entry.record.deadline_at) {
      let res=null;
      let isFileMode=false;
      if ((sessionId || processId) && typeof ptyPoll==='function') {
        try {
          res=await ptyPoll({session_id:sessionId,process_id:processId,offset:ptyOffset},signal);
          if (!res || res.ok===false) throw Error(res?.error || 'pty_poll_failed');
          consecutiveErrors=0;
        } catch(error) {
          consecutiveErrors++;
          if (consecutiveErrors>=4) {
            await emitEvent(entry,'failed',`轮询终端失败：${error.message}`,{session_id:sessionId,process_id:processId},{ok:false,error:error.message,session_id:sessionId,process_id:processId});
            return;
          }
          await delay(scaleMs(900),undefined,{signal}).catch(()=>{});
          continue;
        }
      } else if (spec.log_path) {
        isFileMode=true;
        try {
          const info=await stat(spec.log_path);
          if (info.size<logOffset) {logOffset=0;rollingTail='';}
          if (info.size>logOffset) {
            const toRead=info.size-logOffset;
            const maxChunk=256*1024;
            const readStart=toRead>maxChunk?info.size-maxChunk:logOffset;
            const len=info.size-readStart;
            const fh=await open(spec.log_path,'r');
            try {
              const buf=Buffer.alloc(len);
              const {bytesRead}=await fh.read(buf,0,len,readStart);
              const chunk=buf.subarray(0,bytesRead).toString('utf8');
              logOffset=readStart+bytesRead;
              rollingTail=(rollingTail+chunk).slice(-65536);
            } finally {await fh.close();}
          }
          res={output:rollingTail,total_bytes:logOffset,running:true};
          consecutiveErrors=0;
        } catch(error) {
          consecutiveErrors++;
          if (consecutiveErrors>=4) {
            await emitEvent(entry,'failed',`读取终端日志失败：${error.message}`,{session_id:sessionId,log_path:spec.log_path},{ok:false,error:error.message,log_path:spec.log_path});
            return;
          }
          await delay(scaleMs(900),undefined,{signal}).catch(()=>{});
          continue;
        }
      } else {
        await emitEvent(entry,'failed',`${entry.record.kind} 需要 session_id、process_id 或 log_path`,{session_id:sessionId},{ok:false,error:'missing_pty_source'});
        return;
      }

      const rawChunk=String(res?.output ?? res?.text ?? '');
      let reportedLen=0;
      if (isFileMode) {
        reportedLen=logOffset;
      } else {
        // P1-35: Maintain rollingTail & cumulative reportedLen across ptyPoll chunks so patterns
        // split across chunk boundaries still match and output_chars advances accurately.
        const hasExplicitLogBytes=Number.isFinite(res?.log_bytes) || Number.isFinite(res?.total_bytes);
        const explicitTotal=Number.isFinite(res?.total_bytes)?res.total_bytes:(Number.isFinite(res?.log_bytes)?res.log_bytes:null);
        if (Number.isFinite(res?.next_offset)) {
          if (rawChunk) rollingTail=(rollingTail+rawChunk).slice(-65536);
          ptyOffset=Math.max(ptyOffset,res.next_offset);
          cumulativeLen=Math.max(cumulativeLen+rawChunk.length,explicitTotal ?? ptyOffset);
        } else if (Number.isFinite(res?.offset) && hasExplicitLogBytes) {
          if (rawChunk) rollingTail=(rollingTail+rawChunk).slice(-65536);
          ptyOffset=Math.max(ptyOffset,res.offset+Buffer.byteLength(rawChunk,'utf8'),explicitTotal ?? 0);
          cumulativeLen=Math.max(cumulativeLen,explicitTotal ?? ptyOffset);
        } else if (res?.snapshot===true || (hasExplicitLogBytes && res?.offset==null)) {
          // Full-buffer snapshot poller: keep rolling tail without double-appending identical snapshot.
          if (rawChunk && rawChunk!==lastSnapshotChunk) {
            rollingTail=rawChunk.slice(-65536);
            lastSnapshotChunk=rawChunk;
          }
          cumulativeLen=Math.max(cumulativeLen,explicitTotal ?? rawChunk.length);
        } else {
          // Incremental stream poller (each poll returns only newly emitted bytes/chars).
          if (rawChunk) {
            rollingTail=(rollingTail+rawChunk).slice(-65536);
            cumulativeLen+=rawChunk.length;
          }
        }
        reportedLen=Math.max(cumulativeLen,explicitTotal ?? 0);
      }

      if (signal.aborted) return;
      const previous=entry.record.pty_cursor;
      const cursorChanged=logOffset!==(previous?.logOffset ?? 0) || ptyOffset!==(previous?.ptyOffset ?? 0);
      if (cursorChanged) {
        // Persist the matching overlap with the cursor so a pattern split by a restart still matches.
        entry.record.pty_cursor={logOffset,ptyOffset,cumulativeLen,...(regex?{tail:rollingTail}:{})};
      }
      const matchArr=regex ? (regex.exec(rollingTail) || regex.exec(rawChunk)) : null;
      const matched=Boolean(matchArr);
      const ended=res?.finished===true || res?.running===false || res?.closed===true;
      if (matched) {
        const matchedText=String(matchArr[0] || '').slice(0,400);
        await emitEvent(entry,'completed','终端输出已匹配目标模式',{
          session_id:sessionId,process_id:processId,output_chars:reportedLen,matched:true,exit_code:res?.exit_code ?? null
        },{
          ok:true,session_id:sessionId,...(processId?{process_id:processId}:{}),
          matched:true,matched_text:matchedText,output_chars:reportedLen,
          exit_code:res?.exit_code ?? null,output_tail:rollingTail.slice(-4000)
        });
        return;
      }
      if (ended) {
        if (isRegexKind) {
          await emitEvent(entry,'failed','终端会话已结束但未匹配目标正则',{
            session_id:sessionId,process_id:processId,output_chars:reportedLen,matched:false,exit_code:res?.exit_code ?? null
          },{
            ok:false,error:'pty_exited_before_match',session_id:sessionId,...(processId?{process_id:processId}:{}),
            matched:false,output_chars:reportedLen,exit_code:res?.exit_code ?? null,output_tail:rollingTail.slice(-4000)
          });
          return;
        }
        await emitEvent(entry,'completed','终端会话已结束',{
          session_id:sessionId,output_chars:reportedLen,matched:false,exit_code:res?.exit_code ?? null
        },{ok:true,session_id:sessionId,matched:false,output_chars:reportedLen,exit_code:res?.exit_code ?? null,output_tail:rollingTail.slice(-4000)});
        return;
      }
      if (reportedLen>lastLen) maybeRenewDeadline(entry,Date.now());
      if (reportedLen!==lastLen && Date.now()-lastEmit>=scaleMs(2000)) {
        lastLen=reportedLen;lastEmit=Date.now();
        await emitEvent(entry,'progress',`等待终端输出（当前 ${reportedLen} 字符）`,
          {session_id:sessionId,process_id:processId,output_chars:reportedLen},null,cursorChanged);
      } else if (cursorChanged) await persistWatchState(entry,{fsync:false});
      await delay(scaleMs(900),undefined,{signal}).catch(()=>{});
    }
    if (!signal.aborted) {
      await emitEvent(entry,'timed_out','等待终端会话超时',{session_id:sessionId,process_id:processId},{ok:false,timed_out:true,session_id:sessionId});
    }
  }

  const TERMINAL_PROCESS_PHASES=new Set([
    'completed','failed','cancelled','timed_out','denied','stopped',
    'error','not_found','done','approved_done','exited','no_tests'
  ]);
  const PERMANENT_PROCESS_ERR_RE=/not_found|找不到|不存在|cancelled|denied|timed_out|failed|invalid/i;

  async function runProcessWait(entry,signal) {
    const spec=entry.record.spec;
    const pid=spec.pid;
    const runKey=spec.job_run_id || spec.code_run_id || null;
    let consecutiveErrors=0;
    let lastProgressSig=null;
    while (!signal.aborted && Date.now()<entry.record.deadline_at) {
      if (runKey && typeof processPoll==='function') {
        let res=null;
        try {
          res=await processPoll(spec,signal);
          if (res===undefined || res===null) throw Error('process_poll_empty');
        } catch(error) {
          consecutiveErrors++;
          if (consecutiveErrors>=4) {
            await emitEvent(entry,'failed',`轮询后台任务失败：${error.message}`,{pid,job_run_id:runKey},{ok:false,error:error.message,job_run_id:runKey});
            return;
          }
          await delay(scaleMs(900),undefined,{signal}).catch(()=>{});
          continue;
        }
        const phase=String(res?.phase || res?.status || '').trim().toLowerCase();
        const isTerminalPhase=TERMINAL_PROCESS_PHASES.has(phase);
        // P1-35: Exit IMMEDIATELY on any terminal phase or permanent error (never spin 30 minutes!).
        if (res?.finished===true || res?.running===false || isTerminalPhase) {
          const ok=res.ok!==false && !['failed','cancelled','timed_out','denied','stopped','error','not_found'].includes(phase);
          const finalStatus=ok?'completed':(phase==='cancelled'?'cancelled':(phase==='timed_out'?'timed_out':'failed'));
          await emitEvent(entry,finalStatus,ok?'后台进程已完成':`后台进程已结束(${phase || 'failed'})`,
            {pid,job_run_id:runKey},{ok,...res});
          return;
        }
        if (res?.ok===false) {
          const errText=String(res.error || res.message || 'process_poll_failed');
          if (PERMANENT_PROCESS_ERR_RE.test(errText)) {
            await emitEvent(entry,'failed',`后台任务查询失败：${errText.slice(0,160)}`,{pid,job_run_id:runKey},{ok:false,...res});
            return;
          }
          consecutiveErrors++;
          if (consecutiveErrors>=4) {
            await emitEvent(entry,'failed',`轮询后台任务失败：${errText.slice(0,160)}`,{pid,job_run_id:runKey},{ok:false,...res});
            return;
          }
          await delay(scaleMs(900),undefined,{signal}).catch(()=>{});
          continue;
        }
        consecutiveErrors=0;
        const progSig=JSON.stringify([res?.phase ?? null,res?.output_bytes ?? res?.bytes ?? res?.total_bytes ?? null,res?.output_tail?.length ?? res?.output?.length ?? null,res?.progress ?? null]);
        if (lastProgressSig!==null && progSig!==lastProgressSig) {
          maybeRenewDeadline(entry,Date.now());
        }
        lastProgressSig=progSig;
      } else if (Number.isInteger(pid) && pid>0) {
        if (!isPidAlive(pid)) {
          await emitEvent(entry,'completed',`进程 ${pid} 已退出`,{pid},{ok:true,pid,exited:true});
          return;
        }
        if (spec.auto_extend===true) maybeRenewDeadline(entry,Date.now());
      } else {
        await emitEvent(entry,'failed','process_wait 需要 pid 或 job_run_id',{}, {ok:false,error:'missing_pid_or_job_run_id'});
        return;
      }
      await delay(scaleMs(900),undefined,{signal}).catch(()=>{});
    }
    if (!signal.aborted) {
      await emitEvent(entry,'timed_out','等待后台进程超时',{pid,job_run_id:runKey},{ok:false,timed_out:true,pid});
    }
  }

  async function runUserIdle(entry,signal) {
    if (typeof systemIdle!=='function') {
      await emitEvent(entry,'failed','未配置桌面空闲检测通道',{},{ok:false,error:'system_idle_unavailable'});
      return;
    }
    const spec=entry.record.spec;
    const thresholdMs=clampInt(spec.idle_threshold_ms,1500,250,300000);
    let consecutiveErrors=0;
    while (!signal.aborted && Date.now()<entry.record.deadline_at) {
      let info=null;
      try {
        info=await systemIdle(signal);
        if (!info || info.ok===false) throw Error(info?.error || 'system_idle_failed');
        consecutiveErrors=0;
      } catch(error) {
        consecutiveErrors++;
        if (consecutiveErrors>=4) {
          await emitEvent(entry,'failed',`检测桌面空闲失败：${error.message}`,{threshold_ms:thresholdMs},{ok:false,error:error.message});
          return;
        }
        await delay(scaleMs(600),undefined,{signal}).catch(()=>{});
        continue;
      }
      if (info?.desktop_locked || info?.intervention || info?.needs_intervention || info?.state==='desktop_locked') {
        const iv=info.intervention || 'desktop_locked';
        await emitEvent(entry,'needs_intervention',`桌面已锁定或不可交互，需人工解锁：${iv}`,{
          intervention:iv,desktop_locked:true
        },{ok:false,intervention:iv,desktop_locked:true,needs_intervention:true});
        return;
      }
      const idleMs=Number(info?.idle_ms ?? info?.idleMs ?? 0);
      if (idleMs>=thresholdMs) {
        await emitEvent(entry,'settled',`用户已空闲 ${Math.round(idleMs)}ms，可继续前台步骤`,{idle_ms:idleMs,threshold_ms:thresholdMs},{ok:true,idle_ms:idleMs});
        return;
      }
      await delay(scaleMs(600),undefined,{signal}).catch(()=>{});
    }
    if (!signal.aborted) {
      await emitEvent(entry,'timed_out','等待桌面空闲超时',{threshold_ms:thresholdMs},{ok:false,timed_out:true});
    }
  }

  async function runComposite(entry,signal) {
    const spec=entry.record.spec;
    const mode=spec.mode==='any'?'any':'all';
    const rawChildren=Array.isArray(spec.children)?spec.children:[];
    const childIds=Array.isArray(entry.record.child_watch_ids)?[...entry.record.child_watch_ids]:[];
    if (!childIds.length && !rawChildren.length) {
      await emitEvent(entry,'failed','composite 监听至少需要 1 个子条件',{}, {ok:false,error:'empty_children'});
      return;
    }
    // Incrementally spawn any remaining children using deterministic child request_ids so restarts
    // resume cleanly without duplicating already-created child watches.
    for (let idx=childIds.length;idx<rawChildren.length;idx++) {
      if (signal.aborted) {
        for (const id of childIds) await cancel(id).catch(()=>{});
        return;
      }
      const child=rawChildren[idx];
      if (typeof child==='string') {
        if (!childIds.includes(child)) childIds.push(child);
      } else if (child && typeof child==='object') {
        const detReqId=typeof child.request_id==='string' && child.request_id.trim()
          ? child.request_id.trim().slice(0,120)
          : `${entry.record.watch_id}:child:${idx}`;
        const started=await start({
          ...child,
          request_id:detReqId,
          inline_wait_ms:0,
          run_id:child.run_id || entry.record.run_id,
          chat_route:child.chat_route || entry.record.chat_route,
          chat_session_id:child.chat_session_id || spec.chat_session_id,
          ...(child.browser_instance || entry.record.browser_instance ? {browser_instance:child.browser_instance || entry.record.browser_instance} : {})
        });
        if (started.watch_id && !childIds.includes(started.watch_id)) childIds.push(started.watch_id);
      }
      entry.record.child_watch_ids=[...childIds];
      await persistWatchState(entry,{force:true});
    }
    if (!childIds.length) {
      await emitEvent(entry,'failed','composite 监听未能创建有效子条件',{},{ok:false,error:'empty_children'});
      return;
    }

    // Event-driven subscription on internal onEvent (zero 400ms polling loop!).
    const childSet=new Set(childIds);
    let dirty=true;
    let wakeResolve=null;
    const wake=()=>{
      dirty=true;
      if (wakeResolve) {const fn=wakeResolve;wakeResolve=null;fn();}
    };
    const unsub=onEvent(ev=>{
      if (ev && childSet.has(ev.watch_id)) wake();
    });
    const prevRearm=entry.rearmDeadline;
    entry.rearmDeadline=()=>{
      try {prevRearm?.();} catch {}
      wake();
    };
    const onAbort=()=>wake();
    signal.addEventListener('abort',onAbort,{once:true});

    try {
      while (!signal.aborted && Date.now()<entry.record.deadline_at) {
        dirty=false;
        const states=[];
        let maxActiveChildDeadline=0;
        for (const id of childIds) {
          const live=watches.get(id)?.record;
          if (live) {
            states.push(live);
            if (!TERMINAL_STATUSES.has(live.status) && Number.isFinite(live.deadline_at)) {
              maxActiveChildDeadline=Math.max(maxActiveChildDeadline,live.deadline_at);
            }
            continue;
          }
          const disk=await readWatchStateFromDisk(id);
          if (disk) states.push(disk);
          else states.push({watch_id:id,kind:'unknown',status:'failed',summary:'子监听记录缺失',result:{ok:false,error:'child_watch_missing'}});
        }
        if (maxActiveChildDeadline>entry.record.deadline_at) {
          const cap=entry.record.started_at+(entry.maxTotalWaitMs || MAX_WATCH_MS);
          const target=Math.min(cap,maxActiveChildDeadline);
          if (target>entry.record.deadline_at) {
            entry.record.deadline_at=target;
            void persistWatchState(entry,{force:false});
          }
        }
        const terminal=states.filter(s=>TERMINAL_STATUSES.has(s.status));
        if (mode==='any' && terminal.length>0) {
          const winner=terminal[0];
          if (spec.cancel_siblings!==false) {
            for (const id of childIds) {
              if (id!==winner.watch_id) await cancel(id).catch(()=>{});
            }
          }
          const ok=['completed','settled'].includes(winner.status);
          await emitEvent(entry,ok?'completed':winner.status,`组合监听触发(${mode})：${winner.summary || winner.status}`,{
            mode,completed_children:terminal.length,total_children:childIds.length
          },{ok,mode,winner:{watch_id:winner.watch_id,kind:winner.kind,status:winner.status,result:winner.result}});
          return;
        }
        if (mode==='all' && terminal.length===childIds.length) {
          const allOk=terminal.every(s=>['completed','settled'].includes(s.status));
          const anyIntervention=terminal.find(s=>s.status==='needs_intervention');
          const finalStatus=allOk?'completed':(anyIntervention?'needs_intervention':'failed');
          await emitEvent(entry,finalStatus,`组合监听全部结束(${terminal.length}/${childIds.length})`,{
            mode,completed_children:terminal.length,total_children:childIds.length
          },{
            ok:allOk,mode,
            children:terminal.map(s=>({watch_id:s.watch_id,kind:s.kind,status:s.status,result:s.result}))
          });
          return;
        }
        if (dirty || signal.aborted) continue;
        const waitMs=Math.min(0x7fffffff,Math.max(20,entry.record.deadline_at-Date.now()));
        let timer=null;
        await new Promise(resolveWait=>{
          wakeResolve=resolveWait;
          timer=setTimeout(()=>{
            if (wakeResolve===resolveWait) wakeResolve=null;
            resolveWait();
          },waitMs);
          timer.unref?.();
        });
        clearTimeout(timer);
        wakeResolve=null;
      }
      if (!signal.aborted) {
        for (const id of childIds) await cancel(id).catch(()=>{});
        await emitEvent(entry,'timed_out','组合监听超时',{mode,total_children:childIds.length},{ok:false,timed_out:true});
      }
    } finally {
      unsub();
      signal.removeEventListener('abort',onAbort);
      entry.rearmDeadline=prevRearm || null;
      wakeResolve=null;
    }
  }

  // ---- Wave 3 Engineering Wait Runners: http_port_ready, process_exit, file_change ----

  function matchesExpectStatus(statusCode,expectStatus) {
    if (!Number.isInteger(statusCode)) return false;
    if (expectStatus===undefined || expectStatus===null || expectStatus==='') {
      return statusCode>=200 && statusCode<400;
    }
    if (Number.isInteger(expectStatus)) return statusCode===expectStatus;
    if (Array.isArray(expectStatus)) return expectStatus.some(v=>matchesExpectStatus(statusCode,v));
    const s=String(expectStatus).trim().toLowerCase();
    if (/^\d{3}$/.test(s)) return statusCode===Number(s);
    const cls=/^([1-5])xx$/.exec(s);
    if (cls) {
      const base=Number(cls[1])*100;
      return statusCode>=base && statusCode<base+100;
    }
    const rng=/^(\d{3})\s*-\s*(\d{3})$/.exec(s);
    if (rng) return statusCode>=Number(rng[1]) && statusCode<=Number(rng[2]);
    return false;
  }

  function probeTcpOnce(host,port,timeoutMs,signal) {
    return new Promise(resolveProbe=>{
      let settled=false;
      const sock=net.createConnection({host,port});
      const done=(ok,error=null)=>{
        if (settled) return;
        settled=true;
        clearTimeout(timer);
        signal?.removeEventListener('abort',onAbort);
        try {sock.destroy();} catch {}
        resolveProbe({ok,host,port,error});
      };
      const onAbort=()=>done(false,'aborted');
      signal?.addEventListener('abort',onAbort,{once:true});
      const timer=setTimeout(()=>done(false,'timeout'),timeoutMs);
      timer.unref?.();
      sock.once('connect',()=>done(true));
      sock.once('error',err=>done(false,err?.code || err?.message || 'tcp_error'));
    });
  }

  function probeHttpOnce({protocol,host,port,path,method,headers,timeoutMs,expectStatus,bodyRegex,signal}) {
    return new Promise(resolveProbe=>{
      let settled=false;
      const mod=protocol==='https:'?https:http;
      const req=mod.request({
        host,
        port,
        path:path || '/',
        method:method || 'GET',
        headers:headers && typeof headers==='object'?headers:undefined
      },res=>{
        const chunks=[];
        let total=0;
        const maxBody=64*1024;
        res.on('data',c=>{
          if (total<maxBody) {
            const slice=c.subarray(0,maxBody-total);
            chunks.push(slice);
            total+=slice.length;
          }
        });
        res.on('end',()=>{
          const body=Buffer.concat(chunks).toString('utf8');
          const statusOk=matchesExpectStatus(res.statusCode,expectStatus);
          const bodyOk=!bodyRegex || bodyRegex.test(body);
          done({
            ok:statusOk && bodyOk,
            host,port,statusCode:res.statusCode,
            bodyPreview:body.slice(0,400),
            error:statusOk?(bodyOk?null:'body_mismatch'):`http_status_${res.statusCode}`
          });
        });
        res.on('error',err=>done({ok:false,host,port,error:err?.code || err?.message || 'http_res_error'}));
      });
      const done=(val)=>{
        if (settled) return;
        settled=true;
        clearTimeout(timer);
        signal?.removeEventListener('abort',onAbort);
        try {req.destroy();} catch {}
        resolveProbe(val);
      };
      const onAbort=()=>done({ok:false,host,port,error:'aborted'});
      signal?.addEventListener('abort',onAbort,{once:true});
      const timer=setTimeout(()=>done({ok:false,host,port,error:'timeout'}),timeoutMs);
      timer.unref?.();
      req.once('error',err=>done({ok:false,host,port,error:err?.code || err?.message || 'http_req_error'}));
      req.end();
    });
  }

  async function runHttpPortReady(entry,signal) {
    const spec=entry.record.spec;
    let protocol='tcp',host='',port=null,reqPath=null;
    if (typeof spec.url==='string' && spec.url.trim()) {
      let u;
      try {u=new URL(spec.url.trim());}
      catch {
        await emitEvent(entry,'failed',`http_port_ready URL 无效：${spec.url}`,{},{ok:false,error:'invalid_url'});
        return;
      }
      if (!['http:','https:'].includes(u.protocol)) {
        await emitEvent(entry,'failed',`http_port_ready 仅支持 http/https URL`,{},{ok:false,error:'invalid_protocol'});
        return;
      }
      protocol=u.protocol;
      host=u.hostname.replace(/^\[|\]$/g,'');
      port=u.port?Number(u.port):(u.protocol==='https:'?443:80);
      reqPath=(u.pathname || '/')+(u.search || '');
    } else {
      host=String(spec.host || '127.0.0.1').trim().replace(/^\[|\]$/g,'');
      port=Number(spec.port);
      const wantHttp=spec.path!=null || spec.expect_status!=null || spec.expect_body_regex!=null ||
        ['http','https','http:','https:'].includes(String(spec.protocol || '').toLowerCase());
      protocol=wantHttp?(String(spec.protocol || 'http').toLowerCase().startsWith('https')?'https:':'http:'):'tcp';
      reqPath=wantHttp?String(spec.path || '/'):null;
    }

    if (!Number.isInteger(port) || port<1 || port>65535) {
      await emitEvent(entry,'failed',`http_port_ready 端口号无效：${spec.port}`,{},{ok:false,error:'invalid_port'});
      return;
    }

    // Security check: loopback always allowed; non-loopback LAN requires lanAllowlist; cloud metadata & public hosts blocked.
    if (isCloudMetadataHost(host)) {
      await emitEvent(entry,'failed',`禁止探测云元数据地址：${host}`,{host,port},{ok:false,error:'host_not_allowed'});
      return;
    }
    const allowlist=typeof lanAllowlist==='function'?await lanAllowlist().catch(()=>[]):(Array.isArray(lanAllowlist)?lanAllowlist:[]);
    const hostPermitted=isLoopbackHost(host) || isLanTargetAllowed(`${host}:${port}`,allowlist);
    if (!hostPermitted) {
      await emitEvent(entry,'failed',`http_port_ready 仅允许探测本机回环或 lan_allowlist 授权地址：${host}`,{host,port},{ok:false,error:'host_not_allowed',host,port});
      return;
    }

    let bodyRegex=null;
    if (spec.expect_body_regex) {
      try {bodyRegex=new RegExp(String(spec.expect_body_regex),String(spec.regex_flags || '').replace(/[gy]/g,''));}
      catch(err) {
        await emitEvent(entry,'failed',`expect_body_regex 无效：${err.message}`,{},{ok:false,error:'invalid_regex'});
        return;
      }
    }

    const candidates=host.toLowerCase()==='localhost'?['127.0.0.1','::1']:[host];
    const probeIntervalMs=clampInt(spec.probe_interval_ms,scaleMs(250),30,5000);
    const probeTimeoutMs=clampInt(spec.probe_timeout_ms,1500,150,10000);
    let attempts=0,lastError='',lastStatus=null,lastProgressEmit=0;

    while (!signal.aborted && Date.now()<entry.record.deadline_at) {
      attempts++;
      const remaining=Math.max(100,entry.record.deadline_at-Date.now());
      const curTimeout=Math.min(probeTimeoutMs,remaining);
      for (const h of candidates) {
        if (signal.aborted) return;
        const res=protocol==='tcp'
          ? await probeTcpOnce(h,port,curTimeout,signal)
          : await probeHttpOnce({
              protocol,host:h,port,path:reqPath,
              method:spec.method || 'GET',headers:spec.headers,
              timeoutMs:curTimeout,expectStatus:spec.expect_status,bodyRegex,signal
            });
        if (res.ok) {
          const fmtHost=h.includes(':')?`[${h}]`:h;
          const readyUrl=protocol==='tcp'?undefined:`${protocol}//${fmtHost}:${port}${reqPath}`;
          const elapsed=Date.now()-entry.record.started_at;
          const result={
            ok:true,ready:true,mode:protocol==='tcp'?'tcp':'http',
            host:h,port,attempts,elapsed_ms:elapsed,
            ...(readyUrl?{url:readyUrl}:{}),
            ...(res.statusCode!=null?{status_code:res.statusCode}:{}),
            ...(res.bodyPreview?{body_preview:res.bodyPreview}:{})
          };
          await emitEvent(entry,'completed',
            protocol==='tcp'?`本机端口 ${fmtHost}:${port} 已就绪`:`HTTP 服务 ${readyUrl} 已就绪 (HTTP ${res.statusCode})`,
            {host:h,port,attempts,...(res.statusCode!=null?{status_code:res.statusCode}:{})},
            result);
          return;
        }
        lastError=res.error || 'not_ready';
        if (res.statusCode!=null) lastStatus=res.statusCode;
      }
      const now=Date.now();
      if (now-lastProgressEmit>=scaleMs(2000)) {
        lastProgressEmit=now;
        await emitEvent(entry,'progress',`等待端口 ${host}:${port} 就绪（第 ${attempts} 次探测：${lastError}）`,{
          host,port,attempts,last_error:lastError,...(lastStatus!=null?{last_status:lastStatus}:{})
        });
      }
      const waitNext=Math.min(probeIntervalMs,Math.max(20,entry.record.deadline_at-Date.now()));
      await delay(waitNext,undefined,{signal}).catch(()=>{});
    }
    if (!signal.aborted) {
      await emitEvent(entry,'timed_out',`等待端口 ${host}:${port} 就绪超时`,{
        host,port,attempts,last_error:lastError,...(lastStatus!=null?{last_status:lastStatus}:{})
      },{ok:false,timed_out:true,host,port,attempts,last_error:lastError,...(lastStatus!=null?{last_status:lastStatus}:{})});
    }
  }

  function waitWin32PidExit(entry,pid,signal) {
    return new Promise((resolveExit,rejectExit)=>{
      const py=resolveDirectPython(pythonPath);
      const candidates=[];
      if (py?.executable && existsSync(py.executable)) {
        candidates.push({executable:py.executable,env:py.env});
      }
      candidates.push({executable:'python',env:process.env});
      candidates.push({executable:'python3',env:process.env});
      const script=[
        'import ctypes, json, sys',
        'pid = int(sys.argv[1])',
        'k32 = ctypes.WinDLL("kernel32", use_last_error=True)',
        'k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]',
        'k32.OpenProcess.restype = ctypes.c_void_p',
        'k32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]',
        'k32.WaitForSingleObject.restype = ctypes.c_uint32',
        'k32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]',
        'k32.GetExitCodeProcess.restype = ctypes.c_int',
        'k32.CloseHandle.argtypes = [ctypes.c_void_p]',
        'k32.CloseHandle.restype = ctypes.c_int',
        'SYNCHRONIZE = 0x00100000',
        'QUERY_LIMITED = 0x1000',
        'WAIT_OBJECT_0 = 0',
        'WAIT_TIMEOUT = 0x00000102',
        'h = k32.OpenProcess(SYNCHRONIZE | QUERY_LIMITED, False, pid)',
        'if not h:',
        '    print(json.dumps({"opened": False, "win32_error": ctypes.get_last_error()}), flush=True)',
        '    sys.exit(0)',
        'try:',
        '    while True:',
        '        w = k32.WaitForSingleObject(h, 250)',
        '        if w == WAIT_OBJECT_0:',
        '            code = ctypes.c_uint32(0)',
        '            ok = k32.GetExitCodeProcess(h, ctypes.byref(code))',
        '            ec = int(code.value) if ok else None',
        '            if ec is not None and ec >= 0x80000000: ec = ec - 0x100000000',
        '            print(json.dumps({"opened": True, "exited": True, "exit_code": ec}), flush=True)',
        '            break',
        '        if w != WAIT_TIMEOUT:',
        '            print(json.dumps({"opened": True, "exited": False, "wait_res": int(w)}), flush=True)',
        '            break',
        'finally:',
        '    k32.CloseHandle(h)'
      ].join('\n');
      let settled=false,deadlineTimer=null,activeChild=null;
      const finish=(err,val)=>{
        if (settled) return;
        settled=true;
        clearTimeout(deadlineTimer);
        signal.removeEventListener('abort',onAbort);
        entry.rearmDeadline=null;
        if (entry.child===activeChild) entry.child=null;
        if (err) rejectExit(err); else resolveExit(val);
      };
      const armDeadline=()=>{
        clearTimeout(deadlineTimer);
        if (settled || signal.aborted) return;
        const rem=Math.min(0x7fffffff,Math.max(50,entry.record.deadline_at-Date.now()));
        deadlineTimer=setTimeout(()=>{
          if (settled || signal.aborted) return;
          if (Date.now()<entry.record.deadline_at) {armDeadline();return;}
          if (activeChild) void killProcessTree(activeChild);
          finish(null,{timed_out:true});
        },rem);
        deadlineTimer.unref?.();
      };
      entry.rearmDeadline=armDeadline;
      armDeadline();
      const onAbort=()=>{
        if (activeChild) void killProcessTree(activeChild);
        finish(null,{aborted:true});
      };
      signal.addEventListener('abort',onAbort,{once:true});

      const launchCandidate=(idx)=>{
        if (settled || signal.aborted) return;
        if (idx>=candidates.length) {
          finish(null,{opened:false});
          return;
        }
        const cand=candidates[idx];
        let out='',errored=false;
        const child=spawn(cand.executable,['-I','-B','-u','-X','utf8','-c',script,String(pid)],{
          windowsHide:true,env:cand.env,stdio:['ignore','pipe','pipe']
        });
        activeChild=child;
        entry.child=child;
        child.stdout.on('data',c=>{out+=c.toString('utf8');});
        child.once('error',err=>{
          errored=true;
          if (entry.child===child) entry.child=null;
          if (err?.code==='ENOENT' && idx+1<candidates.length) {
            launchCandidate(idx+1);
            return;
          }
          finish(err);
        });
        child.once('close',()=>{
          if (settled || errored) return;
          try {finish(null,JSON.parse(out.trim()));}
          catch {finish(null,{opened:false});}
        });
      };
      launchCandidate(0);
    });
  }

  async function runProcessExit(entry,signal) {
    const spec=entry.record.spec;
    const procId=spec.proc_id || spec.process_id || spec.session_id || null;
    const runKey=spec.job_run_id || spec.code_run_id || null;
    const pid=Number.isInteger(spec.pid) && spec.pid>0 ? spec.pid : null;

    if (procId && (typeof procStatus==='function' || typeof ptyPoll==='function')) {
      let consecutiveErrors=0;
      while (!signal.aborted && Date.now()<entry.record.deadline_at) {
        let res=null;
        try {
          res=typeof procStatus==='function'
            ? await procStatus({proc_id:procId,process_id:procId,...(spec.session_id?{session_id:spec.session_id}:{}),project_root:spec.project_root},signal)
            : await ptyPoll({session_id:spec.session_id || procId,process_id:procId,offset:0},signal);
          if (!res) throw Error('proc_status_empty');
        } catch(error) {
          consecutiveErrors++;
          if (consecutiveErrors>=4) {
            await emitEvent(entry,'failed',`轮询进程退出状态失败：${error.message}`,{proc_id:procId,pid},{ok:false,error:error.message,proc_id:procId});
            return;
          }
          await delay(scaleMs(400),undefined,{signal}).catch(()=>{});
          continue;
        }
        const phase=String(res?.phase || res?.status || '').trim().toLowerCase();
        if (res?.ok===false && PERMANENT_PROCESS_ERR_RE.test(String(res.error || res.message || ''))) {
          await emitEvent(entry,'failed',`找不到指定进程 ${procId}`,{proc_id:procId},{ok:false,error:res.error || 'not_found',proc_id:procId});
          return;
        }
        consecutiveErrors=0;
        const exited=res?.exited===true || res?.finished===true || res?.running===false || res?.closed===true || TERMINAL_PROCESS_PHASES.has(phase);
        if (exited) {
          const exitCode=Number.isInteger(res?.exit_code)?res.exit_code:(Number.isInteger(res?.returncode)?res.returncode:(Number.isInteger(res?.code)?res.code:null));
          const resolvedPid=res?.pid ?? pid ?? null;
          const result={
            ok:true,exited:true,proc_id:procId,...(resolvedPid?{pid:resolvedPid}:{}),
            exit_code:exitCode,phase:phase || 'exited',
            ...(res?.output_tail?{output_tail:res.output_tail}:{}),
            elapsed_ms:Date.now()-entry.record.started_at
          };
          await emitEvent(entry,'completed',`进程 ${procId} 已退出 (exit_code=${exitCode ?? 'unknown'})`,{
            proc_id:procId,pid:resolvedPid,exit_code:exitCode
          },result);
          return;
        }
        if (spec.auto_extend===true) maybeRenewDeadline(entry,Date.now());
        await delay(scaleMs(400),undefined,{signal}).catch(()=>{});
      }
      if (!signal.aborted) {
        await emitEvent(entry,'timed_out',`等待进程 ${procId} 退出超时`,{proc_id:procId},{ok:false,timed_out:true,proc_id:procId});
      }
      return;
    }

    if (runKey && typeof processPoll==='function') {
      let consecutiveErrors=0;
      while (!signal.aborted && Date.now()<entry.record.deadline_at) {
        let res=null;
        try {
          res=await processPoll(spec,signal);
          if (!res) throw Error('process_poll_empty');
        } catch(error) {
          consecutiveErrors++;
          if (consecutiveErrors>=4) {
            await emitEvent(entry,'failed',`轮询任务退出失败：${error.message}`,{job_run_id:runKey},{ok:false,error:error.message,job_run_id:runKey});
            return;
          }
          await delay(scaleMs(500),undefined,{signal}).catch(()=>{});
          continue;
        }
        const phase=String(res?.phase || res?.status || '').trim().toLowerCase();
        if (res?.finished===true || res?.running===false || TERMINAL_PROCESS_PHASES.has(phase)) {
          const exitCode=Number.isInteger(res?.exit_code)?res.exit_code:(Number.isInteger(res?.returncode)?res.returncode:null);
          await emitEvent(entry,'completed',`后台任务 ${runKey} 已退出 (exit_code=${exitCode ?? 'unknown'})`,{
            job_run_id:runKey,exit_code:exitCode
          },{ok:true,exited:true,job_run_id:runKey,exit_code:exitCode,phase,...res});
          return;
        }
        consecutiveErrors=0;
        await delay(scaleMs(500),undefined,{signal}).catch(()=>{});
      }
      if (!signal.aborted) {
        await emitEvent(entry,'timed_out',`等待任务 ${runKey} 退出超时`,{job_run_id:runKey},{ok:false,timed_out:true,job_run_id:runKey});
      }
      return;
    }

    if (pid) {
      if (typeof pidExitProbe==='function') {
        const probeRes=await pidExitProbe(pid,signal,entry.record.deadline_at);
        if (signal.aborted) return;
        if (probeRes?.timed_out) {
          await emitEvent(entry,'timed_out',`等待进程 ${pid} 退出超时`,{pid},{ok:false,timed_out:true,pid});
          return;
        }
        const exitCode=Number.isInteger(probeRes?.exit_code)?probeRes.exit_code:null;
        await emitEvent(entry,'completed',`进程 ${pid} 已退出 (exit_code=${exitCode ?? 'unknown'})`,{pid,exit_code:exitCode},{
          ok:true,exited:true,pid,exit_code:exitCode,elapsed_ms:Date.now()-entry.record.started_at
        });
        return;
      }
      if (process.platform==='win32') {
        try {
          const winRes=await waitWin32PidExit(entry,pid,signal);
          if (signal.aborted || winRes?.aborted) return;
          if (winRes?.timed_out) {
            await emitEvent(entry,'timed_out',`等待进程 ${pid} 退出超时`,{pid},{ok:false,timed_out:true,pid});
            return;
          }
          if (winRes?.opened && winRes?.exited) {
            const exitCode=Number.isInteger(winRes.exit_code)?winRes.exit_code:null;
            await emitEvent(entry,'completed',`进程 ${pid} 已退出 (exit_code=${exitCode ?? 'unknown'})`,{pid,exit_code:exitCode},{
              ok:true,exited:true,pid,exit_code:exitCode,elapsed_ms:Date.now()-entry.record.started_at
            });
            return;
          }
        } catch {}
      }
      while (!signal.aborted && Date.now()<entry.record.deadline_at) {
        if (!isPidAlive(pid)) {
          await emitEvent(entry,'completed',`进程 ${pid} 已退出`,{pid,exit_code:null},{
            ok:true,exited:true,pid,exit_code:null,already_exited:true,elapsed_ms:Date.now()-entry.record.started_at
          });
          return;
        }
        await delay(scaleMs(400),undefined,{signal}).catch(()=>{});
      }
      if (!signal.aborted) {
        await emitEvent(entry,'timed_out',`等待进程 ${pid} 退出超时`,{pid},{ok:false,timed_out:true,pid});
      }
      return;
    }

    await emitEvent(entry,'failed','process_exit 需要 proc_id、process_id、job_run_id 或 pid',{},{ok:false,error:'missing_proc_target'});
  }

  async function runFileChange(entry,signal) {
    const spec=entry.record.spec;
    const rawTarget=spec.path || spec.file_path || spec.directory || spec.folder;
    if (!rawTarget || typeof rawTarget!=='string' || !rawTarget.trim()) {
      await emitEvent(entry,'failed','file_change 需要提供 path、file_path 或 directory',{},{ok:false,error:'missing_file_target'});
      return;
    }
    const targetPath=await resolveFolderPath(rawTarget);
    const initialStat=await stat(targetPath).catch(()=>null);
    const isDir=Boolean(initialStat?.isDirectory());
    const watchRoot=isDir?targetPath:dirname(targetPath);
    const rootStat=await stat(watchRoot).catch(()=>null);
    if (!rootStat?.isDirectory()) {
      await emitEvent(entry,'failed',`监听目录不存在：${watchRoot}`,{path:targetPath},{ok:false,error:'watch_dir_not_found',path:targetPath});
      return;
    }

    const wantEvents=new Set(Array.isArray(spec.events) && spec.events.length
      ? spec.events.map(e=>String(e).trim().toLowerCase())
      : ['create','modify']);
    const pattern=spec.filename_pattern || spec.pattern || spec.glob;
    const patternRe=globToRegex(typeof pattern==='string'?pattern.replaceAll('\\','/'):pattern);
    const recursive=isDir && Boolean(spec.recursive);
    const matches=rel=>!patternRe || patternRe.test(basename(rel)) || patternRe.test(rel);
    let contentRegex=null;
    const rawContentRe=spec.content_regex || spec.until_regex;
    if (rawContentRe) {
      try {contentRegex=new RegExp(String(rawContentRe),String(spec.regex_flags || '').replace(/[gy]/g,''));}
      catch(err) {
        await emitEvent(entry,'failed',`content_regex 格式无效：${err.message}`,{path:targetPath},{ok:false,error:'invalid_regex'});
        return;
      }
    }
    const debounceMs=clampInt(spec.debounce_ms ?? spec.settle_ms,100,15,10000);
    const targetLeaf=isDir?null:basename(targetPath);
    const targetLeafLow=targetLeaf?targetLeaf.toLowerCase():null;

    async function* matchingFiles() {
      const dirs=[''];
      while (dirs.length && !signal.aborted && Date.now()<entry.record.deadline_at) {
        const dir=dirs.pop();
        const entries=await readdir(join(watchRoot,dir),{withFileTypes:true}).catch(error=>{
          if (dir && error.code==='ENOENT') return [];
          throw error;
        });
        for (const ent of entries) {
          const rel=dir?dir+'/'+ent.name:ent.name;
          if (recursive && ent.isDirectory()) dirs.push(rel);
          if (ent.isFile() && matches(rel)) yield rel;
        }
      }
    }

    const knownMeta=new Map();

    const pendingNames=new Set();
    let wakeResolve=null,debounceTimer=null,watcherError=null;
    const fireWake=()=>{
      debounceTimer=null;
      if (wakeResolve) {const fn=wakeResolve;wakeResolve=null;fn();}
    };
    const scheduleWake=()=>{
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer=setTimeout(fireWake,debounceMs);
      debounceTimer.unref?.();
    };

    let watcher=null;
    try {
      watcher=fsWatch(watchRoot,{persistent:false,recursive},(evType,filename)=>{
        const rel=typeof filename==='string' && filename.trim()?filename.replaceAll('\\','/'):null;
        if (!isDir) {
          if (!rel || basename(rel).toLowerCase()===targetLeafLow) {
            pendingNames.add(targetLeaf);
            scheduleWake();
          }
          return;
        }
        if (rel) {
          if (matches(rel)) {
            pendingNames.add(rel);
            scheduleWake();
          }
        } else {
          // Rare OS event with null filename
          pendingNames.add('*');
          scheduleWake();
        }
      });
      watcher.on('error',err=>{
        watcherError=err;
        fireWake();
      });
    } catch(err) {
      await emitEvent(entry,'failed',`无法创建 fs.watch 文件监听：${err.message}`,{path:targetPath},{ok:false,error:err.message,path:targetPath});
      return;
    }

    const prevRearm=entry.rearmDeadline;
    entry.rearmDeadline=()=>{
      try {prevRearm?.();} catch {}
      fireWake();
    };
    const onAbort=()=>fireWake();
    signal.addEventListener('abort',onAbort,{once:true});

    // Catch creation/modification that occurred in the window between initialStat and fsWatch attach.
    if (!isDir) {
      knownMeta.set(targetLeafLow,initialStat?{exists:true,size:initialStat.size,mtimeMs:initialStat.mtimeMs}:{exists:false,size:0,mtimeMs:0});
      const postAttach=await stat(targetPath).catch(()=>null);
      const prev=knownMeta.get(targetLeafLow);
      if ((!prev?.exists && postAttach?.isFile()) ||
          (prev?.exists && (!postAttach || postAttach.size!==prev.size || Math.abs(postAttach.mtimeMs-prev.mtimeMs)>1))) {
        pendingNames.add(targetLeaf);
      }
    }

    try {
      if (isDir) {
        const batch=[];
        const snapshot=()=>Promise.all(batch.splice(0).map(async rel=>{
          const st=await stat(join(watchRoot,rel)).catch(error=>{
            if (error.code!=='ENOENT') throw error;
          });
          // A queued event may already be reflected in this first stat.
          if (pendingNames.has(rel)) {
            if (!st || st.birthtimeMs<entry.record.started_at) knownMeta.set(rel.toLowerCase(),{exists:true});
            return;
          }
          if (st) knownMeta.set(rel.toLowerCase(),{exists:true,size:st.size,mtimeMs:st.mtimeMs});
        }));
        for await (const rel of matchingFiles()) {
          if (signal.aborted || Date.now()>=entry.record.deadline_at) break;
          batch.push(rel);
          if (batch.length===32) await snapshot();
        }
        await snapshot();
      }
      while (!signal.aborted && Date.now()<entry.record.deadline_at) {
        if (watcherError) {
          await emitEvent(entry,'failed',`文件监听异常：${watcherError.message}`,{path:targetPath},{ok:false,error:watcherError.message,path:targetPath});
          return;
        }
        if (pendingNames.size>0) {
          const batch=[...pendingNames];
          pendingNames.clear();
          const candidates=new Set(batch);
          if (batch.includes('*') && isDir) {
            candidates.delete('*');
            for await (const rel of matchingFiles()) candidates.add(rel);
            for (const [rel,meta] of knownMeta) if (meta.exists) candidates.add(rel);
          }

          for (const relName of candidates) {
            const full=isDir?join(watchRoot,relName):targetPath;
            const key=isDir?relName.toLowerCase():targetLeafLow;
            const prev=knownMeta.get(key) || {exists:false,size:0,mtimeMs:0};
            const cur=await stat(full).catch(()=>null);
            let detectedEvent=null;
            if (!prev.exists && cur?.isFile()) {
              detectedEvent='create';
              knownMeta.set(key,{exists:true,size:cur.size,mtimeMs:cur.mtimeMs});
            } else if (prev.exists && !cur) {
              detectedEvent='delete';
              knownMeta.set(key,{exists:false,size:0,mtimeMs:0});
            } else if (prev.exists && cur?.isFile()) {
              if (cur.size!==prev.size || Math.abs(cur.mtimeMs-prev.mtimeMs)>1 || contentRegex) {
                detectedEvent='modify';
                knownMeta.set(key,{exists:true,size:cur.size,mtimeMs:cur.mtimeMs});
              }
            }
            if (!detectedEvent) continue;
            const eventAccepted=wantEvents.has(detectedEvent) || (wantEvents.has('rename') && (detectedEvent==='create' || detectedEvent==='delete'));
            if (!eventAccepted) continue;

            let matchedText=null;
            if (contentRegex && detectedEvent!=='delete') {
              try {
                const raw=await readFile(full,'utf8');
                const m=contentRegex.exec(raw.slice(-262144));
                if (!m) continue;
                matchedText=String(m[0] || '').slice(0,400);
              } catch {continue;}
            }

            const result={
              ok:true,
              event:detectedEvent,
              path:full,
              filename:basename(full),
              bytes:cur?.size ?? 0,
              mtime_ms:cur?.mtimeMs ?? Date.now(),
              ...(matchedText!==null?{matched_text:matchedText}:{}),
              elapsed_ms:Date.now()-entry.record.started_at
            };
            await emitEvent(entry,'completed',`检测到文件变更 (${detectedEvent})：${basename(full)}`,{
              event:detectedEvent,path:full,filename:basename(full),bytes:result.bytes
            },result);
            return;
          }
        }
        if (pendingNames.size>0 || signal.aborted) continue;
        const waitMs=Math.min(0x7fffffff,Math.max(20,entry.record.deadline_at-Date.now()));
        let timer=null;
        await new Promise(resolveWait=>{
          wakeResolve=resolveWait;
          timer=setTimeout(()=>{
            if (wakeResolve===resolveWait) wakeResolve=null;
            resolveWait();
          },waitMs);
          timer.unref?.();
        });
        clearTimeout(timer);
        wakeResolve=null;
      }
      if (!signal.aborted) {
        await emitEvent(entry,'timed_out',`等待文件变更超时：${basename(targetPath)}`,{path:targetPath},{ok:false,timed_out:true,path:targetPath});
      }
    } finally {
      signal.removeEventListener('abort',onAbort);
      entry.rearmDeadline=prevRearm || null;
      if (debounceTimer) {clearTimeout(debounceTimer);debounceTimer=null;}
      try {watcher?.close();} catch {}
    }
  }

  async function runSwarmBoard(entry,signal) {
    const spec=entry.record.spec || {};
    const swarmId=typeof spec.swarm_id==='string'?spec.swarm_id.trim():'';
    const agentId=typeof (spec.agent_id || spec.worker_name)==='string'
      ? String(spec.agent_id || spec.worker_name).trim().toLowerCase()
      : '';
    if (!swarmId || !agentId) {
      await emitEvent(entry,'failed','swarm_board 监听缺少 swarm_id 或 agent_id',{},{ok:false,error:'missing_swarm_target'});
      return;
    }
    let wakeResolve=null;
    let deadlineTimer=null;
    let wokePayload=entry.pendingSwarmWake || null;
    entry.pendingSwarmWake=null;

    const finishWake=payload=>{
      if (wokePayload) return;
      wokePayload=payload;
      if (wakeResolve) {const fn=wakeResolve;wakeResolve=null;fn();}
    };
    entry.wakeSwarm=finishWake;

    const armDeadline=()=>{
      if (deadlineTimer) {clearTimeout(deadlineTimer);deadlineTimer=null;}
      if (signal.aborted || wokePayload) return;
      const rem=Math.min(0x7fffffff,Math.max(20,entry.record.deadline_at-Date.now()));
      deadlineTimer=setTimeout(()=>{
        deadlineTimer=null;
        if (signal.aborted || wokePayload) return;
        if (Date.now()<entry.record.deadline_at) {armDeadline();return;}
        if (wakeResolve) {const fn=wakeResolve;wakeResolve=null;fn();}
      },rem);
      deadlineTimer.unref?.();
    };
    const prevRearm=entry.rearmDeadline;
    entry.rearmDeadline=()=>{
      try {prevRearm?.();} catch {}
      armDeadline();
    };
    const onAbort=()=>{
      if (wakeResolve) {const fn=wakeResolve;wakeResolve=null;fn();}
    };
    signal.addEventListener('abort',onAbort,{once:true});

    try {
      if (entry.restored && readSwarmBoard) {
        const since=Number.isSafeInteger(spec.since) ? spec.since : 0;
        let cursor=since,head=null;
        const posts=[];
        do {
          const page=await readSwarmBoard({swarm_id:swarmId,since:cursor,limit:50});
          if (signal.aborted) return;
          if (!page?.ok) {
            if (wokePayload) break;
            throw Error(page?.error || '无法恢复蜂群消息');
          }
          head??=page.head_seq;
          const delta=page.posts.filter(p=>p.seq>cursor && p.seq<=head);
          posts.push(...delta);
          if (!delta.length || !page.has_more) break;
          cursor=delta.at(-1).seq;
        } while (cursor<head);
        // A live notification can arrive during the disk read. Keep its suffix after the snapshot.
        for (const post of wokePayload?.posts || []) if (post.seq>head) posts.push(post);
        const trigger=posts.find(p=>p.from!==agentId && (spec.mentions_only===false ||
          p.mentions?.includes(agentId) || p.mentions?.includes('all')));
        if (trigger) wokePayload={since_seq:since,head_seq:Math.max(head ?? 0,wokePayload?.head_seq ?? 0),
          trigger_seq:trigger.seq,from:trigger.from,posts};
      }
      while (!signal.aborted && !wokePayload && Date.now()<entry.record.deadline_at) {
        armDeadline();
        await new Promise(resolveWait=>{
          if (signal.aborted || wokePayload) {resolveWait();return;}
          wakeResolve=resolveWait;
        });
        wakeResolve=null;
      }
      if (signal.aborted) return;
      if (wokePayload) {
        const posts=Array.isArray(wokePayload.posts)?wokePayload.posts:[];
        const headSeq=Number.isInteger(wokePayload.head_seq)
          ? wokePayload.head_seq
          : (Number.isInteger(wokePayload.latest_seq) ? wokePayload.latest_seq : (wokePayload.trigger_seq ?? 0));
        const sinceSeq=Number.isInteger(wokePayload.since_seq)
          ? wokePayload.since_seq
          : (Number.isInteger(wokePayload.since) ? wokePayload.since : (Number.isInteger(spec.since) ? spec.since : 0));
        const result={
          ok:true,
          woke:true,
          swarm_id:swarmId,
          agent_id:agentId,
          worker_name:agentId,
          since:sinceSeq,
          since_seq:sinceSeq,
          head_seq:headSeq,
          latest_seq:headSeq,
          ...(wokePayload.trigger_seq!=null?{trigger_seq:wokePayload.trigger_seq}:{}),
          ...(wokePayload.from?{from:wokePayload.from}:{}),
          posts,
          elapsed_ms:Date.now()-entry.record.started_at
        };
        await emitEvent(
          entry,
          'settled',
          `蜂群 ${swarmId} 新消息唤醒 @${agentId}（${posts.length} 条增量消息，head #${headSeq}）`,
          {swarm_id:swarmId,agent_id:agentId,worker_name:agentId,post_count:posts.length,head_seq:headSeq,latest_seq:headSeq},
          result
        );
        return;
      }
      await emitEvent(
        entry,
        'timed_out',
        `等待蜂群 ${swarmId} 消息超时 (@${agentId})`,
        {swarm_id:swarmId,agent_id:agentId,worker_name:agentId},
        {ok:false,timed_out:true,swarm_id:swarmId,agent_id:agentId,worker_name:agentId}
      );
    } finally {
      if (deadlineTimer) {clearTimeout(deadlineTimer);deadlineTimer=null;}
      signal.removeEventListener('abort',onAbort);
      entry.rearmDeadline=prevRearm || null;
      if (entry.wakeSwarm===finishWake) entry.wakeSwarm=null;
    }
  }

  async function notifySwarmBoard(swarmId,post=null,targetMembers=null) {
    const cleanSwarm=typeof swarmId==='string'?swarmId.trim():'';
    if (!cleanSwarm) return {ok:false,settled_count:0,settled_watch_ids:[],settled_agents:[]};
    const byAgent=new Map();
    const byWatchId=new Map();
    const explicitFilter=Array.isArray(targetMembers);
    if (explicitFilter) {
      for (const item of targetMembers) {
        if (typeof item==='string' && item.trim()) {
          const name=item.trim().toLowerCase();
          byAgent.set(name,{agent_id:name,posts:post?[post]:[],head_seq:post?.seq ?? 0,trigger_seq:post?.seq ?? null,from:post?.from || null});
        } else if (item && typeof item==='object') {
          const name=String(item.agent_id || item.worker_name || item.name || '').trim().toLowerCase();
          if (name) byAgent.set(name,item);
          if (typeof item.watch_id==='string' && item.watch_id.trim()) byWatchId.set(item.watch_id.trim(),item);
        }
      }
    }
    const postMentions=Array.isArray(post?.mentions)?post.mentions.map(m=>String(m).toLowerCase()):[];
    const postFrom=typeof post?.from==='string'?post.from.toLowerCase():'';
    const settledPromises=[];
    const settledWatchIds=[];
    const settledAgents=[];

    for (const entry of watches.values()) {
      const rec=entry.record;
      if (rec.kind!=='swarm_board' || TERMINAL_STATUSES.has(rec.status)) continue;
      const spec=rec.spec || {};
      if (String(spec.swarm_id || '').trim()!==cleanSwarm) continue;
      const agentId=String(spec.agent_id || spec.worker_name || '').trim().toLowerCase();
      if (!agentId) continue;

      let targetInfo=null;
      if (explicitFilter) {
        targetInfo=byWatchId.get(rec.watch_id) || byAgent.get(agentId) || null;
        if (!targetInfo) continue;
      } else {
        if (postFrom && agentId===postFrom) continue;
        const mentionsOnly=spec.mentions_only!==false;
        if (mentionsOnly && !postMentions.includes(agentId) && !postMentions.includes('all')) continue;
        const sinceSeq=Number.isInteger(spec.since)?spec.since:0;
        if (Number.isInteger(post?.seq) && post.seq<=sinceSeq) continue;
        targetInfo={
          agent_id:agentId,
          since_seq:sinceSeq,
          head_seq:post?.seq ?? 0,
          latest_seq:post?.seq ?? 0,
          trigger_seq:post?.seq ?? null,
          from:post?.from || null,
          posts:post?[post]:[]
        };
      }

      // Sync target routing metadata onto the watch record so emitEvent unicasts to exact (browser_instance, tab_id, route, agent_id)
      const targetInst=normalizeBrowserInstance(targetInfo.browser_instance);
      if (targetInst) {rec.browser_instance=targetInst;spec.browser_instance=targetInst;}
      const targetTab=Number.isInteger(targetInfo.tab_id)?targetInfo.tab_id:(Number.isInteger(targetInfo.chat_tab_id)?targetInfo.chat_tab_id:null);
      if (targetTab!==null) {rec.chat_tab_id=targetTab;spec.chat_tab_id=targetTab;}
      const targetRoute=typeof (targetInfo.chat_route || targetInfo.route)==='string' && String(targetInfo.chat_route || targetInfo.route).trim()
        ? String(targetInfo.chat_route || targetInfo.route).trim().slice(0,240)
        : null;
      if (targetRoute) {rec.chat_route=targetRoute;spec.chat_route=targetRoute;}

      const wakePayload={
        since:targetInfo.since ?? targetInfo.since_seq ?? spec.since ?? 0,
        since_seq:targetInfo.since_seq ?? targetInfo.since ?? spec.since ?? 0,
        head_seq:targetInfo.head_seq ?? targetInfo.latest_seq ?? post?.seq ?? 0,
        latest_seq:targetInfo.latest_seq ?? targetInfo.head_seq ?? post?.seq ?? 0,
        trigger_seq:targetInfo.trigger_seq ?? post?.seq ?? null,
        from:targetInfo.from || post?.from || null,
        posts:Array.isArray(targetInfo.posts) && targetInfo.posts.length ? targetInfo.posts : (post?[post]:[])
      };

      if (typeof entry.wakeSwarm==='function') {
        entry.wakeSwarm(wakePayload);
      } else {
        entry.pendingSwarmWake=wakePayload;
      }
      settledWatchIds.push(rec.watch_id);
      settledAgents.push(agentId);
      settledPromises.push(Promise.race([entry.donePromise,delay(250)]));
    }

    if (settledPromises.length) {
      await Promise.allSettled(settledPromises);
    }
    return {
      ok:true,
      settled_count:settledWatchIds.length,
      settled_watch_ids:settledWatchIds,
      settled_agents:settledAgents
    };
  }

  function dispatchRunner(entry) {
    const kind=entry.record.kind;
    const sig=entry.abort.signal;
    const runner={
      download_fs:runDownloadFs,
      download_browser:runDownloadBrowser,
      download_http:runDownloadHttp,
      web_settle:runWebSettle,
      window_settle:runWindowSettle,
      pty_wait:runPtyWait,
      pty_regex:runPtyWait,
      process_wait:runProcessWait,
      process_exit:runProcessExit,
      http_port_ready:runHttpPortReady,
      file_change:runFileChange,
      user_idle:runUserIdle,
      composite:runComposite,
      swarm_board:runSwarmBoard
    }[kind];
    void Promise.resolve()
      .then(()=>runner(entry,sig))
      .catch(async error=>{
        if (!sig.aborted && !TERMINAL_STATUSES.has(entry.record.status)) {
          await emitEvent(entry,'failed',`监听异常：${error.message}`,{},{ok:false,error:error.message});
        }
      });
  }

  async function resolveWatchId(args={}) {
    await restore();
    if (typeof args==='string') return args;
    if (typeof args?.watch_id==='string' && args.watch_id.trim()) return args.watch_id.trim();
    const reqId=typeof args?.request_id==='string' ? args.request_id.trim().slice(0,120) : '';
    if (!reqId) return null;
    const indexed=requestIndex.get(requestKey(args,reqId));
    if (indexed) return indexed.id;
    // Match by run_id first (surviving chat_route rollover), or older callers using route/session.
    const matches=r=>(r.request_id===reqId || r.spec?.request_id===reqId) &&
      (args.run_id ? r.run_id===args.run_id : (
        (!args.chat_route || r.chat_route===args.chat_route) &&
        (!args.chat_session_id || (r.spec?.chat_session_id || 'default')===args.chat_session_id)
      ));
    let best=null;
    for (const {record:r} of watches.values()) {
      if (matches(r)) {
        if (!best || (r.started_at || 0)>(best.started_at || 0)) best=r;
      }
    }
    if (best) {
      return best.watch_id;
    }
    // Disk fallback scan for historical watches by request_id
    try {
      const root=watchesRoot();
      const dirs=await readdir(root,{withFileTypes:true});
      for (const ent of dirs) {
        if (!ent.isDirectory() || !/^wt_[a-f0-9]{16}$/.test(ent.name)) continue;
        const r=await readWatchStateFromDisk(ent.name);
        if (!r) continue;
        if (matches(r) && (!best || (r.started_at || 0)>(best.started_at || 0))) {
          best=r;
        }
      }
    } catch {}
    return best?.watch_id || null;
  }

  async function start(spec={}) {
    await restore();
    const id=typeof spec.request_id==='string'?spec.request_id.trim().slice(0,120):'';
    const key=id?requestKey(spec,id):null;
    let registering=key && pendingStarts.get(key);
    if (!registering) {
      const lookup=key && requestIndex.get(key);
      if (lookup) {
        const found=await status({watch_id:lookup.id});
        if (found.phase!=='not_found') return found;
        if (requestIndex.get(key)===lookup) requestIndex.delete(key);
        return start(spec);
      }
      registering=registerWatch(spec);
      if (key) pendingStarts.set(key,registering);
    }
    let entry;
    try {entry=await registering;}
    finally {if (key && pendingStarts.get(key)===registering) pendingStarts.delete(key);}
    const wait=clampInt(spec.inline_wait_ms,5000,0,15000);
    if (wait>0 && !TERMINAL_STATUSES.has(entry.record.status)) {
      let timer;
      try {await Promise.race([entry.donePromise,new Promise(done=>{timer=setTimeout(done,wait);})]);}
      finally {clearTimeout(timer);}
    }
    return status({watch_id:entry.record.watch_id});
  }

  async function registerWatch(spec) {
    if (closing) throw Error('监听服务正在关闭');
    if (pipeName && !pipeServer && !pipeServerPending) startPipeServer();
    const kind=String(spec.kind || '').trim();
    if (!WATCH_KINDS.has(kind)) throw Error(`未知监听类型 kind：${kind}（支持：${[...WATCH_KINDS].join('/')}）`);
    if (activeCount()>=32) throw Error('同时运行的后台监听任务已达上限(32)，请先取消不再需要的监听');

    const now=Date.now();
    const watch_id='wt_'+randomBytes(8).toString('hex');
    const maxWaitMs=clampInt(spec.max_wait_ms,DEFAULT_WATCH_MS,1000,MAX_WATCH_MS);
    const request_id=typeof spec.request_id==='string' && spec.request_id.trim()?spec.request_id.trim().slice(0,120):null;
    const browser_instance=normalizeBrowserInstance(spec.browser_instance || spec._browser_instance);
    const record={
      watch_id,
      ...(request_id?{request_id}:{}),
      kind,
      status:'running',
      run_id:typeof spec.run_id==='string' && spec.run_id.trim()?spec.run_id.trim().slice(0,80):null,
      chat_route:typeof spec.chat_route==='string' && spec.chat_route.trim()?spec.chat_route.trim().slice(0,240):null,
      ...(browser_instance?{browser_instance}:{}),
      started_at:now,
      updated_at:now,
      deadline_at:now+maxWaitMs,
      finished_at:null,
      last_seq:seq,
      summary:`已启动后台监听 (${kind})`,
      progress:{elapsed_ms:0},
      result:null,
      spec:{...spec}
    };

    let resolveDone;
    const donePromise=new Promise(r=>{resolveDone=r;});
    const entry={record,abort:new AbortController(),donePromise,resolveDone,child:null,startedEmitted:false,lastStateSyncAt:0,cancelPromise:null,rearmDeadline:null};
    configureAutoExtend(entry);
    watches.set(watch_id,entry);
    try {
      if(record.run_id&&await runJournal?.isClosed?.(record.run_id))throw Error('该任务已结束，无法启动新的监听');
      if (kind==='download_fs' && !spec.include_existing) await snapshotDownloadFolder(record);
    } catch(error) {
      watches.delete(watch_id);
      throw error;
    }
    indexRequest(record);

    if(entry.abort.signal.aborted)return entry;
    if (record.run_id && runJournal) {
      void runJournal.pin({run_id:record.run_id,watches:[watch_id]}).catch(()=>{});
    }
    // Single coalesced fsync atomic write of state.json inside emitEvent (eliminates redundant pre-write).
    await emitEvent(entry,'running',record.summary,{elapsed_ms:0});
    syncHeartbeatTimer();
    if(!entry.abort.signal.aborted)dispatchRunner(entry);

    return entry;
  }

  async function status(args={}) {
    const watchId=await resolveWatchId(args);
    const entry=watchId?watches.get(watchId):null;
    if (entry) {
      const r=entry.record;
      const terminal=TERMINAL_STATUSES.has(r.status);
      return {
        ok:terminal?(r.status==='completed' || r.status==='settled'):true,
        phase:terminal?r.status:'waiting_external',
        status:r.status,
        watch_id:r.watch_id,
        ...(r.request_id?{request_id:r.request_id}:{}),
        seq:r.last_seq,
        kind:r.kind,
        run_id:r.run_id,
        chat_route:r.chat_route,
        summary:r.summary,
        progress:{...(r.progress || {}),elapsed_ms:(r.finished_at || Date.now())-r.started_at},
        deadline_at:r.deadline_at,
        ...(r.extended_count?{extended_count:r.extended_count}:{}),
        ...(r.auto_extended_count?{auto_extended_count:r.auto_extended_count}:{}),
        ...(terminal?{result:r.result}:{poll_hint_ms:5000})
      };
    }
    // Check disk for historical/evicted watch state
    if (watchId) {
      const r=await readWatchStateFromDisk(watchId);
      if (r) {
        const terminal=TERMINAL_STATUSES.has(r.status);
        return {
          ok:terminal?(r.status==='completed' || r.status==='settled'):false,
          phase:r.status,status:r.status,watch_id:r.watch_id,
          ...(r.request_id?{request_id:r.request_id}:{}),
          seq:r.last_seq,kind:r.kind,
          summary:r.summary,progress:r.progress,result:r.result
        };
      }
    }
    return {ok:false,phase:'not_found',watch_id:watchId ?? args?.watch_id,request_id:args?.request_id,error:'未找到该监听任务'};
  }

  async function cancel(args={}) {
    const watchId=await resolveWatchId(args);
    const entry=watchId?watches.get(watchId):null;
    if (!entry) return {ok:false,phase:'not_found',watch_id:watchId ?? args?.watch_id};
    return cancelEntry(entry);
  }

  async function cancelEntry(entry){
    const watchId=entry.record.watch_id;
    if (entry.cancelPromise) return entry.cancelPromise;
    if (TERMINAL_STATUSES.has(entry.record.status)) {
      return {ok:true,watch_id:watchId,status:entry.record.status,already_terminal:true};
    }
    // Atomically abort and claim terminal status before awaiting slow child teardown.
    entry.abort.abort(Error('cancelled'));
    const emitPromise=emitEvent(entry,'cancelled','监听已取消',entry.record.progress,{ok:false,cancelled:true});
    entry.cancelPromise=(async()=>{
      if (entry.child) await killProcessTree(entry.child);
      if (Array.isArray(entry.record.child_watch_ids)) {
        for (const cid of entry.record.child_watch_ids)if(watches.has(cid))await cancelEntry(watches.get(cid));
      }
      await emitPromise;
      return {ok:true,phase:'cancelled',status:'cancelled',watch_id:watchId,seq:entry.record.last_seq};
    })();
    return entry.cancelPromise;
  }

  async function cancelRun(runId){
    await restore();
    const owned=[...watches.values()].filter(entry=>entry.record.run_id===runId);
    await Promise.all(owned.map(entry=>cancel({watch_id:entry.record.watch_id})));
  }

  async function extend(args={}) {
    const watchId=await resolveWatchId(args);
    const entry=watchId?watches.get(watchId):null;
    if (!entry) return {ok:false,phase:'not_found',watch_id:watchId ?? args?.watch_id,request_id:args?.request_id,error:'未找到该监听任务'};
    const rec=entry.record;
    if (TERMINAL_STATUSES.has(rec.status)) {
      return {ok:false,phase:rec.status,status:rec.status,watch_id:watchId,already_terminal:true,error:'监听任务已结束，无法续期'};
    }
    const now=Date.now();
    let nextDeadline;
    if (Number.isSafeInteger(args.deadline_at) && args.deadline_at>now) {
      nextDeadline=Math.min(now+MAX_WATCH_MS,args.deadline_at);
    } else {
      const addMs=clampInt(args.extend_ms ?? args.add_ms ?? args.extra_ms,DEFAULT_WATCH_MS,1000,MAX_WATCH_MS);
      nextDeadline=Math.min(now+MAX_WATCH_MS,Math.max(now,rec.deadline_at || now)+addMs);
    }
    rec.deadline_at=nextDeadline;
    rec.extended_count=(rec.extended_count || 0)+1;
    rec.updated_at=now;
    entry.maxTotalWaitMs=Math.max(entry.maxTotalWaitMs || 0,nextDeadline-(rec.started_at || now));
    try {entry.rearmDeadline?.();} catch {}
    await persistWatchState(entry,{force:true});
    if (rec.kind==='composite' && Array.isArray(rec.child_watch_ids)) {
      for (const cid of rec.child_watch_ids) {
        const childEntry=watches.get(cid);
        if (childEntry && !TERMINAL_STATUSES.has(childEntry.record.status) && (childEntry.record.deadline_at || 0)<nextDeadline) {
          await extend({watch_id:cid,deadline_at:nextDeadline}).catch(()=>{});
        }
      }
    }
    return {
      ok:true,
      phase:'waiting_external',
      status:rec.status,
      watch_id:watchId,
      ...(rec.request_id?{request_id:rec.request_id}:{}),
      seq:rec.last_seq,
      kind:rec.kind,
      run_id:rec.run_id,
      chat_route:rec.chat_route,
      summary:rec.summary,
      progress:{...(rec.progress || {}),elapsed_ms:Math.max(0,now-(rec.started_at || now))},
      deadline_at:rec.deadline_at,
      extended_count:rec.extended_count,
      ...(rec.auto_extended_count?{auto_extended_count:rec.auto_extended_count}:{})
    };
  }

  function list(args={}) {
    const activeOnly=args.active_only===true;
    const runId=args.run_id || null;
    const chatRoute=args.chat_route || null;
    const browserInstance=normalizeBrowserInstance(args.browser_instance || args._browser_instance);
    const items=[];
    for (const {record:r} of watches.values()) {
      if (activeOnly && TERMINAL_STATUSES.has(r.status)) continue;
      if (runId && r.run_id!==runId) continue;
      if (chatRoute && r.chat_route!==chatRoute) continue;
      const recInst=normalizeBrowserInstance(r.browser_instance || r.spec?.browser_instance || r.spec?._browser_instance);
      if (browserInstance && recInst && recInst!==browserInstance) continue;
      items.push({
        watch_id:r.watch_id,...(r.request_id?{request_id:r.request_id}:{}),kind:r.kind,status:r.status,run_id:r.run_id,chat_route:r.chat_route,
        ...(recInst?{browser_instance:recInst}:{}),
        summary:r.summary,progress:r.progress,started_at:r.started_at,updated_at:r.updated_at,deadline_at:r.deadline_at,last_seq:r.last_seq
      });
    }
    items.sort((a,b)=>(b.updated_at || 0)-(a.updated_at || 0));
    return {ok:true,latest_seq:seq,active_count:activeCount(),watches:items.slice(0,64)};
  }

  function subscribe(args={}) {
    const sinceSeq=Number.isSafeInteger(args.since_seq)?args.since_seq:0;
    const through=Number.isSafeInteger(args.until_seq)?Math.min(seq,args.until_seq):seq;
    const runId=args.run_id || null;
    const chatRoute=args.chat_route || null;
    const browserInstance=normalizeBrowserInstance(args.browser_instance || args._browser_instance);
    const maxEvents=clampInt(args.limit,200,1,500);
    let replayCursor=sinceSeq;
    let gap=eventHistory.length>0 && sinceSeq<eventHistory[0].seq-1;
    const matched=eventHistory.filter(ev=>{
      if (ev.seq<=sinceSeq||ev.seq>through) return false;
      // Terminal retention and restart recovery can also leave holes inside the ring.
      if (ev.seq>replayCursor+1) gap=true;
      replayCursor=Math.max(replayCursor,ev.seq);
      if (runId && ev.run_id!==runId) return false;
      if (chatRoute && ev.chat_route!==chatRoute) return false;
      const evInst=normalizeBrowserInstance(ev.browser_instance);
      if (browserInstance && evInst && evInst!==browserInstance) return false;
      return true;
    });
    // Bound serialized payload well below the 3MB Named Pipe IPC cap.
    const events=[];
    let budgetBytes=2*1024*1024;
    for (const ev of matched.slice(0,maxEvents)) {
      const sz=Buffer.byteLength(JSON.stringify(ev),'utf8');
      if (events.length>0 && sz>budgetBytes) break;
      budgetBytes-=sz;
      events.push(ev);
    }
    const active=list({active_only:true,run_id:runId,chat_route:chatRoute,browser_instance:browserInstance}).watches;
    return {ok:true,latest_seq:through,active_watches:active,events,...(gap || replayCursor<through?{gap:true}:{}),
      ...(events.length<matched.length?{has_more:true,next_seq:events[events.length-1].seq}:{})};
  }

  function restore() {
    return restoring??=(restoreFromDisk().catch(error=>{restoring=null;throw error;}));
  }

  async function readLastTerminalEventFromDisk(watchDir,record) {
    try {
      const evFile=join(watchDir,'events.jsonl');
      const info=await stat(evFile);
      const readLen=Math.min(info.size,65536);
      if (readLen>0) {
        const fh=await open(evFile,'r');
        let raw='';
        try {
          const buf=Buffer.alloc(readLen);
          const {bytesRead}=await fh.read(buf,0,readLen,info.size-readLen);
          raw=buf.subarray(0,bytesRead).toString('utf8');
        } finally {await fh.close().catch(()=>{});}
        const lines=raw.split('\n').filter(Boolean);
        for (let i=lines.length-1;i>=0;i--) {
          try {
            const parsed=JSON.parse(lines[i]);
            if (parsed && TERMINAL_STATUSES.has(parsed.status) && Number.isSafeInteger(parsed.seq) && parsed.seq>0) {
              return parsed;
            }
          } catch {}
        }
      }
    } catch {}
    if (Number.isSafeInteger(record?.last_seq) && record.last_seq>0) {
      const started=record.started_at || 0;
      const finished=record.finished_at || record.updated_at || started;
      const browserInstance=normalizeBrowserInstance(record.browser_instance || record.spec?.browser_instance || record.spec?._browser_instance);
      return {
        event:'async_job',
        seq:record.last_seq,
        watch_id:record.watch_id,
        kind:record.kind,
        status:record.status,
        run_id:record.run_id || null,
        chat_route:record.chat_route || null,
        ...(browserInstance?{browser_instance:browserInstance}:{}),
        progress:{summary:record.summary || '',...(record.progress || {}),elapsed_ms:Math.max(0,finished-started)},
        result:record.result?compactEventResult(record.result):null,
        ts:finished || Date.now()
      };
    }
    return null;
  }

  async function restoreFromDisk() {
    if (closing) return;
    if (pipeName && !pipeServer && !pipeServerPending) startPipeServer();
    const root=watchesRoot();
    try {
      const s=JSON.parse(await readFile(join(root,'seq.json'),'utf8'));
      if (Number.isSafeInteger(s?.seq) && s.seq>seq) seq=s.seq;
    } catch {}
    if (closing) return;
    let dirs=[];
    try {dirs=await readdir(root,{withFileTypes:true});} catch {return;}
    if (closing) return;
    const now=Date.now();
    const terminalRecords=[];
    const expiredRecords=[];
    const toDispatch=[];
    for (const ent of dirs) {
      if (closing) return;
      if (!ent.isDirectory() || !/^wt_[a-f0-9]{16}$/.test(ent.name)) continue;
      try {
        const watchDir=join(root,ent.name);
        const r=JSON.parse(await readFile(join(watchDir,'state.json'),'utf8'));
        if (closing) return;
        indexRequest(r);
        seq=Math.max(seq,Number(r.last_seq)||0);
        if (TERMINAL_STATUSES.has(r.status)) {
          terminalRecords.push({watchDir,record:r});
          continue;
        }
        if (r.deadline_at && r.deadline_at<=now) {
          expiredRecords.push(r);
          continue;
        }
        if (watches.has(r.watch_id)) continue;
        let resolveDone;
        const donePromise=new Promise(res=>{resolveDone=res;});
        const entry={record:r,abort:new AbortController(),donePromise,resolveDone,child:null,startedEmitted:true,lastStateSyncAt:now,cancelPromise:null,rearmDeadline:null,restored:true};
        configureAutoExtend(entry);
        watches.set(r.watch_id,entry);
        toDispatch.push(entry);
      } catch {}
    }
    if (closing) return;
    // Replay recent terminal events into eventHistory so reconnecting clients never lose terminal outcomes.
    if (terminalRecords.length>0) {
      terminalRecords.sort((a,b)=>((b.record.last_seq || 0)-(a.record.last_seq || 0)) || ((b.record.finished_at || b.record.updated_at || 0)-(a.record.finished_at || a.record.updated_at || 0)));
      const seenKeys=new Set(eventHistory.map(ev=>`${ev.watch_id}:${ev.seq}`));
      for (const {watchDir,record} of terminalRecords.slice(0,500)) {
        if (closing) return;
        const ev=await readLastTerminalEventFromDisk(watchDir,record);
        if (!ev) continue;
        seq=Math.max(seq,ev.seq);
        const key=`${ev.watch_id}:${ev.seq}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          eventHistory.push(ev);
        }
      }
      eventHistory.sort((a,b)=>(a.seq || 0)-(b.seq || 0));
      while (eventHistory.length>MAX_EVENT_HISTORY) {
        let dropIdx=-1;
        for (let i=0;i<eventHistory.length;i++) {
          if (!TERMINAL_STATUSES.has(eventHistory[i]?.status)) {dropIdx=i;break;}
        }
        if (dropIdx>=0) eventHistory.splice(dropIdx,1);
        else eventHistory.shift();
      }
    }
    // Emit formal timed_out events advancing seq for watches whose deadlines passed during downtime.
    expiredRecords.sort((a,b)=>(a.deadline_at || 0)-(b.deadline_at || 0));
    for (const r of expiredRecords) {
      if (closing) return;
      const tempEntry={
        record:r,abort:new AbortController(),donePromise:Promise.resolve(r),resolveDone:()=>{},
        child:null,startedEmitted:true,lastStateSyncAt:0,cancelPromise:null,rearmDeadline:null
      };
      await emitEvent(tempEntry,'timed_out','监听在服务重启前已超时',r.progress || {},{ok:false,timed_out:true,restored_expired:true});
    }
    if (closing) return;
    // Dispatch leaf watches before composite watches so children are already live in `watches`.
    toDispatch.sort((a,b)=>(a.record.kind==='composite'?1:0)-(b.record.kind==='composite'?1:0));
    for (const entry of toDispatch) {
      if (closing) return;
      if(entry.record.run_id&&await runJournal?.isClosed?.(entry.record.run_id)){
        await cancelEntry(entry);
      }else if(!entry.abort.signal.aborted)dispatchRunner(entry);
    }
    syncHeartbeatTimer();
  }

  function onEvent(fn) {
    localListeners.add(fn);
    return ()=>localListeners.delete(fn);
  }

  async function close() {
    closing=true;
    if (heartbeatTimer) {clearInterval(heartbeatTimer);heartbeatTimer=null;}
    for (const entry of watches.values()) {
      if (!TERMINAL_STATUSES.has(entry.record.status)) {
        entry.abort.abort(Error('shutdown'));
        if (entry.child) await killProcessTree(entry.child);
        if (entry.record.pty_cursor) await persistWatchState(entry);
        try {entry.resolveDone?.(entry.record);} catch {}
      }
    }
    localListeners.clear();
    pendingStarts.clear();
    for (const sock of eventClients) {try {sock.destroy();} catch {}}
    eventClients.clear();
    eventClientMeta.clear();
    if (pendingPipeSrv) {
      try {pendingPipeSrv.close();} catch {}
      pendingPipeSrv=null;
      pipeServerPending=false;
    }
    if (pipeServer) {
      await new Promise(r=>pipeServer.close(()=>r())).catch(()=>{});
      pipeServer=null;
    }
    if (seq>0) await persistSeq({force:true});
  }

  startPipeServer();

  return {
    start,status,cancel,cancelRun,extend,list,subscribe,restore,close,startPipeServer,
    rebindRun,broadcastEvent,notifySwarmBoard,
    activeCount,activeWatchIds,onEvent,forgetRecord,
    eventClientCount:()=>eventClients.size,
    get latestSeq() {return seq;},
    get eventsPipeName() {return pipeName;}
  };
}
