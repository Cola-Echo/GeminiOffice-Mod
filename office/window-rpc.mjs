import {readFileSync, statSync, watch} from 'node:fs';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {createWindowPool,runSoftStopReceipt} from './read-worker.mjs';
import {callExecutor} from '../cua-v2/executor-client.mjs';
import {windowTool, compactObservation, columnarObservation, formatWindowResult} from './window-schema.mjs';
import {accessRank, isRevisionDowngrade, normalizeAccessMode, VALID_POLICY_MODES} from '../policy.mjs';

export {windowTool, compactObservation, columnarObservation, formatWindowResult};

const policyDir=new URL('../',import.meta.url);
const policyNames=['desktop-stop.txt','desktop-access.txt','desktop-handoff.txt','runtime-policy.json','desktop-stop-generation.txt'];
const policyNameSet=new Set(policyNames);
const policyFiles=policyNames.map(name=>new URL('../'+name,import.meta.url));
const policyCaches=new Map();
let policyWatcher=null;
let policyWatchActive=false;
let policyWatchRetryAt=0;

export function _policyWatcherStateForTest() {
  return {watcher:policyWatcher,active:policyWatchActive};
}

function getPolicyCache(key) {
  let c=policyCaches.get(key);
  if (!c) {
    if (policyCaches.size>=32) policyCaches.delete(policyCaches.keys().next().value);
    c={revision:null,state:null,handoffUntil:0,at:0,dirty:true};
    policyCaches.set(key,c);
  }
  return c;
}

function ensurePolicyWatcher() {
  if (policyWatcher) return;
  if (policyWatchRetryAt && Date.now()<policyWatchRetryAt) return;
  try {
    policyWatcher=watch(fileURLToPath(policyDir),{persistent:false},(_,filename)=>{
      if (!filename || policyNameSet.has(String(filename).toLowerCase())) getPolicyCache('__default__').dirty=true;
    });
    policyWatcher.on('error',()=>{
      policyWatchActive=false;
      const broken=policyWatcher;
      policyWatcher=null;
      policyWatchRetryAt=0; // allow immediate self-healing rebuild on next readPolicyState
      try {broken?.close();} catch {}
      const defCache=getPolicyCache('__default__');
      defCache.dirty=true;
      defCache.state=null;
      defCache.handoffUntil=0;
      defCache.revision=null;
    });
    policyWatchActive=true;
    policyWatchRetryAt=0;
  } catch {
    policyWatchActive=false;
    policyWatcher=null;
    policyWatchRetryAt=Date.now()+1000;
  }
}

function statPolicySync(path,statFn=statSync) {
  try {
    const info=statFn(path,{bigint:true});
    return {ok:true,exists:true,info};
  } catch(error) {
    if (error?.code==='ENOENT') return {ok:true,exists:false,info:null};
    return {ok:false,exists:false,info:null,error};
  }
}

function readPolicyTextSync(url,readFileFn=readFileSync) {
  try {return {ok:true,exists:true,text:readFileFn(url,'utf8').replace(/^\uFEFF/,'')};}
  catch(error) {
    if (error?.code==='ENOENT') return {ok:true,exists:false,text:null};
    return {ok:false,exists:false,text:null,error};
  }
}

export function readPolicyState(force=false,dirOverride=null,ioOps=null) {
  const useDefault=!dirOverride && !ioOps;
  if (useDefault) ensurePolicyWatcher();
  const statFn=ioOps?.statSync || statSync;
  const readFileFn=ioOps?.readFileSync || readFileSync;
  const cacheKey=useDefault?'__default__':String(dirOverride || '__override__');
  const cache=getPolicyCache(cacheKey);
  const now=Date.now();
  const canUseCache=useDefault && policyWatchActive && !force;
  const files=dirOverride?policyNames.map(name=>join(dirOverride,name)):policyFiles;
  if (canUseCache && !cache.dirty && cache.state && now-cache.at<200) {
    // Always live-stat desktop-stop.txt so emergency stop has zero negative-cache delay.
    const liveStop=statPolicySync(files[0],statFn);
    if (liveStop.ok && liveStop.exists===cache.state.stopped) {
      const handoffActive=cache.state.access==='readonly'?false:(cache.handoffUntil>now);
      return {...cache.state,stopped:liveStop.exists,handoffActive};
    }
    cache.dirty=true;
  }
  try {
    const stats=files.map(path=>statPolicySync(path,statFn));
    const rev=stats.map(s=>s.ok?(s.exists && s.info?`${s.info.mtimeNs}:${s.info.size}`:'0'):'err').join('/');
    // Fail-closed on any non-ENOENT I/O error reading desktop-stop.txt.
    const stopStat=stats[0];
    const stopped=!stopStat.ok ? true : stopStat.exists;
    if (canUseCache && !cache.dirty && cache.state && cache.revision===rev && stats.every(s=>s.ok)) {
      cache.at=now;
      const handoffActive=cache.state.access==='readonly'?false:(cache.handoffUntil>now);
      return {...cache.state,stopped,handoffActive};
    }
    const accessRead=stats[1].ok ? readPolicyTextSync(files[1],readFileFn) : {ok:false,exists:false,text:null,error:stats[1].error};
    const handoffRead=stats[2].ok ? readPolicyTextSync(files[2],readFileFn) : {ok:false,exists:false,text:null,error:stats[2].error};
    const policyRead=stats[3].ok ? readPolicyTextSync(files[3],readFileFn) : {ok:false,exists:false,text:null,error:stats[3].error};
    const stopGenRead=stats[4].ok ? readPolicyTextSync(files[4],readFileFn) : {ok:false,exists:false,text:null,error:stats[4].error};
    const stopGen=!stopGenRead.ok
      ? 'err:'+now
      : (stopGenRead.exists ? (stopGenRead.text.trim() || (stats[4].info ? String(stats[4].info.mtimeNs) : '')) : '');
    const ioError=!stopStat.ok || !accessRead.ok || !handoffRead.ok || !policyRead.ok || !stopGenRead.ok;
    let parseError=false;
    let rawAccess='background';
    if (!accessRead.ok) {
      rawAccess='readonly';
    } else if (accessRead.exists) {
      const trimmed=accessRead.text.trim().toLowerCase();
      const validMode=trimmed==='trusted' || trimmed==='autonomous' || trimmed==='full' || trimmed==='background' || trimmed==='readonly';
      if (!validMode) {
        parseError=true;
        rawAccess='readonly';
      } else {
        rawAccess=normalizeAccessMode(trimmed);
      }
    }
    let policyMode='normal';
    if (!policyRead.ok) {
      policyMode='readonly';
    } else if (policyRead.exists) {
      try {
        const parsed=JSON.parse(policyRead.text);
        if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) {
          parseError=true;
          policyMode='readonly';
        } else {
          const m=parsed.mode==null?'':(typeof parsed.mode==='string'?parsed.mode.trim():null);
          if (m===null || !VALID_POLICY_MODES.has(m)) {
            parseError=true;
            policyMode='readonly';
          } else {
            policyMode=m || 'normal';
          }
        }
      } catch {
        parseError=true;
        policyMode='readonly';
      }
    }
    let handoffUntil=0;
    if (!handoffRead.ok) {
      handoffUntil=0;
    } else if (handoffRead.exists) {
      const trimmed=handoffRead.text.trim();
      const num=trimmed?Number(trimmed):NaN;
      if (Number.isSafeInteger(num) && num>=0) {
        handoffUntil=num;
      } else {
        parseError=true;
        handoffUntil=0;
      }
    }
    // P0-5: Strict Fail-Closed on ANY policy/handoff I/O or parse error.
    // NEVER return stale cached state or stale cache.handoffUntil.
    if (ioError || parseError) {
      cache.dirty=true;
      cache.state=null;
      cache.handoffUntil=0;
      cache.revision=null;
      return {revision:'',stopped,stopGen,access:'readonly',policyMode:'readonly',handoffActive:false};
    }
    const enforcedReadonly=policyMode==='readonly' || policyMode==='read_only_validation';
    const access=enforcedReadonly?'readonly':rawAccess;
    const effectiveHandoffUntil=access==='readonly'?0:handoffUntil;
    const handoffActive=effectiveHandoffUntil>now;
    const state={revision:rev,stopped,stopGen,access,policyMode,handoffActive};
    cache.revision=rev;
    cache.state=state;
    cache.handoffUntil=effectiveHandoffUntil;
    cache.at=now;
    cache.dirty=false;
    return state;
  } catch {
    // Fail-closed on unexpected filesystem errors; never serve stale autonomous/unstopped cache.
    cache.dirty=true;
    cache.state=null;
    cache.handoffUntil=0;
    cache.revision=null;
    return {revision:'',stopped:true,stopGen:'err:'+now,access:'readonly',policyMode:'readonly',handoffActive:false};
  }
}

