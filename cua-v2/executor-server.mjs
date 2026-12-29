import {AsyncLocalStorage} from 'node:async_hooks';
import {execFile,spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {watch as fsWatch} from 'node:fs';
import {readFile,stat,unlink} from 'node:fs/promises';
import net from 'node:net';
import {homedir,tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {nativeHost,frame,readFrames,callExecutor,pipeNameFor,exchangePipe,closeExecutorConnections,MAX_PIPE_FRAME_BYTES} from './executor-client.mjs';
import {callWindowLocal,continueWindowLocal,closeWindowWorker,reviewWindowLocal,callVisionMedia,configureWindowRpcPools} from '../office/window-rpc.mjs';
import {createReadPool,managedPython,resolveDirectPython,runSoftStopReceipt} from '../office/read-worker.mjs';
import {hasActiveStatefulWork,cancelSessionOps} from '../office/server.mjs';
import {clampRpcTimeoutMs,configureNativeDispatch,extractSessionMeta,MIN_RPC_TIMEOUT_MS,nativeRequest,closeNative} from './native-gateway.mjs';
import {createWorkBrowser,locateWorkDownloads} from './work-browser.mjs';
import {application,controlStatus,closeApplicationWorkers,getHeartbeatPool,getMediaPool,getSharedLightPool} from './app-service.mjs';
import {createRunJournal} from './run-journal.mjs';
import {createWatchOrchestrator} from './watch-engine.mjs';
import {createSwarmBoard} from './swarm-board.mjs';
import {createSubagentManager} from './subagent-manager.mjs';
import {CARD_STUDIO_CONTROL_METHODS} from './card-studio-api.mjs';
import {createSdkBridgeServer} from './sdk-bridge-server.mjs';
import {PUBLIC_SWARM_ACTIONS} from '../tool-catalog.mjs';
import {createWorkspaceRegistry} from './workspace-registry.mjs';
import {startStateGc} from './state-gc.mjs';
import {createCuaHudController,normalizeTabBrowserInstance,sessionKeyFromMeta,shouldShowHud,tabOwnerKey,TERMINAL_OR_PAUSED_JOURNAL_PHASES} from './cua-hud.mjs';
import {classifyWindowActionLeases,classifyWindowInputFlowLeases,classifyWindowPlanLeases,classifyWindowStepLeases,loadLanAllowlist,normalizeAccessMode,VALID_POLICY_MODES} from '../policy.mjs';
import {buildPolicySummary,readRuntimePolicyV2,repairRuntimePolicyV2,writeRuntimePolicyV2} from './policy-sot.mjs';
import {appendTurnTelemetry} from '../runtime-audit.mjs';

if (process.platform==='win32') {
  const winRoot=process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const sys32=join(winRoot,'System32');
  const requiredDirs=[sys32,winRoot,join(sys32,'Wbem'),join(sys32,'WindowsPowerShell','v1.0')];
  const rawPath=String(process.env.PATH || process.env.Path || '');
  const parts=rawPath.split(';').map(s=>s.trim()).filter(Boolean);
  const seen=new Set(parts.map(p=>p.replace(/[\\/]+$/,'').toLowerCase()));
  let prepended=false;
  for (let i=requiredDirs.length-1;i>=0;i--) {
    const d=requiredDirs[i];
    const key=d.replace(/[\\/]+$/,'').toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      parts.unshift(d);
      prepended=true;
    }
  }
  if (prepended || !process.env.PATH) {
    process.env.PATH=parts.join(';');
  }
  if (!process.env.SystemRoot) process.env.SystemRoot=winRoot;
}

const execFileAsync=promisify(execFile);

export {extractSessionMeta,MAX_PIPE_FRAME_BYTES,resolveBaselinePath,tabOwnerKey};

export const SWARM_CONTROL_METHODS=new Set([
  'swarm_create','swarm_spawn','swarm_status','swarm_post','swarm_read',
  'swarm_wait','swarm_post_and_wait','swarm_claim_files','swarm_merge','swarm_kill',
  'swarm_register_tab','swarm_tab_closed','swarm_heartbeat','swarm_list',
  'swarm_user_post','swarm_soft_stop_member','swarm_respawn_member','swarm_get_overview'
]);
export const SUBAGENT_CONTROL_METHODS=new Set([
  'subagent_get_config','subagent_save_config','subagent_upsert_profile','subagent_set_profile_enabled',
  'subagent_delete_profile','subagent_test_profile','subagent_list_api_models','subagent_list_runs','subagent_cancel_run',
  'subagent_compact_memo','subagent_list_custom_agents','subagent_save_custom_agent','subagent_delete_custom_agent',
  'ext_mcp_get_config','ext_mcp_set_enabled','ext_mcp_upsert_server','ext_mcp_delete_server',
  ...CARD_STUDIO_CONTROL_METHODS
]);
export const CONTROL_PLANE_METHODS=new Set([
  'cua_hud','watch_status','watch_cancel','watch_list','watch_extend',
  'native_subscribe','run_journal','native_catalog','workspace_registry',
  'capsule_save','capsule_load','reload_extension','turn_telemetry',
  'soft_stop_run','set_policy_v2','repair_policy','get_policy_v2',
  'heartbeat','health',
  ...SWARM_CONTROL_METHODS,
  ...SUBAGENT_CONTROL_METHODS
]);
export const PRIORITY_CONTROL_METHODS=new Set([
  'cancel_rpc','cua_hud','heartbeat','health','ping','run_journal','control',
  'watch_status','watch_cancel','watch_list','watch_extend','turn_telemetry',
  'soft_stop_run','set_policy_v2','repair_policy','get_policy_v2',
  ...SWARM_CONTROL_METHODS,
  ...SUBAGENT_CONTROL_METHODS
]);
export const ENVELOPE_RPC_METHODS=new Set([
  'native_call','native_catalog','native_chunk','native_media','native_archive_receipt','execute_wave'
]);
export const MAX_ACTIVE_DATA_RPCS=128;
export const MAX_ACTIVE_DATA_RPCS_PER_SESSION=16;
export const MAX_DATA_RPC_QUEUE=256;
export const MAX_ACTIVE_CONTROL_RPCS=32;
export const EXECUTOR_HOP_MARGIN_MS=5000;
export const GATEWAY_HOP_MARGIN_MS=5000;
export const DESKTOP_LEASE_EXTEND_INTERVAL_MS=30000;
export const DESKTOP_LEASE_EXTEND_MS=45000;
const RPC_DEADLINE_EXTEND_MAX_MS=180000; // Cumulative allowance in BrowserPipe and relay-background.

const rpcDeadlineStorage=new AsyncLocalStorage();

function resolveRpcDeadlineContext() {
  const store=rpcDeadlineStorage.getStore();
  if (!store) return {deadlineCtl:null,reqId:null,browserInstance:null,runId:null,chatSessionId:null};
  if (typeof store.pause==='function' || typeof store.resume==='function') {
    return {
      deadlineCtl:store,
      reqId:store.reqId || null,
      browserInstance:store.browserInstance || null,
      runId:store.runId || null,
      chatSessionId:store.chatSessionId || null
    };
  }
  return {
    deadlineCtl:store.deadlineCtl || null,
    reqId:store.reqId || null,
    browserInstance:store.browserInstance || null,
    runId:store.runId || null,
    chatSessionId:store.chatSessionId || null
  };
}

export function createPausableTimeoutSignal(parentSignal,timeoutMs,{
  maxQueueWaitMs=RPC_DEADLINE_EXTEND_MAX_MS,wireExtensions=false
}={}) {
  if (timeoutMs===null || timeoutMs===undefined || !Number.isFinite(Number(timeoutMs)) || Number(timeoutMs)<=0) {
    return {
      signal:parentSignal || new AbortController().signal,
      pause(){},
      resume(){},
      dispose(){},
      get paused() {return false;},
      get pauseCount() {return 0;},
      get pausedMs() {return 0;},
      get creditedPauseMs() {return 0;},
      get remainingMs() {return null;}
    };
  }
  const timeoutCtl=new AbortController();
  const combined=parentSignal ? AbortSignal.any([parentSignal,timeoutCtl.signal]) : timeoutCtl.signal;
  let remaining=Math.max(1,Math.round(Number(timeoutMs)));
  let startedAt=Date.now();
  let timer=null;
  let safetyTimer=null;
  let pauseDepth=0;
  let pauseStartedAt=0;
  let totalPausedMs=0;
  let pauseCount=0;
  let disposed=false;
  const pauseAllowance=Number(maxQueueWaitMs)>0 ? Math.round(Number(maxQueueWaitMs)) : Infinity;
  let grantedMs=wireExtensions?0:pauseAllowance;
  let creditedPauseMs=0;
  const unusedAllowance=()=>Math.max(0,grantedMs-creditedPauseMs);

  const makeTimeoutErr=()=>{
    const err=new Error('The operation was aborted due to timeout');
    err.name='TimeoutError';
    err.code='ETIMEDOUT';
    return err;
  };
  const arm=()=>{
    clearTimeout(timer);
    timer=null;
    if (disposed || combined.aborted || pauseDepth>0) return;
    startedAt=Date.now();
    timer=setTimeout(()=>{
      timer=null;
      if (!disposed && !timeoutCtl.signal.aborted) timeoutCtl.abort(makeTimeoutErr());
    },Math.max(1,remaining));
    timer.unref?.();
  };
  const clearSafety=()=>{
    if (safetyTimer) {clearTimeout(safetyTimer);safetyTimer=null;}
  };
  const armSafety=()=>{
    clearSafety();
    if (!pauseDepth || disposed || combined.aborted || !Number.isFinite(grantedMs)) return;
    const left=remaining+unusedAllowance()-Math.max(0,Date.now()-pauseStartedAt);
    safetyTimer=setTimeout(()=>timeoutCtl.abort(makeTimeoutErr()),Math.max(1,left));
    safetyTimer.unref?.();
  };
  const onParentAbort=()=>{
    disposed=true;
    clearTimeout(timer);timer=null;
    clearSafety();
  };
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort',onParentAbort,{once:true});
  }
  arm();

  return {
    signal:combined,
    grantQueueExtension(ms) {
      if (!wireExtensions) return ms;
      const granted=Math.min(ms,pauseAllowance-grantedMs);
      if (granted>0) {grantedMs+=granted;armSafety();}
      return granted;
    },
    pause() {
      if (disposed || combined.aborted) return;
      pauseDepth++;
      if (pauseDepth===1) {
        pauseCount++;
        pauseStartedAt=Date.now();
        const elapsed=Math.max(0,pauseStartedAt-startedAt);
        remaining=Math.max(1,remaining-elapsed);
        clearTimeout(timer);timer=null;
        armSafety();
      }
    },
    resume() {
      if (pauseDepth<=0) return;
      pauseDepth--;
      if (pauseDepth===0) {
        if (pauseStartedAt>0) {
          const waited=Math.max(0,Date.now()-pauseStartedAt);
          const covered=Math.min(waited,unusedAllowance());
          remaining=Math.max(0,remaining-(waited-covered));
          creditedPauseMs+=covered;
          totalPausedMs+=waited;
          pauseStartedAt=0;
        }
        clearSafety();
        if (!disposed && !combined.aborted) {
          if (remaining<=0) timeoutCtl.abort(makeTimeoutErr());
          else arm();
        }
      }
    },
    dispose() {
      disposed=true;
      clearTimeout(timer);timer=null;
      clearSafety();
      parentSignal?.removeEventListener('abort',onParentAbort);
    },
    get paused() {return pauseDepth>0;},
    get pauseCount() {return pauseCount;},
    get pausedMs() {return totalPausedMs+(pauseDepth>0 && pauseStartedAt>0 ? Math.max(0,Date.now()-pauseStartedAt) : 0);},
    get creditedPauseMs() {return creditedPauseMs;},
    get remainingMs() {
      const elapsed=pauseDepth>0 ? Date.now()-pauseStartedAt-unusedAllowance() : Date.now()-startedAt;
      return Math.max(0,remaining-Math.max(0,elapsed));
    }
  };
}

export function resolveExecutorRpcTimeoutMs(task={}) {
  if (!task || typeof task!=='object') return null;
  let timeoutMs=null;
  const rawTop=task.timeout_ms;
  if (rawTop!=null && rawTop!=='') {
    timeoutMs=clampRpcTimeoutMs(rawTop,null);
  } else if (ENVELOPE_RPC_METHODS.has(task.method)) {
    const rawEnv=task.args?.timeout_ms;
    if (rawEnv!=null && rawEnv!=='') timeoutMs=clampRpcTimeoutMs(rawEnv,null);
  }
  const rawDeadline=task.deadline_ms ?? (ENVELOPE_RPC_METHODS.has(task.method)?task.args?.deadline_ms:undefined);
  if (rawDeadline!=null && rawDeadline!=='' && Number.isFinite(Number(rawDeadline))) {
    const remaining=clampRpcTimeoutMs(Math.max(1,Math.round(Number(rawDeadline)-Date.now())),MIN_RPC_TIMEOUT_MS);
    timeoutMs=timeoutMs!==null?Math.min(timeoutMs,remaining):remaining;
  }
  return timeoutMs;
}

// Strict monotonic hop deduction (P1-01):
// BrowserPipe reply (145s/630s) -> executor-server rpcSignal (-5s: 140s/625s) -> native-gateway (-5s: 135s/620s).
export function deriveExecutorHopTimeouts(wireTimeoutMs) {
  if (wireTimeoutMs===null || wireTimeoutMs===undefined) {
    return {execTimeoutMs:null,gatewayTimeoutMs:null};
  }
  const execTimeoutMs=Math.max(MIN_RPC_TIMEOUT_MS,wireTimeoutMs-EXECUTOR_HOP_MARGIN_MS);
  const gatewayTimeoutMs=Math.max(MIN_RPC_TIMEOUT_MS,execTimeoutMs-GATEWAY_HOP_MARGIN_MS);
  return {execTimeoutMs,gatewayTimeoutMs};
}

// Contract 8: never overwrite a tighter upstream deadline_ms; always take Math.min(existingDeadline, now + gatewayTimeoutMs).
export function resolveGatewayForwardDeadlineMs(task={},gatewayTimeoutMs=null,nowMs=Date.now(),creditedPauseMs=0) {
  const candidates=[];
  if (gatewayTimeoutMs!==null && gatewayTimeoutMs!==undefined && Number.isFinite(Number(gatewayTimeoutMs))) {
    candidates.push(Math.round(nowMs+Number(gatewayTimeoutMs)));
  }
  for (const raw of [task?.deadline_ms,task?.args?.deadline_ms]) {
    if (raw!=null && raw!=='' && Number.isFinite(Number(raw))) {
      candidates.push(Math.round(Number(raw)+creditedPauseMs));
    }
  }
  return candidates.length?Math.min(...candidates):null;
}

export async function computeExecutorBuildInfo(runtimeDir) {
  let version=null;
  const hash=createHash('sha256');
  try {
    const manifestRaw=await readFile(join(runtimeDir,'auto-insert','manifest.json'),'utf8');
    const parsed=JSON.parse(manifestRaw.replace(/^\uFEFF/,''));
    if (typeof parsed?.version==='string' && parsed.version.trim()) version=parsed.version.trim();
    hash.update('manifest:');
    hash.update(manifestRaw);
  } catch {}
  for (const rel of [
    'cua-v2/executor-server.mjs',
    'cua-v2/executor-client.mjs',
    'cua-v2/native-gateway.mjs',
    'cua-v2/swarm-board.mjs',
    'cua-v2/work-browser.mjs',
    'office/ProjectFolderHost.cs'
  ]) {
    try {
      const buf=await readFile(join(runtimeDir,rel));
      hash.update('|'+rel+':');
      hash.update(buf);
    } catch {}
  }
  return {version,build_hash:hash.digest('hex').slice(0,16)};
}

export function shouldKeepExecutorAlive({
  draining=false,
  pageOwner=false,
  hasPages=false,
  hasWatches=false,
  activeRunCount=0,
  hasStatefulWork=false,
  hasActiveSwarms=false,
  hasActiveSubagents=false
}={}) {
  if (draining) return false;
  if (pageOwner) return Boolean(hasPages);
  return Boolean(hasWatches || activeRunCount>0 || hasStatefulWork || hasActiveSwarms || hasActiveSubagents);
}

// Bounded in-memory host image store (LRU + byte ceiling + TTL + B-13 session/token auth)
// eliminating client 32KB put_part re-upload storms without allowing cross-session image pulls.
const HOST_IMAGE_STORE_MAX_ENTRIES=64;
const HOST_IMAGE_STORE_MAX_BYTES=64*1024*1024;
const HOST_IMAGE_STORE_TTL_MS=30*60*1000;
const HOST_IMAGE_ENV_PREFIX='[[GEMINI_OFFICE_IMAGE_V1 ';
const hostImageStore=new Map(); // id -> { id, image_id, mime, bytes, sha256, data, stored_at, storeBytes, owner_session, browser_instance, run_id, access_token }
let hostImageStoreBytes=0;

export function resolveFairQueueKey(meta=null,args=null) {
  const clean=raw=>{
    if (typeof raw!=='string') return '';
    const trimmed=raw.trim();
    return trimmed && trimmed!=='default' && trimmed!=='standalone' ? trimmed.slice(0,160) : '';
  };
  const explicit=clean(args?.queue_key ?? args?.queueKey);
  if (explicit) return explicit;
  const sessKey=clean(meta?sessionKeyFromMeta(meta):'');
  if (sessKey) return sessKey;
  const chatSess=clean(meta?.chat_session_id ?? meta?._chat_session_id ?? args?.chat_session_id ?? args?.session?.chat_session_id ?? args?._chat_session_id);
  if (chatSess) return chatSess;
  const runId=clean(meta?.run_id ?? meta?._run_id ?? args?.run_id ?? args?.runId ?? args?._run_id ?? args?.session?.run_id);
  if (runId) return 'run:'+runId;
  const tabId=meta?.chat_tab_id ?? args?.chat_tab_id ?? args?.tabId ?? args?.tab_id;
  if (Number.isInteger(tabId)) {
    const inst=normalizeTabBrowserInstance(meta?.browser_instance ?? meta?._browser_instance ?? args?.browser_instance ?? args?._browser_instance ?? args?.browserInstance);
    return tabOwnerKey(tabId,inst);
  }
  const instOnly=normalizeTabBrowserInstance(meta?.browser_instance ?? meta?._browser_instance ?? args?.browser_instance ?? args?._browser_instance ?? args?.browserInstance);
  if (instOnly) return instOnly;
  return '';
}

function normalizeImageScope(rawScope=null) {
  if (!rawScope || typeof rawScope!=='object') {
    return {owner_session:null,browser_instance:null,run_id:null,access_token:null};
  }
  const meta=extractSessionMeta(rawScope);
  const sess=sessionKeyFromMeta(meta);
  const owner_session=typeof rawScope.owner_session==='string' && rawScope.owner_session.trim() && rawScope.owner_session.trim()!=='default'
    ? rawScope.owner_session.trim()
    : (sess && sess!=='default' ? sess : null);
  const browser_instance=normalizeTabBrowserInstance(rawScope.browser_instance ?? rawScope.browserInstance ?? meta.browser_instance);
  const rawRun=rawScope.run_id ?? rawScope.runId ?? meta.run_id;
  const run_id=typeof rawRun==='string' && rawRun.trim() ? rawRun.trim().slice(0,80) : null;
  const rawTok=rawScope.access_token ?? rawScope.image_token ?? rawScope.token;
  const access_token=typeof rawTok==='string' && rawTok.trim() ? rawTok.trim().slice(0,128) : null;
  return {owner_session,browser_instance,run_id,access_token};
}

function pruneHostImageStore(now=Date.now()) {
  for (const [id,item] of hostImageStore) {
    if (now-item.stored_at>HOST_IMAGE_STORE_TTL_MS) {
      hostImageStore.delete(id);
      hostImageStoreBytes=Math.max(0,hostImageStoreBytes-item.storeBytes);
    }
  }
  while (hostImageStore.size>HOST_IMAGE_STORE_MAX_ENTRIES || hostImageStoreBytes>HOST_IMAGE_STORE_MAX_BYTES) {
    const oldestKey=hostImageStore.keys().next().value;
    if (oldestKey===undefined) break;
    const removed=hostImageStore.get(oldestKey);
    hostImageStore.delete(oldestKey);
    hostImageStoreBytes=Math.max(0,hostImageStoreBytes-(removed?.storeBytes || 0));
  }
}

export function storeHostImage(image,scope=null) {
  if (!image || typeof image!=='object') return null;
  const id=typeof (image.image_id || image.id)==='string' ? String(image.image_id || image.id).trim() : '';
  const data=typeof image.data==='string' ? image.data : '';
  if (!id || !data) return null;
  const rawBuf=Buffer.from(data,'base64');
  if (!rawBuf.length) return null;
  const bytes=Number.isSafeInteger(image.bytes) && image.bytes>0 ? image.bytes : rawBuf.length;
  const sha256=typeof image.sha256==='string' && /^[a-f0-9]{64}$/i.test(image.sha256)
    ? image.sha256.toLowerCase()
    : createHash('sha256').update(rawBuf).digest('hex');
  const mime=typeof (image.mime || image.mimeType)==='string' && (image.mime || image.mimeType).trim()
    ? String(image.mime || image.mimeType).trim()
    : 'image/png';
  const prev=hostImageStore.get(id);
  if (prev) {
    hostImageStore.delete(id);
    hostImageStoreBytes=Math.max(0,hostImageStoreBytes-prev.storeBytes);
  }
  const storeBytes=Buffer.byteLength(data,'utf8');
  const {data:_d,id:_i,image_id:_ii,mime:_m,mimeType:_mt,bytes:_b,sha256:_s,...extraMeta}=image;
  const ownerScope=normalizeImageScope(scope || image);
  const access_token=ownerScope.access_token || randomBytes(16).toString('hex');
  const record={
    ...extraMeta,
    v:1,
    id,
    image_id:id,
    mime,
    bytes,
    sha256,
    data,
    stored_at:Date.now(),
    storeBytes,
    ...(ownerScope.owner_session?{owner_session:ownerScope.owner_session}:{}),
    ...(ownerScope.browser_instance?{browser_instance:ownerScope.browser_instance}:{}),
    ...(ownerScope.run_id?{run_id:ownerScope.run_id}:{}),
    access_token
  };
  hostImageStore.set(id,record);
  hostImageStoreBytes+=storeBytes;
  pruneHostImageStore(record.stored_at);
  return record;
}

export function authorizeHostImage(imageId,requester=null) {
  if (typeof imageId!=='string' || !imageId.trim()) return {ok:false,error:'host_image_not_found'};
  const key=imageId.trim();
  const item=hostImageStore.get(key);
  if (!item) return {ok:false,error:'host_image_not_found'};
  if (Date.now()-item.stored_at>HOST_IMAGE_STORE_TTL_MS) {
    hostImageStore.delete(key);
    hostImageStoreBytes=Math.max(0,hostImageStoreBytes-item.storeBytes);
    return {ok:false,error:'host_image_not_found'};
  }
  const isScoped=Boolean(item.owner_session || item.browser_instance || item.run_id);
  const reqScope=normalizeImageScope(requester);
  let authorized=false;
  if (reqScope.access_token && item.access_token && constantTimeTokenEquals(reqScope.access_token,item.access_token)) {
    authorized=true;
  } else if (!isScoped) {
    // Legacy unscoped image stored without session metadata.
    authorized=true;
  } else if (requester && typeof requester==='object') {
    const instMismatch=Boolean(item.browser_instance && reqScope.browser_instance!==item.browser_instance);
    if (!instMismatch) {
      if (item.run_id && reqScope.run_id && item.run_id===reqScope.run_id) authorized=true;
      else if (item.owner_session && reqScope.owner_session && item.owner_session===reqScope.owner_session) authorized=true;
      else if (!item.owner_session && !item.run_id && item.browser_instance && reqScope.browser_instance===item.browser_instance) authorized=true;
    }
  }
  if (!authorized) {
    return {ok:false,error:'host_image_forbidden'};
  }
  hostImageStore.delete(key);
  hostImageStore.set(key,item);
  return {ok:true,image:item};
}

