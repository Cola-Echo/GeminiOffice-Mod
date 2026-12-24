import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {frame,nativeHost} from './executor-client.mjs';

export const DEFAULT_HUD_TEXT='AI正在控制电脑';
export const DEFAULT_STICKY_MS=1500;
export const DEFAULT_STANDALONE_STICKY_MS=1500;
export const DEFAULT_HEARTBEAT_MS=8000;
export const DEFAULT_TTL_MS=25000;

export const TERMINAL_OR_PAUSED_JOURNAL_PHASES=new Set([
  'completed','answered','closed','stopped','cancelled','failed',
  'waiting_user','waiting_external','cooldown'
]);

const IMMEDIATE_HIDE_STATES=new Set([
  'user_takeover','focus_changed','desktop_locked','user_busy',
  'waiting_for_foreground','cancelled','stopped','desktop_stopped',
  'needs_user_login','needs_financial_confirmation','needs_destructive_confirmation'
]);

const IMMEDIATE_HIDE_RE=/user_takeover|focus_changed|desktop_locked|user_busy|waiting_for_foreground|desktop_stopped|Ctrl\+Alt\+Shift\+Backspace|READ_ONLY|电脑权限为只读|桌面操作已急停|桌面操作已由|本次前台控制已释放|原调用已取消|本机请求已取消|本机执行服务正在关闭|桌面排队操作已取消|桌面操作已停止或权限已更改|权限已更改或桌面已急停|control_release|cancelled|aborted/i;
const GLOBAL_HIDE_RE=/desktop_stopped|Ctrl\+Alt\+Shift\+Backspace|READ_ONLY|电脑权限为只读|桌面操作已急停|桌面操作已由|本机执行服务正在关闭|桌面操作已停止或权限已更改|权限已更改或桌面已急停/i;
const ABORT_ERROR_CODES=new Set(['ABORT_ERR','CONTROL_RELEASED','RPC_CANCELLED']);

// P1-40 / 2.3: Strictly distinguish active desktop control from read-only observation.
// Pure read-only Window(snapshot) and read-only Screen captures NEVER display an intrusive HUD.
export function shouldShowHud(opKind,args={}) {
  if (!args || typeof args!=='object') args={};
  if (opKind==='window') {
    return ['act','restore','run_plan'].includes(args.action);
  }
  if (opKind==='window_continuation') return true;
  if (opKind==='window_review') {
    return ['open','continue'].includes(args.decision);
  }
  if (opKind==='application') {
    return ['launch','launch_executable','switch','open_target','resize'].includes(args.mode ?? 'launch');
  }
  if (opKind==='media') {
    if (args.tool==='Clipboard') return ['write','restore'].includes(args.action);
    if (args.tool==='Screen') {
      return args.copy_to_clipboard===true;
    }
    return false;
  }
  if (opKind==='office.open_output') return true;
  return false;
}

export function shouldHideImmediately(result,error=null) {
  if (error) {
    const msg=String(error.message || error);
    if (IMMEDIATE_HIDE_RE.test(msg) || error.name==='AbortError' || ABORT_ERROR_CODES.has(error.code)) {
      return {hide:true,global:GLOBAL_HIDE_RE.test(msg),reason:'error_trigger'};
    }
  }
  if (!result || typeof result!=='object') return {hide:false,global:false,reason:null};
  if (result.cancelled===true) {
    return {hide:true,global:false,reason:'cancelled'};
  }
  if (result.review_id || result.snapshot?.review_id) {
    return {hide:true,global:false,reason:'review_pause'};
  }
  const fields=[result.status,result.phase,result.reason,result.intervention,result.snapshot?.status,result.snapshot?.phase];
  for (const val of fields) {
    if (typeof val==='string' && IMMEDIATE_HIDE_STATES.has(val)) {
      return {hide:true,global:val==='desktop_stopped',reason:val};
    }
  }
  const errText=[result.error,result.message,result.snapshot?.error].filter(v=>typeof v==='string').join(' ');
  if (errText && IMMEDIATE_HIDE_RE.test(errText)) {
    return {hide:true,global:GLOBAL_HIDE_RE.test(errText),reason:'result_trigger'};
  }
  return {hide:false,global:false,reason:null};
}