// Converged worker pools (eliminating 6-pool split-brain while preserving Iron Rule #6):
// 1. Interactive + Vision Affinity Pool:
//    - interactiveSlots[0..3] (--window-worker, OCR=0): slot 0 handles primary single-window flow
//      for 100% VIEWS/WGC cache locality; slots 1..3 spawn lazily for concurrent multi-window per_hwnd / snapshot.
//    - visionWorker (--vision-worker, OCR=1): SOLE RapidOCR/ONNX process (full visionHwnd affinity
//      + Clipboard(ocr=true) + delegated vision/OCR act/review/handoff).
// 2. probeWorker (--probe-worker, OCR=0): single process for watch_probe/watch_clear (_WATCH_SIGS).
// 3. Light Heartbeat/Status Pool: shared via configureWindowRpcPools({getLightPool}) with app-service's
//    isolated heartbeatPool (lazy 1-worker fallback when imported standalone), eliminating separate
//    inventory & reviewer pools.
export const INTERACTIVE_SLOT_COUNT=4;
let interactiveSlots=new Array(INTERACTIVE_SLOT_COUNT).fill(null);
let interactiveBusy=new Array(INTERACTIVE_SLOT_COUNT).fill(0);
let interactiveHwnds=new Array(INTERACTIVE_SLOT_COUNT).fill(null);
let probeWorker=null;
let visionWorker=null;
let fallbackLightPool=null;
let externalLightPoolProvider=null;
let actInFlight=0;
const visionHwnds=new Map();
const preferWgcHwnds=new Map();
const VISION_HWND_TTL_MS=60_000;
const PREFER_WGC_TTL_MS=300_000;

export function configureWindowRpcPools({getLightPool=null,visionWorker:customVision=null,interactiveWorker:customInteractive=null,probeWorker:customProbe=null}={}) {
  if (getLightPool!==undefined) externalLightPoolProvider=typeof getLightPool==='function'?getLightPool:null;
  if (customVision!==null) visionWorker=customVision;
  if (customInteractive!==null) interactiveSlots[0]=customInteractive;
  if (customProbe!==null) probeWorker=customProbe;
}

function getInteractiveSlot(slot) {
  if (!interactiveSlots[slot]) {
    interactiveSlots[slot]=createWindowPool(1,'--window-worker',{
      env:{GEMINI_WINDOW_OCR_ALLOWED:'0',GEMINI_WINDOW_WORKER_ROLE:'no-ocr'}
    });
  }
  return interactiveSlots[slot];
}
function pickInteractiveSlot(hwnd=null,{preferPrimary=true}={}) {
  const validHwnd=Number.isSafeInteger(hwnd) && hwnd>0 ? hwnd : null;
  // Prefer the idle slot that already holds VIEWS/WGC state for this hwnd.
  if (validHwnd!==null) {
    for (let i=0;i<interactiveSlots.length;i++) {
      if (interactiveHwnds[i]===validHwnd && interactiveBusy[i]===0) return i;
    }
  }
  if (preferPrimary && interactiveBusy[0]===0) return 0;
  for (let i=0;i<interactiveSlots.length;i++) {
    if (interactiveBusy[i]===0) return i;
  }
  // All slots busy: prefer affinity slot or least-queued slot across all slots.
  if (validHwnd!==null) {
    for (let i=0;i<interactiveSlots.length;i++) {
      if (interactiveHwnds[i]===validHwnd) return i;
    }
  }
  let best=0;
  for (let i=1;i<interactiveSlots.length;i++) {
    if (interactiveBusy[i]<interactiveBusy[best]) best=i;
  }
  return best;
}
const getProbeWorker=()=>probeWorker || (probeWorker=createWindowPool(1,'--probe-worker',{
  env:{GEMINI_WINDOW_OCR_ALLOWED:'0',GEMINI_WINDOW_WORKER_ROLE:'probe'}
}));
const getVisionWorker=()=>visionWorker || (visionWorker=createWindowPool(1,'--vision-worker',{
  env:{GEMINI_WINDOW_OCR_ALLOWED:'1',GEMINI_WINDOW_WORKER_ROLE:'vision'}
}));
const getLightPool=()=>{
  if (externalLightPoolProvider) return externalLightPoolProvider();
  if (!fallbackLightPool) {
    fallbackLightPool=createWindowPool(1,'--window-worker',{
      env:{GEMINI_WINDOW_OCR_ALLOWED:'0',GEMINI_WINDOW_WORKER_ROLE:'no-ocr'}
    });
  }
  return fallbackLightPool;
};