export function getHostImage(imageId,requester=null) {
  const auth=authorizeHostImage(imageId,requester);
  return auth.ok ? auth.image : null;
}

export function hasHostImage(imageId,requester=null) {
  return getHostImage(imageId,requester)!==null;
}

export function clearHostImageStore() {
  hostImageStore.clear();
  hostImageStoreBytes=0;
}

export function hostImageStoreStats() {
  pruneHostImageStore();
  return {entries:hostImageStore.size,bytes:hostImageStoreBytes,maxEntries:HOST_IMAGE_STORE_MAX_ENTRIES,maxBytes:HOST_IMAGE_STORE_MAX_BYTES};
}

function harvestReplyImagesToHostStore(reply,scope=null) {
  if (!reply || typeof reply!=='object') return 0;
  let stored=0;
  const items=Array.isArray(reply.content)?reply.content:[];
  for (const entry of items) {
    if (typeof entry==='string' && entry.startsWith(HOST_IMAGE_ENV_PREFIX) && entry.endsWith(']]')) {
      try {
        const parsed=JSON.parse(entry.slice(HOST_IMAGE_ENV_PREFIX.length,-2));
        if (storeHostImage(parsed,scope)) stored++;
      } catch {}
    } else if (entry && typeof entry==='object' && typeof entry.text==='string' && entry.text.startsWith(HOST_IMAGE_ENV_PREFIX) && entry.text.endsWith(']]')) {
      try {
        const parsed=JSON.parse(entry.text.slice(HOST_IMAGE_ENV_PREFIX.length,-2));
        if (storeHostImage(parsed,scope)) stored++;
      } catch {}
    }
  }
  return stored;
}

const MUTATING_BASELINE_FILE_ACTIONS=new Set(['write_text','write_bytes','copy','move','rename','extract','compress']);
export function extractBaselineCandidatePaths(toolName,toolArgs={},explicitPaths=null) {
  const out=[];
  const seen=new Set();
  const push=val=>{
    if (typeof val!=='string') return;
    const trimmed=val.trim();
    if (!trimmed || trimmed.length>1024 || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(explicitPaths)) {
    for (const p of explicitPaths) push(p);
  }
  const normName=typeof toolName==='string'?toolName.trim():'';
  const a=toolArgs && typeof toolArgs==='object' && !Array.isArray(toolArgs)?toolArgs:{};
  if (normName==='office.files' && MUTATING_BASELINE_FILE_ACTIONS.has(String(a.action || '').toLowerCase())) {
    push(a.destination);
    push(a.path);
  } else if (['office.deliver','office.publish','office.fill_template','office.code_exec','office.python_script'].includes(normName)) {
    push(a.output_path);
    push(a.save_path);
    if (Array.isArray(a.outputs)) {
      for (const p of a.outputs) push(p);
    }
  } else if (normName==='office.web_fetch' && a.save_path) {
    push(a.save_path);
  }
  return out.slice(0,12);
}

function resolveScopedBaseline(baseDir,relRaw) {
  if (!baseDir) return null;
  const rel=String(relRaw || '').replace(/^[/\\]+/,'');
  if (!rel || rel.split(/[/\\]/).includes('..')) return null;
  const base=resolve(baseDir);
  const full=resolve(base,rel);
  const lowBase=base.toLowerCase();
  const lowFull=full.toLowerCase();
  if (lowFull!==lowBase && !lowFull.startsWith(lowBase+(lowBase.endsWith(sep)?'':sep))) return null;
  return full;
}

function resolveBaselinePath(rawPath,projectRoot=null) {
  if (typeof rawPath!=='string' || !rawPath.trim()) return null;
  const trimmed=rawPath.trim();
  const low=trimmed.toLowerCase();
  if (low.startsWith('project:')) {
    return projectRoot ? resolveScopedBaseline(projectRoot,trimmed.slice(8)) : null;
  }
  if (low.startsWith('desktop:')) {
    const dir=(process.env.GEMINI_OFFICE_DESKTOP || '').trim() || join(homedir(),'Desktop');
    return resolveScopedBaseline(dir,trimmed.slice(8));
  }
  if (low.startsWith('downloads:')) {
    const dir=(process.env.GEMINI_OFFICE_DOWNLOADS || '').trim() || join(homedir(),'Downloads');
    return resolveScopedBaseline(dir,trimmed.slice(10));
  }
  if (low.startsWith('documents:')) {
    const dir=(process.env.GEMINI_OFFICE_DOCUMENTS || '').trim() || join(homedir(),'Documents');
    return resolveScopedBaseline(dir,trimmed.slice(10));
  }
  if (low.startsWith('temp:')) {
    const dir=(process.env.GEMINI_OFFICE_TEMP || '').trim() || tmpdir();
    return resolveScopedBaseline(dir,trimmed.slice(5));
  }
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) return resolve(trimmed);
  if (projectRoot && !trimmed.split(/[/\\]/).includes('..')) return resolveScopedBaseline(projectRoot,trimmed);
  return null;
}

function fileReceiptMetadata(reply,label){
  if(!reply?.ok||!['office.files','office.apply_patch','office.code_patch','office.deliver','office.fill_template','office.publish'].includes(label))return [];
  let body;
  try{body=JSON.parse(reply.content?.[0]);}catch{}
  if(body?.ok===false)return [];
  return [body,...(Array.isArray(body?.files)?body.files:[]),...(Array.isArray(reply._edit_through)?reply._edit_through:[])].filter(row=>row&&typeof row.path==='string');
}
export async function captureFileBaselines(paths,{projectRoot=null,maxFiles=12,maxHashBytes=16*1024*1024,receipts=[]}={}) {
  const list=Array.isArray(paths)?paths.slice(0,maxFiles):[];
  const entries=await Promise.all(list.map(async rawPath=>{
    const resolved=resolveBaselinePath(rawPath,projectRoot);
    if (!resolved) return null;
    const receipt=receipts.find(row=>{
      const target=resolveBaselinePath(row.path,projectRoot);
      return target&&(process.platform==='win32'?target.toLowerCase()===resolved.toLowerCase():target===resolved);
    });
    const digest=typeof receipt?.sha256==='string'&&/^[a-f0-9]{64}$/i.test(receipt.sha256)?receipt.sha256:null;
    const etag=typeof receipt?.post_etag==='string'&&/^(\d{1,20}):(\d{1,16})(?::([a-f0-9]{16}))?$/i.exec(receipt.post_etag);
    if(etag&&Number.isSafeInteger(Number(etag[2]))&&(!digest||!etag[3]||digest.startsWith(etag[3]))&&
       (receipt.bytes==null||receipt.bytes===Number(etag[2]))){
      return [rawPath,{path:rawPath,resolved,exists:true,is_file:true,size:Number(etag[2]),
        mtimeMs:Math.round(Number(etag[1])/1e6),sha256:digest,post_etag:receipt.post_etag}];
    }
    try {
      const st=await stat(resolved);
      if (!st.isFile()) {
        return [rawPath,{path:rawPath,resolved,exists:true,is_file:false,size:Number(st.size || 0),mtimeMs:Math.round(st.mtimeMs || 0),sha256:null}];
      }
      let sha256=receipt?.bytes===st.size?digest:null;
      if (!sha256&&st.size<=maxHashBytes) {
        const buf=await readFile(resolved);
        sha256=createHash('sha256').update(buf).digest('hex');
      }
      return [rawPath,{path:rawPath,resolved,exists:true,is_file:true,size:Number(st.size || 0),mtimeMs:Math.round(st.mtimeMs || 0),sha256}];
    } catch(err) {
      if (err?.code==='ENOENT') {
        return [rawPath,{path:rawPath,resolved,exists:false,is_file:false,size:0,mtimeMs:0,sha256:null}];
      }
      return [rawPath,{path:rawPath,resolved,exists:false,error:err?.code || 'stat_error'}];
    }
  }));
  const map={};
  for (const pair of entries) {
    if (pair) map[pair[0]]=pair[1];
  }
  return map;
}

export async function attachFileBaseline(reply,before,options={}){
  if(reply.file_baseline)return;
  const {projectRoot,toolName,recoverOnly}=options;
  const receipts=recoverOnly?[]:fileReceiptMetadata(reply,toolName);
  const after=await captureFileBaselines(Object.keys(before),{projectRoot,maxHashBytes:-1,receipts});
  reply.file_baseline=diffFileBaselines(before,after);
}
export function diffFileBaselines(before={},after={}) {
  const keys=new Set([...Object.keys(before || {}),...Object.keys(after || {})]);
  const changed=[];
  for (const key of keys) {
    const b=before?.[key];
    const a=after?.[key];
    if (!a) continue;
    if (!b?.exists && a.exists) {
      changed.push({path:key,exists:true,size:a.size,mtimeMs:a.mtimeMs,sha256:a.sha256,status:'created'});
    } else if (b?.exists && !a.exists) {
      changed.push({path:key,exists:false,size:0,mtimeMs:0,sha256:null,status:'deleted'});
    } else if (b?.exists && a.exists) {
      const hashChanged=Boolean(b.sha256 && a.sha256 && b.sha256!==a.sha256);
      const statChanged=b.size!==a.size || b.mtimeMs!==a.mtimeMs;
      if (hashChanged || (!b.sha256 && statChanged) || (!a.sha256 && statChanged)) {
        changed.push({path:key,exists:true,size:a.size,mtimeMs:a.mtimeMs,sha256:a.sha256,status:'modified'});
      }
    }
  }
  return {before,after,changed};
}

export function isDrainCleanupRpc(method,args={}) {
  if (method==='watch_cancel') return true;
  if (method==='cua_hud') return String(args?.action || '').trim().toLowerCase()==='release';
  if (method==='run_journal') return String(args?.action || '').trim().toLowerCase()==='close';
  return false;
}

export function checkRpcAdmission({
  method,
  args={},
  id,
  closing=false,
  draining=false,
  active,
  controlActive,
  cancelled,
  maxActive=MAX_ACTIVE_DATA_RPCS,
  maxControl=MAX_ACTIVE_CONTROL_RPCS,
  sessionKey=null,
  sessionActiveCounts=null,
  maxPerSession=MAX_ACTIVE_DATA_RPCS_PER_SESSION
}) {
  if (closing) return {allowed:false,lane:null,reason:'closing'};
  const isControl=CONTROL_PLANE_METHODS.has(method);
  if (draining && !isDrainCleanupRpc(method,args)) return {allowed:false,lane:null,reason:'draining'};
  if (cancelled?.has(id)) return {allowed:false,lane:null,reason:'cancelled'};
  if (active?.has(id) || controlActive?.has(id)) return {allowed:false,lane:null,reason:'duplicate'};
  if (isControl) {
    if ((controlActive?.size ?? 0)>=maxControl) return {allowed:false,lane:'control',reason:'control_cap'};
    return {allowed:true,lane:'control',reason:null};
  }
  if ((active?.size ?? 0)>=maxActive) return {allowed:false,lane:'data',reason:'active_cap'};
  if (sessionActiveCounts && sessionKey && sessionKey!=='default' && sessionKey!=='standalone') {
    const sessCount=sessionActiveCounts.get(sessionKey) || 0;
    const totalActive=active?.size ?? 0;
    const otherActive=Math.max(0,totalActive-sessCount);
    // Soft fair cap (12): enforce 12 when another session is active or global load approaches cap;
    // allow solo burst up to 24 (2x) when idle while still preserving headroom for new windows.
    const effectiveCap=(otherActive>0 || totalActive>=(maxActive-maxPerSession))
      ? maxPerSession
      : Math.min(maxActive,maxPerSession*2);
    if (sessCount>=effectiveCap) return {allowed:false,lane:'data',reason:'session_cap'};
  }
  return {allowed:true,lane:'data',reason:null};
}

const ACCESS_RANK={readonly:0,background:1,full:2,autonomous:3};
const PROTECTED_WORK_HOSTS=['gemini.google.com','myaccount.google.com','passwords.google.com','account.microsoft.com','account.live.com'];
const blocklistCache=new Map();

async function readLocalOriginBlocklist(policyDir) {
  const now=Date.now();
  const cached=blocklistCache.get(policyDir);
  if (cached && now-cached.at<1000) return cached.blocked;
  const blocked=new Set();
  for (const rel of [join('office-jobs','work-origin-blocklist.json'),'browser-blocklist.json']) {
    try {
      const raw=await readFile(join(policyDir,rel),'utf8');
      const parsed=JSON.parse(raw.replace(/^\uFEFF/,''));
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (typeof item==='string' && item.trim()) blocked.add(item.trim().toLowerCase());
      } else if (parsed && typeof parsed==='object') {
        if (Array.isArray(parsed.blocked)) {
          for (const item of parsed.blocked) if (typeof item==='string' && item.trim()) blocked.add(item.trim().toLowerCase());
        }
        for (const [k,v] of Object.entries(parsed)) {
          if (v===false) {
            const origin=k.startsWith('business-site:')?k.slice('business-site:'.length):k;
            if (origin) blocked.add(origin.trim().toLowerCase());
          }
        }
      }
    } catch {}
  }
  blocklistCache.set(policyDir,{at:now,blocked});
  return blocked;
}

// Evaluates work-browser origin eligibility purely in-process (default-allow + protected-host
// invariants + local opt-out blocklist), completely decoupled from Edge's GeminiOfficeBrowser pipe.
export async function evaluateLocalWorkOrigin(rawUrl,policyDir) {
  let u;
  try {u=new URL(rawUrl);} catch {return {ok:false,error:'invalid_url'};}
  const host=u.hostname.toLowerCase().replace(/\.$/,'');
  if (!['https:','http:'].includes(u.protocol) || u.username || u.password ||
      PROTECTED_WORK_HOSTS.some(h=>host===h || host.endsWith('.'+h)) ||
      ((host==='localhost' || host==='[::1]' || /^127\./.test(host)) && u.port==='3006')) {
    return {ok:false,error:'protected_page'};
  }
  const blocked=await readLocalOriginBlocklist(policyDir);
  if (blocked.has(u.origin.toLowerCase()) || blocked.has(host)) {
    return {ok:false,error:'origin_blocked'};
  }
  return {ok:true,origin:u.origin};
}

async function retryTransientFs(op,attempts=4) {
  for (let i=0;;i++) {
    try {return await op();}
    catch(error) {
      if (i>=attempts-1 || !['EPERM','EBUSY','EACCES'].includes(error?.code)) throw error;
      await delay(15*(i+1));
    }
  }
}

async function readOptionalFile(target,readFileFn=readFile) {
  try {
    const text=await retryTransientFs(()=>readFileFn(target,'utf8'));
    return {exists:true,ok:true,text};
  } catch(error) {
    if (error?.code==='ENOENT') return {exists:false,ok:true,text:null};
    return {exists:false,ok:false,text:null,error};
  }
}

async function statOptionalFile(target,statFn=stat) {
  try {
    const info=await retryTransientFs(()=>statFn(target,{bigint:true}));
    return {exists:true,ok:true,info};
  } catch(error) {
    if (error?.code==='ENOENT') return {exists:false,ok:true,info:null};
    return {exists:false,ok:false,info:null,error};
  }
}

export async function readLeasePolicyState(policyDir,fsOps=null) {
  const statFn=fsOps?.stat || stat;
  const readFileFn=fsOps?.readFile || readFile;
  const workstationFiles=['desktop-access.txt','runtime-policy.json','desktop-stop.txt','desktop-stop-generation.txt'];
  for (let attempt=0;attempt<3;attempt++) {
    const [wsStats,handoffStatRes,handoffRes,stopGenRes,policyV2]=await Promise.all([
      Promise.all(workstationFiles.map(name=>statOptionalFile(join(policyDir,name),statFn))),
      statOptionalFile(join(policyDir,'desktop-handoff.txt'),statFn),
      readOptionalFile(join(policyDir,'desktop-handoff.txt'),readFileFn),
      readOptionalFile(join(policyDir,'desktop-stop-generation.txt'),readFileFn),
      readRuntimePolicyV2(policyDir,{fsOps})
    ]);
    let transientRetry=false;
    const stopStat=wsStats[2];
    if (!stopStat.ok) transientRetry=true;
    if (!stopGenRes.ok) transientRetry=true;
    const handoffRaw=handoffRes.exists?handoffRes.text:null;
    const handoffUntil=handoffRaw===null?0:Number(handoffRaw.replace(/^\uFEFF/,'').trim());
    const handoffActive=handoffRes.ok && Number.isSafeInteger(handoffUntil) && handoffUntil>Date.now();
    const accessMode=policyV2.corrupt || policyV2.mode==='readonly' || policyV2.raw_mode==='read_only_validation'
      ? 'readonly'
      : (policyV2.access_mode || 'readonly');
    if (policyV2.corrupt && policyV2.corrupt_reason==='io_error' && attempt<2) {
      transientRetry=true;
    }
    if (transientRetry && attempt<2) {
      await delay(20*(attempt+1));
      continue;
    }
    // Fail-closed on any persistent non-ENOENT I/O error: NEVER serve stale stopped=false or autonomous.
    const stopped=!stopStat.ok ? true : stopStat.exists;
    const stopGen=!stopGenRes.ok
      ? 'err:'+Date.now()
      : (stopGenRes.exists
        ? (stopGenRes.text.replace(/^\uFEFF/,'').trim() || (wsStats[3].exists && wsStats[3].info?String(wsStats[3].info.mtimeNs):''))
        : '');
    const wsParts=wsStats.map((r,idx)=>{
      if (!r.ok) return 'err';
      if (idx===3) return stopGen;
      return r.exists && r.info?String(r.info.mtimeNs):'';
    });
    const policySummary=buildPolicySummary(policyV2);
    const workstationRev=`${wsParts.join('/')}:${accessMode}:${policyV2.mode}:${policyV2.corrupt?'1':'0'}:${stopped?'1':'0'}`;
    const foregroundRev=`${handoffStatRes.exists && handoffStatRes.info?String(handoffStatRes.info.mtimeNs):''}:${handoffActive?'active':'expired'}`;
    return {
      rev:`${workstationRev}|${foregroundRev}`,
      workstation_rev:workstationRev,
      foreground_rev:foregroundRev,
      handoff_active:handoffActive,
      handoff_until:handoffRes.ok && Number.isSafeInteger(handoffUntil)?handoffUntil:0,
      stopped,
      stop_gen:stopGen,
      access_mode:accessMode,
      rank:ACCESS_RANK[accessMode] ?? 0,
      policy_v2:policySummary,
      policy_mode:policyV2.mode,
      policy_overrides:policySummary.overrides,
      policy_corrupt:Boolean(policyV2.corrupt),
      autonomous_acknowledged_at:policyV2.autonomous_acknowledged_at ?? null
    };
  }
  const fallbackCorrupt=buildPolicySummary({mode:'readonly',corrupt:true,corrupt_reason:'io_error'});
  return {
    rev:'|||',workstation_rev:'',foreground_rev:'',handoff_active:false,handoff_until:0,
    stopped:true,stop_gen:'',access_mode:'readonly',rank:0,
    policy_v2:fallbackCorrupt,policy_mode:'readonly',policy_overrides:fallbackCorrupt.overrides,
    policy_corrupt:true,autonomous_acknowledged_at:null
  };
}

// Epoch-guarded lease policy cache (2.3): replaces 8 uncached FS reads per desktop enqueue/promote
// with an fs.watch-backed cache guarded by a monotonic epoch counter, while ALWAYS live-stating
// desktop-stop.txt so emergency stop has zero negative-cache latency (Wave 0 P0-5/P1-09 safe).
const LEASE_POLICY_WATCH_NAMES=new Set(['desktop-access.txt','runtime-policy.json','desktop-stop.txt','desktop-stop-generation.txt','desktop-handoff.txt']);

export function createLeasePolicyCache(policyDir,{ttlMs=500,fsOps=null,onPolicyChange=null}={}) {
  const statFn=fsOps?.stat || stat;
  let watcher=null;
  let watchActive=false;
  let epoch=0;
  let cached=null; // { state, epoch, at, handoffUntil }
  let closed=false;
  let retryWatchAt=0;

  function ensureWatcher() {
    if (closed || watcher || fsOps?.disableWatch) return;
    if (retryWatchAt && Date.now()<retryWatchAt) return;
    try {
      const watchFn=fsOps?.watch || fsWatch;
      watcher=watchFn(policyDir,{persistent:false},(_,filename)=>{
        const lower=filename?String(filename).toLowerCase():null;
        if (!lower || LEASE_POLICY_WATCH_NAMES.has(lower)) {
          epoch++;
          cached=null;
          try {onPolicyChange?.(lower);} catch {}
        }
      });
      watcher.on('error',()=>{
        watchActive=false;
        const broken=watcher;
        watcher=null;
        try {broken?.close();} catch {}
        epoch++;
        cached=null;
        retryWatchAt=0;
      });
      watchActive=true;
      retryWatchAt=0;
    } catch {
      watchActive=false;
      watcher=null;
      retryWatchAt=Date.now()+1000;
    }
  }

  function invalidate() {
    epoch++;
    cached=null;
  }

  async function read() {
    ensureWatcher();
    const now=Date.now();
    if (watchActive && cached && cached.epoch===epoch && now-cached.at<ttlMs && !cached.state.stopped) {
      const checkEpoch=epoch;
      const liveStop=await statOptionalFile(join(policyDir,'desktop-stop.txt'),statFn);
      if (liveStop.ok && !liveStop.exists && watchActive && epoch===checkEpoch) {
        const handoffActive=cached.state.access_mode==='readonly'?false:(cached.handoffUntil>Date.now());
        if (handoffActive===cached.state.handoff_active) {
          return cached.state;
        }
      }
      cached=null;
    }
    for (let race=0;race<3;race++) {
      const startEpoch=epoch;
      const fresh=await readLeasePolicyState(policyDir,fsOps);
      if (watchActive && epoch!==startEpoch) {
        cached=null;
        if (race<2) continue;
        return fresh;
      }
      if (watchActive && !fresh.stopped && fresh.rev!=='|||') {
        cached={state:fresh,epoch:startEpoch,at:Date.now(),handoffUntil:fresh.handoff_until || 0};
      } else {
        cached=null;
      }
      return fresh;
    }
    cached=null;
    return readLeasePolicyState(policyDir,fsOps);
  }

  function close() {
    closed=true;
    cached=null;
    if (watcher) {try {watcher.close();} catch {} watcher=null;}
    watchActive=false;
  }

  return {read,invalidate,close,get epoch() {return epoch;},get watchActive() {return watchActive;}};
}