export function extractHudLabel(args=null) {
  if (!args || typeof args!=='object') return DEFAULT_HUD_TEXT;
  const direct=typeof args.hud_label==='string'?args.hud_label.trim()
    :(typeof args.step_label==='string'?args.step_label.trim():'');
  if (direct) return direct.slice(0,72);
  const app=typeof args.app==='string'?args.app.trim():'';
  const step=typeof args.step==='string'?args.step.trim():'';
  if (app || step) {
    return ('AI 操作中'+(app?' · '+app:'')+(step?' · '+step:'')).slice(0,72);
  }
  return DEFAULT_HUD_TEXT;
}

export function extractTargetHwnd(source) {
  if (!source || typeof source!=='object') return 0;
  const candidates=[source.hwnd,source.target_hwnd,source.window?.hwnd,source.snapshot?.hwnd];
  for (const c of candidates) {
    if (Number.isSafeInteger(c) && c>0) return c;
  }
  return 0;
}

export function normalizeTabBrowserInstance(browserInstance) {
  if (typeof browserInstance!=='string') return null;
  const trimmed=browserInstance.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(trimmed)) return trimmed;
  if (/^[a-z0-9][a-z0-9._-]{1,95}$/i.test(trimmed)) return trimmed;
  return null;
}

export function tabOwnerKey(tabId,browserInstance=null) {
  const id=Number.isInteger(tabId)
    ? String(tabId)
    : (typeof tabId==='string' && tabId.trim() ? tabId.trim().slice(0,64) : '');
  if (!id) return null;
  const inst=normalizeTabBrowserInstance(browserInstance) || 'default';
  return `tab:${inst}:${id}`;
}

function upgradeTabSessionKey(rawKey,browserInstance=null) {
  const key=typeof rawKey==='string'?rawKey.trim():'';
  if (!key) return key;
  const inst=normalizeTabBrowserInstance(browserInstance);
  const threePart=/^tab:([^:]+):(.+)$/.exec(key);
  if (threePart) {
    if (threePart[1].toLowerCase()==='default' && inst) {
      return `tab:${inst}:${threePart[2]}`;
    }
    return `tab:${threePart[1].toLowerCase()}:${threePart[2]}`;
  }
  const twoPart=/^tab:([^:]+)$/.exec(key);
  if (twoPart && inst) {
    return tabOwnerKey(twoPart[1],inst);
  }
  return key;
}

export function sessionKeyFromMeta(meta=null) {
  if (!meta || typeof meta!=='object') return 'standalone';
  const inst=normalizeTabBrowserInstance(meta.browser_instance ?? meta.browserInstance);
  if (typeof meta.chat_session_id==='string' && meta.chat_session_id.trim() && meta.chat_session_id!=='default') {
    return upgradeTabSessionKey(meta.chat_session_id.trim(),inst);
  }
  const tabKey=tabOwnerKey(meta.chat_tab_id,inst);
  if (tabKey) return tabKey;
  return 'standalone';
}