export function _windowRpcStateForTest() {
  return {
    actInFlight,
    interactiveBusy:[...interactiveBusy],
    interactiveSpawned:interactiveSlots.filter(Boolean).length,
    hasVisionWorker:Boolean(visionWorker),
    hasProbeWorker:Boolean(probeWorker),
    usesExternalLightPool:Boolean(externalLightPoolProvider),
    visionHwnds:[...visionHwnds.keys()]
  };
}

function pruneTimedMap(map,limit=64) {
  const now=Date.now();
  for (const [k,exp] of map) if (exp<=now) map.delete(k);
  while (map.size>limit) map.delete(map.keys().next().value);
}

export function markVisionHwnd(hwnd) {
  if (!Number.isSafeInteger(hwnd)) return;
  pruneTimedMap(visionHwnds);
  visionHwnds.set(hwnd,Date.now()+VISION_HWND_TTL_MS);
}

export function isVisionHwnd(hwnd) {
  if (!Number.isSafeInteger(hwnd)) return false;
  const exp=visionHwnds.get(hwnd);
  if (exp && exp>Date.now()) return true;
  if (exp) visionHwnds.delete(hwnd);
  return false;
}

// Worker affinity can span many snapshots. Only an observed failed visual action
// requests the heavier OCR pass on the next observation.
const pendingOcrEscalations=new Map();
function requestOcrRecovery(hwnd) {
  markVisionHwnd(hwnd);
  pruneTimedMap(pendingOcrEscalations);
  pendingOcrEscalations.set(hwnd,Date.now()+VISION_HWND_TTL_MS);
}

function isTransientRejectionResult(result) {
  if (!result || typeof result!=='object' || result.ok!==false) return false;
  const code=String(result.reason || result.error_code || result.error || '').split('：',1)[0].trim();
  return code==='view_changed' || code==='target_obscured' || code==='target_occluded' || code==='focus_changed' || code==='window_minimized';
}

function consumeVisionEscalation(result) {
  if (!result || typeof result!=='object') return;
  const transientReject=isTransientRejectionResult(result);
  if (Number.isSafeInteger(result._ocr_escalate_hwnd) && !transientReject) {
    requestOcrRecovery(result._ocr_escalate_hwnd);
  }
  if (Object.hasOwn(result,'_ocr_escalate_hwnd')) delete result._ocr_escalate_hwnd;
  if (result.snapshot && typeof result.snapshot==='object') {
    if (Number.isSafeInteger(result.snapshot._ocr_escalate_hwnd) && !transientReject) {
      requestOcrRecovery(result.snapshot._ocr_escalate_hwnd);
    }
    if (Object.hasOwn(result.snapshot,'_ocr_escalate_hwnd')) delete result.snapshot._ocr_escalate_hwnd;
  }
}

function recordWgcHint(hwnd,result) {
  if (!result || typeof result!=='object') return;
  const topBackend=result.capture_backend;
  const snapBackend=result.snapshot?.capture_backend;
  if (topBackend==='WGC' || snapBackend==='WGC') {
    const target=Number.isSafeInteger(result.snapshot?.hwnd) ? result.snapshot.hwnd
      : (Number.isSafeInteger(result.hwnd) ? result.hwnd : hwnd);
    if (Number.isSafeInteger(target)) {
      pruneTimedMap(preferWgcHwnds);
      preferWgcHwnds.set(target,Date.now()+PREFER_WGC_TTL_MS);
    }
  }
}

function withWgcHint(callArgs) {
  if (!callArgs || typeof callArgs!=='object') return callArgs;
  const hwnd=callArgs.hwnd;
  if (!Number.isSafeInteger(hwnd)) return callArgs;
  const exp=preferWgcHwnds.get(hwnd);
  if (exp && exp>Date.now()) return {...callArgs,_prefer_wgc:true};
  if (exp) preferWgcHwnds.delete(hwnd);
  return callArgs;
}

const READ_ONLY_WINDOW_ACTIONS=new Set(['snapshot','read_text','find_text','list','find_file','status','watch_probe','watch_clear']);

async function callInteractiveWorker(targetScript,callArgs,killSignal,abortSignal,callOpts={idempotent:false},{countAct=false,preferPrimary=true}={}) {
  const hwnd=Number.isSafeInteger(callArgs?.hwnd) ? callArgs.hwnd : null;
  const slot=pickInteractiveSlot(hwnd,{preferPrimary});
  interactiveBusy[slot]++;
  if (countAct) actInFlight++;
  try {
    const result=await getInteractiveSlot(slot).call(targetScript,withWgcHint(callArgs),killSignal,abortSignal,callOpts);
    const resolvedHwnd=Number.isSafeInteger(result?.hwnd) ? result.hwnd : (Number.isSafeInteger(result?.snapshot?.hwnd) ? result.snapshot.hwnd : hwnd);
    if (resolvedHwnd) interactiveHwnds[slot]=resolvedHwnd;
    return result;
  } finally {
    interactiveBusy[slot]=Math.max(0,interactiveBusy[slot]-1);
    if (countAct) actInFlight=Math.max(0,actInFlight-1);
  }
}

async function callVisionWorker(targetScript,callArgs,killSignal,abortSignal,callOpts={idempotent:false},{countAct=false}={}) {
  if (countAct) actInFlight++;
  try {
    return await getVisionWorker().call(targetScript,withWgcHint(callArgs),killSignal,abortSignal,callOpts);
  } finally {
    if (countAct) actInFlight=Math.max(0,actInFlight-1);
  }
}