// One child per installation. It registers the key or verifies a live session-local owner.
// Injects GEMINI_OFFICE_HOTKEY_DAEMON=1 only while the child reports ready;
// automatically falls back (unsets env) if restricted environment fails registration, and
// auto-heals unexpected crashes with bounded exponential backoff.
export function createHotkeyDaemonManager({
  runtimeDir,
  pythonPath=managedPython,
  daemonScript=fileURLToPath(new URL('./hotkey_daemon.py',import.meta.url)),
  spawnImpl=spawn,
  resolvePython=resolveDirectPython,
  onTriggered=null,
  onStateChange=null,
  onPermanentFallback=null,
  readyTimeoutMs=1800,
  heartbeatTimeoutMs=1800,
  retryCooldownMs=5000,
  allowTestTrigger=false,
  enabled=process.platform==='win32' && process.env.GEMINI_OFFICE_DISABLE_HOTKEY_DAEMON!=='1'
}={}) {
  let child=null;
  let rl=null;
  let ready=false;
  let closed=false;
  let everReady=false;
  let consecutiveFailures=0;
  let retryAfter=0;
  let restartTimer=null;
  let initialReadyPromise=null;
  let resolveInitialReady=null;

  function setDaemonEnv(active) {
    const changed=ready!==active;
    ready=active;
    if (active) process.env.GEMINI_OFFICE_HOTKEY_DAEMON='1';
    else delete process.env.GEMINI_OFFICE_HOTKEY_DAEMON;
    if (changed) {
      try {onStateChange?.({ready:active,pid:child?.pid ?? null});} catch {}
    }
  }

  function finishInitial(val) {
    if (resolveInitialReady) {
      const fn=resolveInitialReady;
      resolveInitialReady=null;
      fn(val);
    }
  }

  function scheduleRestart(delayMs) {
    if (closed || !enabled || restartTimer) return;
    restartTimer=setTimeout(()=>{
      restartTimer=null;
      if (!closed && enabled) spawnDaemon();
    },delayMs);
    restartTimer.unref?.();
  }

  function spawnDaemon() {
    if (closed || !enabled || child) return;
    initialReadyPromise=new Promise(res=>{resolveInitialReady=res;});
    setDaemonEnv(false);
    let proc;
    try {
      const py=typeof resolvePython==='function' ? resolvePython(pythonPath) : {executable:pythonPath,env:process.env};
      const daemonEnv={...(py.env || process.env)};
      delete daemonEnv.GEMINI_OFFICE_HOTKEY_DAEMON;
      const args=['-I','-B','-u','-X','utf8',daemonScript,'--runtime-dir',runtimeDir,'--parent-pid',String(process.pid)];
      if (allowTestTrigger) args.push('--allow-test-trigger');
      proc=spawnImpl(py.executable,args,{windowsHide:true,env:daemonEnv,stdio:['pipe','pipe','ignore']});
    } catch {
      retryAfter=Date.now()+retryCooldownMs;
      setDaemonEnv(false);
      finishInitial(false);
      return;
    }
    child=proc;
    let sawReadyThisProc=false;
    let lost=false;
    let healthTimer=null;
    function loseListener() {
      if (child!==proc || closed || lost) return;
      lost=true;
      clearTimeout(healthTimer);
      clearTimeout(readyTimer);
      setDaemonEnv(false);
      finishInitial(false);
      // Only our own child may be retired. A peer owns its own lifetime.
      try {proc.kill();} catch {}
    }
    function heartbeat() {
      clearTimeout(healthTimer);
      healthTimer=setTimeout(loseListener,heartbeatTimeoutMs);
      healthTimer.unref?.();
    }
    const readyTimer=setTimeout(()=>{
      if (!sawReadyThisProc) loseListener();
    },readyTimeoutMs);
    readyTimer.unref?.();

    proc.stdin?.on('error',()=>{});
    if (proc.stdout) {
      rl=createInterface({input:proc.stdout});
      rl.once('close',loseListener);
      rl.on('line',raw=>{
        if (child!==proc || closed || lost) return;
        let msg;
        try {msg=JSON.parse(raw);} catch {return;}
        if (!msg || typeof msg!=='object') return;
        if (msg.event==='ready' && msg.registered===true && !sawReadyThisProc) {
          if (msg.coordination===1) {
            if (!['owner','relay'].includes(msg.role) || msg.pid!==proc.pid) return loseListener();
            heartbeat();
          }
          sawReadyThisProc=true;
          everReady=true;
          consecutiveFailures=0;
          retryAfter=0;
          clearTimeout(readyTimer);
          setDaemonEnv(true);
          finishInitial(true);
        } else if (msg.event==='heartbeat' && ready && healthTimer && msg.pid===proc.pid) {
          heartbeat();
        } else if (msg.event==='hotkey_triggered') {
          try {onTriggered?.(msg);} catch {}
        } else if (msg.event==='failed' || msg.event==='stopped') {
          lost=true;
          clearTimeout(readyTimer);
          clearTimeout(healthTimer);
          setDaemonEnv(false);
          finishInitial(false);
        }
      });
    }

    const onExit=()=>{
      clearTimeout(readyTimer);
      clearTimeout(healthTimer);
      if (child!==proc) return;
      child=null;
      try {rl?.close();} catch {}
      rl=null;
      setDaemonEnv(false);
      finishInitial(false);
      if (closed) return;
      consecutiveFailures++;
      // Only auto-heal crashes after a previously successful registration (or up to 2 transient startup retries).
      const maxRetries=everReady?5:2;
      if (consecutiveFailures<=maxRetries) {
        const backoff=Math.min(6000,500*(2**(consecutiveFailures-1)));
        scheduleRestart(backoff);
      } else {
        retryAfter=Date.now()+retryCooldownMs;
        try {onPermanentFallback?.();} catch {}
      }
    };
    proc.once('error',onExit);
    proc.once('exit',onExit);
    proc.once('close',onExit);
  }

  function start() {
    return waitInitialReady();
  }

  function waitInitialReady() {
    if (!enabled || closed) return Promise.resolve(false);
    if (ready) return Promise.resolve(true);
    if (resolveInitialReady) return initialReadyPromise;
    // Never return a previous child's successful readiness during a handover.
    if (child || restartTimer || Date.now()<retryAfter) return Promise.resolve(false);
    if (retryAfter) {
      retryAfter=0;
      consecutiveFailures=0;
    }
    spawnDaemon();
    return initialReadyPromise;
  }

  function send(payload) {
    if (!child || !child.stdin || child.stdin.destroyed) return false;
    try {child.stdin.write(JSON.stringify(payload)+'\n');return true;} catch {return false;}
  }

  function close() {
    if (closed) return;
    closed=true;
    if (restartTimer) {clearTimeout(restartTimer);restartTimer=null;}
    setDaemonEnv(false);
    finishInitial(false);
    const proc=child;
    child=null;
    try {rl?.close();} catch {}
    rl=null;
    if (proc) {
      try {proc.stdin?.write('{"op":"shutdown"}\n');} catch {}
      try {proc.stdin?.end();} catch {}
      setTimeout(()=>{try {if (proc.exitCode===null) proc.kill();} catch {}},350).unref?.();
    }
  }

  return {
    start,
    waitInitialReady,
    send,
    close,
    get ready() {return ready;},
    get pid() {return child?.pid ?? null;},
    get enabled() {return enabled;}
  };
}

export function createRunJournalSessionTracker({runJournal=null,getRunJournal=null,pageOwner=false}={}) {
  const activeSessionRuns=new Map(); // sessionKey -> run_id
  const knownActiveRuns=new Set();   // active run_ids seen via run_journal
  const resolveJournal=()=>typeof getRunJournal==='function'?getRunJournal():runJournal;

  function resolveSessionKeys(argsOrMeta={}) {
    const meta=extractSessionMeta(argsOrMeta);
    let sk=sessionKeyFromMeta(meta);
    if (sk==='standalone' && typeof argsOrMeta?.chat_route==='string' && argsOrMeta.chat_route.trim()) {
      sk='chat:'+argsOrMeta.chat_route.trim().slice(0,195);
    }
    const tabSk=meta.chat_tab_id!=null?tabOwnerKey(meta.chat_tab_id,meta.browser_instance):null;
    return {meta,sk,tabSk};
  }

  function trackRunJournalSession(args={},result=null) {
    const rawRun=args?.run_id ?? args?.runId;
    const runId=typeof rawRun==='string' && rawRun.trim()?rawRun.trim():null;
    if (!runId) return {runId:null,sk:'standalone',tabSk:null,terminal:false};
    if(result?.ok===false||result?.stale)return {runId,sk:'standalone',tabSk:null,terminal:false};
    const phase=result?.manifest?.phase || args.phase || args.status || null;
    const isTerminal=args.action==='close' || (typeof phase==='string' && TERMINAL_OR_PAUSED_JOURNAL_PHASES.has(phase));
    const resolvedInst=normalizeTabBrowserInstance(
      args?.browser_instance ?? args?.browserInstance ?? result?.browser_instance ?? result?.manifest?.browser_instance
    );
    const keySource=(resolvedInst && !args?.browser_instance)?{...args,browser_instance:resolvedInst}:args;
    const {meta,sk,tabSk}=resolveSessionKeys(keySource);
    if (isTerminal) {
      knownActiveRuns.delete(runId);
      for (const [k,v] of activeSessionRuns) if (v===runId) activeSessionRuns.delete(k);
    } else if (['upsert','append','pin','rebind_route','pause','resume'].includes(args.action) && result?.ok!==false) {
      knownActiveRuns.add(runId);
      if (knownActiveRuns.size>128) knownActiveRuns.delete(knownActiveRuns.values().next().value);
      const reboundRoute=args.action==='rebind_route'?(result?.active_route || args.newRoute || args.new_route):null;
      const reboundSk=typeof reboundRoute==='string' && reboundRoute.trim()
        ? (reboundRoute.trim().startsWith('chat:')?reboundRoute.trim().slice(0,200):('chat:'+reboundRoute.trim().slice(0,195)))
        : sk;
      const reboundTabId=args.action==='rebind_route' && Number.isInteger(args.newTabId ?? args.new_tab_id)
        ? (args.newTabId ?? args.new_tab_id)
        : null;
      const reboundTab=reboundTabId!=null
        ? tabOwnerKey(reboundTabId,resolvedInst || meta.browser_instance)
        : tabSk;
      if (reboundSk!=='standalone') {
        activeSessionRuns.set(reboundSk,runId);
        if (activeSessionRuns.size>64) activeSessionRuns.delete(activeSessionRuns.keys().next().value);
      }
      if (reboundTab && reboundTab!==reboundSk) {
        activeSessionRuns.set(reboundTab,runId);
        if (activeSessionRuns.size>64) activeSessionRuns.delete(activeSessionRuns.keys().next().value);
      }
      const effectiveTabId=reboundTabId ?? meta.chat_tab_id;
      if (!resolvedInst && !meta.browser_instance && effectiveTabId!=null) {
        const legacyTab='tab:'+String(effectiveTabId);
        if (legacyTab!==reboundSk && legacyTab!==reboundTab) {
          activeSessionRuns.set(legacyTab,runId);
          if (activeSessionRuns.size>64) activeSessionRuns.delete(activeSessionRuns.keys().next().value);
        }
      }
    }
    return {runId,sk,tabSk,terminal:isTerminal};
  }

  async function hydrateFromDisk(onPaused=null) {
    const journal=resolveJournal();
    if (pageOwner || !journal || typeof journal.listActive!=='function') return 0;
    try {
      const listed=await journal.listActive({},onPaused);
      const runs=Array.isArray(listed?.runs)?listed.runs:[];
      let count=0;
      for (const r of runs) {
        if (!r?.run_id) continue;
        knownActiveRuns.add(r.run_id);
        count++;
        for (const route of (r.chat_routes || [])) {
          if (typeof route==='string' && route.trim()) {
            const trimmed=route.trim();
            const key=trimmed.startsWith('chat:')?trimmed.slice(0,200):('chat:'+trimmed.slice(0,195));
            if (!activeSessionRuns.has(key)) activeSessionRuns.set(key,r.run_id);
          }
        }
      }
      return count;
    } catch {return 0;}
  }

  function autoPinRunOutcome(meta,args,kind,result) {
    const journal=resolveJournal();
    if (pageOwner || !journal || !result || typeof result!=='object') return null;
    const {meta:resolvedMeta,sk,tabSk}=resolveSessionKeys(meta || {});
    const legacyTabSk=(!resolvedMeta.browser_instance && resolvedMeta.chat_tab_id!=null)
      ? ('tab:'+String(resolvedMeta.chat_tab_id))
      : null;
    const rawExplicitRunId=typeof args?.run_id==='string' && args.run_id.trim()
      ? args.run_id.trim()
      : (typeof meta?.run_id==='string' && meta.run_id.trim() ? meta.run_id.trim() : null);
    const explicitRunId=rawExplicitRunId && knownActiveRuns.has(rawExplicitRunId)?rawExplicitRunId:null;
    const runId=explicitRunId ||
      (sk!=='standalone'?activeSessionRuns.get(sk):null) ||
      (tabSk?activeSessionRuns.get(tabSk):null) ||
      (legacyTabSk?activeSessionRuns.get(legacyTabSk):null) ||
      null;
    if (!runId || !knownActiveRuns.has(runId)) return null;

    // 2.2 / P1-39: Coalesce pin + issued_mutations into ONE atomic lock/fsync call (halves fsync overhead).
    const payload={run_id:runId};
    let hasUpdates=false;
    if (kind==='window' || kind==='application') {
      const hwnd=result.hwnd || result.window?.hwnd || result.snapshot?.hwnd;
      if (Number.isSafeInteger(hwnd) && hwnd>0) {
        const title=String(result.title || result.window?.title || result.snapshot?.title || '').slice(0,120);
        const proc=String(result.process || result.window?.process || result.snapshot?.process || '').slice(0,80);
        payload.window_anchor={hwnd,title,process:proc};
        hasUpdates=true;
      }
    } else if (kind==='browser') {
      if (Number.isInteger(result.tab_id) && result.tab_id<0 && ['open','navigate'].includes(args?.action)) {
        payload.work_tab_ids=[result.tab_id];
        hasUpdates=true;
      }
    }
    const reqId=typeof args?.request_id==='string' && args.request_id.trim()?args.request_id.trim():null;
    const isMutating=(kind==='window' && ['act','restore'].includes(args?.action)) ||
      (kind==='application' && ['launch','launch_executable'].includes(args?.mode ?? 'launch')) ||
      (kind==='browser' && ['act','open','navigate'].includes(args?.action));
    if (reqId && isMutating) {
      const mutKey=globalThis.GeminiOfficeProtocol.mutationKey(kind,reqId);
      payload.issued_mutations={[mutKey]:{ok:result.ok!==false,phase:result.phase || result.status || 'ok',at:Date.now()}};
      hasUpdates=true;
    }
    if (!hasUpdates) return null;
    return Promise.resolve(journal.pin(payload)).catch(()=>{});
  }

  return {activeSessionRuns,knownActiveRuns,trackRunJournalSession,autoPinRunOutcome,hydrateFromDisk};
}

// 2.3 + Wave 4B Unified Desktop FIFO Two-Phase Lease Scheduler:
//  - foreground_input: foreground keyboard/mouse/focus exclusivity
//  - clipboard_write:  clipboard writes, copy_to_clipboard screenshots & FocusLease.insert paste
//  - per_hwnd:<hwnd>:  independent per-window background UIA/restore/scroll concurrency
//  - null (zero lease): pure read-only Screen (without copy_to_clipboard) & read-only queries
export function windowStepsNeedForeground(steps) {
  if (!Array.isArray(steps) || !steps.length) return false;
  return steps.some(step=>classifyWindowStepLeases(step).foreground);
}

export function windowStepsNeedClipboard(steps) {
  if (!Array.isArray(steps) || !steps.length) return false;
  return steps.some(step=>classifyWindowStepLeases(step).clipboard);
}

const BUCKET_ORDER=b=>b==='foreground_input'?0:(b==='clipboard_write'?1:2);
export function canonicalBuckets(bucketOrBuckets) {
  const arr=Array.isArray(bucketOrBuckets)?bucketOrBuckets:(bucketOrBuckets?[bucketOrBuckets]:['foreground_input']);
  const unique=[...new Set(arr.filter(b=>typeof b==='string' && b))];
  unique.sort((a,b)=>(BUCKET_ORDER(a)-BUCKET_ORDER(b)) || a.localeCompare(b));
  return unique.length?unique:['foreground_input'];
}

// Strict deadlock-free lock acquisition order:
//   per_hwnd:* (sorted) -> foreground_input -> clipboard_write
// Reserving target windows before global foreground ensures a busy window never holds
// physical foreground while waiting, while ordering foreground_input -> clipboard_write
// prevents circular waits across all multi-bucket combinations.
const ACQUIRE_ORDER=b=>b.startsWith('per_hwnd:')?0:(b==='foreground_input'?1:(b==='clipboard_write'?2:3));
function acquireOrderedBuckets(buckets) {
  return [...buckets].sort((a,b)=>(ACQUIRE_ORDER(a)-ACQUIRE_ORDER(b)) || a.localeCompare(b));
}

export function resolveDesktopLeaseBuckets(opKind,args={}) {
  if (!args || typeof args!=='object') args={};
  const validHwnd=Number.isSafeInteger(args.hwnd) && args.hwnd>0 ? args.hwnd : null;
  if (opKind==='window') {
    const cls=classifyWindowActionLeases(args);
    if (!cls.mutating) return null;
    const raw=[
      ...(cls.foreground ? ['foreground_input'] : []),
      ...(cls.clipboard ? ['clipboard_write'] : []),
      ...cls.targetHwnds.map(hwnd=>`per_hwnd:${hwnd}`)
    ];
    return canonicalBuckets(raw);
  }
  if (opKind==='window_continuation') {
    const raw=['foreground_input',...(args.needs_clipboard?['clipboard_write']:[]),...(validHwnd?[`per_hwnd:${validHwnd}`]:[])];
    return canonicalBuckets(raw);
  }
  if (opKind==='window_review') {
    if (!['open','continue'].includes(args.decision)) return null;
    const raw=['foreground_input',...(validHwnd?[`per_hwnd:${validHwnd}`]:[])];
    return canonicalBuckets(raw);
  }
  if (opKind==='application') {
    const mode=args.mode ?? 'launch';
    if (!['launch','launch_executable','switch','open_target','resize'].includes(mode)) return null;
    return ['foreground_input'];
  }
  if (opKind==='media') {
    if (args.tool==='Clipboard') return ['write','restore'].includes(args.action) ? ['clipboard_write'] : null;
    // Pure read-only Screen (without copy_to_clipboard) runs with ZERO desktop lease!
    if (args.tool==='Screen') return args.copy_to_clipboard===true ? ['clipboard_write'] : null;
    return null;
  }
  if (opKind==='office.open_output') return ['foreground_input'];
  return null;
}

export function needsDesktopLease(opKind,args={}) {
  return Boolean(resolveDesktopLeaseBuckets(opKind,args));
}

