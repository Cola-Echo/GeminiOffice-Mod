import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync,unlinkSync,readdirSync,statSync} from 'node:fs';
import {readdir as readdirAsync,rename as renameAsync,stat as statAsync,unlink as unlinkAsync,writeFile as writeFileAsync} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isReadOnlyToolCall} from './policy.mjs';

const checksum=value=>createHash('sha256').update(value).digest('hex');
// The stock client can assign a fresh RPC ID to the same operation after reconnecting.
// Job, run and browser request IDs are part of the tool arguments.
function writeFingerprint(params) {
  const content=JSON.stringify([params?.name,params?.arguments ?? {}],(_,v)=>
    v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
  return checksum(content);
}
// These executors journal the request ID and its complete signature before
// dispatch. After a transport restart they can return their existing receipt.
export function receiptBacked(params) {
  const a=params?.arguments;
  if(!a || typeof a!=='object') return false;
  const hasReqId=/^[A-Za-z0-9_-]{1,80}$/.test(a.request_id || '');
  const hasJobId=/^[A-Za-z0-9._-]{1,80}$/.test(a.job_id || '');
  const hasRunId=/^[A-Za-z0-9._-]{1,80}$/.test(a.run_id || '');
  const hasIdemKey=/^[A-Za-z0-9._-]{1,80}$/.test(a.idempotency_key || '');
  if (hasIdemKey) return true;
  if (hasReqId) {
    if (params.name==='office.browser' && ['attach','open','navigate','close','act'].includes(a.action) ||
        params.name==='windows.Window' && a.action==='act' && Number.isSafeInteger(a.hwnd) && typeof a.view==='string' ||
        params.name==='office.files' && ['copy','move','rename','trash','extract','compress','write_text','write_bytes','mkdir'].includes(a.action) ||
        params.name==='office.apply_patch' || params.name==='office.code_patch' ||
        params.name==='office.exec_pty' || params.name==='office.write_stdin' ||
        params.name==='office.batch' && (a.action===undefined || a.action==='run') ||
        params.name==='windows.App' && a.kind==='game' && a.mode==='launch') return true;
  }
  if (hasJobId && ['office.deliver','office.fill_template'].includes(params.name)) return true;
  if (hasRunId && ['office.code_exec','office.python_script','office.code_check','office.exec_pty','office.write_stdin','office.code_patch'].includes(params.name)) return true;
  return false;
}
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function readCall(name,args={}) {
  return isReadOnlyToolCall(name,args);
}

// Session identifiers are stored as hashes. The negotiated protocol and recent write fingerprints
// survive a gateway restart. Documents, commands, results and browser headers are never persisted.
export function durableOfficeSessions(configPath,port,path,sessionTimeout,options={}) {
  const base=join(dirname(resolve(configPath)),'.mcp-sessions',checksum(JSON.stringify([resolve(configPath),port,path])).slice(0,20));
  mkdirSync(base,{recursive:true});
  const ttl=sessionTimeout || 24*3600000, active=new Map(), restoring=new Map(), restored=new Map(), forgotten=new Set();
  const restoreWindowMs=Number.isFinite(options?.restoreWindowMs) && options.restoreWindowMs>=0 ? options.restoreWindowMs : 60000;
  const pendingAbandonTimeoutMs=Number.isFinite(options?.pendingAbandonTimeoutMs) && options.pendingAbandonTimeoutMs>=0 ? options.pendingAbandonTimeoutMs : 300000;
  const token=randomUUID(), origin=req=>req.get('origin') || '', slot=id=>join(base,checksum(id)+'.json');
  const tmpMaxAge=Math.min(ttl,3600000);
  const abandonTimers=new Set();
  function sweepDiskSessions() {
    try {
      const now=Date.now();
      for (const file of readdirSync(base)) {
        const isSession=/^[0-9a-f]{64}\.json$/.test(file);
        const isTemp=/^[0-9a-f]{64}\.json\.[^/\\]+\.tmp$/.test(file);
        if (!isSession && !isTemp) continue;
        try {
          const maxAge=isTemp?tmpMaxAge:ttl;
          if (now-statSync(join(base,file)).mtimeMs>maxAge) unlinkSync(join(base,file));
        } catch {}
      }
    } catch {}
  }
  async function sweepDiskSessionsAsync() {
    try {
      const now=Date.now();
      const files=await readdirAsync(base);
      for (const file of files) {
        const isSession=/^[0-9a-f]{64}\.json$/.test(file);
        const isTemp=/^[0-9a-f]{64}\.json\.[^/\\]+\.tmp$/.test(file);
        if (!isSession && !isTemp) continue;
        try {
          const info=await statAsync(join(base,file));
          const maxAge=isTemp?tmpMaxAge:ttl;
          if (now-info.mtimeMs>maxAge) await unlinkAsync(join(base,file)).catch(()=>{});
        } catch {}
      }
    } catch {}
  }
  sweepDiskSessions();
  const sweepTimer=setInterval(()=>{void sweepDiskSessionsAsync();},1800000);
  sweepTimer.unref?.();
  let lastPrune=Date.now();
  function pruneMaps() {
    const now=Date.now();
    if (now-lastPrune<300000 && active.size<256 && restored.size<256) return;
    lastPrune=now;
    for (const [k,v] of active) {
      if (now-v.time>ttl) { cancelPendingDebounce(k); active.delete(k); restored.delete(k); }
    }
    while (active.size>512) {
      const oldest=active.keys().next().value;
      cancelPendingDebounce(oldest); active.delete(oldest); restored.delete(oldest);
    }
    while (restored.size>512) restored.delete(restored.keys().next().value);
  }
  const writeChains=new Map();
  const debounceTimers=new Map();
  function cancelPendingDebounce(id) {
    const timer=debounceTimers.get(id);
    if (timer) { clearTimeout(timer); debounceTimers.delete(id); }
  }
  async function persistRowAtomic(id,row) {
    const to=slot(id);
    const temp=to+'.'+randomUUID()+'.tmp';
    try {
      await writeFileAsync(temp,JSON.stringify(row),{mode:0o600});
      for (let attempt=0;attempt<6;attempt++) {
        try {
          await renameAsync(temp,to);
          return;
        } catch(error) {
          if (!['EPERM','EBUSY','EACCES'].includes(error?.code) || attempt===5) throw error;
          await delay(15*(attempt+1));
        }
      }
    } catch(error) {
      // B-15: Always unlink temporary staging file even if writeFileAsync failed mid-write.
      await unlinkAsync(temp).catch(()=>{});
      throw error;
    }
  }
  function withSessionLock(id,fn) {
    const prev=writeChains.get(id) || Promise.resolve();
    const next=prev.catch(()=>{}).then(fn);
    const tracked=next.finally(()=>{ if (writeChains.get(id)===tracked) writeChains.delete(id); });
    tracked.catch(()=>{});
    writeChains.set(id,tracked);
    return next;
  }
  function scheduleRetryRename(id,temp,to,row) {
    void withSessionLock(id,async()=>{
      for (let attempt=0; attempt<6; attempt++) {
        if (active.get(id)!==row) {
          await unlinkAsync(temp).catch(()=>{});
          return;
        }
        try {
          await delay(15*(attempt+1));
          if (active.get(id)!==row) {
            await unlinkAsync(temp).catch(()=>{});
            return;
          }
          await renameAsync(temp,to);
          return;
        } catch (error) {
          if (!['EPERM','EBUSY','EACCES'].includes(error?.code) || attempt===5) break;
        }
      }
      await unlinkAsync(temp).catch(()=>{});
    }).catch(()=>{});
  }
  function save(id,row) {
    cancelPendingDebounce(id);
    active.set(id,row);
    pruneMaps();
    const to=slot(id),temp=to+'.'+randomUUID()+'.tmp';
    let wrote=false;
    try {
      writeFileSync(temp,JSON.stringify(row),{mode:0o600});
      wrote=true;
      renameSync(temp,to);
      return;
    } catch (error) {
      if (wrote && ['EPERM','EBUSY','EACCES'].includes(error?.code)) {
        // Non-blocking async retry instead of stalling the Express event loop with Atomics.wait.
        scheduleRetryRename(id,temp,to,row);
        return;
      }
      // B-15: Clean up partial/failed temp file on ANY write or rename failure.
      try {unlinkSync(temp);} catch {}
      throw error;
    }
  }
  function scheduleSave(id,debounceMs=50) {
    pruneMaps();
    cancelPendingDebounce(id);
    const timer=setTimeout(()=>{
      debounceTimers.delete(id);
      void withSessionLock(id,async()=>{
        const latest=active.get(id);
        if (!latest) return;
        const bumped={...latest,time:Date.now()};
        active.set(id,bumped);
        await persistRowAtomic(id,bumped);
      }).catch(()=>{});
    },debounceMs);
    timer.unref?.();
    debounceTimers.set(id,timer);
  }
  function existing(id,req) {
    if(typeof id!=='string' || !uuid.test(id)) return;
    let row=active.get(id);
    if(!row) try {row=JSON.parse(readFileSync(slot(id),'utf8'));} catch {return;}
    if(row.origin!==origin(req) || (!active.has(id) && Date.now()-row.time>ttl)) return;
    return row;
  }
  function activeRestoredState(id,row,now=Date.now()) {
    const entry=restored.get(id);
    if (!entry) return null;
    if (now-entry.at>restoreWindowMs) {
      restored.delete(id);
      if (row && entry.pendingAtRestore?.size && Array.isArray(row.pending) && row.pending.some(s=>entry.pendingAtRestore.has(s))) {
        const cleaned={...row,pending:row.pending.filter(s=>!entry.pendingAtRestore.has(s))};
        active.set(id,cleaned);
        return {expiredCleaned:cleaned};
      }
      return null;
    }
    return entry;
  }
  function internal(req) {return req.get('x-office-session-proof')===token && uuid.test(req.get('x-office-session-restore') || '');}
  function issued(id,req) {
    if(internal(req)) return;
    const initialRow={time:Date.now(),origin:origin(req),protocol:req.body?.params?.protocolVersion || '2024-11-05',writes:[],pending:[]};
    // B-15: Serialize issued() inside withSessionLock when an async lock chain is already active for this session.
    if (writeChains.has(id)) {
      cancelPendingDebounce(id);
      active.set(id,initialRow);
      pruneMaps();
      void withSessionLock(id,async()=>{
        if (active.get(id)!==initialRow) return;
        await persistRowAtomic(id,initialRow);
      }).catch(()=>{});
      return;
    }
    save(id,initialRow);
  }
  function forget(id) {
    if(!uuid.test(id)) return Promise.resolve();
    if (restoring.has(id)) forgotten.add(id);
    cancelPendingDebounce(id);
    active.delete(id);restored.delete(id);
    const to=slot(id);
    return withSessionLock(id,async()=>{
      if (active.has(id)) return;
      for (let attempt=0;attempt<6;attempt++) {
        try {
          await unlinkAsync(to);
          return;
        } catch(error) {
          if (error?.code==='ENOENT') return;
          if (!['EPERM','EBUSY','EACCES'].includes(error?.code) || attempt===5) return;
          await delay(15*(attempt+1));
        }
      }
    }).catch(()=>{});
  }
  function uncertain(res,id,message='网关已重启，请用原作业编号或页面回执核对执行结果。') {
    return res.status(200).json({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',
      text:JSON.stringify({ok:false,phase:'needs_review',message})}]}});
  }
  const middleware=has=>async(req,res,next)=>{
    const id=req.get('mcp-session-id');
    if(!id || internal(req)) return next();
    const row=existing(id,req);
    if(!row) {
      // A live transport is bound to the same origin as its handshake.
      if(has(id)) return res.status(404).json({jsonrpc:'2.0',id:req.body?.id??null,error:{code:-32000,message:'Session not found'}});
      return next();
    }
    if(req.method==='DELETE') {
      try { await forget(id); } catch {}
      if(!has(id)) return res.status(200).end();
      return next();
    }
    const msg=req.body, write=msg?.method==='tools/call' && !readCall(msg.params?.name,msg.params?.arguments);
    const stamp=write && writeFingerprint(msg.params);
    if(!has(id)) {
      // Restore transport BEFORE checking write idempotency so brand-new writes after restart
      // never deadlock behind !has(id), while pre-restart replays are still caught via restored set below.
      if(!restoring.has(id)) {
        forgotten.delete(id);
        const handshake=(async()=>{
          const head={'content-type':'application/json',accept:'application/json, text/event-stream',
            'x-office-session-proof':token,'x-office-session-restore':id};
          if(row.origin) head.origin=row.origin;
          const loopback=req.socket.localAddress==='::1'?'[::1]':'127.0.0.1';
          const endpoint='http://'+loopback+':'+port+path;
          const response=await fetch(endpoint,{method:'POST',headers:head,
            signal:AbortSignal.timeout(6000),body:JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{
              protocolVersion:row.protocol,capabilities:{},clientInfo:{name:'office-session-recovery',version:'1'}}})});
          if(!response.ok || response.headers.get('mcp-session-id')!==id) throw Error('会话恢复失败');
          await response.text();
          const ready=await fetch(endpoint,{method:'POST',headers:{...head,'mcp-session-id':id},
            signal:AbortSignal.timeout(6000),body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
          if(!ready.ok) throw Error('会话恢复握手未完成');
          await ready.arrayBuffer();
          if (forgotten.has(id)) {
            await fetch(endpoint,{method:'DELETE',headers:{...head,'mcp-session-id':id},signal:AbortSignal.timeout(3000)}).catch(()=>{});
            return;
          }
          restored.set(id,{
            at:Date.now(),
            stamps:new Set([...(row.writes || []),...(row.pending || [])]),
            pendingAtRestore:new Set(row.pending || [])
          });
        })().finally(()=>{restoring.delete(id);forgotten.delete(id);});
        restoring.set(id,handshake);
      }
    }
    try {
      if(restoring.has(id)) await restoring.get(id);
      if(write) {
        const decision=await withSessionLock(id,async()=>{
          let fresh=existing(id,req);
          if(!fresh) return {status:404};
          const restoredEntry=activeRestoredState(id,fresh);
          if(restoredEntry?.expiredCleaned) fresh=restoredEntry.expiredCleaned;
          const previous=restoredEntry && !restoredEntry.expiredCleaned ? restoredEntry.stamps : null;
          const backed=receiptBacked(msg.params);
          if(!backed && previous && (previous.has(stamp) || previous.has(checksum(JSON.stringify([msg.id,msg.params]))))) {
            return {uncertain:true};
          }
          const pending=fresh.pending || [];
          const restoredReplay=backed && Boolean(previous?.has(stamp));
          if(pending.includes(stamp) && !restoredReplay) {
            return {uncertain:true,message:'请用原作业编号或页面回执核对正在执行的写入。'};
          }
          if(restoredReplay) {
            previous.delete(stamp);
            restoredEntry.pendingAtRestore?.delete(stamp);
          }
          cancelPendingDebounce(id);
          const nextRow={...fresh,time:Date.now(),pending:[...new Set([...pending,stamp])].slice(-128)};
          active.set(id,nextRow);
          pruneMaps();
          await persistRowAtomic(id,nextRow);
          return {ok:true,backed};
        });
        if(decision.status===404) return res.status(404).json({jsonrpc:'2.0',id:msg?.id??null,error:{code:-32000,message:'Session not found'}});
        if(decision.uncertain) return uncertain(res,msg.id,decision.message);
        const backedWrite=decision.backed===true;
        let settled=false;
        let earlyClosed=false;
        let abandonTimer=null;
        const origEnd=typeof res.end==='function' ? res.end : null;
        let wrappedEnd=false;
        const clearAbandonTimer=()=>{
          if (abandonTimer) {
            clearTimeout(abandonTimer);
            abandonTimers.delete(abandonTimer);
            abandonTimer=null;
          }
        };
        const restoreEnd=()=>{
          if (wrappedEnd && origEnd) {
            wrappedEnd=false;
            try { res.end=origEnd; } catch {}
          }
        };
        const settlePending=(recordCompleted)=>{
          if(settled) return;
          settled=true;
          clearAbandonTimer();
          restoreEnd();
          res.off?.('finish',onFinish);
          res.off?.('close',onClose);
          res.off?.('error',onError);
          void withSessionLock(id,async()=>{
            const current=active.get(id);
            if(!current?.pending?.includes(stamp)) return;
            cancelPendingDebounce(id);
            const nextRow={
              ...current,
              time:Date.now(),
              pending:current.pending.filter(x=>x!==stamp),
              writes:recordCompleted
                ? [...(current.writes || []).filter(x=>x!==stamp),stamp].slice(-128)
                : (current.writes || [])
            };
            active.set(id,nextRow);
            await persistRowAtomic(id,nextRow);
          }).catch(()=>{
            /* Keep the persisted pending marker for manual reconciliation. */
          });
        };
        const onFinish=()=>settlePending(true);
        const onError=()=>settlePending(false);
        if (origEnd) {
          wrappedEnd=true;
          res.end=function(...endArgs) {
            restoreEnd();
            try { return origEnd.apply(this,endArgs); }
            finally { if (earlyClosed && !settled) settlePending(true); }
          };
        }
        const onClose=()=>{
          if(settled) return;
          if(res.writableEnded===true) {
            settlePending(true);
            return;
          }
          // Premature disconnect before response ended:
          // - Receipt-backed writes (idempotent via job_id/run_id/request_id on backend) release
          //   `pending` without recording completion so the client can safely poll/resume its receipt.
          // - Non-receipt-backed writes (B-15) MUST keep `pending` intact while the backend is still
          //   running, AND keep `onFinish` / `res.end` / downstream Promise / bounded abandon timer
          //   armed so `pending` is ALWAYS settled once the backend finishes (never stuck for 24h!).
          if(backedWrite) {
            settlePending(false);
            return;
          }
          earlyClosed=true;
          res.off?.('close',onClose);
          if (!abandonTimer && pendingAbandonTimeoutMs>0) {
            abandonTimer=setTimeout(()=>{
              abandonTimers.delete(abandonTimer);
              abandonTimer=null;
              if (!settled) settlePending(false);
            },pendingAbandonTimeoutMs);
            abandonTimer.unref?.();
            abandonTimers.add(abandonTimer);
          }
        };
        res.once('finish',onFinish);
        res.once('close',onClose);
        res.once?.('error',onError);
        try {
          const downstream=next();
          if (downstream && typeof downstream.then==='function') {
            void downstream.then(
              ()=>{ if (earlyClosed && !settled) settlePending(true); },
              ()=>{ if (!settled) settlePending(false); }
            );
          }
          return downstream;
        } catch(nextErr) {
          if (!settled) settlePending(false);
          throw nextErr;
        }
      } else {
        const fresh=existing(id,req);
        if(!fresh) return res.status(404).json({jsonrpc:'2.0',id:msg?.id??null,error:{code:-32000,message:'Session not found'}});
        if(!active.has(id)) active.set(id,fresh);
        if(Date.now()-fresh.time>Math.min(ttl/2,60000)) scheduleSave(id);
      }
      return next();
    } catch {return res.status(503).json({jsonrpc:'2.0',id:msg?.id??null,error:{code:-32000,message:'Local session recovery unavailable'}});}
  };
  return {
    middleware,
    issued,
    forget,
    flush:id=>id?(writeChains.get(id) || Promise.resolve()).catch(()=>{}):Promise.all([...writeChains.values()].map(p=>p.catch(()=>{}))),
    close:()=>{
      clearInterval(sweepTimer);
      for (const timer of debounceTimers.values()) clearTimeout(timer);
      debounceTimers.clear();
      for (const timer of abandonTimers) clearTimeout(timer);
      abandonTimers.clear();
    },
    newId:req=>internal(req)?req.get('x-office-session-restore'):randomUUID(),
    _stats:()=>({active:active.size,restoring:restoring.size,restored:restored.size,forgotten:forgotten.size})
  };
}