// Iron Rule #6 (P1-36): Route Clipboard(ocr=true) exclusively to the single visionWorker.
export async function callVisionMedia(args,signal,callOpts={idempotent:false}) {
  return getVisionWorker().call('./cua-v2/win_media.py',args,signal,signal,callOpts);
}

function specNeedsOcr(spec) {
  if (!spec || typeof spec!=='object') return false;
  if (spec.region_1000 || spec.chat_region_1000 || spec.input_region_1000 || spec.ocr_near) return true;
  if ((spec.new_text_fuzzy || spec.new_text_exact || spec.new_text) && !spec.selector && spec.ref===undefined) return true;
  return false;
}

function targetNeedsOcr(target,visionTarget,allowOcr) {
  if (!target || typeof target!=='object') return false;
  if (target.ocr_near || target.region_1000) return true;
  if (visionTarget && allowOcr && (target.mark!==undefined || Array.isArray(target.point_1000))) return true;
  return false;
}

function stepListNeedsOcr(steps,visionTarget,allowOcr,depth=0) {
  if (!Array.isArray(steps) || depth>3) return false;
  return steps.some(step=>{
    if (!step || typeof step!=='object') return false;
    const stepOp=String(step.action || step.op || '').trim().toLowerCase();
    if (step.expect && (step.expect.text_contains || step.expect.not_text || step.expect.abort_if_text)) return true;
    // P1-36: scroll_until with text_contains requires OCR on custom-drawn/canvas windows.
    if (stepOp==='scroll_until' && typeof step.text_contains==='string' && step.text_contains.trim()) return true;
    if (step.scroll_until && typeof step.scroll_until.text_contains==='string' && step.scroll_until.text_contains.trim()) return true;
    if (step.ocr_near || specNeedsOcr(step.assert_context) || specNeedsOcr(step.pre_commit_assert) ||
        specNeedsOcr(step.expect_delta) || specNeedsOcr(step.verify_draft)) return true;
    if (stepOp==='assert_context' && specNeedsOcr(step)) return true;
    if (Array.isArray(step.try_targets) && step.try_targets.some(t=>targetNeedsOcr(t,visionTarget,allowOcr))) return true;
    if (step.submit && typeof step.submit==='object') {
      if (step.submit.ocr_near || targetNeedsOcr(step.submit,visionTarget,allowOcr)) return true;
      if (Array.isArray(step.submit.try_targets) && step.submit.try_targets.some(t=>targetNeedsOcr(t,visionTarget,allowOcr))) return true;
    }
    if (Array.isArray(step.else_branch) && stepListNeedsOcr(step.else_branch,visionTarget,allowOcr,depth+1)) return true;
    if (allowOcr && !['type','focus_and_type','assert_context'].includes(stepOp) && typeof step.text==='string' && step.text.trim()) return true;
    if (visionTarget && allowOcr && (step.mark!==undefined || Array.isArray(step.point_1000))) return true;
    return false;
  });
}

export function stepsNeedOcr(args) {
  const flow=args?.input_flow;
  if(flow && (flow.read_region_1000 || flow.context?.region_1000 || flow.result?.region_1000))return true;
  if (specNeedsOcr(args?.assert_context) || specNeedsOcr(args?.context_invariant)) return true;
  if (!Array.isArray(args?.steps)) return false;
  const visionTarget=isVisionHwnd(args?.hwnd);
  return stepListNeedsOcr(args.steps,visionTarget,args?.use_ocr!==false,0);
}