export function createDesktopLeaseCoordinator({
  policyState,
  onQueued,
  onAcquired,
  onCancelled,
  onPolicyAlert,
  onDeadlineExtend,
  deadlineExtendIntervalMs=DESKTOP_LEASE_EXTEND_INTERVAL_MS,
  deadlineExtendMs=DESKTOP_LEASE_EXTEND_MS
}={}) {
  const lanes=new Map(); // bucket -> { bucket, holder, promoting, queue, stats }
  const totalStats={acquired:0,queued:0};
  const extendIntervalMs=Number.isFinite(Number(deadlineExtendIntervalMs)) && Number(deadlineExtendIntervalMs)>0
    ? Math.max(10,Math.round(Number(deadlineExtendIntervalMs)))
    : DESKTOP_LEASE_EXTEND_INTERVAL_MS;
  const extendStepMs=Number.isFinite(Number(deadlineExtendMs)) && Number(deadlineExtendMs)>0
    ? Math.round(Number(deadlineExtendMs))
    : DESKTOP_LEASE_EXTEND_MS;

  function clearWaiterExtendTimer(waiter) {
    if (waiter?.extendTimer) {
      clearInterval(waiter.extendTimer);
      waiter.extendTimer=null;
    }
  }

  function emitDeadlineExtend(waiter,{acquired=false}={}) {
    if (typeof onDeadlineExtend!=='function' || !waiter) return;
    const pausedMs=Math.max(0,Date.now()-(waiter.enqueued_at || Date.now()));
    const extendMs=waiter.deadlineCtl?.grantQueueExtension?.(extendStepMs) ?? extendStepMs;
    if (extendMs<=0) return;
    try {
      onDeadlineExtend({
        event:'rpc_deadline_extend',
        req_id:waiter.req_id || null,
        lease_id:waiter.lease_id || null,
        paused_ms:pausedMs,
        extend_ms:extendMs,
        browser_instance:waiter.browser_instance || null,
        ...(waiter.run_id?{run_id:waiter.run_id}:{}),
        ...(waiter.chat_session_id?{chat_session_id:waiter.chat_session_id}:{}),
        ...(waiter.bucket?{bucket:waiter.bucket}:{}),
        ...(acquired?{acquired:true}:{}),
        ts:Date.now()
      });
    } catch {}
  }

  function getOrCreateLane(bucket) {
    let lane=lanes.get(bucket);
    if (!lane) {
      lane={bucket,holder:null,promoting:false,queue:[],stats:{acquired:0,queued:0}};
      lanes.set(bucket,lane);
    }
    return lane;
  }

  function pruneLaneIfIdle(lane) {
    if (lane.bucket!=='foreground_input' && lane.bucket!=='clipboard_write' &&
        !lane.holder && !lane.promoting && lane.queue.length===0) {
      lanes.delete(lane.bucket);
    }
  }

  function makeAbortError(msg,code='CONTROL_RELEASED') {
    return Object.assign(Error(msg),{name:'AbortError',code});
  }

  function makeSingleRelease(lane,owner) {
    let released=false;
    return ()=>{
      if (released) return;
      released=true;
      if (lane.holder===owner) {
        // Conflict #12: Before releasing foreground_input, if another waiter is already queued,
        // inject _skip_focus_restore: true so focus handoff never clobbers the next window.
        if (lane.bucket==='foreground_input' && lane.queue.length>0) {
          const nextWaiter=lane.queue.find(w=>!w.settled);
          if (nextWaiter) nextWaiter.skipFocusRestore=true;
        }
        lane.holder=null;
        void promoteNext(lane);
      }
      pruneLaneIfIdle(lane);
    };
  }

  async function promoteNext(lane) {
    if (lane.promoting) return;
    lane.promoting=true;
    try {
      while (!lane.holder && lane.queue.length) {
        const next=lane.queue[0];
        let failure=null;
        if (typeof policyState==='function') {
          try {
            const submitted=await next.submittedPolicy;
            const current=await policyState();
            if (current?.stopped || current?.access_mode==='readonly') {
              try {onPolicyAlert?.(current);} catch {}
            }
            const hasRanks=Number.isInteger(submitted?.rank) && Number.isInteger(current?.rank);
            // Only cancel queued desktop GUI ops on desktop-stop.txt or an actual permission
            // downgrade / handoff expiry — never abort queued tasks on a permission upgrade.
            const downgraded=hasRanks
              ? (current.rank<submitted.rank ||
                 (submitted.handoff_active && !current.handoff_active && current.rank<2) ||
                 current.stop_gen!==submitted.stop_gen)
              : (current.rev!==submitted.rev);
            if (!submitted || submitted.stopped || current.stopped || downgraded) {
              failure=makeAbortError('权限已更改或桌面已急停，已取消排队中的前台操作','POLICY_DOWNGRADE');
            }
          } catch {
            failure=makeAbortError('无法核对桌面权限，已取消排队中的前台操作','POLICY_CHECK_FAILED');
          }
        }
        // Keep the waiter in the queue until the asynchronous policy check completes.
        // Abort and releaseAll can therefore still remove it during the check.
        if (next.settled) continue;
        lane.queue.shift();
        clearWaiterExtendTimer(next);
        next.signal?.removeEventListener('abort',next.onAbort);
        next.resumeDeadline?.();
        if (failure || next.signal?.aborted) {
          next.settled=true;
          try {
            onCancelled?.({
              lease_id:next.lease_id,
              bucket:lane.bucket,
              op:next.op,
              chat_session_id:next.chat_session_id,
              chat_tab_id:next.chat_tab_id,
              browser_instance:next.browser_instance,
              run_id:next.run_id
            });
          } catch {}
          next.reject(failure || next.signal.reason || makeAbortError('桌面排队操作已取消'));
          continue;
        }
        const owner={
          lease_id:next.lease_id,
          bucket:lane.bucket,
          op:next.op,
          chat_session_id:next.chat_session_id,
          chat_tab_id:next.chat_tab_id,
          browser_instance:next.browser_instance || null,
          run_id:next.run_id || null,
          holder_label:next.holder_label,
          acquired_at:Date.now(),
          ctl:next.ctl
        };
        lane.holder=owner;
        lane.stats.acquired++;
        totalStats.acquired++;
        next.settled=true;
        const waitMs=Date.now()-next.enqueued_at;
        const skipFocusRestore=lane.bucket==='foreground_input' && Boolean(next.skipFocusRestore || lane.queue.length>0);
        // Conflict #6: Push rpc_deadline_extend on the exact moment the queued waiter acquires the lease.
        emitDeadlineExtend(next,{acquired:true});
        try {
          onAcquired?.({
            lease_id:owner.lease_id,
            bucket:lane.bucket,
            queued:true,
            position:next.position,
            holder_label:next.initialHolderLabel,
            wait_ms:waitMs,
            op:next.op,
            req_id:next.req_id || null,
            skip_focus_restore:skipFocusRestore,
            chat_session_id:next.chat_session_id,
            chat_tab_id:next.chat_tab_id,
            browser_instance:next.browser_instance,
            run_id:next.run_id
          });
        } catch {}
        next.resolve({
          lease_id:owner.lease_id,
          bucket:lane.bucket,
          buckets:[lane.bucket],
          queued:true,
          position:next.position,
          holder_label:next.initialHolderLabel,
          wait_ms:waitMs,
          skip_focus_restore:skipFocusRestore,
          ...(skipFocusRestore?{_skip_focus_restore:true}:{}),
          release:makeSingleRelease(lane,owner)
        });
        return;
      }
    } finally {
      lane.promoting=false;
      pruneLaneIfIdle(lane);
    }
  }

  async function acquireSingle(bucket,op,meta,signal,ctl) {
    signal?.throwIfAborted();
    const lane=getOrCreateLane(bucket);
    const lease_id=randomUUID().replace(/-/g,'').slice(0,16);
    const rpcCtx=resolveRpcDeadlineContext();
    const reqId=meta?.req_id || rpcCtx.reqId || null;
    if (!lane.holder && !lane.promoting) {
      const owner={
        lease_id,
        bucket,
        op,
        chat_session_id:meta.chat_session_id,
        chat_tab_id:meta.chat_tab_id,
        browser_instance:meta.browser_instance || rpcCtx.browserInstance || null,
        run_id:meta.run_id || rpcCtx.runId || null,
        holder_label:meta.holder_label,
        acquired_at:Date.now(),
        ctl
      };
      lane.holder=owner;
      lane.stats.acquired++;
      totalStats.acquired++;
      const skipFocusRestore=bucket==='foreground_input' && lane.queue.length>0;
      try {
        onAcquired?.({
          lease_id,
          bucket,
          queued:false,
          position:0,
          wait_ms:0,
          op,
          req_id:reqId,
          skip_focus_restore:skipFocusRestore,
          chat_session_id:meta.chat_session_id,
          chat_tab_id:meta.chat_tab_id,
          browser_instance:owner.browser_instance,
          run_id:owner.run_id,
          holder_label:owner.holder_label
        });
      } catch {}
      return {
        lease_id,
        bucket,
        buckets:[bucket],
        queued:false,
        position:0,
        wait_ms:0,
        skip_focus_restore:skipFocusRestore,
        ...(skipFocusRestore?{_skip_focus_restore:true}:{}),
        holder_label:owner.holder_label,
        release:makeSingleRelease(lane,owner)
      };
    }
    const submittedPolicy=typeof policyState==='function'?Promise.resolve(policyState()).catch(()=>null):null;
    const position=lane.queue.length+1;
    const preceding=lane.holder || lane.queue[0];
    const initialHolderLabel=preceding?.holder_label || null;
    const initialHolderOp=preceding?.op || null;
    lane.stats.queued++;
    totalStats.queued++;
    const effectiveBrowserInst=meta.browser_instance || rpcCtx.browserInstance || null;
    const effectiveRunId=meta.run_id || rpcCtx.runId || null;
    const notice={
      queued:true,
      bucket,
      position,
      holder_label:initialHolderLabel,
      holder_op:initialHolderOp,
      lease_id,
      req_id:reqId,
      op,
      chat_session_id:meta.chat_session_id,
      chat_tab_id:meta.chat_tab_id,
      browser_instance:effectiveBrowserInst,
      run_id:effectiveRunId
    };
    const deadlineCtl=rpcCtx.deadlineCtl;
    let deadlinePaused=false;
    const resumeDeadline=()=>{
      if (!deadlinePaused) return;
      deadlinePaused=false;
      try {deadlineCtl?.resume?.();} catch {}
    };
    if (deadlineCtl?.pause) {
      deadlinePaused=true;
      try {deadlineCtl.pause();} catch {deadlinePaused=false;}
    }
    return new Promise((resolveAcquire,rejectAcquire)=>{
      const waiter={
        lease_id,
        req_id:reqId,
        bucket,
        op,
        chat_session_id:meta.chat_session_id,
        chat_tab_id:meta.chat_tab_id,
        browser_instance:effectiveBrowserInst,
        run_id:effectiveRunId,
        holder_label:meta.holder_label,
        enqueued_at:Date.now(),
        position,
        initialHolderLabel,
        submittedPolicy,
        signal,
        ctl,
        settled:false,
        skipFocusRestore:false,
        extendTimer:null,
        deadlineCtl,
        resumeDeadline,
        resolve:resolveAcquire,
        reject:rejectAcquire,
        onAbort:null
      };
      // Conflict #6: Periodically push rpc_deadline_extend (every 30s) while waiting in desktopLease queue
      // so upstream BrowserPipe / relay-background / native-mcp-engine never kill queued waiters at 150s.
      if (typeof onDeadlineExtend==='function') {
        emitDeadlineExtend(waiter);
        waiter.extendTimer=setInterval(()=>{
          if (waiter.settled) {
            clearWaiterExtendTimer(waiter);
            return;
          }
          emitDeadlineExtend(waiter,{acquired:false});
        },extendIntervalMs);
        waiter.extendTimer.unref?.();
      }
      waiter.onAbort=()=>{
        if (waiter.settled) return;
        waiter.settled=true;
        clearWaiterExtendTimer(waiter);
        resumeDeadline();
        const idx=lane.queue.indexOf(waiter);
        if (idx>=0) lane.queue.splice(idx,1);
        pruneLaneIfIdle(lane);
        try {
          onCancelled?.({
            lease_id,
            bucket,
            op,
            chat_session_id:meta.chat_session_id,
            chat_tab_id:meta.chat_tab_id,
            browser_instance:effectiveBrowserInst,
            run_id:effectiveRunId
          });
        } catch {}
        rejectAcquire(signal?.reason || makeAbortError('桌面排队操作已取消'));
      };
      signal?.addEventListener('abort',waiter.onAbort,{once:true});
      lane.queue.push(waiter);
      try {onQueued?.(notice);} catch {}
    });
  }

  async function acquire(op,rawMeta={},signal=undefined,ctl=null,bucketOrBuckets='foreground_input') {
    signal?.throwIfAborted();
    let effectiveOp=op;
    let effectiveRawMeta=rawMeta;
    let effectiveBuckets=bucketOrBuckets;
    // Allow legacy object-style acquire({ op, buckets, ...meta }) as used by unit tests.
    if (op && typeof op==='object' && !Array.isArray(op)) {
      effectiveOp=op.op || 'desktop';
      effectiveRawMeta=op;
      if (op.buckets) effectiveBuckets=op.buckets;
      else if (op.bucket) effectiveBuckets=op.bucket;
    }
    const meta={...extractSessionMeta(effectiveRawMeta),...(effectiveRawMeta?.req_id?{req_id:effectiveRawMeta.req_id}:{})};
    const buckets=canonicalBuckets(effectiveBuckets);
    if (buckets.length===1) {
      return acquireSingle(buckets[0],effectiveOp,meta,signal,ctl);
    }
    const acquired=[];
    try {
      // Strict total acquisition order: per_hwnd:* -> foreground_input -> clipboard_write.
      const order=acquireOrderedBuckets(buckets);
      for (const bucket of order) {
        acquired.push(await acquireSingle(bucket,effectiveOp,meta,signal,ctl));
      }
    } catch(err) {
      for (let i=acquired.length-1;i>=0;i--) {
        try {acquired[i].release();} catch {}
      }
      throw err;
    }
    const queuedOne=acquired.find(l=>l.queued) || acquired[0];
    const skipFocusRestore=acquired.some(l=>l.skip_focus_restore===true);
    return {
      lease_id:acquired.find(l=>l.bucket===buckets[0]).lease_id,
      bucket:buckets[0],
      buckets,
      queued:acquired.some(l=>l.queued),
      position:queuedOne.position,
      wait_ms:acquired.reduce((sum,l)=>sum+(l.wait_ms || 0),0),
      holder_label:queuedOne.holder_label,
      skip_focus_restore:skipFocusRestore,
      ...(skipFocusRestore?{_skip_focus_restore:true}:{}),
      release(){
        for (let i=acquired.length-1;i>=0;i--) {
          try {acquired[i].release();} catch {}
        }
      }
    };
  }

  async function run(op,meta,signal,fn,ctl=null,bucketOrBuckets='foreground_input') {
    const lease=await acquire(op,meta,signal,ctl,bucketOrBuckets);
    try {
      const value=await fn(lease);
      return {value,lease};
    } finally {
      lease.release();
    }
  }

  function laneStatus(lane,meta=null,now=Date.now()) {
    if (!lane) {
      return {busy:false,queued:false,position:0,holder_label:null,holder:null,queue_length:0,queue:[],stats:{acquired:0,queued:0}};
    }
    const holderInfo=lane.holder?{
      lease_id:lane.holder.lease_id,
      bucket:lane.bucket,
      op:lane.holder.op,
      chat_session_id:lane.holder.chat_session_id,
      chat_tab_id:lane.holder.chat_tab_id,
      holder_label:lane.holder.holder_label,
      held_ms:now-lane.holder.acquired_at
    }:null;
    const queueList=lane.queue.map((w,idx)=>({
      position:idx+1,
      bucket:lane.bucket,
      op:w.op,
      chat_session_id:w.chat_session_id,
      chat_tab_id:w.chat_tab_id,
      holder_label:w.holder_label,
      waited_ms:now-w.enqueued_at
    }));
    const sessionId=meta?.chat_session_id || null;
    const matchIdx=sessionId?lane.queue.findIndex(w=>w.chat_session_id===sessionId):-1;
    const queuedForCaller=matchIdx>=0;
    return {
      busy:!!lane.holder || lane.promoting,
      queued:queuedForCaller || lane.queue.length>0,
      position:queuedForCaller?matchIdx+1:0,
      holder_label:lane.holder?.holder_label || null,
      holder:holderInfo,
      queue_length:lane.queue.length,
      queue:queueList,
      stats:{...lane.stats}
    };
  }

  function status(meta=null) {
    const now=Date.now();
    const fg=laneStatus(lanes.get('foreground_input'),meta,now);
    const clip=laneStatus(lanes.get('clipboard_write'),meta,now);
    const perHwnd={};
    for (const [b,lane] of lanes) {
      if (b.startsWith('per_hwnd:')) {
        perHwnd[b.slice(9)]=laneStatus(lane,meta,now);
      }
    }
    return {
      ...fg,
      stats:{...totalStats},
      lanes:{
        foreground_input:fg,
        clipboard_write:clip,
        per_hwnd:perHwnd
      }
    };
  }

  function matchesReleaseScope(entry,scope) {
    if (!entry || !scope) return false;
    const targetRun=typeof scope.run_id==='string' && scope.run_id.trim() ? scope.run_id.trim() : null;
    const targetSess=typeof scope.session_key==='string' && scope.session_key.trim() && scope.session_key.trim()!=='default'
      ? scope.session_key.trim()
      : (typeof scope.chat_session_id==='string' && scope.chat_session_id.trim() && scope.chat_session_id.trim()!=='default'
        ? scope.chat_session_id.trim() : null);
    const targetInst=normalizeTabBrowserInstance(scope.browser_instance);
    if (targetInst && entry.browser_instance && entry.browser_instance!==targetInst) return false;
    if (targetRun && entry.run_id && entry.run_id===targetRun) return true;
    if (targetSess && entry.chat_session_id && entry.chat_session_id===targetSess) return true;
    return false;
  }

  // B-12: Release only leases/waiters belonging to the caller's session/run instead of nuking sibling tabs.
  function releaseScope(scope,reason='本次前台控制已释放') {
    let interrupted=0;
    const abortedCtls=new Set();
    for (const lane of [...lanes.values()]) {
      if (lane.holder && matchesReleaseScope(lane.holder,scope)) {
        if (lane.holder.ctl && !abortedCtls.has(lane.holder.ctl)) {
          abortedCtls.add(lane.holder.ctl);
          interrupted++;
          try {lane.holder.ctl.abort(makeAbortError(reason));} catch {}
        } else if (!lane.holder.ctl) {
          interrupted++;
        }
      }
      const remaining=[];
      for (const waiter of lane.queue) {
        if (matchesReleaseScope(waiter,scope)) {
          clearWaiterExtendTimer(waiter);
          waiter.signal?.removeEventListener('abort',waiter.onAbort);
          waiter.resumeDeadline?.();
          if (!waiter.settled) {
            waiter.settled=true;
            interrupted++;
            try {
              onCancelled?.({
                lease_id:waiter.lease_id,
                bucket:lane.bucket,
                op:waiter.op,
                chat_session_id:waiter.chat_session_id,
                chat_tab_id:waiter.chat_tab_id,
                browser_instance:waiter.browser_instance,
                run_id:waiter.run_id
              });
            } catch {}
            waiter.reject(makeAbortError(reason));
          }
        } else {
          remaining.push(waiter);
        }
      }
      lane.queue.length=0;
      lane.queue.push(...remaining);
      pruneLaneIfIdle(lane);
    }
    return interrupted;
  }

  function releaseAll(reason='本次前台控制已释放') {
    let interrupted=0;
    const abortedCtls=new Set();
    for (const lane of [...lanes.values()]) {
      if (lane.holder?.ctl && !abortedCtls.has(lane.holder.ctl)) {
        abortedCtls.add(lane.holder.ctl);
        interrupted++;
        try {lane.holder.ctl.abort(makeAbortError(reason));} catch {}
      }
      for (const waiter of lane.queue.splice(0)) {
        clearWaiterExtendTimer(waiter);
        waiter.signal?.removeEventListener('abort',waiter.onAbort);
        waiter.resumeDeadline?.();
        if (waiter.settled) continue;
        waiter.settled=true;
        interrupted++;
        try {
          onCancelled?.({
            lease_id:waiter.lease_id,
            bucket:lane.bucket,
            op:waiter.op,
            chat_session_id:waiter.chat_session_id,
            chat_tab_id:waiter.chat_tab_id,
            browser_instance:waiter.browser_instance,
            run_id:waiter.run_id
          });
        } catch {}
        waiter.reject(makeAbortError(reason));
      }
      pruneLaneIfIdle(lane);
    }
    return interrupted;
  }

  function hasForegroundWaiters() {
    const fg=lanes.get('foreground_input');
    return Boolean(fg && fg.queue.some(w=>!w.settled));
  }

  return {acquire,run,status,hasForegroundWaiters,releaseScope,releaseAll};
}

export function runWithPausableDeadline(deadlineCtl,fn) {
  return rpcDeadlineStorage.run(deadlineCtl,fn);
}

export async function runWithDesktopLeaseUpgrade({
  desktopLease,
  op,
  meta,
  signal,
  ctl,
  initialBuckets,
  runAttempt,
  continueAttempt=null,
  maxUpgrades=2
}) {
  let currentBuckets=canonicalBuckets(initialBuckets);
  let resumeTicket=null;
  let totalWaitMs=0;
  let everQueued=false;
  let lastQueuedPosition=0;
  let lastHolderLabel=null;
  let upgraded=false;
  for (let attempt=0;attempt<=maxUpgrades;attempt++) {
    const {value,lease}=await desktopLease.run(op,meta,signal,async leaseObj=>{
      if (resumeTicket && typeof continueAttempt==='function') {
        return continueAttempt(resumeTicket,leaseObj);
      }
      return runAttempt(leaseObj);
    },ctl,currentBuckets);
    if (lease?.queued) {
      everQueued=true;
      lastQueuedPosition=lease.position || lastQueuedPosition;
      lastHolderLabel=lease.holder_label || lastHolderLabel;
    }
    totalWaitMs+=(lease?.wait_ms || 0);
    const needed=Array.isArray(value?._need_lease) ? value._need_lease.filter(b=>typeof b==='string' && b) : [];
    if (needed.length>0 && attempt<maxUpgrades) {
      const merged=canonicalBuckets([...currentBuckets,...needed]);
      const gainedNew=merged.length>currentBuckets.length || merged.some((b,i)=>b!==currentBuckets[i]);
      if (gainedNew) {
        currentBuckets=merged;
        upgraded=true;
        if (typeof value._resume_ticket==='string' && value._resume_ticket.trim()) {
          resumeTicket=value._resume_ticket.trim();
        }
        continue;
      }
    }
    const mergedLease={
      ...lease,
      buckets:currentBuckets,
      queued:everQueued,
      position:lastQueuedPosition,
      holder_label:lastHolderLabel || lease?.holder_label || null,
      wait_ms:totalWaitMs,
      upgraded
    };
    return {value,lease:mergedLease};
  }
  throw Error('desktop_lease_upgrade_exhausted');
}

export function isUnrecoverableExecutorError(err) {
  if (!err || typeof err!=='object') return false;
  if (err.fatalTransport===true || err.fatal===true) return true;
  const code=String(err.code || '').toUpperCase();
  if (code==='ERR_MEMORY_ALLOCATION_FAILED' || code==='ENOMEM') return true;
  const msg=String(err.message || '');
  if (/out of memory|allocation failed|javascript heap out of memory|fatal error/i.test(msg)) return true;
  return false;
}

export function createExecutorFaultIsolator({onFatal=null,logError=null,isTransportBroken=null}={}) {
  const storage=new AsyncLocalStorage();
  const activeContexts=new Map(); // rpcId -> { id, method, sessionKey, runId, ctl, replyOnce }
  const writeLog=typeof logError==='function'
    ? logError
    : (entry=>{try {process.stderr.write(`[executor-server:fault] ${JSON.stringify(entry)}\n`);} catch {}});

  function runInRpcContext(ctx,fn) {
    let replied=false;
    const replyOnce=payload=>{
      if (replied) return false;
      replied=true;
      try {ctx.reply?.(payload);} catch {}
      return true;
    };
    const record={
      id:ctx.id,
      method:ctx.method || null,
      sessionKey:ctx.sessionKey || null,
      runId:ctx.runId || null,
      ctl:ctx.ctl || null,
      replyOnce,
      get settled() {return replied;}
    };
    activeContexts.set(record.id,record);
    return storage.run(record,async()=>{
      try {return await fn(replyOnce);}
      finally {activeContexts.delete(record.id);}
    });
  }

  function handleFault(kind,err) {
    const store=storage.getStore();
    const attributed=(store && activeContexts.get(store.id)===store ? store : null) ||
      (typeof err?.rpcId==='string'?activeContexts.get(err.rpcId):null) || null;
    const transportBroken=typeof isTransportBroken==='function' ? Boolean(isTransportBroken()) : false;
    const fatal=isUnrecoverableExecutorError(err) || transportBroken || (kind==='uncaughtException' && !attributed);
    const entry={
      ts:new Date().toISOString(),
      kind:String(kind || 'unknown'),
      fatal,
      transport_broken:transportBroken,
      rpc_id:attributed?.id ?? null,
      method:attributed?.method ?? null,
      session_key:attributed?.sessionKey ?? null,
      run_id:attributed?.runId ?? null,
      code:err?.code ?? null,
      name:err?.name ?? (err instanceof Error ? err.constructor.name : typeof err),
      message:String(err?.message || err).slice(0,320),
      ...(typeof err?.stack==='string'?{stack:err.stack.split('\n').slice(0,6).join('\n').slice(0,800)}:{})
    };
    try {writeLog(entry);} catch {}
    if (fatal) {
      try {onFatal?.(kind,err,entry);} catch {}
      return {fatal:true,isolated:false,rpc_id:attributed?.id ?? null,entry};
    }
    if (attributed) {
      activeContexts.delete(attributed.id);
      try {
        attributed.ctl?.abort(Object.assign(Error('本机执行发生隔离异常'),{name:'AbortError',code:'RPC_FAULT_ISOLATED'}));
      } catch {}
      attributed.replyOnce({
        ok:false,
        fault_isolated:true,
        error:String(err?.message || err).slice(0,320)
      });
    }
    return {fatal:false,isolated:true,rpc_id:attributed?.id ?? null,entry};
  }

  return {
    runInRpcContext,
    handleFault,
    get activeCount() {return activeContexts.size;}
  };
}

function constantTimeTokenEquals(candidate,expected) {
  if (typeof candidate!=='string' || typeof expected!=='string' || !expected.length) return false;
  const a=Buffer.from(candidate,'utf8');
  const b=Buffer.from(expected,'utf8');
  if (a.length!==b.length) return false;
  return timingSafeEqual(a,b);
}

export const MUX_MAX_QUEUED_FRAMES=128;
export const MUX_MAX_QUEUED_BYTES=16*1024*1024;
export const MUX_MAX_CONTROL_FRAMES=256;
export const MUX_MAX_CONTROL_BYTES=2*1024*1024;