export function createCuaHudController({
  runtimeDir=fileURLToPath(new URL('../',import.meta.url)),
  hostPath=null,
  spawnImpl=spawn,
  now=()=>Date.now(),
  stickyMs=DEFAULT_STICKY_MS,
  standaloneStickyMs=DEFAULT_STANDALONE_STICKY_MS,
  heartbeatMs=DEFAULT_HEARTBEAT_MS,
  ttlMs=DEFAULT_TTL_MS,
  stopFile=null,
  stopFileExists=null,
  isReadOnly=null,
  enabled=process.platform==='win32'
}={}) {
  const resolvedStopFile=stopFile || join(runtimeDir,'desktop-stop.txt');
  const checkStopFile=typeof stopFileExists==='function'
    ? stopFileExists
    : ()=>{try {return existsSync(resolvedStopFile);} catch {return false;}};

  let nextOpSeq=0;
  let hideGeneration=0;
  let readonlyMode=false;
  const inFlight=new Map(); // opId -> { sessionKey, targetHwnd, label, opKind, gen, released, startedAt }
  const stickySessions=new Map(); // sessionKey -> { expiresAt, targetHwnd, label, timer }
  const queuedLeases=new Map(); // leaseId -> { lease_id, sessionKey, bucket, position, holder_label, op, targetHwnd, queuedAt }
  const sessionStates=new Map(); // sessionKey -> { sessionKey, state, targetHwnd, text, queueInfo, updatedAt }
  const runToSession=new Map(); // run_id -> sessionKey

  let child=null;
  let spawning=null;
  let visible=false;
  let currentTargetHwnd=0;
  let currentText=DEFAULT_HUD_TEXT;
  let heartbeatTimer=null;
  let closed=false;
  let pendingCommand=null;

  function formatQueueLabel(q) {
    const pos=Number.isInteger(q?.position) && q.position>0 ? q.position : 1;
    const holder=typeof q?.holder_label==='string' && q.holder_label.trim() ? q.holder_label.trim().slice(0,24) : '';
    const base=`桌面排队中 · 第 ${pos} 位`;
    return (holder ? `${base}（等待 ${holder}）` : base).slice(0,72);
  }

  function rebuildSessionStates() {
    sessionStates.clear();
    for (const [sessionKey,entry] of stickySessions) {
      sessionStates.set(sessionKey,{
        sessionKey,
        state:'sticky',
        targetHwnd:entry.targetHwnd || 0,
        text:entry.label || DEFAULT_HUD_TEXT,
        queueInfo:null,
        updatedAt:entry.expiresAt || now()
      });
    }
    for (const q of queuedLeases.values()) {
      const prev=sessionStates.get(q.sessionKey);
      sessionStates.set(q.sessionKey,{
        sessionKey:q.sessionKey,
        state:'queued',
        targetHwnd:q.targetHwnd || prev?.targetHwnd || 0,
        text:formatQueueLabel(q),
        queueInfo:{
          lease_id:q.lease_id,
          bucket:q.bucket,
          position:q.position,
          holder_label:q.holder_label || null,
          op:q.op || null
        },
        updatedAt:q.queuedAt || now()
      });
    }
    for (const entry of inFlight.values()) {
      if (entry.released) continue;
      sessionStates.set(entry.sessionKey,{
        sessionKey:entry.sessionKey,
        state:'active',
        targetHwnd:entry.targetHwnd || 0,
        text:entry.label || DEFAULT_HUD_TEXT,
        queueInfo:null,
        updatedAt:entry.startedAt || now()
      });
    }
  }

  function checkReadOnly() {
    if (readonlyMode) return true;
    if (typeof isReadOnly==='function') {
      try {return Boolean(isReadOnly());} catch {return false;}
    }
    return false;
  }

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer=null;
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer || closed) return;
    heartbeatTimer=setInterval(()=>{
      if (!visible || closed) {clearHeartbeat();return;}
      if (checkStopFile()) {
        hideAll('stop_file');
        return;
      }
      sendCommand({op:'heartbeat',text:currentText,target_hwnd:currentTargetHwnd,ttl_ms:ttlMs});
    },heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function writeToChild(proc,payload) {
    if (!proc || !proc.stdin || proc.stdin.destroyed || proc.killed) return false;
    try {
      proc.stdin.write(frame(payload));
      return true;
    } catch {
      return false;
    }
  }

  async function ensureChild() {
    if (closed || !enabled) return null;
    if (child && !child.killed && child.exitCode===null && !child.stdin?.destroyed) return child;
    if (spawning) return spawning;
    spawning=(async()=>{
      try {
        const exe=typeof hostPath==='function'
          ? await hostPath()
          : (hostPath || await nativeHost(join(runtimeDir,'office')));
        if (closed || !exe) return null;
        const proc=spawnImpl(
          exe,
          ['--cua-hud','--parent-pid='+process.pid,'--stop-file='+resolvedStopFile],
          {stdio:['pipe','pipe','ignore'],windowsHide:true}
        );
        child=proc;
        proc.stdin?.on('error',()=>{});
        proc.stdout?.on('error',()=>{});
        proc.stdout?.resume?.();
        const detach=()=>{
          if (child===proc) {
            child=null;
            // P1-40: Reset visible & currentTargetHwnd when child crashes/exits so the next
            // active CUA op cleanly respawns and displays the HUD instead of staying stuck.
            visible=false;
            currentTargetHwnd=0;
            clearHeartbeat();
          }
        };
        proc.once('error',detach);
        proc.once('exit',detach);
        proc.once('close',detach);
        if (pendingCommand) {
          const cmd=pendingCommand;
          pendingCommand=null;
          writeToChild(proc,cmd);
        }
        return proc;
      } catch {
        return null;
      } finally {
        spawning=null;
      }
    })();
    return spawning;
  }

  function sendCommand(payload) {
    if (closed || !enabled) return;
    if (child && !child.killed && child.exitCode===null && !child.stdin?.destroyed) {
      if (writeToChild(child,payload)) return;
    }
    if (payload.op==='hide' || payload.op==='shutdown') {
      pendingCommand=null;
      return;
    }
    pendingCommand=payload;
    void ensureChild();
  }

  function activeTargetHwnd() {
    for (const entry of inFlight.values()) {
      if (!entry.released && entry.targetHwnd>0) return entry.targetHwnd;
    }
    for (const q of queuedLeases.values()) {
      if (q.targetHwnd>0) return q.targetHwnd;
    }
    for (const entry of stickySessions.values()) {
      if (entry.targetHwnd>0) return entry.targetHwnd;
    }
    return 0;
  }

  function activeHudText() {
    let baseText=DEFAULT_HUD_TEXT;
    let hasActive=false;
    for (const entry of inFlight.values()) {
      if (entry.released) continue;
      hasActive=true;
      if (entry.label && entry.label!==DEFAULT_HUD_TEXT) {
        baseText=entry.label;
        break;
      }
    }
    if (queuedLeases.size>0) {
      if (hasActive) {
        return `${baseText} · 另有 ${queuedLeases.size} 项排队中`.slice(0,72);
      }
      const firstQ=queuedLeases.values().next().value;
      if (firstQ) return formatQueueLabel(firstQ);
    }
    if (!hasActive) {
      for (const entry of stickySessions.values()) {
        if (entry.label && entry.label!==DEFAULT_HUD_TEXT) return entry.label;
      }
    }
    return baseText;
  }

  function syncVisibility(reason='sync') {
    if (closed || !enabled) return;
    if (checkStopFile()) {
      hideAll('stop_file');
      return;
    }
    rebuildSessionStates();
    const shouldBeVisible=inFlight.size>0 || queuedLeases.size>0 || stickySessions.size>0;
    const nextHwnd=activeTargetHwnd();
    const nextText=activeHudText();
    if (shouldBeVisible) {
      const targetChanged=nextHwnd!==currentTargetHwnd;
      const textChanged=nextText!==currentText;
      currentTargetHwnd=nextHwnd;
      currentText=nextText;
      if (!visible || targetChanged || textChanged) {
        visible=true;
        sendCommand({
          op:'show',
          text:currentText,
          target_hwnd:currentTargetHwnd,
          ttl_ms:ttlMs
        });
        startHeartbeat();
      }
    } else {
      currentTargetHwnd=0;
      currentText=DEFAULT_HUD_TEXT;
      if (visible) {
        visible=false;
        clearHeartbeat();
        sendCommand({op:'hide',reason});
      } else {
        pendingCommand=null;
      }
    }
  }

  function clearStickySession(sessionKey) {
    const entry=stickySessions.get(sessionKey);
    if (!entry) return false;
    clearTimeout(entry.timer);
    stickySessions.delete(sessionKey);
    return true;
  }

  function clearQueuedForSession(sessionKey) {
    let removed=false;
    for (const [lid,q] of queuedLeases) {
      if (q.sessionKey===sessionKey) {
        queuedLeases.delete(lid);
        removed=true;
      }
    }
    return removed;
  }

  function armStickySession(sessionKey,targetHwnd,durationMs,label=DEFAULT_HUD_TEXT) {
    clearStickySession(sessionKey);
    const ms=Math.max(100,durationMs);
    const timer=setTimeout(()=>{
      const cur=stickySessions.get(sessionKey);
      if (cur && cur.timer===timer) {
        stickySessions.delete(sessionKey);
        syncVisibility('sticky_expired');
      }
    },ms);
    timer.unref?.();
    stickySessions.set(sessionKey,{
      expiresAt:now()+ms,
      targetHwnd:targetHwnd || 0,
      label:label || DEFAULT_HUD_TEXT,
      timer
    });
  }

  function onLeaseQueued(info={}) {
    if (closed || !enabled || checkReadOnly()) return {ok:true,queued:queuedLeases.size};
    if (checkStopFile()) {
      hideAll('stop_file');
      return {ok:true,queued:0};
    }
    const sessionKey=sessionKeyFromMeta(info);
    const leaseId=typeof info.lease_id==='string' && info.lease_id.trim()
      ? info.lease_id.trim()
      : `${sessionKey}:${info.bucket || 'foreground_input'}`;
    const targetHwnd=extractTargetHwnd(info);
    queuedLeases.set(leaseId,{
      lease_id:leaseId,
      sessionKey,
      bucket:info.bucket || 'foreground_input',
      position:Number.isInteger(info.position) && info.position>0 ? info.position : 1,
      holder_label:info.holder_label || null,
      op:info.op || null,
      targetHwnd,
      queuedAt:now()
    });
    syncVisibility('lease_queued');
    return {ok:true,queued:queuedLeases.size,session_key:sessionKey};
  }

  function onLeaseAcquired(info={}) {
    if (closed || !enabled) return {ok:true,queued:queuedLeases.size};
    let removed=false;
    if (typeof info?.lease_id==='string' && info.lease_id.trim() && queuedLeases.delete(info.lease_id.trim())) {
      removed=true;
    } else if (info && typeof info==='object') {
      const sk=sessionKeyFromMeta(info);
      const bucket=info.bucket || null;
      for (const [lid,q] of queuedLeases) {
        if (q.sessionKey===sk && (!bucket || q.bucket===bucket)) {
          queuedLeases.delete(lid);
          removed=true;
        }
      }
    }
    if (removed) syncVisibility('lease_acquired');
    return {ok:true,queued:queuedLeases.size};
  }

  function onLeaseCleared(info={}) {
    return onLeaseAcquired(info);
  }

  function hideAll(reason='hide_all') {
    // P1-40: Bump monotonic hideGeneration and clear inFlight so in-flight updateTarget/finish
    // callbacks from superseded ops can NEVER resurrect the HUD after hideAll.
    hideGeneration++;
    for (const entry of inFlight.values()) entry.released=true;
    inFlight.clear();
    queuedLeases.clear();
    for (const entry of stickySessions.values()) clearTimeout(entry.timer);
    stickySessions.clear();
    sessionStates.clear();
    currentTargetHwnd=0;
    currentText=DEFAULT_HUD_TEXT;
    if (visible) {
      visible=false;
      clearHeartbeat();
      sendCommand({op:'hide',reason});
    } else {
      pendingCommand=null;
    }
  }

  function begin(opKind,args={},meta=null) {
    if (closed || !enabled || !shouldShowHud(opKind,args)) return null;
    if (checkReadOnly()) return null;
    if (checkStopFile()) {
      hideAll('stop_file');
      return null;
    }
    const opId=++nextOpSeq;
    const opGen=hideGeneration;
    const sessionKey=sessionKeyFromMeta(meta);
    const targetHwnd=extractTargetHwnd(args);
    const label=extractHudLabel(args);
    if (typeof args?.run_id==='string' && args.run_id) {
      runToSession.set(args.run_id,sessionKey);
      if (runToSession.size>128) runToSession.delete(runToSession.keys().next().value);
    }
    inFlight.set(opId,{opKind,sessionKey,targetHwnd,label,gen:opGen,released:false,startedAt:now()});
    syncVisibility('begin:'+opKind);

    let finished=false;
    return {
      updateTarget(hwnd) {
        if (finished || closed || opGen!==hideGeneration || !Number.isSafeInteger(hwnd) || hwnd<=0) return;
        const entry=inFlight.get(opId);
        if (entry && !entry.released && entry.gen===hideGeneration) {
          entry.targetHwnd=hwnd;
          syncVisibility('target_update');
        }
      },
      updateLabel(nextLabel) {
        if (finished || closed || opGen!==hideGeneration || typeof nextLabel!=='string' || !nextLabel.trim()) return;
        const entry=inFlight.get(opId);
        if (entry && !entry.released && entry.gen===hideGeneration) {
          entry.label=nextLabel.trim().slice(0,72);
          syncVisibility('label_update');
        }
      },
      finish(result=null,error=null) {
        if (finished) return;
        finished=true;
        const entry=inFlight.get(opId);
        inFlight.delete(opId);
        if (!entry || entry.released || closed || opGen!==hideGeneration) return;
        if (checkStopFile()) {
          hideAll('stop_file');
          return;
        }
        const immediate=shouldHideImmediately(result,error);
        if (immediate.hide) {
          if (immediate.global) {
            hideAll(immediate.reason || 'global_trigger');
          } else {
            clearStickySession(entry.sessionKey);
            clearQueuedForSession(entry.sessionKey);
            syncVisibility(immediate.reason || 'immediate_hide');
          }
          return;
        }
        const resultHwnd=extractTargetHwnd(result) || entry.targetHwnd;
        const grace=entry.sessionKey==='standalone'?standaloneStickyMs:stickyMs;
        armStickySession(entry.sessionKey,resultHwnd,grace,entry.label);
        syncVisibility('finish:'+opKind);
      }
    };
  }

  function matchSessionKeys(rawKey,browserInstance=null) {
    if (rawKey===null || rawKey===undefined) return [];
    const s=String(rawKey).trim();
    if (!s) return [];
    const inst=normalizeTabBrowserInstance(browserInstance);
    const threePart=/^tab:([^:]+):(.+)$/.exec(s);
    if (threePart) {
      const keyInst=threePart[1].toLowerCase();
      const tabId=threePart[2];
      if (keyInst==='default' && inst) {
        return [`tab:${inst}:${tabId}`];
      }
      if (keyInst!=='default') {
        return [`tab:${keyInst}:${tabId}`];
      }
      return [`tab:default:${tabId}`,`tab:${tabId}`,tabId];
    }
    const twoPart=/^tab:([^:]+)$/.exec(s);
    if (twoPart) {
      const tabId=twoPart[1];
      if (inst) return [`tab:${inst}:${tabId}`];
      return [s,`tab:default:${tabId}`,tabId];
    }
    if (/^\d+$/.test(s)) {
      if (inst) return [`tab:${inst}:${s}`];
      return [s,`tab:${s}`,`tab:default:${s}`];
    }
    return [s];
  }

  function keepalive(rawSessionKey,targetHwnd=0,browserInstance=null) {
    if (closed || !enabled || checkStopFile()) {
      if (checkStopFile()) hideAll('stop_file');
      return {ok:true,active:false};
    }
    const keys=matchSessionKeys(rawSessionKey,browserInstance);
    let matchedKey=null;
    for (const k of keys) {
      if (stickySessions.has(k)) {matchedKey=k;break;}
      for (const op of inFlight.values()) {
        if (op.sessionKey===k) {matchedKey=k;break;}
      }
      if (matchedKey) break;
    }
    // Strictly never activate a brand-new HUD from keepalive alone.
    if (!matchedKey) return {ok:true,active:false};
    const hwnd=Number.isSafeInteger(targetHwnd) && targetHwnd>0 ? targetHwnd : (stickySessions.get(matchedKey)?.targetHwnd || currentTargetHwnd);
    if (stickySessions.has(matchedKey)) {
      armStickySession(matchedKey,hwnd,matchedKey==='standalone'?standaloneStickyMs:stickyMs);
    }
    if (hwnd>0 && hwnd!==currentTargetHwnd) {
      currentTargetHwnd=hwnd;
      if (visible) sendCommand({op:'heartbeat',target_hwnd:currentTargetHwnd,ttl_ms:ttlMs});
    } else if (visible) {
      sendCommand({op:'heartbeat',text:currentText,target_hwnd:currentTargetHwnd,ttl_ms:ttlMs});
    }
    return {ok:true,active:true,session_key:matchedKey};
  }

  function release(rawSessionKey=null,reason='release',browserInstance=null) {
    if (closed) return {ok:true,visible:false};
    if (rawSessionKey==='all' || rawSessionKey==='*') {
      hideAll(reason);
      return {ok:true,visible,released:'all'};
    }
    if (!rawSessionKey) {
      rebuildSessionStates();
      if (sessionStates.size<=1) {
        const onlyKey=sessionStates.keys().next().value || null;
        if (!onlyKey) return {ok:true,visible:false,released:null};
        return release(onlyKey,reason,browserInstance);
      }
      // Multiple active sessions: unscoped release must NOT clobber sibling windows' HUDs.
      if (sessionStates.has('standalone')) {
        return release('standalone',reason,browserInstance);
      }
      return {ok:true,visible,released:null,skipped:'multi_session_unscoped'};
    }
    const keys=matchSessionKeys(rawSessionKey,browserInstance);
    const keySet=new Set(keys);
    let removed=false;
    for (const k of keys) {
      if (clearStickySession(k)) removed=true;
      if (clearQueuedForSession(k)) removed=true;
    }
    // Also mark & detach any in-flight ops owned by the released session so their
    // eventual finish() never re-arms an 18s sticky HUD (P1-40).
    for (const [opId,entry] of inFlight) {
      if (keySet.has(entry.sessionKey)) {
        entry.released=true;
        inFlight.delete(opId);
        removed=true;
      }
    }
    syncVisibility(reason);
    return {ok:true,visible,released:removed?keys[0]:null};
  }

  function onRunJournal(args={},result=null) {
    if (closed || !enabled || !args || typeof args!=='object') return;
    const runId=typeof args.run_id==='string'?args.run_id:null;
    const inst=normalizeTabBrowserInstance(args.browser_instance ?? args.browserInstance ?? result?.browser_instance ?? result?.manifest?.browser_instance);
    const explicitKey=(typeof args.chat_session_id==='string' && args.chat_session_id.trim() && args.chat_session_id!=='default')
      ? upgradeTabSessionKey(args.chat_session_id.trim(),inst)
      : tabOwnerKey(args.chat_tab_id,inst);
    if (runId && explicitKey) {
      runToSession.set(runId,explicitKey);
      if (runToSession.size>128) runToSession.delete(runToSession.keys().next().value);
    }
    const phase=args.phase || args.status || result?.manifest?.phase || null;
    const isTerminal=args.action==='close' || (typeof phase==='string' && TERMINAL_OR_PAUSED_JOURNAL_PHASES.has(phase));
    if (!isTerminal) return;

    const targetKey=explicitKey || (runId?runToSession.get(runId):null);
    if (runId) runToSession.delete(runId);
    if (targetKey) {
      release(targetKey,'run_journal:'+(phase || args.action),inst);
    } else if (!inst && stickySessions.size===1 && inFlight.size===0) {
      const onlyKey=stickySessions.keys().next().value;
      release(onlyKey,'run_journal:'+(phase || args.action));
    }
  }

  function onModeChanged(mode) {
    if (mode==='readonly' || mode==='read_only_validation') {
      readonlyMode=true;
      hideAll('mode_readonly');
    } else if (typeof mode==='string' && mode.trim()) {
      readonlyMode=false;
    }
  }

  function status() {
    rebuildSessionStates();
    return {
      ok:true,
      enabled,
      visible,
      text:currentText,
      in_flight:inFlight.size,
      queued_leases:queuedLeases.size,
      sticky_sessions:[...stickySessions.keys()],
      sessions:Object.fromEntries([...sessionStates.entries()].map(([k,v])=>[k,{...v}])),
      target_hwnd:currentTargetHwnd,
      hide_generation:hideGeneration,
      readonly_mode:readonlyMode,
      pid:child?.pid ?? null
    };
  }

  function close() {
    if (closed) return;
    closed=true;
    hideGeneration++;
    clearHeartbeat();
    for (const entry of stickySessions.values()) clearTimeout(entry.timer);
    stickySessions.clear();
    for (const entry of inFlight.values()) entry.released=true;
    inFlight.clear();
    queuedLeases.clear();
    sessionStates.clear();
    runToSession.clear();
    visible=false;
    currentTargetHwnd=0;
    currentText=DEFAULT_HUD_TEXT;
    pendingCommand=null;
    const proc=child;
    child=null;
    if (proc) {
      writeToChild(proc,{op:'shutdown'});
      try {proc.stdin?.end();} catch {}
      setTimeout(()=>{try {if (proc.exitCode===null) proc.kill();} catch {}},300).unref?.();
    }
  }

  return {
    begin,
    keepalive,
    release,
    hideAll,
    onLeaseQueued,
    onLeaseAcquired,
    onLeaseCleared,
    onRunJournal,
    onModeChanged,
    status,
    close
  };
}