async function resolveVisionDelegation(value,args,bounded,killSignal=bounded,userCancelSignal=null) {
  if (!value || typeof value!=='object') return value;
  consumeVisionEscalation(value);
  if (value._delegate_vision===true) {
    if (bounded?.aborted) return value;
    const delegateAction=value.delegate_action || (args.action==='restore'?'snapshot':args.action);
    const targetHwnd=value.hwnd ?? args.hwnd;
    markVisionHwnd(targetHwnd);
    const needVision=value.use_vision===true;
    const needIcons=value.use_icons===true;
    const needOcr=value.use_ocr===true || value.need_ocr===true || delegateAction==='read_text';
    const prefetched={
      ...(Array.isArray(value._prefetched_rows)?{_prefetched_rows:value._prefetched_rows,_prefetched_partial:Boolean(value._prefetched_partial)}:{}),
      ...(value._prefetched_nodes && typeof value._prefetched_nodes==='object' && !Array.isArray(value._prefetched_nodes)?{_prefetched_nodes:value._prefetched_nodes}:{}),
      ...(Array.isArray(value._prefetched_masks)?{_prefetched_masks:value._prefetched_masks}:{})
    };
    const delegatedArgs=delegateAction==='snapshot' && args.action==='restore'
      ? {
          action:'snapshot',
          hwnd:targetHwnd,
          ...(needVision?{use_vision:true}:{}),
          ...(needIcons?{use_icons:true}:{}),
          ...(needOcr?{use_ocr:true}:{}),
          ...(args.region_1000?{region_1000:args.region_1000}:{}),
          ...(args.high_res?{high_res:args.high_res}:{}),
          ...(args.resolution?{resolution:args.resolution}:{}),
          ...(args.root_ref!==undefined?{root_ref:args.root_ref}:{}),
          ...(args._chat_session_id?{_chat_session_id:args._chat_session_id}:{}),
          ...prefetched
        }
      : {
          ...args,
          action:delegateAction,
          ...(targetHwnd?{hwnd:targetHwnd}:{}),
          ...(needVision?{use_vision:true}:{}),
          ...(needIcons?{use_icons:true}:{}),
          ...(needOcr?{use_ocr:true}:{}),
          ...prefetched
        };
    const isReadOnly=READ_ONLY_WINDOW_ACTIONS.has(delegateAction);
    // P1-37: Preserve the 2s cooperative .cancel grace period (killSignal) for writing delegations.
    const effectiveKill=isReadOnly?bounded:(killSignal || bounded);
    const targetScript=value.delegate_script || script;
    const delegated=await callVisionWorker(targetScript,delegatedArgs,effectiveKill,bounded,{idempotent:isReadOnly},{countAct:!isReadOnly});
    consumeVisionEscalation(delegated);
    recordWgcHint(targetHwnd,delegated);
    if (delegated?._delegate_post_snapshot) {
      return resolveVisionDelegation(delegated,args,bounded,killSignal,userCancelSignal);
    }
    return delegated;
  }
  if (value._delegate_post_snapshot && typeof value._delegate_post_snapshot==='object') {
    const post=value._delegate_post_snapshot;
    if (!isTransientRejectionResult(value)) markVisionHwnd(post.hwnd);
    const cleaned={...value};
    delete cleaned._delegate_post_snapshot;
    // P1-37: The mutating act ALREADY succeeded before _delegate_post_snapshot.
    // Use an independent 8s snapshot budget and NEVER overwrite the completed act receipt
    // with ok:false / needs_review if the outer 30s deadline expires during post-snapshot!
    if (userCancelSignal?.aborted) {
      cleaned.snapshot_error='动作已完成，但后续快照因请求取消未采集';
      return cleaned;
    }
    const postBudget=AbortSignal.timeout(8000);
    const postSignal=userCancelSignal ? AbortSignal.any([userCancelSignal,postBudget]) : postBudget;
    try {
      const snapArgs={
        action:'snapshot',
        hwnd:post.hwnd,
        ...(post.options || {}),
        ...(post._prefetched_nodes && typeof post._prefetched_nodes==='object' && !Array.isArray(post._prefetched_nodes)?{_prefetched_nodes:post._prefetched_nodes}:{}),
        ...(post._chat_session_id?{_chat_session_id:post._chat_session_id}:{})
      };
      const after=await callVisionWorker(script,snapArgs,postSignal,postSignal,{idempotent:true});
      consumeVisionEscalation(after);
      recordWgcHint(post.hwnd,after);
      if (after && typeof after==='object') {
        if (post.owner_hwnd) after.owner_hwnd=post.owner_hwnd;
        cleaned.snapshot=after;
        // Wave 2 fix: Preserve L0/L1 dispatched -> completed auto-promotion on delegated visionWorker
        // post-act snapshots while strictly keeping L2/irreversible steps blocked!
        const promoMeta=post._post_promote_meta;
        if (cleaned.ok===true && cleaned.phase==='dispatched' && after.ok===true &&
            promoMeta && promoMeta.has_l2_or_irreversible===false && Array.isArray(cleaned.completed)) {
          const reasons=[];
          if (after.title_changed===true || (typeof promoMeta.pre_title==='string' && typeof after.title==='string' && after.title!==promoMeta.pre_title)) {
            reasons.push('title_or_popup_changed');
          }
          if (after.popup_hwnd) reasons.push('title_or_popup_changed');
          if (Number.isInteger(promoMeta.pre_control_count) && Number.isInteger(after.control_count) && after.control_count!==promoMeta.pre_control_count) {
            reasons.push('uia_changed');
          }
          const pdiff=Number(after.pixel_diff_ratio);
          if (Number.isFinite(pdiff) && pdiff>=0.002) {
            reasons.push('delegated_pixel_delta');
          }
          const dratio=Number(after.dirty_ratio);
          if (Number.isFinite(dratio) && dratio>=0.005 && (promoMeta.all_dispatched_scroll_or_move===true || dratio<0.65)) {
            reasons.push(promoMeta.all_dispatched_scroll_or_move===true ? 'scroll_viewport_changed' : 'localized_dirty_roi_changed');
          }
          if (reasons.length>0 && cleaned.effect_detected!==false) {
            const uniqueReasons=[...new Set(reasons)];
            for (const item of cleaned.completed) {
              if (item && typeof item==='object' && item.status==='dispatched') {
                item.status='verified';
                item.evidence={
                  ...(item.evidence && typeof item.evidence==='object' ? item.evidence : {}),
                  kind:'post_act_delegated_snapshot',
                  auto_promoted:true,
                  scoped_delta:uniqueReasons
                };
              }
            }
            const allDone=cleaned.completed.every(s=>
              s && (s.status==='verified' || s.status==='skipped' || (s.action==='wait' && s.status==='waited'))
            );
            if (allDone) {
              cleaned.phase='completed';
              if (cleaned.effect_detected===undefined) cleaned.effect_detected=true;
            }
          }
        }
      }
    } catch (err) {
      cleaned.snapshot_error=String(err?.message || err).slice(0,240);
    }
    return cleaned;
  }
  return value;
}

const script='./cua-v2/window_engine.py';
export const WINDOW_RPC_MAX_TIMEOUT_MS=92_000;

export function resolveRunPlanTimeoutMs(args) {
  const rawSec=Number(args?.timeout_s);
  const planSec=Number.isFinite(rawSec) ? Math.min(120,Math.max(5,rawSec)) : 30;
  return Math.min(WINDOW_RPC_MAX_TIMEOUT_MS,Math.max(30_000,Math.round(planSec*1000)+5000));
}

export function computeIdleRetryDeadline(started,now,timeoutMs,retryAfterMs=0) {
  const cappedTimeout=Math.min(WINDOW_RPC_MAX_TIMEOUT_MS,Math.max(1000,Number(timeoutMs) || 30000));
  const callDeadline=started+cappedTimeout;
  const reserveForResume=5000;
  const maxByCall=Math.max(now,callDeadline-reserveForResume);
  const baseBudget=Math.min(started+20000,now+18000);
  const waitMs=Number(retryAfterMs || 0);
  const aligned=waitMs>0
    ? Math.max(baseBudget,Math.min(maxByCall,now+Math.min(18000,waitMs+1500)))
    : baseBudget;
  return Math.min(maxByCall,aligned);
}