export function createMuxFrameWriter(socket,{
  maxQueuedFrames=MUX_MAX_QUEUED_FRAMES,
  maxQueuedBytes=MUX_MAX_QUEUED_BYTES,
  maxControlFrames=MUX_MAX_CONTROL_FRAMES,
  maxControlBytes=MUX_MAX_CONTROL_BYTES,
  isolateSessions=false,
  onOverflow=null,
  onSessionDrop=null
}={}) {
  const controlQueue=[]; // high-priority control-plane items: { buf, sessionKey }
  const dataQueue=[];    // RPC items also retain id and req_id for a compact error receipt.
  let queuedControlBytes=0;
  let queuedDataBytes=0;
  const sessionBytes=new Map(); // sessionKey -> queued data bytes
  let waitingDrain=false;
  let overflowed=false;
  let drainCount=0;
  let backpressureEvents=0;
  let droppedDataFrames=0;

  function adjustSessionBytes(sessionKey,delta) {
    if (!sessionKey) return;
    const next=(sessionBytes.get(sessionKey) || 0)+delta;
    if (next<=0) sessionBytes.delete(sessionKey);
    else sessionBytes.set(sessionKey,next);
  }

  function clear() {
    controlQueue.length=0;
    dataQueue.length=0;
    queuedControlBytes=0;
    queuedDataBytes=0;
    sessionBytes.clear();
    waitingDrain=false;
  }

  function popNextFrame() {
    // B-10: Always drain every control-plane frame strictly ahead of queued data frames.
    if (controlQueue.length>0) {
      const item=controlQueue.shift();
      queuedControlBytes-=item.buf.length;
      return {item,isControl:true};
    }
    if (dataQueue.length>0) {
      const item=dataQueue.shift();
      queuedDataBytes-=item.buf.length;
      adjustSessionBytes(item.sessionKey,-item.buf.length);
      return {item,isControl:false};
    }
    return null;
  }

  function flush() {
    if (overflowed || socket.destroyed || !socket.writable) {
      clear();
      return;
    }
    waitingDrain=false;
    while (controlQueue.length>0 || dataQueue.length>0) {
      if (socket.destroyed || !socket.writable) {
        clear();
        return;
      }
      const next=popNextFrame();
      if (!next) break;
      let ok=false;
      try {
        ok=socket.write(next.item.buf)!==false;
      } catch {
        clear();
        try {socket.destroy();} catch {}
        return;
      }
      if (!ok) {
        waitingDrain=true;
        backpressureEvents++;
        // B-10: Under session-isolated mux mode, NEVER call socket.pause() on the shared pipe
        // so incoming cancel_rpc/cua_hud/heartbeat/health control frames are never starved!
        if (!isolateSessions && !next.isControl) {
          try {socket.pause?.();} catch {}
        }
        return;
      }
    }
    if (!isolateSessions) {
      try {socket.resume?.();} catch {}
    }
  }

  const onDrain=()=>{
    drainCount++;
    flush();
  };
  socket.on('drain',onDrain);
  socket.once('close',clear);
  socket.once('error',clear);

  function failOverflow(message) {
    overflowed=true;
    clear();
    const err=Object.assign(Error(message),{code:'EOVERFLOW'});
    try {onOverflow?.(err);} catch {}
    try {socket.destroy(err);} catch {}
    return false;
  }

  function reportDroppedFrame({buf,sessionKey,id,req_id}) {
    // Raw-buffer callers can omit metadata. Decode only a discarded frame in that case.
    if (req_id==null && buf.length>=4 && buf.readUInt32LE(0)===buf.length-4) {
      try {({id,req_id}=JSON.parse(buf.toString('utf8',4)));} catch {}
    }
    droppedDataFrames++;
    const err=Object.assign(Error('mux_session_backpressure_dropped'),{code:'EOVERFLOW',sessionKey,id,req_id});
    try {onSessionDrop?.(sessionKey,err);} catch {}
    if (req_id==null) return false;
    let receipt;
    try {receipt=frame({id:id ?? req_id,req_id,result:{ok:false,transport_error:'backpressure_dropped'}});}
    catch {return failOverflow('mux_control_backpressure_overflow');}
    return writeBuf(receipt,{priority:'control',sessionKey});
  }

  function shedHeavySessionData(incomingSessionKey,incomingLen) {
    // Pick the single session with the largest queued data footprint (preferring the incoming offender on tie)
    // so excess data from one chat never destroys the shared pipe or turns sibling writes uncertain!
    let targetKey=incomingSessionKey || null;
    let maxBytes=targetKey ? (sessionBytes.get(targetKey) || 0)+incomingLen : -1;
    for (const [sk,bytes] of sessionBytes) {
      if (bytes>maxBytes) {
        maxBytes=bytes;
        targetKey=sk;
      }
    }
    if (!targetKey) return;
    for (let i=dataQueue.length-1;i>=0;i--) {
      if (dataQueue[i].sessionKey===targetKey) {
        const [removed]=dataQueue.splice(i,1);
        queuedDataBytes-=removed.buf.length;
        adjustSessionBytes(removed.sessionKey,-removed.buf.length);
        reportDroppedFrame(removed);
        if (overflowed) return;
        if (dataQueue.length+1<=maxQueuedFrames && queuedDataBytes+incomingLen<=maxQueuedBytes) break;
      }
    }
  }

  function writeBuf(buf,opts=null) {
    if (overflowed || socket.destroyed || !socket.writable) return false;
    const isControl=opts?.priority==='control' || opts?.control===true;
    const sessionKey=typeof opts?.sessionKey==='string' && opts.sessionKey ? opts.sessionKey : null;
    if (waitingDrain || controlQueue.length>0 || dataQueue.length>0) {
      if (isControl) {
        if (controlQueue.length+1>maxControlFrames || queuedControlBytes+buf.length>maxControlBytes) {
          return failOverflow('mux_control_backpressure_overflow');
        }
        controlQueue.push({buf,sessionKey});
        queuedControlBytes+=buf.length;
        return true;
      }
      if (dataQueue.length+1>maxQueuedFrames || queuedDataBytes+buf.length>maxQueuedBytes) {
        if (isolateSessions) {
          // B-10: Isolate backpressure to the offending session instead of destroying the shared pipe!
          shedHeavySessionData(sessionKey,buf.length);
          if (overflowed) return false;
          if (dataQueue.length+1>maxQueuedFrames || queuedDataBytes+buf.length>maxQueuedBytes) {
            return reportDroppedFrame({buf,sessionKey,id:opts?.id,req_id:opts?.req_id});
          }
        } else {
          return failOverflow('mux_backpressure_overflow');
        }
      }
      dataQueue.push({buf,sessionKey,id:opts?.id,req_id:opts?.req_id});
      queuedDataBytes+=buf.length;
      adjustSessionBytes(sessionKey,buf.length);
      return true;
    }
    let ok=false;
    try {
      ok=socket.write(buf)!==false;
    } catch {
      clear();
      try {socket.destroy();} catch {}
      return false;
    }
    if (!ok) {
      waitingDrain=true;
      backpressureEvents++;
      if (!isolateSessions && !isControl) {
        try {socket.pause?.();} catch {}
      }
    }
    return true;
  }

  return {
    writeBuf,
    writeControlBuf:(buf,opts=null)=>writeBuf(buf,{...(opts || {}),priority:'control'}),
    clear,
    sessionQueuedBytes:key=>sessionBytes.get(key) || 0,
    get queuedFrames() {return controlQueue.length+dataQueue.length;},
    get queuedControlFrames() {return controlQueue.length;},
    get queuedDataFrames() {return dataQueue.length;},
    get queuedBytes() {return queuedControlBytes+queuedDataBytes;},
    get waitingDrain() {return waitingDrain;},
    get overflowed() {return overflowed;},
    get drainCount() {return drainCount;},
    get backpressureEvents() {return backpressureEvents;},
    get droppedDataFrames() {return droppedDataFrames;}
  };
}

export function createAuthenticatedMuxServer({
  pipeName,
  authToken,
  dispatchTask,
  handshakeTimeoutMs=3000,
  maxQueuedFrames=MUX_MAX_QUEUED_FRAMES,
  maxQueuedBytes=MUX_MAX_QUEUED_BYTES,
  isolateSessions=true,
  onSessionDrop=null
}) {
  let srv=null;
  let listening=false;
  let closed=false;
  let connectionCount=0;
  const sockets=new Set();

  function start() {
    if (srv || closed) return Promise.resolve(false);
    return new Promise(resolveStart=>{
      let settled=false;
      const done=ok=>{if (!settled) {settled=true;resolveStart(ok);}};
      const serverInst=net.createServer(socket=>{
        connectionCount++;
        sockets.add(socket);
        let authenticated=false;
        const writer=createMuxFrameWriter(socket,{maxQueuedFrames,maxQueuedBytes,isolateSessions,onSessionDrop});
        const authTimer=setTimeout(()=>{
          if (!authenticated && !socket.destroyed) {
            try {socket.destroy();} catch {}
          }
        },handshakeTimeoutMs);
        authTimer.unref?.();
        const drop=()=>{
          clearTimeout(authTimer);
          writer.clear();
          sockets.delete(socket);
        };
        socket.on('error',drop);
        socket.on('close',drop);
        socket.on('end',drop);
        readFrames(socket,msg=>{
          if (!msg || typeof msg!=='object') return;
          if (!authenticated) {
            const isHello=msg.op==='mux_hello' || msg.method==='mux_hello' || msg.mux_hello===true;
            const tok=typeof msg.token==='string'?msg.token:(typeof msg.args?.token==='string'?msg.args.token:'');
            const hsId=typeof msg.req_id==='string'?msg.req_id:(typeof msg.id==='string'?msg.id:'hello');
            if (!isHello || !constantTimeTokenEquals(tok,authToken)) {
              clearTimeout(authTimer);
              try {
                if (!socket.destroyed && socket.writable) {
                  writer.writeControlBuf(frame({mux_hello:true,ok:false,id:hsId,req_id:hsId,auth_error:'invalid_mux_token'}));
                }
              } catch {}
              sockets.delete(socket);
              try {socket.end();} catch {}
              setTimeout(()=>{try {if (!socket.destroyed) socket.destroy();} catch {}},25).unref?.();
              return;
            }
            authenticated=true;
            clearTimeout(authTimer);
            try {
              if (!socket.destroyed && socket.writable) {
                writer.writeControlBuf(frame({mux_hello:true,ok:true,id:hsId,req_id:hsId,pid:process.pid,max_frame_bytes:MAX_PIPE_FRAME_BYTES}));
              }
            } catch {
              sockets.delete(socket);
              try {socket.destroy();} catch {}
            }
            return;
          }
          const reqId=typeof msg.req_id==='string' && msg.req_id ? msg.req_id : msg.id;
          const taskId=typeof msg.id==='string' && msg.id ? msg.id : reqId;
          const normalizedTask={...msg,id:taskId,req_id:reqId};
          const isControl=PRIORITY_CONTROL_METHODS.has(msg.method);
          const sessMeta=extractSessionMeta(msg.args || {});
          const sessKey=sessionKeyFromMeta(sessMeta);
          const writeOpts={priority:isControl?'control':'data',sessionKey:sessKey,id:taskId,req_id:reqId};
          const replyOnSocket=result=>{
            if (socket.destroyed || !socket.writable) return;
            let buf;
            try {
              buf=frame({id:taskId,req_id:reqId,result});
            } catch(err) {
              try {
                buf=frame({id:taskId,req_id:reqId,result:{
                  ok:false,error:String(err.message || '本机执行回执超出传输容量').slice(0,240)
                }});
              } catch {socket.destroy();return;}
            }
            if (!writer.writeBuf(buf,writeOpts) && !socket.destroyed) socket.destroy();
          };
          void Promise.resolve(dispatchTask(normalizedTask,replyOnSocket,{fromAclTransport:false})).catch(()=>{});
        },()=>{
          drop();
          try {socket.destroy();} catch {}
        });
      });
      serverInst.on('error',()=>{
        if (srv===serverInst) {srv=null;listening=false;}
        try {serverInst.close();} catch {}
        done(false);
      });
      serverInst.on('close',()=>{
        if (srv===serverInst) {srv=null;listening=false;}
      });
      try {
        serverInst.listen('\\\\.\\pipe\\'+pipeName,()=>{
          if (closed) {try {serverInst.close();} catch {} done(false);return;}
          srv=serverInst;
          listening=true;
          serverInst.unref?.();
          done(true);
        });
      } catch {
        done(false);
      }
    });
  }

  function close() {
    closed=true;
    listening=false;
    for (const sock of sockets) {try {sock.destroy();} catch {}}
    sockets.clear();
    if (srv) {
      const s=srv;
      srv=null;
      try {s.close();} catch {}
    }
  }

  return {
    start,
    close,
    get listening() {return listening;},
    get socketCount() {return sockets.size;},
    get connectionCount() {return connectionCount;}
  };
}

function attachLeaseReceipt(result,lease) {
  if (!lease?.queued || !result || typeof result!=='object' || Array.isArray(result)) return result;
  return {
    ...result,
    desktop_lease:{
      lease_id:lease.lease_id,
      ...(lease.bucket?{bucket:lease.bucket}:{}),
      queued:true,
      position:lease.position,
      holder_label:lease.holder_label,
      wait_ms:lease.wait_ms
    }
  };
}

