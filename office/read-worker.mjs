import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {basename,delimiter,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
function resolveManagedPythonPath() {
  const bundled=fileURLToPath(new URL('../office-python/Scripts/python.exe',import.meta.url));
  try {
    if (existsSync(bundled) && statSync(bundled).isFile()) return bundled;
  } catch {}
  const pointerFile=fileURLToPath(new URL('./project-python.txt',import.meta.url));
  try {
    if (existsSync(pointerFile)) {
      const candidate=readFileSync(pointerFile,'utf8').trim().replace(/^\uFEFF/,'');
      if (candidate && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
  } catch {}
  return bundled;
}
export const managedPython=resolveManagedPythonPath();

const directPythonCache=new Map();

export function clearDirectPythonCache() {
  directPythonCache.clear();
}

function parsePyvenvCfg(cfgPath) {
  const map=new Map();
  try {
    const text=readFileSync(cfgPath,'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line=rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq=line.indexOf('=');
      if (eq<=0) continue;
      map.set(line.slice(0,eq).trim().toLowerCase(),line.slice(eq+1).trim());
    }
  } catch {}
  return map;
}

function findPyvenvCfg(exePath) {
  for (const candidate of [join(dirname(dirname(exePath)),'pyvenv.cfg'),join(dirname(exePath),'pyvenv.cfg')]) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

function isExistingFile(filePath) {
  try {
    return Boolean(filePath) && existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

// Resolve a Windows venv Scripts\python.exe shim to its direct base python.exe so each
// worker runs as 1 OS process instead of 2 (shim + child). Injecting __PYVENV_LAUNCHER__
// lets CPython initialize the venv natively even under -I isolated mode (and CPython clears
// __PYVENV_LAUNCHER__ during Py_Initialize); VIRTUAL_ENV and PYTHONPATH are also injected.
export function resolveDirectPython(pythonExe,baseEnv=process.env) {
  const envCopy={...(baseEnv || process.env)};
  const fallback={
    executable:pythonExe,
    env:envCopy,
    originalPython:pythonExe,
    isDirectVenv:false,
    venvRoot:null,
    sitePackages:null
  };
  if (process.platform!=='win32' || typeof pythonExe!=='string' || !pythonExe.trim()) return fallback;
  if (String(envCopy.GEMINI_OFFICE_DISABLE_DIRECT_PYTHON || '').trim()==='1') return fallback;
  if (!isExistingFile(pythonExe)) return fallback;

  const resolvedOrig=resolve(pythonExe);
  const cacheKey=resolvedOrig.toLowerCase();
  let meta=null;
  const cached=directPythonCache.get(cacheKey);
  if (cached) {
    try {
      if (cached.cfgPath===null) {
        if (!findPyvenvCfg(resolvedOrig)) meta=cached;
      } else if (existsSync(cached.cfgPath) && statSync(cached.cfgPath).mtimeMs===cached.cfgMtimeMs &&
                 isExistingFile(cached.executable)) {
        meta=cached;
      }
    } catch {}
  }

  if (!meta) {
    let cur=resolvedOrig;
    let outerCfgPath=null;
    let outerCfgMtimeMs=0;
    let outerVenvRoot=null;
    const seen=new Set([cur.toLowerCase()]);
    for (let hop=0;hop<3;hop++) {
      const cfgPath=findPyvenvCfg(cur);
      if (!cfgPath) break;
      if (!outerCfgPath) {
        outerCfgPath=cfgPath;
        try {outerCfgMtimeMs=statSync(cfgPath).mtimeMs;} catch {outerCfgMtimeMs=0;}
        outerVenvRoot=dirname(cfgPath);
      }
      const cfg=parsePyvenvCfg(cfgPath);
      const candidates=[];
      if (cfg.get('executable')) candidates.push(cfg.get('executable'));
      if (cfg.get('home')) {
        const home=cfg.get('home');
        candidates.push(join(home,basename(cur)));
        if (basename(cur).toLowerCase()!=='python.exe') candidates.push(join(home,'python.exe'));
      }
      let nextExe=null;
      for (const cand of candidates) {
        if (!isExistingFile(cand)) continue;
        const resolvedCand=resolve(cand);
        const low=resolvedCand.toLowerCase();
        if (!seen.has(low)) {
          seen.add(low);
          nextExe=resolvedCand;
          break;
        }
      }
      if (!nextExe) break;
      cur=nextExe;
    }
    if (outerVenvRoot && cur.toLowerCase()!==resolvedOrig.toLowerCase()) {
      const sitePkgCand=join(outerVenvRoot,'Lib','site-packages');
      const sitePackages=existsSync(sitePkgCand)?sitePkgCand:null;
      meta={
        isDirectVenv:true,
        executable:cur,
        venvRoot:outerVenvRoot,
        sitePackages,
        cfgPath:outerCfgPath,
        cfgMtimeMs:outerCfgMtimeMs
      };
    } else {
      meta={
        isDirectVenv:false,
        executable:resolvedOrig,
        venvRoot:null,
        sitePackages:null,
        cfgPath:null,
        cfgMtimeMs:0
      };
    }
    if (directPythonCache.size>=32) directPythonCache.clear();
    directPythonCache.set(cacheKey,meta);
  }

  if (!meta.isDirectVenv) return fallback;

  envCopy.__PYVENV_LAUNCHER__=resolvedOrig;
  envCopy.VIRTUAL_ENV=meta.venvRoot;
  if (meta.sitePackages) {
    const existing=String(envCopy.PYTHONPATH || '');
    const parts=existing?existing.split(delimiter).filter(Boolean):[];
    const normSite=meta.sitePackages.toLowerCase();
    if (!parts.some(p=>p.toLowerCase()===normSite)) parts.unshift(meta.sitePackages);
    envCopy.PYTHONPATH=parts.join(delimiter);
  }
  return {
    executable:meta.executable,
    env:envCopy,
    originalPython:resolvedOrig,
    isDirectVenv:true,
    venvRoot:meta.venvRoot,
    sitePackages:meta.sitePackages
  };
}

// Both window consumers must use the environment verified by install-office-tools.
export function createWindowPool(size,mode='--image-worker',options={}) {
  return createReadPool(managedPython,fileURLToPath(new URL('../window-worker.py',import.meta.url)),mode,size,options);
}

export function gracefulRetireProcess(child,graceMs=300,{keepAlive=false}={}) {
  if (!child) return Promise.resolve();
  if (child.exitCode!==null || child.signalCode!==null) return Promise.resolve();
  try {child.stdin?.end();} catch {}
  return new Promise(resolveDone=>{
    let settled=false;
    let grace=null;
    const done=()=>{
      if (settled) return;
      settled=true;
      if (grace) clearTimeout(grace);
      child.removeListener('close',done);
      child.removeListener('exit',done);
      resolveDone();
    };
    child.once('close',done);
    child.once('exit',done);
    if (child.exitCode!==null || child.signalCode!==null) {
      done();
      return;
    }
    grace=setTimeout(()=>{
      if (settled) return;
      killProcessTree(child,{keepAlive}).finally(done);
    },Math.max(20,graceMs));
    if (!keepAlive) grace.unref?.();
  });
}

export function killProcessTree(child,{keepAlive=false}={}) {
  if (!child) return Promise.resolve();
  try {child.stdin?.destroy();} catch {}
  if (child.exitCode!==null || child.signalCode!==null) return Promise.resolve();
  if (process.platform==='win32' && child.pid) {
    return new Promise(resolve=>{
      let settled=false;
      const done=()=>{
        if (settled) return;
        settled=true;
        clearTimeout(guard);
        if (child.exitCode===null && child.signalCode===null) {
          try {child.kill();} catch {}
        }
        resolve();
      };
      const guard=setTimeout(done,1500);
      if (!keepAlive) guard.unref?.();
      try {
        // Terminate the Windows venv launcher shim AND its real Python child process tree
        // before killing the shim PID, so taskkill /T can walk the full process tree.
        const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
        killer.once('error',done);
        killer.once('close',done);
        if (!keepAlive) killer.unref();
      } catch {
        done();
      }
    });
  }
  try {child.kill();} catch {}
  return Promise.resolve();
}

const IDEMPOTENT_MODES=new Set(['--reader','--image-worker','--ocr-worker','--probe-worker','--paths']);
// Leave time for Windows process-tree termination inside the stop deadline.
const WRITER_SOFT_STOP_GRACE_MS=1500;
export function runSoftStopReceipt(error,signal) {
  if (error?.code!=='RUN_SOFT_STOPPED' && (!signal?.aborted || signal.reason?.name==='TimeoutError')) return null;
  return {ok:false,code:'RUN_SOFT_STOPPED',phase:'run_soft_stopped',error:'当前任务已单窗软停'};
}

function matchesStopTarget(target,args,opts) {
  if (target.run_id) return target.run_id===(opts?.runId || args?._run_id || args?.run_id);
  const key=opts?.queueKey || args?._chat_session_id || args?.chat_session_id;
  return Boolean(key && (target.sessionKeys?.includes(key) || target.chat_session_id===key));
}
function isCallOptions(value) {
  return Boolean(
    value && typeof value==='object' && typeof value.aborted!=='boolean' &&
    (Object.hasOwn(value,'idempotent') || Object.hasOwn(value,'timeoutMs') ||
     Object.hasOwn(value,'queueKey') || Object.hasOwn(value,'affinityKey') ||
     Object.hasOwn(value,'sessionKey') || Object.hasOwn(value,'stateless') ||
     Object.hasOwn(value,'allowOverflow'))
  );
}
const MAX_RSS_BYTES=mode=>{
  if (mode==='--vision-worker' || mode==='--ocr-worker') return 1200*1024*1024;
  return 800*1024*1024;
};
const MAX_REQS=mode=>{
  if (mode==='--probe-worker') return 4096;
  if (mode==='--image-worker') return 256;
  return 512;
};
export const DEFAULT_WORKER_TIMEOUT_MS=92_000;
export const MAX_WORKER_TIMEOUT_MS=595_000;
const CHECK_SOFT_STOP_GRACE_MS=5_000;
export const READER_WARM_IDLE_TTL_MS=1_200_000;
export const READER_OVERFLOW_IDLE_TTL_MS=300_000;
export const DEFAULT_READER_WARM_SLOTS=2;

// An idle process retains Python imports and version-checked table indexes.
export function createOfficeWorker(python,script,mode='--reader',options={}) {
  let active,stopped=false,reserving=false,lastRetire=Promise.resolve();
  const isWindowWorker=basename(script)==='window-worker.py';
  const ceiling=Number.isFinite(options?.maxFrameBytes) && options.maxFrameBytes>0
    ? Math.round(options.maxFrameBytes)
    : 8*1024*1024;
  const callTimeoutMs=Number.isFinite(options?.timeoutMs) && options.timeoutMs>0
    ? Math.min(MAX_WORKER_TIMEOUT_MS,Math.round(options.timeoutMs))
    : DEFAULT_WORKER_TIMEOUT_MS;
  const maxRssBytes=Number.isFinite(options?.maxRssBytes) && options.maxRssBytes>0
    ? Math.round(options.maxRssBytes)
    : MAX_RSS_BYTES(mode);
  const maxReqs=Number.isFinite(options?.maxReqs) && options.maxReqs>0
    ? Math.round(options.maxReqs)
    : MAX_REQS(mode);
  const allowHeartbeat=options?.allowHeartbeat ?? (mode==='--writer');
  const maxWallTimeoutMs=Number.isFinite(options?.maxWallTimeoutMs) && options.maxWallTimeoutMs>0
    ? Math.round(options.maxWallTimeoutMs)
    : (mode==='--writer'?10*60_000:callTimeoutMs);
  const abortGraceMs=Number.isFinite(options?.abortGraceMs) && options.abortGraceMs>0
    ? Math.round(options.abortGraceMs)
    : (mode==='--writer'?45_000:0);
  const retireGraceMs=Number.isFinite(options?.retireGraceMs) && options.retireGraceMs>0
    ? Math.round(options.retireGraceMs)
    : 300;
  const defaultIdleMs=['--reader','--probe-worker'].includes(mode)?1200000:900000;
  const idleTimeoutMs=Number.isFinite(options?.idleTimeoutMs) && options.idleTimeoutMs>0
    ? Math.round(options.idleTimeoutMs)
    : defaultIdleMs;
  const warmIdleTimeoutMs=Number.isFinite(options?.idleTimeoutMs) && options.idleTimeoutMs>0
    ? Math.round(options.idleTimeoutMs)
    : 1200000;
  const defaultIdempotent=typeof options?.idempotent==='boolean' ? options.idempotent : IDEMPOTENT_MODES.has(mode);
  function armIdle(session,ms=idleTimeoutMs) {
    clearTimeout(session.idle);
    session.idle=setTimeout(()=>{
      session.idle=null;
      if (session.closed || session.pending) return;
      if (session.activeJobs>0) {
        session.pendingRetire=true;
        return;
      }
      retire(session,undefined,{graceful:true});
    },ms);
    session.idle.unref?.();
  }
  function retire(session,error,{graceful=false,keepAlive=false}={}) {
    if (session.closed) return lastRetire;
    session.closed=true;
    if (active===session) active=undefined;
    clearTimeout(session.idle);
    session.idle=null;
    if (session.oobCancels?.size) {
      for (const [cid,waiter] of session.oobCancels) {
        clearTimeout(waiter.timer);
        waiter.resolve({ok:false,cancelled:false,error:'worker_retired',_oob_cancel_id:cid});
      }
      session.oobCancels.clear();
    }
    const pending=session.pending;
    session.pending=null;
    const useGraceful=graceful && !error && !pending;
    const killDone=useGraceful
      ? gracefulRetireProcess(session.child,retireGraceMs,{keepAlive})
      : killProcessTree(session.child,{keepAlive});
    lastRetire=killDone;
    if (pending) pending.finish(error || new Error('本机办公进程已结束'));
    if (mode==='--writer' && error?.code==='RUN_SOFT_STOPPED') {
      killDone.then(()=>{if (!stopped && !active && !reserving) armIdle(start());}).catch(()=>{});
    }
    return killDone;
  }
  function start() {
    const baseEnv=options?.env?{...process.env,...options.env}:process.env;
    const launch=resolveDirectPython(python,baseEnv);
    const child=spawn(launch.executable,['-I','-u','-X','utf8',script,mode],{windowsHide:true,stdio:['pipe','pipe','pipe'],env:launch.env});
    const session={child,requests:0,closed:false,diagnostic:Buffer.alloc(0),rssBytes:0,activeJobs:0,pendingRetire:false,idle:null,oobCancels:new Map()};
    let parts=[],frameBytes=0;
    child.stderr.on('data',chunk=>{session.diagnostic=Buffer.concat([session.diagnostic,chunk]).subarray(-4096);});
    active=session;
    child.on('error',err=>retire(session,err));
    child.on('close',code=>retire(session,Object.assign(new Error('本机办公进程意外结束 ('+code+') '+session.diagnostic.toString('utf8').slice(-500)),{code:'EPIPE_CLOSE'})));
    child.stdin.on('error',err=>retire(session,err));
    child.stdout.on('data',chunk=>{
      let start=0;
      while (!session.closed && start<chunk.length) {
        const end=chunk.indexOf(10,start);
        const part=chunk.subarray(start,end<0?chunk.length:end);
        frameBytes+=part.length;
        const lastByte=part.length?part.at(-1):parts.at(-1)?.at(-1);
        if (frameBytes>ceiling && !(frameBytes===ceiling+1 && lastByte===13)) {
          retire(session,Object.assign(new Error('本机结果超出回执上限'),{code:'EOVERFLOW'}));return;
        }
        if (end<0) {parts.push(part);return;}
        start=end+1;
        let line=part;
        if (parts.length) {
          if (part.length) parts.push(part);
          line=Buffer.concat(parts,frameBytes);
          parts=[];
        }
        frameBytes=0;
        if (!line.length || (line.length===1 && line[0]===13)) continue;
        let parsed;
        try {
          parsed=JSON.parse(line.toString('utf8'));
        } catch(error) {
          if (!session.pending) {retire(session,new Error('本机服务返回了未请求的回执'));return;}
          retire(session,error);return;
        }
        if (parsed && typeof parsed==='object' && !Array.isArray(parsed) && typeof parsed._worker_active_jobs==='number') {
          const count=Math.max(0,Math.floor(parsed._worker_active_jobs));
          session.activeJobs=count;
          if (count===0 && !session.pending && !session.closed) {
            if (session.pendingRetire) {
              retire(session,undefined,{graceful:true});
              return;
            }
            if (!session.idle) armIdle(session);
          }
          continue;
        }
        // Conflict #16: Intercept out-of-band cancel_session_op acknowledgements before pending check
        // so OOB cancels never disturb in-flight sibling calls or falsely trigger worker retirement.
        if (parsed && typeof parsed==='object' && !Array.isArray(parsed) && (parsed._oob_cancel===true || typeof parsed._oob_cancel_id==='string')) {
          const cid=typeof parsed._oob_cancel_id==='string' ? parsed._oob_cancel_id : '';
          const waiter=cid ? session.oobCancels?.get(cid) : null;
          if (waiter) {
            session.oobCancels.delete(cid);
            clearTimeout(waiter.timer);
            waiter.resolve(parsed);
          }
          continue;
        }
        if (!session.pending) {retire(session,new Error('本机服务返回了未请求的回执'));return;}
        if (parsed && typeof parsed==='object' && !Array.isArray(parsed) && parsed._worker_heartbeat===true) {
          if (allowHeartbeat && !session.pending.done) session.pending.refresh?.();
          continue;
        }
        session.pending.receivedAny=true;
        if (parsed && typeof parsed==='object' && !Array.isArray(parsed)) {
          if (typeof parsed._worker_rss_bytes==='number') {
            session.rssBytes=parsed._worker_rss_bytes;
            delete parsed._worker_rss_bytes;
          }
          if (typeof parsed._active_jobs==='number') {
            session.activeJobs=Math.max(0,Math.floor(parsed._active_jobs));
            delete parsed._active_jobs;
          }
        }
        session.pending.finish(null,parsed);
      }
    });
    return session;
  }
  function isDead(session) {
    return !session || session.closed || session.child.exitCode!==null || session.child.killed ||
      !session.child.stdin || session.child.stdin.destroyed || !session.child.stdin.writable;
  }
  return {
    get busy() {return reserving || !!active?.pending;},
    get alive() {return Boolean(active && !isDead(active));},
    get pid() {return active && !isDead(active) ? (active.child?.pid ?? null) : null;},
    get activeJobs() {return active?.activeJobs || 0;},
    get idleTimeoutMs() {return idleTimeoutMs;},
    warm() {
      if (stopped || reserving) return;
      if (active && !active.pending && isDead(active)) retire(active);
      if (active) return;
      const session=start();
      armIdle(session,warmIdleTimeoutMs);
    },
    async cancelSessionOp(target={},cancelOpts={}) {
      if (stopped || !active || isDead(active)) {
        return {ok:true,cancelled:false,reason:'worker_not_running'};
      }
      const session=active;
      const reasonErr=cancelOpts?.reason || Object.assign(new Error('当前会话操作已取消'),{code:'ABORT_ERR'});
      if (reasonErr.code==='RUN_SOFT_STOPPED' && mode!=='--check-worker') {
        if (!session.pending?.matches(target)) return {ok:true,cancelled:false};
        if (mode==='--writer') {
          session.pending.stopWriter(reasonErr);
          return {ok:true,cancelled:true,via:'oob_cancel'};
        }
        await retire(session,reasonErr);
        return {ok:true,cancelled:true,via:'slot_retire'};
      }
      if (session.pending) {
        if (options?.supportsCancelSessionOp===true) {
          // Conflict #16: Send out-of-band cancel_session_op to py_repl.cancel_session_op on stdin;
          // NEVER killProcessTree a shared worker process while sibling sessions may live inside it!
          const cancelId='oob_'+randomUUID().replace(/-/g,'').slice(0,12);
          const ackTimeoutMs=Number.isFinite(cancelOpts?.timeoutMs) && cancelOpts.timeoutMs>0
            ? Math.min(5000,Math.max(200,Math.round(cancelOpts.timeoutMs)))
            : 3500;
          const ackPromise=new Promise(resolveAck=>{
            const timer=setTimeout(()=>{
              session.oobCancels?.delete(cancelId);
              resolveAck({ok:true,cancelled:false,timeout:true,_oob_cancel_id:cancelId});
            },ackTimeoutMs);
            timer.unref?.();
            session.oobCancels?.set(cancelId,{resolve:resolveAck,timer});
          });
          try {
            session.child.stdin.write(JSON.stringify({
              name:'cancel_session_op',
              args:target,
              _oob:true,
              _cancel_id:cancelId
            })+'\n');
          } catch (err) {
            const waiter=session.oobCancels?.get(cancelId);
            if (waiter) {
              session.oobCancels.delete(cancelId);
              clearTimeout(waiter.timer);
            }
            return {ok:false,cancelled:false,via:'oob_write_error',error:String(err?.message || err)};
          }
          const ack=await ackPromise;
          return {
            ok:ack?.ok!==false,
            cancelled:Boolean(ack?.cancelled),
            via:'oob_cancel',
            ...(ack?.timeout?{timeout:true}:{}),
            result:ack
          };
        }
        // Legacy workers without OOB cancel support: retire ONLY this worker slot.
        await retire(session,reasonErr);
        return {ok:true,cancelled:true,via:'slot_retire'};
      }
      if (options?.supportsCancelSessionOp===true) {
        try {
          const res=await this.call('cancel_session_op',target,undefined,undefined,{
            timeoutMs:Number.isFinite(cancelOpts?.timeoutMs)?cancelOpts.timeoutMs:5000,
            idempotent:false
          });
          return {ok:res?.ok!==false,cancelled:Boolean(res?.cancelled),via:'rpc',result:res};
        } catch (err) {
          return {ok:false,cancelled:false,via:'rpc_error',error:String(err?.message || err)};
        }
      }
      return {ok:true,cancelled:false,reason:'worker_idle'};
    },
    call(name,args,signal,cooperativeSignal,callOpts) {
      if (isCallOptions(cooperativeSignal) && callOpts===undefined) {
        callOpts=cooperativeSignal;
        cooperativeSignal=undefined;
      }
      const isIdempotent=typeof callOpts?.idempotent==='boolean' ? callOpts.idempotent : defaultIdempotent;
      const maxCallCap=Math.max(MAX_WORKER_TIMEOUT_MS,maxWallTimeoutMs);
      const effectiveTimeoutMs=Number.isFinite(callOpts?.timeoutMs) && callOpts.timeoutMs>0
        ? Math.min(maxCallCap,Math.round(callOpts.timeoutMs))
        : callTimeoutMs;
      const effectiveMaxWallMs=Math.max(effectiveTimeoutMs,maxWallTimeoutMs);
      if (stopped) return Promise.reject(Object.assign(new Error('本机办公服务已关闭'),{code:'ECLOSED'}));
      if (reserving || active?.pending) return Promise.reject(new Error('本机办公进程正在处理另一项请求'));
      if (signal?.aborted) return Promise.reject(signal.reason || new Error('读取已取消'));
      if (cooperativeSignal?.aborted) return Promise.reject(cooperativeSignal.reason || Object.assign(new Error('本机任务已取消'),{code:'ABORT_ERR'}));
      if (active && isDead(active)) retire(active);
      reserving=true;
      const run=async()=>{
        if (!active) await lastRetire;
        if (stopped) throw Object.assign(new Error('本机办公服务已关闭'),{code:'ECLOSED'});
        if (signal?.aborted) throw (signal.reason || new Error('读取已取消'));
        if (cooperativeSignal?.aborted) throw (cooperativeSignal.reason || Object.assign(new Error('本机任务已取消'),{code:'ABORT_ERR'}));
        const writerRequestId=mode==='--writer'?randomUUID():null;
        const payload=JSON.stringify({name,args,...(writerRequestId?{_writer_req_id:writerRequestId}:{}),...(isWindowWorker?{stop_daemon_ready:process.env.GEMINI_OFFICE_HOTKEY_DAEMON==='1'}:{})})+'\n';
        const dispatch=(session,allowRetry)=>new Promise((resolve,reject)=>{
          clearTimeout(session.idle);
          session.idle=null;
          let wallDeadline=performance.now()+effectiveMaxWallMs;
          let abortReason=null;
          let timeout=null;
          const armTimeout=()=>{
            clearTimeout(timeout);
            const remainingWall=wallDeadline-performance.now();
            if (remainingWall<=0) {
              retire(session,abortReason || Object.assign(new Error('本机办公操作超时'),{code:'ETIMEDOUT'}));
              return;
            }
            timeout=setTimeout(()=>{
              const err=abortReason && (abortReason.code==='RUN_SOFT_STOPPED' || performance.now()>=wallDeadline-5)
                ? abortReason : Object.assign(new Error('本机办公操作超时'),{code:'ETIMEDOUT'});
              retire(session,err);
            },Math.min(effectiveTimeoutMs,remainingWall));
          };
          const stopWriter=reason=>{
            if (abortReason?.code==='RUN_SOFT_STOPPED' || entry.done) return;
            abortReason=reason;
            try {
              session.child.stdin.write(JSON.stringify({name:'cancel_session_op',_oob:true,_cancel_id:writerRequestId,
                args:{target_req_id:writerRequestId}})+'\n');
            } catch {}
            wallDeadline=Math.min(wallDeadline,performance.now()+WRITER_SOFT_STOP_GRACE_MS);
            armTimeout();
          };
          const cancel=()=>{
            const reason=signal.reason || new Error('读取已取消');
            if (mode==='--writer') {
              if (reason.code==='RUN_SOFT_STOPPED') stopWriter(reason);
              else onCooperativeAbort(reason);
            } else if (mode==='--check-worker' && options.supportsCancelSessionOp && args?._run_id && reason.code==='RUN_SOFT_STOPPED') {
              // Give the owner-scoped control RPC time to finish. Heartbeats cannot extend this deadline.
              abortReason=reason;
              wallDeadline=Math.min(wallDeadline,performance.now()+CHECK_SOFT_STOP_GRACE_MS);
              armTimeout();
            } else {
              retire(session,reason);
            }
          };
          // Iron Rule #4: cooperative cancellation for in-flight writers NEVER hard-kills mid-write;
          // instead it bounds the remaining wall deadline to abortGraceMs so atomic staging finishes
          // cleanly while preventing orphaned writers from hanging past the grace window.
          const onCooperativeAbort=(reason=cooperativeSignal?.reason)=>{
            if (reason?.code==='RUN_SOFT_STOPPED' && mode==='--writer') {stopWriter(reason);return;}
            if (abortReason || entry.done || abortGraceMs<=0) return;
            abortReason=reason || Object.assign(new Error('本机办公写入取消宽限超时'),{code:'ABORT_ERR'});
            wallDeadline=Math.min(wallDeadline,performance.now()+abortGraceMs);
            armTimeout();
          };
          armTimeout();
          const scheduleRetry=(origError)=>{
            // Keep reserving=true until lastRetire and retry finish so concurrent callers
            // cannot spawn a second overlapping Python worker during retirement.
            lastRetire.then(()=>{
              if (stopped) {
                reserving=false;
                reject(Object.assign(new Error('本机办公服务已关闭'),{code:'ECLOSED'}));
                return;
              }
              if (signal?.aborted) {
                reserving=false;
                reject(signal.reason || origError || new Error('读取已取消'));
                return;
              }
              try {
                dispatch(start(),false).then(resolve,reject);
              } catch (err) {
                reserving=false;
                reject(err);
              }
            },err=>{
              reserving=false;
              reject(err || origError);
            });
          };
          const cooperativeListener=()=>onCooperativeAbort(cooperativeSignal.reason);
          const entry={receivedAny:false,done:false,matches:target=>matchesStopTarget(target,args,callOpts),stopWriter,
            refresh(){if (!entry.done) armTimeout();},finish(error,value){
            if (entry.done) return;
            entry.done=true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort',cancel);
            cooperativeSignal?.removeEventListener('abort',cooperativeListener);
            if (session.pending===entry) session.pending=null;
            if (!session.closed) {
              const reqs=++session.requests;
              const rssHigh=session.rssBytes>maxRssBytes;
              const shouldRetire=reqs>=maxReqs || rssHigh || session.pendingRetire;
              if (shouldRetire) {
                if (session.activeJobs>0) {
                  session.pendingRetire=true;
                } else {
                  retire(session,undefined,{graceful:true});
                }
              } else {
                // Cloud model turns can outlast 90 seconds. Retain OCR across those turns.
                armIdle(session);
              }
            }
            if (error) {
              const retriablePipe=allowRetry && isIdempotent && !stopped && !signal?.aborted && !entry.receivedAny &&
                ['EPIPE','ECONNRESET','ERR_STREAM_DESTROYED','EPIPE_CLOSE'].includes(error.code);
              if (retriablePipe) {
                scheduleRetry(error);
                return;
              }
              reserving=false;
              reject(error);
            } else {
              reserving=false;
              if(abortReason?.code==='RUN_SOFT_STOPPED')reject(abortReason);
              else if(signal?.aborted && mode!=='--writer')reject(signal.reason);
              else resolve(value);
            }
          }};
          session.pending=entry;
          signal?.addEventListener('abort',cancel,{once:true});
          if (cooperativeSignal && cooperativeSignal!==signal && abortGraceMs>0) {
            if (cooperativeSignal.aborted) onCooperativeAbort();
            else cooperativeSignal.addEventListener('abort',cooperativeListener,{once:true});
          }
          try {
            session.child.stdin.write(payload);
          } catch (error) {
            if (entry.done) return;
            entry.done=true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort',cancel);
            cooperativeSignal?.removeEventListener('abort',cooperativeListener);
            if (session.pending===entry) session.pending=null;
            retire(session);
            if (allowRetry && isIdempotent && !stopped && !signal?.aborted) {
              scheduleRetry(error);
            } else {
              reserving=false;
              reject(error);
            }
          }
        });
        const reused=!!active;
        return dispatch(active || start(),reused);
      };
      return run().finally(()=>{reserving=false;});
    },
    close() {
      stopped=true;
      if (active) {
        if (active.pending) retire(active,Object.assign(new Error('文件读取服务已关闭'),{code:'ECLOSED'}),{keepAlive:true});
        else retire(active,undefined,{graceful:true,keepAlive:true});
      }
      return lastRetire;
    }
  };
}

export {createOfficeWorker as createReadWorker};

// Start workers on demand. Queued cancellations never reach Python.
// B-08: Optional sessionAffinity routes distinct sessions to isolated worker slots
// (backward-compatible with size=1) so single-session abort/timeout never kills sibling sessions.
export function createReadPool(python,script,mode='--reader',size=2,options={}) {
  const poolSize=Math.max(1,Number.isInteger(size)?size:2);
  const explicitIdleMs=Number.isFinite(options?.idleTimeoutMs) && options.idleTimeoutMs>0
    ? Math.round(options.idleTimeoutMs)
    : null;
  const warmSlots=mode==='--reader'
    ? Math.max(0,Math.min(poolSize,Number.isInteger(options?.warmSlots) ? options.warmSlots : DEFAULT_READER_WARM_SLOTS))
    : poolSize;
  const overflowIdleTimeoutMs=Number.isFinite(options?.overflowIdleTimeoutMs) && options.overflowIdleTimeoutMs>0
    ? Math.round(options.overflowIdleTimeoutMs)
    : READER_OVERFLOW_IDLE_TTL_MS;
  // S8-09: Keep the first 1-2 hot --reader slots warm (20 min) while reclaiming overflow burst
  // --reader slots after 5 min (300,000 ms) to shed post-burst Python RSS promptly.
  const readers=Array.from({length:poolSize},(_,idx)=>{
    if (mode==='--reader' && explicitIdleMs===null && idx>=warmSlots) {
      return createOfficeWorker(python,script,mode,{...options,idleTimeoutMs:overflowIdleTimeoutMs});
    }
    return createOfficeWorker(python,script,mode,options);
  });
  const useSessionAffinity=options?.sessionAffinity===true;
  // Rotate waiting chats when a worker becomes free. Calls already running keep
  // their worker, and requests from the same chat retain submission order.
  const waiting=new Map();
  const slotQueues=readers.map(()=>[]);
  const slotRunningKey=new Array(poolSize).fill('');
  const sessionSlot=new Map(); // affinityKey -> slotIdx (LRU-ordered)
  let stopped=false;

  function resolveAffinityKey(args,callOpts) {
    const candidates=[
      callOpts?.affinityKey,
      callOpts?.sessionKey,
      callOpts?.queueKey,
      args?.session_key,
      args?._chat_session_id,
      args?.chat_session_id,
      args?._run_id,
      args?.run_id
    ];
    for (const raw of candidates) {
      if (typeof raw==='string' && raw.trim()) return raw.trim();
    }
    return '';
  }

  function assignAffinitySlot(affinityKey) {
    if (poolSize===1) {
      if (affinityKey) {
        sessionSlot.delete(affinityKey);
        sessionSlot.set(affinityKey,0);
      }
      return 0;
    }
    if (affinityKey && sessionSlot.has(affinityKey)) {
      const idx=sessionSlot.get(affinityKey);
      sessionSlot.delete(affinityKey);
      sessionSlot.set(affinityKey,idx);
      return idx;
    }
    const assignedCounts=new Array(poolSize).fill(0);
    for (const idx of sessionSlot.values()) {
      if (idx>=0 && idx<poolSize) assignedCounts[idx]++;
    }
    let best=0;
    let bestScore=Infinity;
    for (let i=0;i<poolSize;i++) {
      // Strongly prefer completely unused idle slots, then idle slots with fewest sessions, then shortest queue.
      const score=(assignedCounts[i]*1000)+(readers[i].busy?500:0)+(slotQueues[i].length*50)+(readers[i].alive?1:0);
      if (score<bestScore) {
        bestScore=score;
        best=i;
      }
    }
    if (affinityKey) {
      sessionSlot.set(affinityKey,best);
      if (sessionSlot.size>256) sessionSlot.delete(sessionSlot.keys().next().value);
    }
    return best;
  }

  function pickStatelessOverflowSlot() {
    if (poolSize===1) return 0;
    const assignedCounts=new Array(poolSize).fill(0);
    for (const idx of sessionSlot.values()) {
      if (idx>=0 && idx<poolSize) assignedCounts[idx]++;
    }
    let best=0;
    let bestScore=Infinity;
    for (let i=0;i<poolSize;i++) {
      // Stateless overflow: strictly prefer any immediately idle slot with an empty queue,
      // then fewest queued items, lightly preferring slots with fewer pinned stateful sessions.
      const score=(readers[i].busy?10_000:0)+(slotQueues[i].length*1_000)+(assignedCounts[i]*10)+(readers[i].alive?0:1);
      if (score<bestScore) {
        bestScore=score;
        best=i;
      }
    }
    return best;
  }

  function drainSlot(slotIdx) {
    if (stopped) return;
    const reader=readers[slotIdx];
    const queue=slotQueues[slotIdx];
    while (!reader.busy && queue.length) {
      const item=queue.shift();
      item.queueSignal?.removeEventListener('abort',item.cancel);
      if (item.queueSignal?.aborted) {
        item.reject(item.queueSignal.reason || Object.assign(new Error('本机任务已取消'),{code:'ABORT_ERR'}));
        continue;
      }
      const cooperativeSignal=(!item.signal && item.queueSignal && (mode==='--writer' || options?.abortGraceMs>0))
        ? item.queueSignal
        : undefined;
      slotRunningKey[slotIdx]=item.affinityKey || '';
      reader.call(item.name,item.args,item.signal,cooperativeSignal,item.callOpts)
        .then(item.resolve,item.reject)
        .finally(()=>{
          slotRunningKey[slotIdx]='';
          drainSlot(slotIdx);
        });
      break;
    }
  }

  function drain() {
    if (stopped) return;
    if (useSessionAffinity) {
      for (let i=0;i<readers.length;i++) drainSlot(i);
      return;
    }
    for (const reader of readers) {
      while (waiting.size) {
        if (reader.busy) break;
        const [key,queue]=waiting.entries().next().value;
        const item=queue.shift();
        waiting.delete(key);
        if(queue.length) waiting.set(key,queue);
        item.queueSignal?.removeEventListener('abort',item.cancel);
        if (item.queueSignal?.aborted) {
          item.reject(item.queueSignal.reason || Object.assign(new Error('本机任务已取消'),{code:'ABORT_ERR'}));
          continue;
        }
        const cooperativeSignal=(!item.signal && item.queueSignal && (mode==='--writer' || options?.abortGraceMs>0))
          ? item.queueSignal
          : undefined;
        reader.call(item.name,item.args,item.signal,cooperativeSignal,item.callOpts).then(item.resolve,item.reject).finally(drain);
        break;
      }
    }
  }
  return {
    get size() {return readers.length;},
    get warmSlots() {return warmSlots;},
    get sessionAffinity() {return useSessionAffinity;},
    slotIdleTimeoutMs(idx) {
      return Number.isInteger(idx) && idx>=0 && idx<readers.length ? readers[idx].idleTimeoutMs : null;
    },
    slotForSession(key) {
      if (typeof key!=='string' || !key.trim()) return -1;
      const idx=sessionSlot.get(key.trim());
      return Number.isInteger(idx)?idx:-1;
    },
    hasLiveWorker() {
      return !stopped && readers.some(r=>r.alive || r.busy || r.activeJobs>0);
    },
    idleCount() {
      if (stopped) return 0;
      let count=0;
      for (let i=0;i<readers.length;i++) {
        if (!readers[i].busy && (!useSessionAffinity || slotQueues[i].length===0)) count++;
      }
      return count;
    },
    hasIdleSlot() {
      return !stopped && readers.some((r,i)=>!r.busy && (!useSessionAffinity || slotQueues[i].length===0));
    },
    warm(count=1) {
      if (stopped) return;
      const n=Math.max(1,Math.min(readers.length,Number.isInteger(count)?count:1));
      for (let i=0;i<n;i++) readers[i].warm();
    },
    async cancelSessionOp(target={},cancelOpts={}) {
      if (stopped) return {ok:true,cancelled:false,reason:'pool_closed'};
      const key=resolveAffinityKey(target,target);
      const err=cancelOpts?.reason || Object.assign(new Error('当前会话操作已取消'),{code:'ABORT_ERR'});
      let cancelledQueued=0;
      if (err.code==='RUN_SOFT_STOPPED') {
        for (const q of [...waiting.values(),...slotQueues]) {
          for(let i=q.length-1;i>=0;i--){
            const item=q[i];
            if(!matchesStopTarget(target,item.args,item.callOpts))continue;
            q.splice(i,1);
            item.queueSignal?.removeEventListener('abort',item.cancel);
            item.reject(err);
            cancelledQueued++;
          }
        }
        for(const [key,q] of waiting)if(!q.length)waiting.delete(key);
        const workers=await Promise.all(readers.filter(reader=>reader.alive)
          .map(reader=>reader.cancelSessionOp(target,cancelOpts).finally(drain)));
        return {ok:workers.every(r=>r.ok!==false),cancelled:cancelledQueued>0 || workers.some(r=>r.cancelled),
          cancelled_queued:cancelledQueued,workers};
      }
      if (useSessionAffinity) {
        const altRunKey=typeof target?.run_id==='string' && target.run_id.trim() ? 'run:'+target.run_id.trim() : '';
        const slotIdx=key && sessionSlot.has(key)
          ? sessionSlot.get(key)
          : (altRunKey && sessionSlot.has(altRunKey) ? sessionSlot.get(altRunKey) : -1);
        if (slotIdx<0) {
          if (options?.supportsCancelSessionOp===true && (key || altRunKey)) {
            const liveResults=[];
            for (let i=0;i<readers.length;i++) {
              if (!readers[i].alive) continue;
              const wr=await readers[i].cancelSessionOp(target,{...cancelOpts,reason:err});
              liveResults.push({slot:i,...wr});
            }
            if (liveResults.length>0) {
              return {
                ok:liveResults.every(r=>r.ok!==false),
                cancelled:liveResults.some(r=>Boolean(r.cancelled)),
                cancelled_queued:0,
                affinity_key:key || altRunKey,
                workers:liveResults
              };
            }
          }
          return {ok:true,cancelled:false,cancelled_queued:0,reason:'session_not_found'};
        }
        const matchKey=sessionSlot.has(key) ? key : altRunKey;
        const q=slotQueues[slotIdx];
        for (let i=q.length-1;i>=0;i--) {
          if (!matchKey || q[i].affinityKey===matchKey) {
            const [removed]=q.splice(i,1);
            removed.queueSignal?.removeEventListener('abort',removed.cancel);
            removed.reject(err);
            cancelledQueued++;
          }
        }
        const reader=readers[slotIdx];
        const runningThisSession=reader.busy && (!matchKey || slotRunningKey[slotIdx]===matchKey);
        let workerRes={ok:true,cancelled:false,reason:'sibling_running_preserved'};
        if (runningThisSession || !reader.busy || options?.supportsCancelSessionOp===true) {
          workerRes=await reader.cancelSessionOp(target,{...cancelOpts,reason:err});
        }
        return {
          ok:workerRes.ok!==false,
          cancelled:cancelledQueued>0 || Boolean(workerRes.cancelled),
          cancelled_queued:cancelledQueued,
          slot:slotIdx,
          affinity_key:matchKey || key,
          worker:workerRes
        };
      }
      if (options.supportsCancelSessionOp && (target.run_id || target.chat_session_id)) {
        for (const [queueKey,q] of waiting) {
          for (let i=q.length-1;i>=0;i--) {
            const item=q[i];
            const matches=target.run_id ? item.args?._run_id===target.run_id :
              item.args?._chat_session_id===target.chat_session_id;
            if (!matches) continue;
            q.splice(i,1);
            item.queueSignal?.removeEventListener('abort',item.cancel);
            item.reject(err);
            cancelledQueued++;
          }
          if (!q.length) waiting.delete(queueKey);
        }
        // Detached checks can still live in an idle worker. The worker filters by owner.
        const workers=await Promise.all(readers.filter(reader=>reader.alive)
          .map(reader=>reader.cancelSessionOp(target,cancelOpts).finally(drain)));
        return {ok:workers.every(r=>r.ok!==false),cancelled:cancelledQueued>0 || workers.some(r=>r.cancelled),
          cancelled_queued:cancelledQueued,workers};
      }
      if (key && waiting.has(key)) {
        const q=waiting.get(key);
        waiting.delete(key);
        for (const item of q) {
          item.queueSignal?.removeEventListener('abort',item.cancel);
          item.reject(err);
          cancelledQueued++;
        }
      }
      return {ok:true,cancelled:cancelledQueued>0,cancelled_queued:cancelledQueued,affinity_key:key || null};
    },
    call(name,args,signal,queueSignal=signal,callOpts=undefined) {
      if (isCallOptions(queueSignal) && callOpts===undefined) {
        callOpts=queueSignal;
        queueSignal=signal;
      }
      if (stopped || queueSignal?.aborted) return Promise.reject(queueSignal?.reason || Object.assign(new Error('本机办公服务已关闭'),{code:'ECLOSED'}));
      if (useSessionAffinity) {
        return new Promise((resolve,reject)=>{
          const isStatelessOverflow=callOpts?.stateless===true || callOpts?.allowOverflow===true;
          const affinityKey=resolveAffinityKey(args,callOpts);
          const slotIdx=isStatelessOverflow
            ? pickStatelessOverflowSlot()
            : assignAffinitySlot(affinityKey);
          const queue=slotQueues[slotIdx];
          const item={name,args,signal,queueSignal,callOpts,affinityKey,stateless:isStatelessOverflow,resolve,reject};
          item.cancel=()=>{
            const at=queue.indexOf(item);
            if (at<0) return;
            queue.splice(at,1);
            reject(queueSignal.reason || Object.assign(new Error('本机任务已取消'),{code:'ABORT_ERR'}));
          };
          queueSignal?.addEventListener('abort',item.cancel,{once:true});
          queue.push(item);
          drainSlot(slotIdx);
        });
      }
      return new Promise((resolve,reject)=>{
        const key=callOpts?.queueKey || '';
        const queue=waiting.get(key) || [];
        const item={name,args,signal,queueSignal,callOpts,resolve,reject};
        item.cancel=()=>{
          const at=queue.indexOf(item);
          if(at<0)return;
          queue.splice(at,1);
          if(!queue.length)waiting.delete(key);
          reject(queueSignal.reason);
        };
        queueSignal?.addEventListener('abort',item.cancel,{once:true});
        waiting.set(key,queue);
        queue.push(item);drain();
      });
    },
    close() {
      stopped=true;
      for (const queue of waiting.values()) for (const item of queue) {
        item.queueSignal?.removeEventListener('abort',item.cancel);
        item.reject(Object.assign(new Error('文件读取服务已关闭'),{code:'ECLOSED'}));
      }
      waiting.clear();
      for (const queue of slotQueues) {
        for (const item of queue.splice(0)) {
          item.queueSignal?.removeEventListener('abort',item.cancel);
          item.reject(Object.assign(new Error('文件读取服务已关闭'),{code:'ECLOSED'}));
        }
      }
      sessionSlot.clear();
      return Promise.all(readers.map(r=>r.close())).then(()=>{});
    }
  };
}