export async function callWindowLocal(args,signal,continuation=false) {
  const started=Date.now();
  const acting=continuation || args.action==='act' || args.action==='run_plan' || args.action==='_lease_continue';
  const writing=acting || args.action==='restore';
  const interrupted=new AbortController();
  const controlLookup=args.action==='list' && args.control_name!==undefined;
  const visionTarget=args.use_ocr!==false && isVisionHwnd(args.hwnd);
  const needsVisionWorker=args.use_ocr===true || args.use_icons===true;
  // P2-23: Count escalated vision snapshots in usesVision so timeout=24s leaves >=5.5s for pixels_only fallback.
  const usesVision=args.use_vision===true || needsVisionWorker || (args.action==='snapshot' && visionTarget);
  const timeout=Math.min(WINDOW_RPC_MAX_TIMEOUT_MS,
    continuation?27000
    :args.action==='run_plan'?resolveRunPlanTimeoutMs(args)
    :writing?30000
    :args.action==='find_file'?25000
    :usesVision?24000
    :args.action==='snapshot' || args.action==='read_text' || args.action==='find_text' || controlLookup?20000
    :args.action==='watch_probe'?12000
    :10000);
  const deadline=AbortSignal.timeout(timeout);
  const userOrPolicyCancel=AbortSignal.any([signal,interrupted.signal].filter(Boolean));
  const bounded=AbortSignal.any([signal,deadline,interrupted.signal].filter(Boolean));
  const hardStop=new AbortController();
  let monitor,grace;
  const cancel=()=>{
    if (!acting) {hardStop.abort(bounded.reason);return;}
    // Cooperative cancellation lets the owning process release held input first.
    const cancelReqId=args.request_id || (args.action==='run_plan' ? args.plan_id : '');
    if (Number.isSafeInteger(args.hwnd) && /^[\w-]{1,80}$/.test(cancelReqId || '')) {
      const digest=s=>createHash('sha256').update(s).digest('hex');
      const session=args._chat_session_id;
      const owner=session && session!=='default'?digest(session):null;
      const legacy=digest(args.hwnd+'/'+cancelReqId);
      const scoped=owner?digest(args.hwnd+'/'+owner+'/'+cancelReqId):legacy;
      const state=process.env.GEMINI_OFFICE_STATE || fileURLToPath(new URL('../office-jobs/',import.meta.url));
      const dir=join(state,'.window-actions');
      void mkdir(dir,{recursive:true}).then(async()=>{
        for(const ticket of new Set([scoped,legacy])){
          let receipt;
          try{receipt=JSON.parse(await readFile(join(dir,ticket+'.json'),'utf8'));}
          catch(error){if(error.code==='ENOENT')continue;throw error;}
          if(receipt.writer_session && receipt.writer_session!==owner)return;
          if(receipt.field_session && receipt.field_session!==digest(session||''))return;
          if(ticket===legacy && owner && !receipt.writer_session && !receipt.field_session)return;
          await writeFile(join(dir,ticket+'.cancel'),'');return;
        }
        await writeFile(join(dir,scoped+'.cancel'),'');
      }).catch(()=>{});
    }
    grace=setTimeout(()=>hardStop.abort(bounded.reason),2000).unref();
  };
  bounded.addEventListener('abort',cancel,{once:true});
  try {
    bounded.throwIfAborted();
    if (writing) {
      const initialState=readPolicyState(true);
      if (initialState.stopped) throw Error('桌面操作已由组合键停止，可从办公面板恢复');
      monitor=setInterval(()=>{
        try {
          const current=readPolicyState(false);
          if (current.stopped || isRevisionDowngrade(initialState,current)) {
            interrupted.abort(Error('桌面操作已停止或权限已更改'));
          }
        } catch {interrupted.abort(Error('无法核对桌面权限'));}
      },60).unref();
    }
    let value;
    if(continuation) {
      const routeVisionCont=needsVisionWorker || visionTarget;
      value=routeVisionCont
        ? await callVisionWorker('./office/window_handoff.py',args,hardStop.signal,bounded,{idempotent:false},{countAct:true})
        : await callInteractiveWorker('./office/window_handoff.py',args,hardStop.signal,bounded,{idempotent:false},{countAct:true});
      value=await resolveVisionDelegation(value,args,bounded,hardStop.signal,userOrPolicyCancel);
    } else if(controlLookup) {
      value=await callInteractiveWorker(script,args,bounded,bounded,{idempotent:true},{preferPrimary:false});
    } else if (args.action==='snapshot') {
      // Full-chain affinity: visionHwnds go directly to visionWorker; non-vision snapshots
      // co-locate on interactiveSlot[0] (or overflow to slot[1] when busy) for VIEWS/WGC locality.
      const routeVision=needsVisionWorker || visionTarget;
      if (needsVisionWorker && Number.isSafeInteger(args.hwnd)) markVisionHwnd(args.hwnd);
      pruneTimedMap(pendingOcrEscalations);
      const recoverTargets=pendingOcrEscalations.delete(args.hwnd);
      const snapArgs=recoverTargets && args.use_ocr===undefined ? {...args,_auto_escalate_ocr:true} : args;
      const treeBudgetMs=routeVision?15000:12000;
      const treeBudget=AbortSignal.timeout(treeBudgetMs);
      let treeTimedOut=false,visionTimedOut=false;
      try {
        const snapSignal=AbortSignal.any([bounded,treeBudget]);
        value=routeVision
          ? await callVisionWorker(script,snapArgs,snapSignal,snapSignal,{idempotent:true})
          : await callInteractiveWorker(script,snapArgs,snapSignal,snapSignal,{idempotent:true},{preferPrimary:actInFlight===0});
      }
      catch(error) {
        if (!treeBudget.aborted || bounded.aborted) throw error;
        treeTimedOut=true;
      }
      if (value?._delegate_vision===true && !bounded.aborted) {
        // Reserve >=5.5s for pixels_only fallback so vision escalation never starves it (P2-23).
        const remainingForVision=Math.max(4000,Math.min(14000,(started+timeout-5500)-Date.now()));
        const visionBudget=AbortSignal.timeout(remainingForVision);
        try {value=await resolveVisionDelegation(value,args,AbortSignal.any([bounded,visionBudget]),bounded,userOrPolicyCancel);}
        catch(error) {
          if (!visionBudget.aborted || bounded.aborted) throw error;
          visionTimedOut=true;
          value=undefined;
        }
      }
      if (needsVisionWorker && Number.isSafeInteger(value?.hwnd)) markVisionHwnd(value.hwnd);
      // Only fall back to pixels_only on genuine UIA/vision timeouts (NEVER on view_expired / elevated_target / invalid args).
      if ((treeTimedOut || visionTimedOut) && !value && !bounded.aborted){
        if(args.use_vision!==false) {
          const fallbackArgs={...args,pixels_only:true,_ground_pixels:true};
          delete fallbackArgs.use_vision;
          delete fallbackArgs.use_ocr;
          if(args.use_icons!==false)delete fallbackArgs.use_icons;
          value=await callInteractiveWorker(script,fallbackArgs,bounded,bounded,{idempotent:true},{preferPrimary:false});
        } else value={ok:false,error:'窗口文字读取超时，请重新观察指定窗口。'};
      }
    } else if (args.action==='read_text') {
      const routeVision=args.use_ocr===true || visionTarget;
      value=routeVision
        ? await callVisionWorker(script,args,bounded,bounded,{idempotent:true})
        : await callInteractiveWorker(script,args,bounded,bounded,{idempotent:true},{preferPrimary:actInFlight===0});
      if (value?._delegate_vision===true && !bounded.aborted) {
        value=await resolveVisionDelegation(value,args,bounded,bounded,userOrPolicyCancel);
      }
    } else if (args.action==='find_text') {
      const routeVision=args.use_ocr===true || visionTarget;
      value=routeVision
        ? await callVisionWorker(script,args,bounded,bounded,{idempotent:true})
        : await callInteractiveWorker(script,args,bounded,bounded,{idempotent:true},{preferPrimary:actInFlight===0});
      if (value?._delegate_vision===true && !bounded.aborted) {
        value=await resolveVisionDelegation(value,args,bounded,bounded,userOrPolicyCancel);
      }
    } else if (args.action==='watch_probe' || args.action==='watch_clear') {
      value=await getProbeWorker().call(script,withWgcHint(args),bounded,bounded,{idempotent:true});
    } else {
      const useLight=['list','find_file','rebind','cancel'].includes(args.action) || (args.action==='status' && !args.include_snapshot);
      // Full-chain visionHwnd affinity for act, run_plan & restore (plus explicit OCR steps / flags), counted in actInFlight!
      const useVisionForWrite=((args.action==='act' || args.action==='run_plan') && (stepsNeedOcr(args) || needsVisionWorker || visionTarget)) ||
        (args.action==='restore' && (needsVisionWorker || visionTarget));
      if (useLight) {
        const idempotent=READ_ONLY_WINDOW_ACTIONS.has(args.action);
        value=await getLightPool().call(script,withWgcHint(args),writing?hardStop.signal:bounded,bounded,{idempotent});
      } else if (args.action==='status' && args.include_snapshot) {
        const routeVision=needsVisionWorker || visionTarget;
        value=routeVision
          ? await callVisionWorker(script,args,bounded,bounded,{idempotent:true})
          : await callInteractiveWorker(script,args,bounded,bounded,{idempotent:true},{preferPrimary:actInFlight===0});
      } else if (useVisionForWrite) {
        value=await callVisionWorker(script,args,writing?hardStop.signal:bounded,bounded,{idempotent:false},{countAct:true});
      } else {
        value=await callInteractiveWorker(script,args,writing?hardStop.signal:bounded,bounded,{idempotent:false},{countAct:writing});
      }
      value=await resolveVisionDelegation(value,args,bounded,hardStop.signal,userOrPolicyCancel);
      // A short idle transition belongs to this call. Keep the visible waiting
      // receipt for longer interruptions, without replaying an issued step.
      if(args.action==='act' && value?.phase==='waiting_for_foreground' && value.idle_retry && !value.pending_step) {
        const {hwnd,request_id}=args,ticket=value.resume_ticket;
        const until=computeIdleRetryDeadline(started,Date.now(),timeout,value.retry_after_ms);
        while(Date.now()<until) {
          const wait=Number(value.retry_after_ms || 0);
          if(wait>until-Date.now()) break;
          if(wait>0) await delay(wait,undefined,{signal:bounded});
          const status=await getLightPool().call(script,{action:'status',hwnd,request_id,_chat_session_id:args._chat_session_id},bounded,bounded,{idempotent:true}).catch(error=>{
            if(bounded.aborted) throw error;
            return null;
          });
          if(status?.request_id!==request_id || status.hwnd!==hwnd) break;
          value=status;
          if(status.phase!=='waiting_for_foreground' || status.resume_ticket!==ticket || !status.idle_retry || status.pending_step) break;
          if(status.idle_ready) {
            const resumeArgs={operation:'window_background_resume',ticket,hwnd,request_id,...(args._chat_session_id?{_chat_session_id:args._chat_session_id}:{})};
            const resumed=visionTarget || stepsNeedOcr(args)
              ? await callVisionWorker('./office/window_handoff.py',resumeArgs,hardStop.signal,bounded,{idempotent:false},{countAct:true})
              : await callInteractiveWorker('./office/window_handoff.py',resumeArgs,hardStop.signal,bounded,{idempotent:false},{countAct:true});
            const resolvedResumed=await resolveVisionDelegation(resumed,args,bounded,hardStop.signal,userOrPolicyCancel);
            if(resolvedResumed?.request_id===request_id && resolvedResumed.hwnd===hwnd) value=resolvedResumed;
            break;
          }
          if(!(status.retry_after_ms>0)) await delay(400,undefined,{signal:bounded});
        }
      }
    }
    // P1-37: If a mutating act already completed with ok:true right as the 30s deadline or cancel fired
    // during post-snapshot, NEVER discard the completed mutation receipt and overwrite it with ok:false / needs_review!
    const completedMutation=acting && value && typeof value==='object' && value.ok===true;
    if (!completedMutation) {
      bounded.throwIfAborted();
    }
    if (!value || typeof value!=='object') {
      throw Error(deadline.aborted?'目标窗口未在时限内响应':'窗口操作未返回有效结果');
    }
    consumeVisionEscalation(value);
    recordWgcHint(args.hwnd,value);
    const {_image,...receipt}=value;
    let picture=_image;
    if (receipt.snapshot?._image) {
      const {_image:after,...snapshot}=receipt.snapshot;
      picture=after;receipt.snapshot=snapshot;
    }
    if (args?.verbose===true) {
      receipt.verbose=true;
      if (receipt.snapshot && typeof receipt.snapshot==='object') receipt.snapshot.verbose=true;
    }
    return picture?{...receipt,_image:picture}:receipt;
  } catch (error) {
    const stopped=runSoftStopReceipt(error,signal);
    if(stopped)return stopped;
    const message=deadline.aborted?'目标窗口未在时限内响应':String(error.message || error);
    return {ok:false,error:message,...(acting?{
      phase:'needs_review',request_id:args.request_id,hwnd:args.hwnd,next:'用 status 核对原编号，再读取目标窗口。'}:{})};
  } finally {clearInterval(monitor);clearTimeout(grace);bounded.removeEventListener('abort',cancel);}
}