async function startExecutorServer() {
  const policyDir=fileURLToPath(new URL('../',import.meta.url));
  const startedAt=new Date().toISOString();
  const buildInfo=await computeExecutorBuildInfo(policyDir);
  let lastBroadcastStopSig=null;
  let stopBroadcastTimer=null;
  async function broadcastStopStateChange(reason='policy_watch') {
    if (pageOwner || closing || !watchEngine?.broadcastEvent) return;
    try {
      const state=await leasePolicyCache.read();
      const ovSig=state.policy_overrides?JSON.stringify(state.policy_overrides):'';
      const sig=`${state.stopped?1:0}|${state.access_mode}|${state.policy_mode || ''}|${state.policy_corrupt?1:0}|${state.stop_gen || ''}|${ovSig}`;
      if (sig===lastBroadcastStopSig) return;
      lastBroadcastStopSig=sig;
      watchEngine.broadcastEvent({
        event:'stop_state_changed',
        desktop_stopped:Boolean(state.stopped),
        access_mode:state.access_mode,
        policy_mode:state.policy_mode || state.access_mode,
        policy_v2:state.policy_v2 || null,
        policy_overrides:state.policy_overrides || null,
        policy_corrupt:Boolean(state.policy_corrupt),
        autonomous_acknowledged_at:state.autonomous_acknowledged_at ?? null,
        stop_gen:state.stop_gen || '',
        reason,
        ts:Date.now()
      });
    } catch {}
  }
  function scheduleStopStateBroadcast(reason='policy_watch') {
    if (pageOwner || closing) return;
    clearTimeout(stopBroadcastTimer);
    stopBroadcastTimer=setTimeout(()=>{
      stopBroadcastTimer=null;
      void broadcastStopStateChange(reason);
    },15);
    stopBroadcastTimer.unref?.();
  }
  const leasePolicyCache=createLeasePolicyCache(policyDir,{
    onPolicyChange:filename=>{
      if (!filename || filename==='desktop-stop.txt' || filename==='desktop-stop-generation.txt' || filename==='desktop-access.txt' || filename==='runtime-policy.json') {
        scheduleStopStateBroadcast(filename || 'policy_watch');
      }
    }
  });
  const leasePolicyState=()=>leasePolicyCache.read();

  const pageOwner=process.argv.includes('--work-pages');
  if (!pageOwner) {
    // Pool convergence: share app-service's isolated heartbeatPool with window-rpc lightweight ops.
    configureWindowRpcPools({getLightPool:getHeartbeatPool});
  }
  const cuaHud=pageOwner?null:createCuaHudController({runtimeDir:policyDir});
  const desktopLease=createDesktopLeaseCoordinator({
    policyState:leasePolicyState,
    onQueued:info=>{
      try {cuaHud?.onLeaseQueued(info);} catch {}
      try {
        watchEngine?.broadcastEvent?.({
          event:'lease_queued',
          bucket:info.bucket,
          position:info.position,
          holder_label:info.holder_label || null,
          holder_op:info.holder_op || null,
          op:info.op || null,
          lease_id:info.lease_id || null,
          chat_session_id:info.chat_session_id || null,
          chat_tab_id:info.chat_tab_id ?? null,
          browser_instance:info.browser_instance || null,
          run_id:info.run_id || null,
          ts:Date.now()
        });
      } catch {}
    },
    onAcquired:info=>{
      try {cuaHud?.onLeaseAcquired(info);} catch {}
      if (info?.queued) {
        try {
          watchEngine?.broadcastEvent?.({
            event:'lease_acquired',
            bucket:info.bucket,
            position:info.position || 0,
            wait_ms:info.wait_ms || 0,
            op:info.op || null,
            lease_id:info.lease_id || null,
            chat_session_id:info.chat_session_id || null,
            chat_tab_id:info.chat_tab_id ?? null,
            browser_instance:info.browser_instance || null,
            run_id:info.run_id || null,
            ts:Date.now()
          });
        } catch {}
      }
    },
    onCancelled:info=>{
      try {cuaHud?.onLeaseCleared(info);} catch {}
    },
    onDeadlineExtend:payload=>{
      try {watchEngine?.broadcastEvent?.(payload);} catch {}
    },
    onPolicyAlert:state=>{
      if (state?.stopped) cuaHud?.hideAll('desktop_stopped');
      else if (state?.access_mode==='readonly') cuaHud?.onModeChanged('readonly');
    }
  });

  async function withCuaHud(opKind,args,meta,fn) {
    const token=cuaHud?.begin(opKind,args,meta) || null;
    try {
      const value=await fn(token);
      token?.finish(value,null);
      return value;
    } catch(error) {
      token?.finish(null,error);
      throw error;
    }
  }

  const browserWorkers=createReadPool(managedPython,fileURLToPath(new URL('../office/worker.py',import.meta.url)),'--browser-worker',4);
  const mediaPool=getMediaPool;
  const work=pageOwner?createWorkBrowser({
    getActiveRuns:()=>knownActiveRuns,
    grant:(url)=>evaluateLocalWorkOrigin(url,policyDir),
    async upload(artifact,use,project_root) {
      const py=resolveDirectPython(managedPython);
      const proc=spawn(py.executable,['-I','-B','-u','-X','utf8',fileURLToPath(new URL('./hold-artifact.py',import.meta.url))],
        {windowsHide:true,env:py.env,stdio:['pipe','pipe','ignore']});
      const lines=createInterface({input:proc.stdout});
      const killChild=()=>{
        if (proc.exitCode!==null || proc.signalCode!==null) return;
        if (proc.pid) void execFileAsync('taskkill.exe',['/PID',String(proc.pid),'/T','/F'],{windowsHide:true,timeout:1500}).catch(()=>{});
        try {proc.kill();} catch {}
      };
      const timer=setTimeout(killChild,40000).unref();
      let postCloseKill=null;
      proc.once('close',()=>{clearTimeout(timer);clearTimeout(postCloseKill);});
      try {
        const proof=await new Promise((resolveProof,rejectProof)=>{
          proc.once('error',rejectProof);proc.once('close',()=>rejectProof(Error('附件核验进程已退出')));
          proc.stdin.on('error',rejectProof);
          lines.once('line',line=>{try {resolveProof(JSON.parse(line));} catch(e) {rejectProof(e);}});
          proc.stdin.write(JSON.stringify({artifact,project_root})+'\n');
        });
        if (!proof.ok) throw Error(proof.error || '附件尚未核验');
        const verified=await use(proof.file);
        if (proc.exitCode!==null || proc.signalCode!==null) throw Error('附件锁在回读前已失效');
        return verified;
      } finally {
        clearTimeout(timer);
        try {lines.close();} catch {}
        try {proc.stdin.end('\n');} catch {}
        if (proc.exitCode===null && proc.signalCode===null) {
          postCloseKill=setTimeout(killChild,2000).unref();
        }
      }
    }
  }):{
    call:(args,signal)=>callExecutor('work_page',args,signal,true),
    probeSettle:(tabId,opts,sessionId)=>callExecutor('work_page',{action:'_probe_settle',tab_id:tabId,...opts,chat_session_id:sessionId},AbortSignal.timeout(12000),true),
    clearSettle:(tabId,opts,sessionId)=>callExecutor('work_page',{action:'_clear_settle',tab_id:tabId,...opts,chat_session_id:sessionId},AbortSignal.timeout(5000),true),
    downloadSnapshot:(tabId,sessionId)=>callExecutor('work_page',{action:'_download_snapshot',tab_id:tabId,chat_session_id:sessionId},AbortSignal.timeout(8000),true),
    close:async()=>{}
  };

  let idle,closing=false,draining=false;
  let runJournal=null;
  let watchEngine=null;
  let swarmBoard=null;
  let subagentManager=null;
  let sdkBridge=null;
  let swarmSweepTimer=null;
  let workspaceRegistry=null;
  let stateGc=null;
  let hotkeyDaemon=null;
  let servicesStarted=false;
  const muxPipeName=pipeNameFor(policyDir,pageOwner?'work_pages_mux':'executor_mux');
  const muxAuthToken=randomBytes(32).toString('hex');
  let muxServer=null;

  const active=new Map();
  const controlActive=new Map();
  const activeSessionCounts=new Map(); // sessionKey -> active data RPC count
  const dataAdmissionQueue=[]; // FIFO backpressure queue: { id, method, args, sessionKey, runId, ctl, signal, settled, resolve, reject, onAbort }
  const requestRuns=new Map();
  const stoppedRuns=new Set(); // Single-window/per-run soft-stop set (NEVER touches global desktop-stop.txt)
  const coordinatorStops=new Map(); // Only a stop issued for this exact member generation may be recovered by its coordinator.
  const recentRunStops=new Set(); // Only transient/closed stops may age out of the cache.
  function markRunSoftStopped(runId,stopped=true,reason='',coordinatorNonce=null) {
    const clean=typeof runId==='string'?runId.trim().slice(0,128):'';
    if (!clean) return false;
    if (coordinatorNonce && (!stoppedRuns.has(clean) || coordinatorStops.get(clean)===coordinatorNonce))
      coordinatorStops.set(clean,coordinatorNonce);
    else coordinatorStops.delete(clean);
    if (stopped) {
      if(reason==='user_pause')recentRunStops.delete(clean);
      else if(!stoppedRuns.has(clean) || reason==='run_closed')recentRunStops.add(clean);
      stoppedRuns.add(clean);
      if(recentRunStops.size>512){
        const oldest=recentRunStops.values().next().value;
        recentRunStops.delete(oldest);
        stoppedRuns.delete(oldest);
        coordinatorStops.delete(oldest);
      }
      return true;
    }
    recentRunStops.delete(clean);
    stoppedRuns.delete(clean);
    return false;
  }

  let runHydration;
  const pendingRunStops=new Map();
  function applySingleRunSoftStop(runId,options) {
    const prior=pendingRunStops.get(runId);
    const job=prior ? prior.catch(()=>{}).then(()=>changeRunSoftStop(runId,options)) : changeRunSoftStop(runId,options);
    pendingRunStops.set(runId,job);
    return job.finally(()=>{if(pendingRunStops.get(runId)===job)pendingRunStops.delete(runId);});
  }
  async function changeRunSoftStop(targetRunId,{stopped=true,reason='user_soft_stop',sessionKey=null,sessionKeys=[],browserInstance=null,excludeReqId=null,swarmMember=null,coordinatorNonce=null}={}) {
    const clean=typeof targetRunId==='string' ? targetRunId.trim().slice(0,128) : '';
    if (!clean) return {run_id:null,stopped:Boolean(stopped),stopped_runs_count:stoppedRuns.size};
    markRunSoftStopped(clean,stopped,reason,coordinatorNonce);
    let abortedRequests=0;
    let prunedQueued=0;
    let releasedLeases=0;
    if (stopped) {
      const stopErr=Object.assign(Error('当前任务已单窗软停'),{name:'AbortError',code:'RUN_SOFT_STOPPED'});
      for (const [reqId,ownerRun] of [...requestRuns.entries()]) {
        if (ownerRun===clean && reqId!==excludeReqId) {
          const reqCtl=active.get(reqId) || controlActive.get(reqId);
          if (reqCtl) {
            abortedRequests++;
            try {reqCtl.abort(stopErr);} catch {}
          }
        }
      }
      for (let i=dataAdmissionQueue.length-1;i>=0;i--) {
        const w=dataAdmissionQueue[i];
        if (w.runId===clean && w.id!==excludeReqId) {
          dataAdmissionQueue.splice(i,1);
          if (!w.settled) {
            prunedQueued++;
            w.settled=true;
            w.signal?.removeEventListener('abort',w.onAbort);
            w.reject(stopErr);
          }
        }
      }
      for (const [fgCtl,info] of [...foregroundTasks.entries()]) {
        if (info?.runId===clean) {
          try {fgCtl.abort(stopErr);} catch {}
        }
      }
      releasedLeases=desktopLease.releaseScope({run_id:clean},'当前任务已单窗软停');
      if (sessionKey && (!activeSessionRuns.has(sessionKey) || activeSessionRuns.get(sessionKey)===clean)) {
        cuaHud?.release(sessionKey,'run_soft_stop',browserInstance);
      }
      await Promise.all([cancelSessionOps({run_id:clean,sessionKeys:[sessionKey,...sessionKeys]},{reason:stopErr}),watchEngine?.cancelRun?.(clean)]);
    }
    watchEngine?.broadcastEvent?.({
      event:'run_soft_stopped',
      ...(swarmMember?{swarm_member:swarmMember}:{}),
      run_id:clean,
      stopped:Boolean(stopped),
      reason,
      session_key:sessionKey,
      browser_instance:browserInstance || null,
      ts:Date.now()
    });
    return {
      run_id:clean,
      stopped:Boolean(stopped),
      reason,
      ...(stopped?{aborted_requests:abortedRequests,pruned_queued:prunedQueued,released_leases:releasedLeases}:{}),
      stopped_runs_count:stoppedRuns.size
    };
  }

  function adjustActiveSessionCount(sessKey,delta) {
    if (!sessKey || sessKey==='default' || sessKey==='standalone') return;
    const next=(activeSessionCounts.get(sessKey) || 0)+delta;
    if (next<=0) activeSessionCounts.delete(sessKey);
    else activeSessionCounts.set(sessKey,next);
  }

  function drainDataAdmissionQueue() {
    if (!dataAdmissionQueue.length) return;
    for (let i=0;i<dataAdmissionQueue.length;) {
      const waiter=dataAdmissionQueue[i];
      if (waiter.settled) {dataAdmissionQueue.splice(i,1);continue;}
      if (closing || draining || cancelled.has(waiter.id) || waiter.signal?.aborted) {
        dataAdmissionQueue.splice(i,1);
        waiter.settled=true;
        waiter.signal?.removeEventListener('abort',waiter.onAbort);
        waiter.reject(waiter.signal?.reason || Object.assign(Error('本机执行已取消、繁忙或正在关闭'),{name:'AbortError',code:'RPC_CANCELLED'}));
        continue;
      }
      const check=checkRpcAdmission({
        method:waiter.method,
        args:waiter.args,
        id:waiter.id,
        closing,
        draining,
        active,
        controlActive,
        cancelled,
        sessionKey:waiter.sessionKey,
        sessionActiveCounts:activeSessionCounts
      });
      if (check.allowed) {
        dataAdmissionQueue.splice(i,1);
        waiter.settled=true;
        waiter.signal?.removeEventListener('abort',waiter.onAbort);
        active.set(waiter.id,waiter.ctl);
        adjustActiveSessionCount(waiter.sessionKey,1);
        waiter.resolve({...check,reserved:true});
        continue;
      }
      // If globally saturated, stop scanning; if only this session hit its soft fair cap,
      // continue scanning so sibling sessions can bypass fairly!
      if (check.reason==='active_cap') break;
      i++;
    }
  }
  const foregroundTasks=new Map(); // ctl -> { sessionKey, chatSessionId, browserInstance, runId }
  const trackForegroundTask=(ctl,meta={})=>{
    const sessKey=sessionKeyFromMeta(meta);
    foregroundTasks.set(ctl,{
      sessionKey:sessKey,
      chatSessionId:meta?.chat_session_id || sessKey || 'default',
      browserInstance:normalizeTabBrowserInstance(meta?.browser_instance),
      runId:typeof meta?.run_id==='string' && meta.run_id.trim()?meta.run_id.trim():null
    });
  };
  const cancelled=new Map();
  const {activeSessionRuns,knownActiveRuns,trackRunJournalSession,autoPinRunOutcome,hydrateFromDisk}=createRunJournalSessionTracker({getRunJournal:()=>runJournal,pageOwner});

  function startMuxServer() {
    if (muxServer || closing || process.env.GEMINI_OFFICE_DISABLE_PIPE_MUX==='1') return;
    muxServer=createAuthenticatedMuxServer({
      pipeName:muxPipeName,
      authToken:muxAuthToken,
      dispatchTask,
      onSessionDrop:()=>process.stderr.write('[executor-server] mux_session_backpressure_dropped\n')
    });
    void muxServer.start().then(ok=>{
      if (!ok && muxServer && !muxServer.listening) muxServer=null;
    });
  }

  async function probeWorkBrowserOwnerAlive() {
    if (pageOwner) return work.hasPages();
    try {
      const wpPipe=pipeNameFor(policyDir,'work_pages');
      const res=await exchangePipe(wpPipe,{id:randomUUID(),method:'ping',args:{}},AbortSignal.timeout(800),{timeoutMs:800});
      return Boolean(res?.result?.ok);
    } catch {return false;}
  }

  // Defer hotkey daemon, events-pipe bind, persisted watch restore, run hydration, and GC until
  // the native transport wins the per-user Windows single-instance mutex (preventing split-brain).
  function ensureServicesStarted() {
    if (servicesStarted || closing) return;
    servicesStarted=true;
    startMuxServer();
    if (pageOwner) return;
    hotkeyDaemon=createHotkeyDaemonManager({
      runtimeDir:policyDir,
      onTriggered:()=>{
        leasePolicyCache.invalidate();
        cuaHud?.hideAll('desktop_stopped');
        lastBroadcastStopSig=null;
        watchEngine?.broadcastEvent?.({
          event:'stop_state_changed',
          desktop_stopped:true,
          access_mode:'readonly',
          reason:'hotkey',
          ts:Date.now()
        });
        void broadcastStopStateChange('hotkey');
        const stopErr=Object.assign(Error('桌面操作已由 Ctrl+Alt+Shift+Backspace 停止'),{name:'AbortError',code:'DESKTOP_STOPPED'});
        for (const task of [...foregroundTasks.keys()]) {try {task.abort(stopErr);} catch {}}
        desktopLease.releaseAll('桌面操作已由 Ctrl+Alt+Shift+Backspace 停止');
      },
      onStateChange:({ready})=>{
        if (ready) return;
        // Requests already using the old listener must stop. Idle workers pick up the new state on their next job.
        for (const task of [...foregroundTasks.keys()]) task.abort(new Error('桌面急停监听已中断，请核对当前操作状态'));
      }
    });
    void hotkeyDaemon.start();
    const journalStopHook=(stopped,reason)=>(runId,args,manifest)=>applySingleRunSoftStop(runId,{
      stopped,reason,browserInstance:args.browser_instance || manifest.browser_instance,
      sessionKeys:Array.isArray(args.alias_session_keys)?args.alias_session_keys:[],
      sessionKey:args.chat_session_id || (manifest.active_route?'chat:'+manifest.active_route:null)
    });
    runJournal=createRunJournal({
      onCancelRun:journalStopHook(true,'run_closed'),
      onPauseRun:journalStopHook(true,'user_pause'),
      onResumeRun:journalStopHook(false,'user_resume'),
      onRebindRun:async({runId,newRoute,newTabId,browserInstance,revision,route_revision})=>{
        if (watchEngine?.rebindRun) {
          return watchEngine.rebindRun(runId,newRoute,newTabId,browserInstance,{revision:route_revision ?? revision});
        }
        return null;
      }
    });
    workspaceRegistry=createWorkspaceRegistry({
      onChange:ev=>{
        watchEngine?.broadcastEvent?.(ev);
      }
    });
    runHydration=hydrateFromDisk(runId=>markRunSoftStopped(runId,true,'user_pause'));
    watchEngine=createWatchOrchestrator({
      runtimeDir:policyDir,
      workBrowser:work,
      windowProbe:(probeArgs,sig)=>callWindowLocal({...probeArgs,action:'watch_probe'},sig),
      windowReadText:(readArgs,sig)=>callWindowLocal({...readArgs,action:'read_text'},sig),
      windowClearSig:watchId=>callWindowLocal({action:'watch_clear',watch_id:watchId}),
      systemIdle:sig=>controlStatus({},sig),
      readSwarmBoard:args=>swarmBoard.read(args),
      // P1-35: Use read-only office.exec_pty(action="logs") instead of write-type office.write_stdin!
      ptyPoll:async({session_id,process_id,offset},sig)=>{
        const pollArgs={
          action:'logs',
          ...(session_id?{session_id}:{}),
          ...(process_id?{process_id}:{}),
          ...(Number.isInteger(offset) && offset>=0?{offset}:{}),
          limit:16384
        };
        const res=await nativeRequest('native_call',{name:'office.exec_pty',arguments:pollArgs},sig);
        try {return JSON.parse(res.content?.[0] || '{}');} catch {return {ok:res?.ok};}
      },
      procStatus:async({proc_id,process_id,session_id},sig)=>{
        const statusArgs={
          action:'status',
          ...(process_id || proc_id?{process_id:process_id || proc_id}:{}),
          ...(session_id?{session_id}:{})
        };
        const res=await nativeRequest('native_call',{name:'office.exec_pty',arguments:statusArgs},sig);
        try {return JSON.parse(res.content?.[0] || '{}');} catch {return {ok:res?.ok};}
      },
      lanAllowlist:()=>loadLanAllowlist({runtimeDir:policyDir}),
      // P1-35: Forward project_root so bound-project code_exec/python_script/code_check jobs resolve cleanly!
      processPoll:async(spec,sig)=>{
        const runKey=spec.job_run_id || spec.code_run_id;
        if (!runKey) return null;
        const toolName=spec.tool==='python_script'?'office.python_script':spec.tool==='code_check'?'office.code_check':'office.code_exec';
        const pollArgs={
          action:'status',
          run_id:runKey,
          ...(spec.project_root?{project_root:spec.project_root}:{})
        };
        const res=await nativeRequest('native_call',{name:toolName,arguments:pollArgs},sig);
        try {return JSON.parse(res.content?.[0] || '{}');} catch {return {ok:res?.ok};}
      },
      downloadsDir:()=>locateWorkDownloads(process.env.GEMINI_OFFICE_DOWNLOADS),
      runJournal
    });
    swarmBoard=createSwarmBoard({
      runtimeDir:policyDir,
      watchEngine,
      onEmitEvent:ev=>watchEngine?.broadcastEvent?.(ev)
    });
    subagentManager=createSubagentManager({
      runtimeDir:policyDir,
      swarmBoard,
      onEmitEvent:ev=>watchEngine?.broadcastEvent?.(ev),
      listTools:async()=>{
        const cat=await nativeRequest('native_catalog',{});
        return Array.isArray(cat?.tools) ? cat.tools : [];
      },
      callTool:async(toolName,toolArgs,subMeta,sig)=>{
        const res=await nativeRequest('native_call',{
          name:toolName,
          arguments:toolArgs || {},
          ...(subMeta && typeof subMeta==='object'?subMeta:{})
        },sig);
        const content=Array.isArray(res?.content)
          ? res.content.map(c=>typeof c==='string'?{type:'text',text:c}:c)
          : [{type:'text',text:JSON.stringify(res ?? {})}];
        return {isError:Boolean(res?.isError || res?.ok===false),content};
      }
    });
    sdkBridge=createSdkBridgeServer({
      callTool:async(toolName,toolArgs,subMeta,sig)=>{
        const res=await nativeRequest('native_call',{
          name:toolName,
          arguments:toolArgs || {},
          ...(subMeta && typeof subMeta==='object'?subMeta:{})
        },sig);
        const content=Array.isArray(res?.content)
          ? res.content.map(c=>typeof c==='string'?{type:'text',text:c}:c)
          : [{type:'text',text:JSON.stringify(res ?? {})}];
        return {isError:Boolean(res?.isError || res?.ok===false),content};
      }
    });
    void watchEngine.restore().catch(()=>{});
    swarmSweepTimer=setInterval(()=>{
      void swarmBoard?.sweepStaleMembers?.({ttlMs:150000,requireHeartbeatTracked:true}).catch(()=>{});
      void swarmBoard?.detectStalls?.(Date.now(),{stallMs:90000,cooldownMs:120000}).catch(()=>{});
    },30000);
    swarmSweepTimer.unref?.();
    stateGc=startStateGc({
      runJournal,
      watchEngine,
      swarmBoard,
      runtimeDir:policyDir,
      isWorkBrowserActive:probeWorkBrowserOwnerAlive
    });
  }

  async function finishMemberSoftStop(boardRes,excludeReqId=null,coordinatorNonce=null) {
    if (!boardRes.ok || (boardRes.unchanged && (!boardRes.coordinator_paused || !boardRes.run_id ||
        stoppedRuns.has(boardRes.run_id)))) return boardRes;
    const targetRunId=boardRes.run_id;
    const info=targetRunId ? await applySingleRunSoftStop(targetRunId,{
      stopped:boardRes.stopped!==false, reason:boardRes.reason || 'swarm_soft_stop',
      swarmMember:{swarm_id:boardRes.swarm_id,worker_name:boardRes.worker_name,nonce:boardRes.nonce,
        control_version:boardRes.control_version,tab_id:boardRes.tab_id},
      sessionKey:boardRes.chat_route ? 'chat:'+boardRes.chat_route : null,
      browserInstance:boardRes.browser_instance,excludeReqId,coordinatorNonce
    }) : {};
    return {...boardRes,run_soft_stopped:Boolean(targetRunId && boardRes.stopped!==false),
      ...(targetRunId?{aborted_requests:info.aborted_requests,pruned_queued:info.pruned_queued,released_leases:info.released_leases}:{}),
      stopped_runs_count:stoppedRuns.size};
  }

  function retireSwarmRun(runId,browserInstance,member,excludeReqId=null) {
    if (runId && !stoppedRuns.has(runId)) return applySingleRunSoftStop(runId,{
      reason:'swarm_respawn',browserInstance,swarmMember:member,excludeReqId
    });
  }

  async function executeSwarmAction(action,args={},_signal,meta=null,publicCall=false) {
    ensureServicesStarted();
    if (!swarmBoard) throw Error('当前服务不支持蜂群编排');
    const act=String(action || args?.action || '').trim().toLowerCase();
    const sessionMeta=meta || extractSessionMeta(args);
    const browserInstance=normalizeTabBrowserInstance(sessionMeta.browser_instance || args.browser_instance);
    const windowId=rpcDeadlineStorage.getStore()?.windowId ?? sessionMeta.window_id ?? args.window_id;
    if (publicCall && !PUBLIC_SWARM_ACTIONS.includes(act)) throw Error('不支持的公共 swarm action');
    if (act==='respawn' || act==='soft_stop') {
      if (!publicCall || !meta || !Object.hasOwn(meta,'recovery_project') ||
          Object.keys(args).some(key=>!['action','swarm_id','name','project_root'].includes(key)) ||
          (args.project_root && (!meta.recovery_project || resolve(args.project_root)!==resolve(meta.recovery_project)))) {
        return {ok:false,code:'invalid_recovery_scope',error:'恢复操作需要当前聊天绑定及单个目标成员'};
      }
      const caller={...meta,browser_instance:browserInstance,window_id:windowId,project_root:meta.recovery_project,
        manuallyPaused:(runId,nonce)=>stoppedRuns.has(runId) && coordinatorStops.get(runId)!==nonce,
        retirePreviousRun:member=>retireSwarmRun(member.run_id,member.browser_instance,
          {swarm_id:member.swarm_id,worker_name:member.name,nonce:member.nonce,tab_id:member.tab_id})};
      let result=await swarmBoard.handleAction(act,args,caller);
      if (!result.ok) return result;
      if (act==='soft_stop') result=await finishMemberSoftStop(result,null,result.nonce);
      // Respawn starts a fresh run. A stopped predecessor stays stopped until its own owner resumes it.
      return {ok:true,swarm_id:result.swarm_id,name:result.name,state:result.state || result.member?.state,
        ...(act==='respawn'?{respawned:true}:{stopped:true,unchanged:result.unchanged===true,
          ...(result.run_soft_stopped?{run_soft_stopped:true,aborted_requests:result.aborted_requests}: {})})};
    }
    const swarmCtx=meta?._swarm_ctx || args?._swarm_ctx || null;
    const chatTabId=Number.isInteger(args.chat_tab_id)
      ? args.chat_tab_id
      : (Number.isInteger(args.tab_id) ? args.tab_id : (Number.isInteger(sessionMeta.chat_tab_id) ? sessionMeta.chat_tab_id : null));
    const chatRoute=args.chat_route || args.route || sessionMeta.chat_route || (typeof sessionMeta.chat_session_id==='string' && sessionMeta.chat_session_id.startsWith('chat:') ? sessionMeta.chat_session_id.slice(5) : null);
    const runId=args.run_id || sessionMeta.run_id || null;
    const enriched={
      ...args,
      ...(sessionMeta.preferred_model ? {preferred_model:sessionMeta.preferred_model} : {}),
      ...(browserInstance?{browser_instance:browserInstance}:{}),
      ...(Number.isInteger(windowId) && windowId>=0?{window_id:windowId}:{}),
      ...(chatTabId!==null?{chat_tab_id:chatTabId}:{}),
      ...(chatRoute?{chat_route:chatRoute}:{}),
      ...(runId?{run_id:runId}:{}),
      ...(!args.project_root && sessionMeta.project_root ? {project_root:sessionMeta.project_root} : {}),
      ...(!args.swarm_id && swarmCtx?.swarm_id ? {swarm_id:swarmCtx.swarm_id} : {}),
      ...(!args.from && !args.worker_name && swarmCtx?.worker_name && ['post','post_and_wait','wait','claim_files','read','heartbeat'].includes(act)
        ? {from:swarmCtx.worker_name,worker_name:swarmCtx.worker_name}
        : {})
    };
    return swarmBoard.handleAction(act,enriched,publicCall ? {...sessionMeta,browser_instance:browserInstance,window_id:windowId} : undefined);
  }

  async function executeWait(args={},signal,meta=null) {
    ensureServicesStarted();
    if (!watchEngine) throw Error('当前服务不支持后台监听');
    const action=String(args.action || 'start').trim();
    const sessionMeta=meta || extractSessionMeta(args);
    const browserInstance=args.browser_instance || sessionMeta.browser_instance || null;
    const enriched={...args,chat_session_id:args.chat_session_id || sessionMeta.chat_session_id,...(browserInstance?{browser_instance:browserInstance}:{})};
    if (action==='start') return watchEngine.start(enriched);
    if (action==='status') return watchEngine.status(enriched);
    if (action==='cancel') return watchEngine.cancel(enriched);
    if (action==='extend') return watchEngine.extend(enriched);
    if (action==='list') {
      await watchEngine.restore().catch(()=>{});
      return watchEngine.list(enriched);
    }
    throw Error('未知监听操作：'+action);
  }

  const READ_ONLY_BROWSER_ACTIONS=new Set(['tabs','snapshot','status','diagnostics','console_logs','network_errors','screenshot','network','downloads','extract','watch_download','wait_until_settled']);
  async function browserCall(args,signal,meta=null) {
    ensureServicesStarted();
    const sessionMeta=meta || extractSessionMeta(args);
    const sessionId=sessionMeta.chat_session_id;
    const {surface,_work_document_link:_ignoredLink,chat_session_id:_cs1,_chat_session_id:_cs2,chatSessionId:_cs3,chat_tab_id:_ct1,tabId:_ct2,holder_label:_hl,...task}=args;
    const linkedDaily=surface==='work'&&Number.isInteger(task.tab_id)&&task.tab_id>=0;
    if(linkedDaily&&(!sessionId||sessionId==='default'||!sessionMeta.browser_instance||
       !['attach','snapshot','extract','act'].includes(task.action))){
      return {ok:false,surface:'work',status:'work_context_unavailable',dispatched:false};
    }
    const effectiveRunId=typeof task.run_id==='string' && task.run_id.trim()
      ? task.run_id.trim()
      : (typeof sessionMeta.run_id==='string' && sessionMeta.run_id.trim() ? sessionMeta.run_id.trim() : undefined);
    const activeRunList=knownActiveRuns.size>0 ? [...knownActiveRuns].slice(0,128) : [];
    const workTask={
      ...task,
      chat_session_id:sessionId,
      ...(effectiveRunId?{run_id:effectiveRunId}:{}),
      ...(activeRunList.length?{_active_run_ids:activeRunList}:{})
    };
    if (surface && !['work','daily'].includes(surface)) throw Error('未知业务页类型');
    if (task.action==='watch_download' && watchEngine) {
      if (surface==='daily' || task.tab_id>=0) {
        return watchEngine.start({
          kind:'download_fs',folder:task.folder || 'downloads:',
          filename_pattern:task.filename_pattern || task.filename,
          settle_ms:task.settle_ms,max_wait_ms:task.max_wait_ms,
          inline_wait_ms:task.inline_wait_ms,stall_timeout_ms:task.stall_timeout_ms,
          auto_extend:task.auto_extend,
          run_id:task.run_id,chat_route:task.chat_route,chat_session_id:sessionId,
          browser_instance:sessionMeta.browser_instance || null,request_id:task.request_id
        });
      }
      return watchEngine.start({
        kind:'download_browser',tab_id:task.tab_id ?? null,
        filename_pattern:task.filename_pattern || task.filename,download_id:task.download_id,
        max_wait_ms:task.max_wait_ms,inline_wait_ms:task.inline_wait_ms,
        stall_timeout_ms:task.stall_timeout_ms,auto_extend:task.auto_extend,
        run_id:task.run_id,chat_route:task.chat_route,
        chat_session_id:sessionId,browser_instance:sessionMeta.browser_instance || null,request_id:task.request_id
      });
    }
    if (task.action==='wait_until_settled' && watchEngine && surface!=='daily' && !(task.tab_id>=0)) {
      return watchEngine.start({
        kind:'web_settle',tab_id:task.tab_id,
        container_selector:task.container_selector || task.selector,
        settle_ms:task.settle_ms,max_wait_ms:task.max_wait_ms,
        inline_wait_ms:task.inline_wait_ms,require_change:task.require_change,no_change_grace_ms:task.no_change_grace_ms,
        until_regex:task.until_regex,
        auto_extend:task.auto_extend,
        run_id:task.run_id,chat_route:task.chat_route,chat_session_id:sessionId,
        browser_instance:sessionMeta.browser_instance || null,request_id:task.request_id
      });
    }
    const daily=async()=>{
      if (!READ_ONLY_BROWSER_ACTIONS.has(task.action)) {
        const stopped=await stat(join(policyDir,'desktop-stop.txt')).then(()=>true,err=>err.code!=='ENOENT');
        if (stopped) throw Error('桌面操作已由 Ctrl+Alt+Shift+Backspace 停止。可在办公面板点「恢复桌面操作」。');
      }
      const fairKey=typeof resolveFairQueueKey==='function'
        ? resolveFairQueueKey(sessionMeta,task)
        : (typeof sessionId==='string' && sessionId && sessionId!=='default' ? sessionId : '');
      const result=await browserWorkers.call(
        'browser',
        {...task,chat_session_id:sessionId,_browser_instance:sessionMeta.browser_instance,...(linkedDaily?{_work_document_link:true}:{})},
        signal,
        signal,
        fairKey ? {queueKey:fairKey} : undefined
      );
      return sessionMeta.browser_instance?{...result,browser_instance:sessionMeta.browser_instance}:result;
    };
    if (task.action==='tabs' && !surface) {
      const [managed,current]=await Promise.all([work.call(workTask,signal),daily()]);
      return {ok:true,tabs:[...managed.tabs,...(current.tabs || []).map(t=>({...t,surface:'daily'}))],
        ...(current.next?{daily_next:current.next}:{}),
        ...(current.ok===false?{daily_status:current.status || current.error}:{}),
        ...(current.blocked_tabs_count!=null?{blocked_tabs_count:current.blocked_tabs_count}:{}),
        ...(current.blocked_reason?{blocked_reason:current.blocked_reason}:{}),
        ...(current.all_sites_disabled!=null?{all_sites_disabled:current.all_sites_disabled}:{}),
        ...(Array.isArray(current.blocked_origins)?{blocked_origins:current.blocked_origins}:{})};
    }
    if (task.tab_id!=null && (!Number.isInteger(task.tab_id) || surface==='daily' && task.tab_id<0))
      throw Error('页号与调度类型不符');
    if (task.action==='attach' && ((!linkedDaily&&surface==='work') || task.tab_id<0))
      throw Error('attach 仅用于日常已有标签，请使用 daily 和原网址');
    if (surface==='daily' || task.tab_id>=0 || task.action==='attach') {
      const result=await daily();
      // A daily tab contains its own live form, popups and navigation state.
      // Observations of it must never silently reopen the URL in another context.
      autoPinRunOutcome(sessionMeta,task,'browser',result);
      return result;
    }
    if (!surface && ['status','cancel'].includes(task.action) && task.tab_id==null) {
      const local=await work.call({...workTask,action:'status'},signal);
      if (local.phase==='not_found') return daily();
      if (task.action==='status') return local;
    }
    const workRes=await work.call(workTask,signal);
    autoPinRunOutcome(sessionMeta,task,'browser',workRes);
    return workRes;
  }

  async function executeWindow(args,signal,meta,ctl) {
    await hotkeyDaemon?.waitInitialReady();
    const clean={...args};
    delete clean.chat_session_id;delete clean.chatSessionId;delete clean.chat_tab_id;delete clean.tabId;delete clean.holder_label;
    clean._chat_session_id=meta.chat_session_id;
    if (meta.browser_instance) clean._browser_instance=meta.browser_instance;
    if (clean.action==='watch') {
      ensureServicesStarted();
      if (watchEngine) {
        let hwnd=clean.hwnd;
        const matchQuery=clean.match || clean.window_title;
        if (hwnd==null && matchQuery) {
          const listed=await callWindowLocal({action:'list',match:matchQuery},signal);
          const matches=listed?.windows || [];
          const requested=String(matchQuery).trim().toLowerCase();
          const exact=matches.filter(w=>w.title?.toLowerCase()===requested || w.process?.toLowerCase()===requested);
          const candidates=exact.length?exact:matches;
          if (candidates.length!==1) {
            return {ok:false,phase:candidates.length?'ambiguous':'not_found',windows:candidates,
              next:'按列出的窗口身份选 hwnd，或用更具体的窗口标题启动 watch。'};
          }
          hwnd=candidates[0].hwnd;
        }
        return watchEngine.start({
          kind:'window_settle',hwnd,anchor:clean.anchor,match:clean.match,window_title:clean.window_title,
          region_1000:clean.region_1000,
          check_pixels:clean.check_pixels,settle_ms:clean.settle_ms,max_wait_ms:clean.max_wait_ms,
          inline_wait_ms:clean.inline_wait_ms,limit:clean.limit,require_change:clean.require_change,no_change_grace_ms:clean.no_change_grace_ms,
          until_regex:clean.until_regex,
          regex_flags:clean.regex_flags,
          auto_extend:clean.auto_extend,
          run_id:clean.run_id,chat_route:clean.chat_route,chat_session_id:meta.chat_session_id,
          browser_instance:meta.browser_instance || null,request_id:clean.request_id
        });
      }
    }
    const buckets=resolveDesktopLeaseBuckets('window',clean);
    if (!buckets) {
      const value=shouldShowHud('window',clean)
        ? await withCuaHud('window',clean,meta,()=>callWindowLocal(clean,signal))
        : await callWindowLocal(clean,signal);
      autoPinRunOutcome(meta,clean,'window',value);
      return value;
    }
    trackForegroundTask(ctl,meta);
    try {
      const {value,lease}=await runWithDesktopLeaseUpgrade({
        desktopLease,
        op:'Window.'+clean.action,
        meta,
        signal,
        ctl,
        initialBuckets:buckets,
        runAttempt:async leaseObj=>{
          const skipFocusRestore=Boolean(leaseObj?.skip_focus_restore || leaseObj?._skip_focus_restore || desktopLease.hasForegroundWaiters());
          const scoped={
            ...clean,
            _lease_id:leaseObj.lease_id,
            _chat_session_id:meta.chat_session_id,
            _node_leased:true,
            _held_leases:[...(leaseObj.buckets || [leaseObj.bucket])],
            ...(skipFocusRestore?{_skip_focus_restore:true}:{})
          };
          return withCuaHud('window',clean,meta,()=>callWindowLocal(scoped,signal));
        },
        continueAttempt:async (ticket,leaseObj)=>{
          const skipFocusRestore=Boolean(leaseObj?.skip_focus_restore || leaseObj?._skip_focus_restore || desktopLease.hasForegroundWaiters());
          const contScoped={
            action:'_lease_continue',
            hwnd:clean.hwnd,
            request_id:clean.request_id,
            ticket,
            _lease_id:leaseObj.lease_id,
            _chat_session_id:meta.chat_session_id,
            _node_leased:true,
            _held_leases:[...(leaseObj.buckets || [leaseObj.bucket])],
            ...(skipFocusRestore?{_skip_focus_restore:true}:{})
          };
          return withCuaHud('window_continuation',clean,meta,()=>callWindowLocal(contScoped,signal));
        }
      });
      autoPinRunOutcome(meta,clean,'window',value);
      return attachLeaseReceipt(value,lease);
    } finally {foregroundTasks.delete(ctl);}
  }

  async function executeApplication(args,signal,meta,ctl) {
    await hotkeyDaemon?.waitInitialReady();
    const clean={...args};
    delete clean.chat_session_id;delete clean.chatSessionId;delete clean.chat_tab_id;delete clean.tabId;delete clean.holder_label;
    const runApp=async (leaseObj,hudToken=null)=>{
      const skipFocusRestore=Boolean(leaseObj?.skip_focus_restore || leaseObj?._skip_focus_restore || desktopLease.hasForegroundWaiters());
      const appInput={
        ...clean,
        _chat_session_id:meta.chat_session_id,
        ...(leaseObj?{_lease_id:leaseObj.lease_id}:{}),
        ...(skipFocusRestore?{_skip_focus_restore:true}:{})
      };
      const app=await application(appInput,signal);
      if (app?.window?.hwnd) hudToken?.updateTarget(app.window.hwnd);
      const gameStatus=clean.mode==='launch_status' && clean.kind==='game';
      const hwnd=app?.window?.hwnd;
      const isBlocked=s=>['needs_user_login','needs_confirmation','needs_review','captcha_blocked'].includes(s);
      if (clean.include_snapshot===true && (gameStatus || ['launch','launch_executable'].includes(clean.mode ?? 'launch')) &&
          app?.verified===true && app.ok!==false && !app.error && !app.review_id && !isBlocked(app.status) &&
          (!app.phase || app.phase==='opened') &&
          Number.isSafeInteger(hwnd) && hwnd>0) {
        const snapArgs={
          action:app.window.minimized && !gameStatus && !(clean.kind==='game' && app.replayed)?'restore':'snapshot',
          hwnd,
          ...(clean.use_vision!==undefined?{use_vision:clean.use_vision}:{}),
          ...(clean.use_ocr!==undefined?{use_ocr:clean.use_ocr}:{}),
          _chat_session_id:meta.chat_session_id,
          ...(leaseObj?{_lease_id:leaseObj.lease_id}:{}),
          ...(skipFocusRestore?{_skip_focus_restore:true}:{})
        };
        // Rely on win_observe's generic control-density/coverage auto_vision rather than a single-button game skip heuristic.
        const observation=await callWindowLocal(snapArgs,signal);
        const {_image,...snapshot}=observation||{};
        const anchor=snapshot.anchor;
        // A packaged app can have separate frame and content PIDs.
        const different=(snapshot.hwnd!=null && snapshot.hwnd!==hwnd) || (anchor?.hwnd!=null && anchor.hwnd!==hwnd) ||
          (anchor?.window_class!=='ApplicationFrameWindow' && app.window.pid && anchor?.instance?.[1] && anchor.instance[1]!==app.window.pid);
        const oldInstance=app.duplicate_instance_warning || app.existing_hidden_windows?.length;
        const warning=oldInstance && app.next ? app.next+' ' : '';
        const blocked=[snapshot.status,snapshot.phase].find(isBlocked);
        const stale=[snapshot.error,snapshot.state,snapshot.status].find(s=>typeof s==='string' && /^window_(closed|changed)\b/i.test(s));
        if (different || stale) {
          Object.assign(app,{ok:false,verified:false,phase:'needs_observation',
            snapshot_error:different?'window_changed：快照与启动窗口身份不符':stale,
            next:warning+'启动时的窗口已失效。用 windows.Window 的 list 重新定位一次，勿沿用旧句柄或重发启动。'});
        } else if (blocked || snapshot.review_id) {
          Object.assign(app,{hwnd,ok:false,surface:snapshot.surface || 'desktop',review_id:snapshot.review_id,
            status:blocked||snapshot.status,origin:snapshot.origin,summary:snapshot.summary,snapshot,
            next:warning+(blocked==='needs_user_login'?'请用户完成当前窗口的账号验证，再继续原任务。':'请先由用户处理窗口复核。')});
        } else if (snapshot.hwnd!==hwnd || snapshot.ok!==true || snapshot.error ||
                   typeof snapshot.view!=='string' || !snapshot.view.trim() ||
                   (snapshot.protocol===2 && !/^[a-f0-9]{32}$/.test(snapshot.view)) || snapshot.state==='window_minimized') {
          app.snapshot_error=snapshot.error||snapshot.reason||snapshot.state||snapshot.status||'未取得同窗有效视图';
          if (snapshot.hwnd===hwnd && snapshot.state==='window_minimized') app.window.minimized=true;
          app.next=warning+'本次未取得可操作的窗口快照。按 snapshot_error 核对当前窗口状态，勿推断控件或重发启动。';
        } else {
          Object.assign(app,{hwnd,snapshot,view:snapshot.view,...(_image?{_image}:{})});
          if (snapArgs.action==='restore') app.window.minimized=false;
          if (typeof snapshot.title==='string') app.window.title=snapshot.title;
          if (!oldInstance) {
            const hasRef=Array.isArray(snapshot.controls) && snapshot.controls.some(c=>Number.isSafeInteger(c?.ref) && c.ref>0 && c.enabled!==false);
            app.next=hasRef?'已附同窗快照和控件。沿用本次 hwnd、view 及目标 ref，用 windows.Window 的 act 和 steps 执行已授权的操作。'
              :(_image || snapshot.marks?.length)?'已附同窗快照。依据本次 hwnd、view 和实际返回的画面或标记判断目标，勿猜测控件 ref。'
              :'已取得同窗视图，尚无可用控件或画面。按需要只读观察此 hwnd，勿猜测目标。';
          }
        }
      }
      return app;
    };
    const buckets=resolveDesktopLeaseBuckets('application',clean);
    if (!buckets) {
      const value=shouldShowHud('application',clean)
        ? await withCuaHud('application',clean,meta,hudToken=>runApp(null,hudToken))
        : await runApp(null,null);
      autoPinRunOutcome(meta,clean,'application',value);
      return value;
    }
    trackForegroundTask(ctl,meta);
    try {
      const {value,lease}=await desktopLease.run('App.'+(clean.mode ?? 'launch'),meta,signal,
        leaseObj=>withCuaHud('application',clean,meta,hudToken=>runApp(leaseObj,hudToken)),ctl,buckets);
      autoPinRunOutcome(meta,clean,'application',value);
      return attachLeaseReceipt(value,lease);
    } finally {foregroundTasks.delete(ctl);}
  }

  async function executeMedia(toolName,args,signal,meta,ctl) {
    await hotkeyDaemon?.waitInitialReady();
    const clean={...args,tool:toolName};
    delete clean.chat_session_id;delete clean.chatSessionId;delete clean.chat_tab_id;delete clean.tabId;delete clean.holder_label;
    const hasSavePath=clean.save_path!=null && clean.save_path!=='';
    const mediaIdempotent=(toolName==='Clipboard' && clean.action==='read' && !hasSavePath) ||
      (toolName==='Screen' && !clean.copy_to_clipboard && !hasSavePath);
    const fairKey=resolveFairQueueKey(meta,clean);
    const callOpts={idempotent:mediaIdempotent,...(fairKey?{queueKey:fairKey}:{})};
    // Iron Rule #6 (P1-36): Clipboard(ocr=true) MUST run on the single visionWorker, never OCR=0 light pool!
    const invokeMedia=()=>toolName==='Clipboard' && clean.ocr===true
      ? callVisionMedia(clean,signal,callOpts)
      : mediaPool().call('./cua-v2/win_media.py',clean,signal,signal,callOpts);
    const buckets=resolveDesktopLeaseBuckets('media',clean);
    if (!buckets) {
      return shouldShowHud('media',clean)
        ? withCuaHud('media',clean,meta,invokeMedia)
        : invokeMedia();
    }
    trackForegroundTask(ctl,meta);
    try {
      const opLabel=toolName+'.'+(clean.action || clean.scope || 'full');
      const {value,lease}=await desktopLease.run(opLabel,meta,signal,
        ()=>withCuaHud('media',clean,meta,invokeMedia),ctl,buckets);
      return attachLeaseReceipt(value,lease);
    } finally {foregroundTasks.delete(ctl);}
  }

  async function executeControl(args,signal,meta) {
    let released=0;
    let releaseScopeUsed='none';
    if (args.release===true) {
      const releaseErr=Object.assign(Error('本次前台控制已释放'),{name:'AbortError',code:'CONTROL_RELEASED'});
      const explicitAll=String(args.scope || '').trim().toLowerCase()==='all';
      const callerSession=sessionKeyFromMeta(meta);
      const callerInst=normalizeTabBrowserInstance(meta?.browser_instance);
      const callerRun=typeof meta?.run_id==='string' && meta.run_id.trim()?meta.run_id.trim():null;
      const hasCallerScope=Boolean(callerRun || (callerSession && callerSession!=='default'));
      if (explicitAll || !hasCallerScope) {
        releaseScopeUsed='all';
        cuaHud?.hideAll('control_release');
        const tasks=[...foregroundTasks.keys()];
        released=tasks.length;
        for (const task of tasks) {try {task.abort(releaseErr);} catch {}}
        const leaseInterrupted=desktopLease.releaseAll('本次前台控制已释放');
        released=Math.max(released,leaseInterrupted);
      } else {
        // B-12: Scope ControlStatus({release:true}) to the requesting session/run so sibling tabs stay intact.
        releaseScopeUsed='session';
        cuaHud?.release(callerSession,'control_release',callerInst);
        for (const [task,info] of [...foregroundTasks.entries()]) {
          const instMismatch=Boolean(callerInst && info.browserInstance && info.browserInstance!==callerInst);
          if (instMismatch) continue;
          const runMatch=Boolean(callerRun && info.runId && info.runId===callerRun);
          const sessMatch=Boolean(callerSession && callerSession!=='default' &&
            (info.sessionKey===callerSession || info.chatSessionId===callerSession));
          if (runMatch || sessMatch) {
            released++;
            try {task.abort(releaseErr);} catch {}
          }
        }
        const leaseInterrupted=desktopLease.releaseScope({
          chat_session_id:meta?.chat_session_id,
          session_key:callerSession,
          browser_instance:callerInst,
          run_id:callerRun
        },'本次前台控制已释放');
        released=Math.max(released,leaseInterrupted);
      }
    }
    const [base,policyState]=await Promise.all([
      controlStatus(args,signal),
      leasePolicyCache.read().catch(()=>null)
    ]);
    if (base?.desktop_stopped) cuaHud?.hideAll('desktop_stopped');
    else if (base?.access_mode==='readonly' || policyState?.policy_mode==='readonly') cuaHud?.onModeChanged('readonly');
    else if (policyState?.policy_mode || base?.access_mode) cuaHud?.onModeChanged(policyState?.policy_mode || base.access_mode);
    return {
      ...base,
      ...(policyState?{
        policy_mode:policyState.policy_mode,
        policy_v2:policyState.policy_v2,
        policy_overrides:policyState.policy_overrides,
        policy_corrupt:Boolean(policyState.policy_corrupt),
        autonomous_acknowledged_at:policyState.autonomous_acknowledged_at ?? null
      }:{}),
      stopped_runs_count:stoppedRuns.size,
      desktop_lease:desktopLease.status(meta),
      ...(args.release?{interrupted_requests:released,release_scope:releaseScopeUsed}:{})
    };
  }

  if (!pageOwner) {
    configureNativeDispatch({
      onEditDiagnostics:event=>watchEngine.broadcastEvent(event),
      window:(input,signal,meta)=>{
        const ctl=new AbortController();
        const combined=signal?AbortSignal.any([signal,ctl.signal]):ctl.signal;
        return executeWindow(input,combined,meta,ctl);
      },
      application:(input,signal,meta)=>{
        const ctl=new AbortController();
        const combined=signal?AbortSignal.any([signal,ctl.signal]):ctl.signal;
        return executeApplication(input,combined,meta,ctl);
      },
      media:(toolName,input,signal,meta)=>{
        const ctl=new AbortController();
        const combined=signal?AbortSignal.any([signal,ctl.signal]):ctl.signal;
        return executeMedia(toolName,input,combined,meta,ctl);
      },
      control:(input,signal,meta)=>executeControl(input,signal,meta),
      browser:(input,signal,meta)=>browserCall(input,signal,meta),
      wait:(input,signal,meta)=>executeWait(input,signal,meta),
      swarm:(input,signal,meta)=>executeSwarmAction(input?.action,input,signal,meta,true),
      subagent:(input,signal,meta)=>{
        ensureServicesStarted();
        const store=rpcDeadlineStorage.getStore();
        const winId=store?.windowId ?? meta?.window_id ?? input?.window_id;
        const inst=meta?.browser_instance || store?.browserInstance || input?.browser_instance || null;
        const enrichedMeta={
          ...(meta || {}),
          ...(Number.isInteger(winId) && winId>=0 ? {window_id:winId} : {}),
          ...(inst ? {browser_instance:inst} : {})
        };
        return subagentManager.handleAction(input,signal,enrichedMeta);
      },
      issueSdkBridgeSession:(opts)=>{ensureServicesStarted();return sdkBridge.issueSession(opts);},
      isEconomyReceipts:()=>subagentManager?subagentManager.isEconomyReceipts():true,
      getSubagentSummary:()=>subagentManager?subagentManager.getCatalogSummary():null,
      checkSwarmWriteAccess:(ctx)=>{ensureServicesStarted();return swarmBoard.checkWriteAccess(ctx);},
      resolveSwarmWorkspace:(ctx)=>{ensureServicesStarted();return swarmBoard.resolveMemberWorkspace(ctx);},
      workspaceRegistry:(input)=>{ensureServicesStarted();return workspaceRegistry.handle(input);},
      pinnedSpills:async()=>runJournal ? (await runJournal.collectPinnedIds()).spills : new Set(),
      environment:signal=>mediaPool().call('./cua-v2/win_media.py',{tool:'Environment'},signal,signal,{idempotent:true}),
      withDesktopLease:(op,input,meta,signal,fn)=>{
        const ctl=new AbortController();
        const combined=signal?AbortSignal.any([signal,ctl.signal]):ctl.signal;
        trackForegroundTask(ctl,meta);
        return desktopLease.run(op,meta,combined,
          ()=>withCuaHud(op,input,meta,()=>fn(combined)),ctl).finally(()=>foregroundTasks.delete(ctl));
      }
    });
  }

  // The native transport holds a per-user, per-session Windows mutex and a pipe
  // restricted to that SID. A second launcher exits before creating any workers.
  const transport=spawn(await nativeHost(),[pageOwner?'--work-pages-transport':'--executor-transport'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
  let finishCloseNow=null;
  function armIdle() {
    clearTimeout(idle);
    if (!active.size && !controlActive.size && !closing) idle=setTimeout(()=>{
      const hasWatches=!pageOwner && watchEngine && watchEngine.activeCount()>0;
      const keep=shouldKeepExecutorAlive({
        draining,
        pageOwner,
        hasPages:pageOwner && work.hasPages(),
        hasWatches,
        activeRunCount:!pageOwner ? knownActiveRuns.size : 0,
        hasStatefulWork:!pageOwner && hasActiveStatefulWork(),
        hasActiveSwarms:!pageOwner && Boolean(swarmBoard?.activeSwarmIds?.().length),
        hasActiveSubagents:!pageOwner && Boolean(subagentManager?.hasActiveWork?.())
      });
      if (keep) armIdle();
      else close();
    },draining?120:15*60*1000).unref();
  }
  function close(exitCode=null) {
    if (exitCode!==null) process.exitCode=exitCode;
    if (closing) return;
    closing=true;clearTimeout(idle);clearTimeout(stopBroadcastTimer);
    if (swarmSweepTimer) {clearInterval(swarmSweepTimer);swarmSweepTimer=null;}
    swarmBoard?.close?.();
    leasePolicyCache.close();
    hotkeyDaemon?.close();
    cuaHud?.close();
    stateGc?.close();
    closeExecutorConnections();
    if (muxServer) {try {muxServer.close();} catch {} muxServer=null;}
    desktopLease.releaseAll('本机执行服务正在关闭');
    const closeErr=Object.assign(Error('本机执行服务正在关闭'),{name:'AbortError',code:'SERVER_CLOSING'});
    for (const waiter of dataAdmissionQueue.splice(0)) {
      if (!waiter.settled) {
        waiter.settled=true;
        waiter.signal?.removeEventListener('abort',waiter.onAbort);
        waiter.reject(closeErr);
      }
    }
    for (const ctl of active.values()) ctl.abort(closeErr);
    for (const ctl of controlActive.values()) ctl.abort(closeErr);
    let finished=false;
    let drainGraceTimer=null;
    const finish=()=>{
      if (finished) return;
      finished=true;
      finishCloseNow=null;
      clearTimeout(drainGraceTimer);
      closeWindowWorker();closeApplicationWorkers();browserWorkers.close();
      // Keep the shutdown deadline timer ref'd until finish() completes so Node does not
      // exit early and strand ProjectFolderHost / Python workers / Edge work-browser.
      const shutdownGuard=setTimeout(()=>{
        try {if(!transport.stdin.destroyed) transport.stdin.end();} catch {}
        process.exit(process.exitCode ?? 0);
      },5000);
      const shutdownWork=Promise.allSettled([
        Promise.resolve().then(()=>closeNative()),
        Promise.resolve().then(()=>work.close()),
        Promise.resolve().then(()=>watchEngine?.close())
      ]);
      void shutdownWork.finally(()=>{
        clearTimeout(shutdownGuard);
        try {if(!transport.stdin.destroyed) transport.stdin.end();} catch {}
        setTimeout(()=>process.exit(process.exitCode ?? 0),500).unref();
      });
    };
    finishCloseNow=finish;
    if (!active.size && !controlActive.size) finish();
    else drainGraceTimer=setTimeout(finish,2300);
  }
  const faultIsolator=createExecutorFaultIsolator({
    onFatal:(kind,err)=>{
      try {process.stderr.write(`[executor-server] fatal ${kind}: ${String(err?.stack || err?.message || err).slice(0,500)}\n`);} catch {}
      close(1);
    },
    isTransportBroken:()=>Boolean(transport.killed || transport.exitCode!==null || transport.stdin.destroyed)
  });

  async function dispatchTask(task,reply,{fromAclTransport=false}={}) {
    ensureServicesStarted();
    const id=typeof task.id==='string' && task.id ? task.id : task.req_id;
    const {method,args}=task;
    if (typeof id!=='string' || !/^[a-zA-Z0-9._-]{1,120}$/.test(id) || !args || typeof args!=='object' || Array.isArray(args)) {
      reply({ok:false,error:'本机请求格式无效'});return;
    }
    if (method==='mux_auth') {
      if (fromAclTransport && muxServer?.listening && process.env.GEMINI_OFFICE_DISABLE_PIPE_MUX!=='1') {
        reply({
          ok:true,
          mux_pipe:muxPipeName,
          mux_token:muxAuthToken,
          pid:process.pid,
          version:1,
          max_frame_bytes:MAX_PIPE_FRAME_BYTES
        });
      } else {
        reply({ok:false,mux_disabled:true,mux_pipe:null});
      }
      if (!draining) armIdle();
      return;
    }
    if (method==='cancel_rpc') {
      const pending=active.get(args.id) || controlActive.get(args.id);
      if (pending) pending.abort(Object.assign(Error('原调用已取消'),{name:'AbortError',code:'RPC_CANCELLED'}));
      else {
        const qIdx=dataAdmissionQueue.findIndex(w=>w.id===args.id);
        if (qIdx>=0) {
          const [w]=dataAdmissionQueue.splice(qIdx,1);
          if (!w.settled) {
            w.settled=true;
            w.signal?.removeEventListener('abort',w.onAbort);
            w.reject(Object.assign(Error('原调用已取消'),{name:'AbortError',code:'RPC_CANCELLED'}));
          }
        } else if (typeof args.id==='string' && cancelled.size<256) {
          cancelled.set(args.id,Date.now());
        }
      }
      reply({ok:true});return;
    }
    if (method==='heartbeat' || method==='health') {
      reply({
        ok:true,
        healthy:!closing,
        pid:process.pid,
        draining,
        active:active.size,
        control_active:controlActive.size,
        ts:Date.now()
      });
      if (!draining) armIdle();
      return;
    }
    if (method==='shutdown') {reply({ok:true,active:active.size,control_active:controlActive.size});setTimeout(close,120).unref();return;}
    if (method==='drain') {draining=true;reply({ok:true,draining,active:active.size,control_active:controlActive.size});armIdle();return;}
    if (method==='ping') {
      const policyState=await leasePolicyCache.read().catch(()=>null);
      reply({
        ok:true,pid:process.pid,
        version:buildInfo.version,
        build_hash:buildInfo.build_hash,
        started_at:startedAt,
        active:active.size,control_active:controlActive.size,
        active_watches:watchEngine?watchEngine.activeCount():0,draining,
        hotkey_daemon_ready:Boolean(hotkeyDaemon?.ready),
        mux_pipe:muxServer?.listening?muxPipeName:null,
        mux_authenticated:true,
        ...(policyState?{
          policy_mode:policyState.policy_mode,
          policy_v2:policyState.policy_v2,
          policy_overrides:policyState.policy_overrides,
          policy_corrupt:Boolean(policyState.policy_corrupt),
          autonomous_acknowledged_at:policyState.autonomous_acknowledged_at ?? null
        }:{}),
        stopped_runs_count:stoppedRuns.size,
        desktop_lease:desktopLease.status()
      });
      if (!draining) armIdle();
      return;
    }
    const meta=extractSessionMeta(args);
    const sessKey=sessionKeyFromMeta(meta);
    if(meta.run_id && runHydration)await runHydration;
    if (!CONTROL_PLANE_METHODS.has(method) && meta.run_id && stoppedRuns.has(meta.run_id) && !args.recover_only) {
      reply(runSoftStopReceipt({code:'RUN_SOFT_STOPPED'}));
      if (!draining) armIdle();
      return;
    }
    if (dataAdmissionQueue.some(waiter=>waiter.id===id)) {
      reply({ok:false,error:'本机执行已取消、繁忙或正在关闭'});return;
    }
    let admission=checkRpcAdmission({
      method,
      args,
      id,
      closing,
      draining,
      active,
      controlActive,
      cancelled,
      sessionKey:sessKey,
      sessionActiveCounts:activeSessionCounts
    });
    const ctl=new AbortController();
    const rpcTimeoutMs=resolveExecutorRpcTimeoutMs(task);
    const {execTimeoutMs}=deriveExecutorHopTimeouts(rpcTimeoutMs);
    const wireExtensions=Boolean(watchEngine && meta.browser_instance);
    const pausableDeadline=createPausableTimeoutSignal(ctl.signal,execTimeoutMs,{wireExtensions});
    const rpcSignal=pausableDeadline.signal;
    const wireReqId=typeof task.req_id==='string' && task.req_id ? task.req_id : id;
    if (!admission.allowed) {
      const queueable=admission.lane==='data' && (admission.reason==='active_cap' || admission.reason==='session_cap') &&
        dataAdmissionQueue.length<MAX_DATA_RPC_QUEUE;
      if (!queueable) {
        pausableDeadline.dispose();
        reply({ok:false,error:'本机执行已取消、繁忙或正在关闭'});return;
      }
      let extendTimer;
      pausableDeadline.pause();
      try {
        admission=await new Promise((resolveAdm,rejectAdm)=>{
          const waiter={
            id,
            method,
            args,
            sessionKey:sessKey,
            runId:meta.run_id || null,
            ctl,
            signal:rpcSignal,
            settled:false,
            resolve:check=>{pausableDeadline.resume();resolveAdm(check);},
            reject:rejectAdm,
            onAbort:null
          };
          waiter.onAbort=()=>{
            if (waiter.settled) return;
            waiter.settled=true;
            const idx=dataAdmissionQueue.indexOf(waiter);
            if (idx>=0) dataAdmissionQueue.splice(idx,1);
            rejectAdm(rpcSignal.reason || Object.assign(Error('原调用已取消'),{name:'AbortError',code:'RPC_CANCELLED'}));
          };
          if (rpcSignal.aborted) {waiter.onAbort();return;}
          rpcSignal.addEventListener('abort',waiter.onAbort,{once:true});
          dataAdmissionQueue.push(waiter);
          if (execTimeoutMs!==null && wireExtensions) {
            const extend=()=>{
              if (waiter.settled) return;
              const step=pausableDeadline.grantQueueExtension(DESKTOP_LEASE_EXTEND_MS);
              if (step<=0) return;
              watchEngine.broadcastEvent({event:'rpc_deadline_extend',req_id:wireReqId,
                browser_instance:meta.browser_instance,chat_session_id:meta.chat_session_id,
                run_id:meta.run_id || null,paused_ms:pausableDeadline.pausedMs,extend_ms:step});
            };
            extend();
            extendTimer=setInterval(extend,DESKTOP_LEASE_EXTEND_INTERVAL_MS);
            extendTimer.unref();
          }
        });
      } catch(err) {
        pausableDeadline.dispose();
        reply(runSoftStopReceipt(err,ctl.signal) || {ok:false,error:String(err?.message || '本机执行已取消、繁忙或正在关闭').slice(0,320)});
        return;
      } finally {
        clearInterval(extendTimer);
      }
    }
    for (const [key,at] of cancelled) if (Date.now()-at>60000) cancelled.delete(key);
    const laneMap=admission.lane==='control'?controlActive:active;
    clearTimeout(idle);
    if (!admission.reserved) {
      laneMap.set(id,ctl);
      if (admission.lane==='data') adjustActiveSessionCount(sessKey,1);
    }
    if(!CONTROL_PLANE_METHODS.has(method)&&meta.run_id&&!args.recover_only)requestRuns.set(id,meta.run_id);
    const rpcDeadlineCtx={
      deadlineCtl:pausableDeadline,
      reqId:wireReqId,
      browserInstance:meta.browser_instance || null,
      windowId:Number.isInteger(args.window_id) && args.window_id>=0?args.window_id:null,
      runId:meta.run_id || null,
      chatSessionId:meta.chat_session_id || null
    };
    return rpcDeadlineStorage.run(rpcDeadlineCtx,()=>faultIsolator.runInRpcContext({
      id,
      method,
      sessionKey:sessKey,
      runId:meta.run_id || null,
      ctl,
      reply
    },async replyOnce=>{
      try {
        if (admission.reserved && meta.run_id && stoppedRuns.has(meta.run_id) && !args.recover_only) {
          replyOnce(runSoftStopReceipt({code:'RUN_SOFT_STOPPED'}));
          return;
        }
        rpcSignal.throwIfAborted();
        if (pageOwner) {
          if (method==='work_review') replyOnce(await work.review(args,rpcSignal));
          else if (method==='work_page') replyOnce(await work.call(args,rpcSignal));
          else throw Error('工作页服务不支持此操作');
        } else if (method==='work_review') {
          replyOnce(await callExecutor('work_review',args,rpcSignal,true));
        } else if (method==='native_subscribe') {
          await watchEngine.restore().catch(()=>{});
          replyOnce(watchEngine.subscribe(args));
        } else if (method==='watch_start') {
          replyOnce(await executeWait({...args,action:'start'},rpcSignal,meta));
        } else if (method==='watch_status') {
          replyOnce(await executeWait({...args,action:'status'},rpcSignal,meta));
        } else if (method==='watch_cancel') {
          replyOnce(await executeWait({...args,action:'cancel'},rpcSignal,meta));
        } else if (method==='watch_extend') {
          replyOnce(await executeWait({...args,action:'extend'},rpcSignal,meta));
        } else if (method==='watch_list') {
          replyOnce(await executeWait({...args,action:'list'},rpcSignal,meta));
        } else if (method==='swarm_soft_stop_member') {
          const boardRes=await executeSwarmAction('soft_stop_member',args,rpcSignal,meta);
          replyOnce(await finishMemberSoftStop(boardRes,id));
        } else if (method==='swarm_respawn_member') {
          const boardRes=await executeSwarmAction('respawn_member',args,rpcSignal,meta);
          if (boardRes?.ok && boardRes.prev_run_id) {
            await retireSwarmRun(boardRes.prev_run_id,meta.browser_instance,
              {swarm_id:boardRes.swarm_id,worker_name:boardRes.name},id);
          }
          replyOnce(boardRes);
        } else if (SWARM_CONTROL_METHODS.has(method)) {
          replyOnce(await executeSwarmAction(method.slice(6),args,rpcSignal,meta));
        } else if (SUBAGENT_CONTROL_METHODS.has(method)) {
          ensureServicesStarted();
          replyOnce(await subagentManager.handleControl(method,args));
        } else if (method==='run_journal') {
          if (args.action==='get_host_image') {
            const refId=args.image_id || args.id;
            const auth=authorizeHostImage(refId,{...meta,...args});
            if (!auth.ok) {
              replyOnce({ok:false,phase:auth.error==='host_image_forbidden'?'forbidden':'not_found',error:auth.error});
            } else {
              const {storeBytes:_sb,access_token:_at,...safeImage}=auth.image;
              replyOnce({ok:true,image:safeImage});
            }
          } else {
            let journalArgs=args;
            if (args.action==='put_image' && !args.blob_ref && args.run_id) {
              const refId=args.image_id || args.image?.image_id || args.image?.id;
              const auth=authorizeHostImage(refId,{...meta,...args});
              if (!auth.ok && auth.error==='host_image_forbidden') {
                replyOnce({ok:false,phase:'forbidden',error:'host_image_forbidden'});
                return;
              }
              const hosted=auth.ok ? auth.image : null;
              if (hosted) {
                const parts=[];
                const text=hosted.data;
                for (let start=0;start<text.length;) {
                  let end=Math.min(start+245760,text.length);
                  if (end<text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
                  const part=text.slice(start,end);
                  const partSha=createHash('sha256').update(part,'utf8').digest('hex');
                  await runJournal.handle({action:'put_part',run_id:args.run_id,sha256:partSha,text:part});
                  parts.push(partSha);
                  start=end;
                }
                const blob_ref={v:1,parts,bytes:Buffer.byteLength(text,'utf8'),sha256:createHash('sha256').update(text,'utf8').digest('hex')};
                const {data:_hd,storeBytes:_sb,stored_at:_sa,access_token:_at,...hostedMeta}=hosted;
                journalArgs={...args,image:{...hostedMeta,...(args.image && typeof args.image==='object'?args.image:{}),id:hosted.id,image_id:hosted.id,mime:hosted.mime,bytes:hosted.bytes,sha256:hosted.sha256},blob_ref};
              }
            }
            const res=await runJournal.handle(journalArgs);
            const hudOwner=activeSessionRuns.get(sessKey);
            trackRunJournalSession(journalArgs,res);
            if(res.ok&&!res.stale && (journalArgs.action!=='close' || !hudOwner || hudOwner===journalArgs.run_id)){
              cuaHud?.onRunJournal(journalArgs,res);
            }
            replyOnce(res);
          }
        } else if (method==='turn_telemetry') {
          const recorded=await appendTurnTelemetry(args).catch(()=>null);
          replyOnce(recorded ? {ok:true,recorded:true,entry:recorded} : {ok:false,error:'telemetry_write_failed'});
        } else if (method==='capsule_save') {
          replyOnce(await runJournal.capsuleSave(args));
        } else if (method==='capsule_load') {
          replyOnce(await runJournal.capsuleLoad(args));
        } else if (method==='workspace_registry') {
          if (typeof args?.action==='string' && SUBAGENT_CONTROL_METHODS.has(args.action)) {
            ensureServicesStarted();
            replyOnce(await subagentManager.handleControl(args.action,args));
          } else {
            replyOnce(await workspaceRegistry.handle(args));
          }
        } else if (method==='reload_extension') {
          const deliveredClients=watchEngine?.eventClientCount?.() ?? 0;
          if (deliveredClients>0 && watchEngine?.broadcastEvent) {
            watchEngine.broadcastEvent({
              event:'reload_extension',
              version:typeof args.version==='string'?args.version.trim().slice(0,48):'',
              update_request:typeof args.update_request==='string' && /^[a-f0-9]{32}$/.test(args.update_request)?args.update_request:'',
              browser_brand:typeof args.browser_brand==='string'?args.browser_brand.trim().toLowerCase().slice(0,24):'',
              reason:typeof args.reason==='string'?args.reason.slice(0,80):'update',
              ts:Date.now()
            });
          }
          replyOnce({ok:true,event:'reload_extension',delivered_clients:deliveredClients});
        } else if (method==='soft_stop_run') {
          const targetRunId=typeof args.run_id==='string' ? args.run_id.trim().slice(0,128) : '';
          if (!targetRunId) {
            replyOnce({ok:false,error:'缺少 run_id'});
          } else {
            const shouldStop=args.stopped!==false;
            const reason=typeof args.reason==='string' && args.reason.trim() ? args.reason.trim().slice(0,80) : 'user_soft_stop';
            const hudKey=typeof args.session_key==='string' && args.session_key.trim()
              ? args.session_key.trim()
              : (meta.chat_session_id && meta.chat_session_id!=='default' ? meta.chat_session_id : null);
            const options={
              stopped:shouldStop,
              reason,
              sessionKey:hudKey,
              sessionKeys:Array.isArray(args.alias_session_keys)?args.alias_session_keys:[],
              browserInstance:meta.browser_instance || null,
              excludeReqId:id
            };
            if(args.run_owner){
              replyOnce(await runJournal.withRunLock(targetRunId,async()=>{
                const owned=await runJournal.checkOwner(targetRunId,args.run_owner);
                if(!owned.ok)return owned;
                if(!shouldStop && await runJournal.isClosed(targetRunId))return {ok:false,closed:true,error:'run_closed'};
                return {ok:true,...await applySingleRunSoftStop(targetRunId,options)};
              }));
            }else{
              replyOnce({ok:true,...await applySingleRunSoftStop(targetRunId,options)});
            }
          }
        } else if (method==='get_policy_v2') {
          const policy=await readRuntimePolicyV2(policyDir);
          replyOnce({
            ok:true,
            policy_v2:policy,
            policy_mode:policy.mode,
            policy_overrides:policy.overrides,
            policy_corrupt:Boolean(policy.corrupt),
            ...(policy.corrupt_reason?{corrupt_reason:policy.corrupt_reason}:{}),
            access_mode:policy.mode==='supervised'?'full':policy.mode,
            autonomous_acknowledged_at:policy.autonomous_acknowledged_at ?? null
          });
        } else if (method==='set_policy_v2') {
          const updated=await writeRuntimePolicyV2(policyDir,{
            ...args,
            updated_by:typeof args.updated_by==='string' && args.updated_by.trim() ? args.updated_by.trim() : 'executor_rpc'
          });
          leasePolicyCache.invalidate();
          cuaHud?.onModeChanged(updated.mode);
          void broadcastStopStateChange('set_policy_v2');
          replyOnce({
            ok:true,
            policy_v2:updated,
            policy_mode:updated.mode,
            policy_overrides:updated.overrides,
            policy_corrupt:false,
            access_mode:updated.mode==='supervised'?'full':updated.mode,
            autonomous_acknowledged_at:updated.autonomous_acknowledged_at ?? null
          });
        } else if (method==='repair_policy') {
          const repaired=await repairRuntimePolicyV2(policyDir,{
            ...args,
            updated_by:typeof args.updated_by==='string' && args.updated_by.trim() ? args.updated_by.trim() : 'repair_rpc'
          });
          leasePolicyCache.invalidate();
          cuaHud?.onModeChanged(repaired.mode);
          void broadcastStopStateChange('repair_policy');
          replyOnce({
            ok:true,
            repaired:true,
            policy_v2:repaired,
            policy_mode:repaired.mode,
            policy_overrides:repaired.overrides,
            policy_corrupt:false,
            access_mode:repaired.mode==='supervised'?'full':repaired.mode,
            autonomous_acknowledged_at:repaired.autonomous_acknowledged_at ?? null,
            ...(repaired.backup_path?{backup_path:repaired.backup_path}:{})
          });
        } else if (method==='cua_hud') {
          const action=String(args.action || 'status').trim().toLowerCase();
          const browserInst=meta.browser_instance || normalizeTabBrowserInstance(args.browser_instance ?? args.browserInstance);
          let rawKey=null;
          if (args.session_key!=null && String(args.session_key).trim()) {
            const skStr=String(args.session_key).trim();
            const bareTab=/^tab:([^:]+)$/.exec(skStr);
            rawKey=(bareTab && browserInst)?tabOwnerKey(bareTab[1],browserInst):skStr;
          } else if (args.chat_tab_id!=null) {
            rawKey=tabOwnerKey(args.chat_tab_id,browserInst);
          } else if (meta.chat_session_id!=='default') {
            rawKey=meta.chat_session_id;
          }
          if (action==='keepalive') {
            replyOnce(cuaHud?cuaHud.keepalive(rawKey,args.target_hwnd,browserInst):{ok:true,active:false});
          } else if (action==='release') {
            replyOnce(cuaHud?cuaHud.release(rawKey,args.reason || 'extension_release',browserInst):{ok:true,visible:false});
          } else if (action==='status') {
            replyOnce(cuaHud?cuaHud.status():{ok:true,visible:false});
          } else {
            replyOnce({ok:false,error:'未知 cua_hud 操作'});
          }
        } else if (method==='window_review') {
          await hotkeyDaemon?.waitInitialReady();
          const reviewArgs={
            ...args,
            _chat_session_id:meta.chat_session_id,
            ...(meta.browser_instance?{_browser_instance:meta.browser_instance}:{}),
            ...(meta.run_id?{_run_id:meta.run_id}:{})
          };
          const reviewBuckets=resolveDesktopLeaseBuckets('window_review',reviewArgs);
          if (reviewBuckets) {
            trackForegroundTask(ctl,meta);
            const {value,lease}=await desktopLease.run('Window.review.'+reviewArgs.decision,meta,rpcSignal,
              leaseObj=>{
                const skipFocusRestore=Boolean(leaseObj?.skip_focus_restore || leaseObj?._skip_focus_restore || desktopLease.hasForegroundWaiters());
                return withCuaHud('window_review',reviewArgs,meta,()=>reviewWindowLocal({
                  ...reviewArgs,
                  _lease_id:leaseObj.lease_id,
                  _node_leased:true,
                  _held_leases:[...(leaseObj.buckets || [leaseObj.bucket])],
                  ...(skipFocusRestore?{_skip_focus_restore:true}:{})
                },rpcSignal));
              },ctl,reviewBuckets);
            replyOnce(attachLeaseReceipt(value,lease));
          } else {
            if (reviewArgs.decision==='cancel') cuaHud?.release(sessionKeyFromMeta(meta),'window_review_cancel');
            replyOnce(await reviewWindowLocal(reviewArgs,rpcSignal));
          }
        } else if (['native_catalog','native_call','native_chunk','native_media','native_archive_receipt','execute_wave'].includes(method)) {
          const {baseline_paths:explicitBaselinePaths,...cleanNativeArgs}=args;
          const fairQueueKey=resolveFairQueueKey(meta,cleanNativeArgs);
          let baselinePaths=[];
          let beforeBaseline=null;
          const baselineRoot=cleanNativeArgs?.arguments?.project_root || cleanNativeArgs?.session?.project_root || null;
          if (method==='native_call') {
            baselinePaths=extractBaselineCandidatePaths(cleanNativeArgs?.name,cleanNativeArgs?.arguments,explicitBaselinePaths);
            if (baselinePaths.length>0) {
              beforeBaseline=await captureFileBaselines(baselinePaths,{projectRoot:baselineRoot,maxHashBytes:-1}).catch(()=>null);
            }
          }
          rpcSignal.throwIfAborted();
          const now=Date.now();
          const remaining=pausableDeadline.remainingMs;
          const gatewayTimeoutMs=remaining===null?null:Math.min(remaining,Math.max(MIN_RPC_TIMEOUT_MS,remaining-GATEWAY_HOP_MARGIN_MS));
          const creditedPause=wireExtensions?pausableDeadline.creditedPauseMs:0;
          const deadline=resolveGatewayForwardDeadlineMs(task,gatewayTimeoutMs,now,creditedPause);
          if (deadline!==null && deadline<=now) throw Error('本机请求已超时');
          const callArgs={...cleanNativeArgs,
            ...(deadline!==null?{timeout_ms:deadline-now,deadline_ms:deadline}:{}),
            ...(fairQueueKey && !cleanNativeArgs.queue_key && !cleanNativeArgs.queueKey?{queue_key:fairQueueKey}:{})};
          const nativeReply=await nativeRequest(method,callArgs,rpcSignal);
          if (nativeReply?.ok===false) {
            const stopped=runSoftStopReceipt(nativeReply,ctl.signal);
            if (stopped) {replyOnce(stopped);return;}
          }
          if (method==='native_call' && nativeReply && typeof nativeReply==='object') {
            harvestReplyImagesToHostStore(nativeReply,meta);
            if(beforeBaseline)await attachFileBaseline(nativeReply,beforeBaseline,{
              projectRoot:baselineRoot,toolName:cleanNativeArgs.name,recoverOnly:cleanNativeArgs.recover_only
            }).catch(()=>{});
          } else if (method==='execute_wave' && Array.isArray(nativeReply?.results)) {
            for (const item of nativeReply.results) {
              harvestReplyImagesToHostStore(item?.result,meta);
            }
          }
          replyOnce(nativeReply);
        } else if (method==='window') {
          replyOnce(await executeWindow(args,rpcSignal,meta,ctl));
        } else if (method==='window_continuation') {
          await hotkeyDaemon?.waitInitialReady();
          const contArgs={
            ...args,
            _chat_session_id:meta.chat_session_id,
            ...(meta.browser_instance?{_browser_instance:meta.browser_instance}:{})
          };
          const contBuckets=resolveDesktopLeaseBuckets('window_continuation',contArgs);
          trackForegroundTask(ctl,meta);
          const {value,lease}=await desktopLease.run('Window.continue',meta,rpcSignal,
            leaseObj=>{
              const skipFocusRestore=Boolean(leaseObj?.skip_focus_restore || leaseObj?._skip_focus_restore || desktopLease.hasForegroundWaiters());
              return withCuaHud('window_continuation',contArgs,meta,()=>continueWindowLocal({
                ...contArgs,
                _lease_id:leaseObj.lease_id,
                _node_leased:true,
                _held_leases:[...(leaseObj.buckets || [leaseObj.bucket])],
                ...(skipFocusRestore?{_skip_focus_restore:true}:{})
              },rpcSignal));
            },ctl,contBuckets);
          replyOnce(attachLeaseReceipt(value,lease));
        } else if (method==='application') {
          replyOnce(await executeApplication(args,rpcSignal,meta,ctl));
        } else if (method==='media') {
          if (!['Screen','Clipboard'].includes(args.tool)) throw Error('未知媒体工具');
          replyOnce(await executeMedia(args.tool,args,rpcSignal,meta,ctl));
        } else if (method==='control') {
          replyOnce(await executeControl(args,rpcSignal,meta));
        } else if (method==='browser') {
          replyOnce(await browserCall(args,rpcSignal,meta));
        } else if (method==='browser_workflow') {
          const grouped=Array.isArray(args.values);
          const stateBase=process.env.GEMINI_OFFICE_STATE || fileURLToPath(new URL('../office-jobs/',import.meta.url));
          const fairWorkflowKey=resolveFairQueueKey(meta,args);
          try {
            replyOnce(await browserWorkers.call(
              method,
              {...args,_executor_request:grouped?id:undefined},
              rpcSignal,
              rpcSignal,
              fairWorkflowKey ? {queueKey:fairWorkflowKey} : undefined
            ));
          }
          finally {if (grouped) await unlink(join(stateBase,'.rpc-cancellations',id)).catch(()=>{});}
        } else {
          replyOnce({ok:false,error:'未知本机执行操作'});
        }
      } catch(error) {replyOnce(runSoftStopReceipt(error,ctl.signal) || {ok:false,error:String(error.message || error).slice(0,320)});}
      finally {
        pausableDeadline.dispose();
        foregroundTasks.delete(ctl);laneMap.delete(id);requestRuns.delete(id);
        if (admission.lane==='data') {
          adjustActiveSessionCount(sessKey,-1);
          drainDataAdmissionQueue();
        }
        if (closing && !active.size && !controlActive.size) finishCloseNow?.();
        else armIdle();
      }
    }));
  }
  async function handle(message) {
    if (message.ready) {ensureServicesStarted();armIdle();return;}
    ensureServicesStarted();
    const {id:transportId,task}=message;
    if (typeof transportId!=='string' || !task) return;
    const reqId=typeof task.req_id==='string' && task.req_id ? task.req_id : task.id;
    const reply=result=>{
      if (transport.stdin.destroyed) return;
      try {
        transport.stdin.write(frame({id:transportId,reply:{id:task.id,req_id:reqId,result}}));
      } catch(err) {
        try {
          transport.stdin.write(frame({id:transportId,reply:{id:task.id,req_id:reqId,result:{
            ok:false,error:String(err.message || '本机执行回执超出传输容量').slice(0,240)
          }}}));
        } catch {}
      }
    };
    return dispatchTask(task,reply,{fromAclTransport:true});
  }
  readFrames(transport.stdout,msg=>{
    void handle(msg).catch(err=>faultIsolator.handleFault('transportDispatch',err));
  },()=>close());
  transport.stdin.on('error',()=>close());
  transport.once('error',()=>close());
  transport.once('close',()=>{close();closeWindowWorker();closeApplicationWorkers();browserWorkers.close();});
  process.once('SIGTERM',()=>close());
  process.once('SIGINT',()=>close());
  process.on('uncaughtException',err=>{faultIsolator.handleFault('uncaughtException',err);});
  process.on('unhandledRejection',err=>{faultIsolator.handleFault('unhandledRejection',err);});
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  await startExecutorServer();
}