export async function continueWindowLocal(args,signal) {
  if(!['window_handoff','window_background_resume'].includes(args.operation) || !/^[a-f\d]{64}$/.test(args.ticket) ||
      !Number.isSafeInteger(args.hwnd) || !/^[\w-]{1,80}$/.test(args.request_id || '')) throw Error('无效的窗口续作请求');
  const forwarded={
    ...args,
    ...(args._chat_session_id || args.chat_session_id ? {_chat_session_id:args._chat_session_id || args.chat_session_id} : {})
  };
  const {_image,...record}=await callWindowLocal(forwarded,signal,true);
  if (record.code==='RUN_SOFT_STOPPED') return record;
  if(!record.signature && record.ok===false) return {ok:false,error:record.error || '原动作等待状态核对'};
  if(record.snapshot) {
    compactObservation(record,_image);
    columnarObservation(record);
  }
  if(record.snapshot && _image) record.snapshot._image=_image;
  // Leave headroom for the native messaging envelope and serializer escaping.
  const wireBytes=()=>Buffer.byteLength(JSON.stringify(record));
  if(record.snapshot && wireBytes()>850000) {
    const {view,hwnd,size,image_size,_image,next}=record.snapshot;
    record.snapshot={view,hwnd,size,image_size,_image,next,detail:'控件清单已缩短，可在当前窗口重新观察。'};
    if(_image && wireBytes()>850000) {
      const small=await getLightPool().call('./scoped-screenshot.py',{encoded:_image.data,native_thumbnail:true},signal,signal,{idempotent:true});
      if(small.data) {
        record.snapshot._image={mimeType:small.mime,data:small.data};
        record.snapshot.image_size=[small.width,small.height];
      }
      if(wireBytes()>850000) {
        delete record.snapshot._image;record.snapshot.image_error='图像超过本机回执大小，请按此 hwnd 重新观察。';
      }
    }
  }
  if(wireBytes()>850000) return {ok:record.ok,phase:record.phase,hwnd:record.hwnd,request_id:record.request_id,
    signature:record.signature,resume_ticket:record.resume_ticket,completed_count:record.completed?.length,
    next:'详细回执超过本机通道容量，可按原请求编号查询。'};
  return record;
}

export async function callWindow(args,signal) {
  let reply;
  try {reply=await callExecutor('window',args,signal);}
  catch(error) {reply=runSoftStopReceipt(error,signal) || {ok:false,error:error.message,...(args.action==='act'?{
    phase:'needs_review',request_id:args.request_id,hwnd:args.hwnd}:{})};}
  return formatWindowResult(reply,args.action,{verbose:args?.verbose===true});
}

export function closeWindowWorker() {
  for (const pool of [...interactiveSlots,probeWorker,visionWorker,fallbackLightPool]) {
    if (pool) {try {pool.close();} catch {}}
  }
  interactiveSlots=new Array(INTERACTIVE_SLOT_COUNT).fill(null);
  interactiveBusy=new Array(INTERACTIVE_SLOT_COUNT).fill(0);
  interactiveHwnds=new Array(INTERACTIVE_SLOT_COUNT).fill(null);
  probeWorker=visionWorker=fallbackLightPool=null;
  actInFlight=0;
  visionHwnds.clear();
  pendingOcrEscalations.clear();
  preferWgcHwnds.clear();
  if (policyWatcher) {try {policyWatcher.close();} catch {} policyWatcher=null;}
  policyWatchActive=false;
  policyWatchRetryAt=0;
  for (const entry of policyCaches.values()) entry.dirty=true;
}

export async function reviewWindowLocal(args,signal) {
  if(!/^[a-f0-9]{64}$/.test(args.id)||!['status','open','cancel','continue'].includes(args.decision))throw Error('窗口复核请求无效');
  const deadline=AbortSignal.timeout(WINDOW_RPC_MAX_TIMEOUT_MS);
  const bounded=signal?AbortSignal.any([signal,deadline]):deadline;
  const chatSession=args._chat_session_id || args.chat_session_id || undefined;
  const payload={
    id:args.id,
    decision:args.decision,
    ...(chatSession?{_chat_session_id:chatSession}:{}),
    ...(args.use_ocr!==undefined?{use_ocr:args.use_ocr}:{}),
    ...(args.use_vision!==undefined?{use_vision:args.use_vision}:{})
  };
  let result;
  if (args.decision==='continue') {
    const hardStop=new AbortController();
    let grace=null;
    const onAbort=()=>{grace=setTimeout(()=>hardStop.abort(bounded.reason),2000).unref();};
    bounded.addEventListener('abort',onAbort,{once:true});
    try {
      const routeVision=args.use_ocr===true || args.use_vision===true || isVisionHwnd(args.hwnd);
      result=routeVision
        ? await callVisionWorker('./cua-v2/window_review.py',payload,hardStop.signal,bounded,{idempotent:false},{countAct:true})
        : await callInteractiveWorker('./cua-v2/window_review.py',payload,hardStop.signal,bounded,{idempotent:false},{countAct:true});
      // P1-36: Handle _delegate_vision / _delegate_post_snapshot returned by window_review(continue).
      if (result?._delegate_vision===true || result?._delegate_post_snapshot) {
        const delegateInput={
          ...payload,
          ...(result.hwnd!==undefined?{hwnd:result.hwnd}:(args.hwnd!==undefined?{hwnd:args.hwnd}:{})),
          action:result.delegate_action || 'act'
        };
        result=await resolveVisionDelegation(result,delegateInput,bounded,hardStop.signal,signal || null);
      }
    } finally {
      clearTimeout(grace);
      bounded.removeEventListener('abort',onAbort);
    }
  } else {
    result=await getLightPool().call('./cua-v2/window_review.py',payload,bounded,bounded,{idempotent:args.decision==='status'});
  }
  consumeVisionEscalation(result);
  compactObservation(result,result?._image,'snapshot');
  columnarObservation(result);
  return result;
}
