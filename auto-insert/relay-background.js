if (typeof importScripts==='function') importScripts('native-protocol.js','work-origin.js','browser-data.js','daily-native.js','daily-cdp.js','browser-review.js','browser-tools.js','business-native.js','business-bridge.js','history-background.js','context-background.js','notify-background.js');
// Wave 3 SW lifecycle feature flags (each independently toggleable via chrome.storage.local.goFeatureFlags or globalThis.__goFeatureFlags).
const swFeatureFlags={on_demand_helper_v3:true,silent_reload_v3:true};
function getSwFeatureFlag(name) {
  const override=globalThis.__goFeatureFlags;
  if (override && typeof override==='object' && Object.hasOwn(override,name)) {
    return override[name]!==false;
  }
  return swFeatureFlags[name]!==false;
}
function isOnDemandHelperV3() {return getSwFeatureFlag('on_demand_helper_v3');}
function isSilentReloadV3() {return getSwFeatureFlag('silent_reload_v3');}
function applySwFeatureFlags(raw) {
  if (!raw || typeof raw!=='object') return;
  if (Object.hasOwn(raw,'on_demand_helper_v3')) swFeatureFlags.on_demand_helper_v3=raw.on_demand_helper_v3!==false;
  if (Object.hasOwn(raw,'silent_reload_v3')) swFeatureFlags.silent_reload_v3=raw.silent_reload_v3!==false;
}
globalThis.geminiOfficeSwFlags=Object.freeze({
  onDemandHelper:isOnDemandHelperV3,
  silentReload:isSilentReloadV3,
  snapshot:()=>({on_demand_helper_v3:isOnDemandHelperV3(),silent_reload_v3:isSilentReloadV3()}),
  setForTest(patch){applySwFeatureFlags(patch);}
});
if (chrome.storage?.local?.get) {
  void Promise.resolve(chrome.storage.local.get('goFeatureFlags')).then(stored=>{
    if (stored?.goFeatureFlags) applySwFeatureFlags(stored.goFeatureFlags);
  }).catch(()=>{});
}
function wakeBusinessSmart(reset=false) {
  if (isOnDemandHelperV3() && typeof globalThis.geminiOfficeWakeBusinessOnDemand==='function') {
    return globalThis.geminiOfficeWakeBusinessOnDemand(reset);
  }
  if (typeof wakeBusiness==='function') return wakeBusiness(reset);
  return Promise.resolve(false);
}
let pendingCompanionAck;
function acknowledgeCompanion(){
  if(!pendingCompanionAck)pendingCompanionAck=sendCompanionAck().finally(()=>{pendingCompanionAck=null;});
  return pendingCompanionAck;
}
async function sendCompanionAck() {
  const manifest=chrome.runtime.getManifest(), version=manifest.version;
  const key='goOfficeUpdateTab', work='goOfficeUpdateWork';
  const stored=await chrome.storage.local.get([key,work,'goOfficeUpdateChallenge']);
  const tabId=stored[key], ch=stored.goOfficeUpdateChallenge;
  const page=chrome.runtime.getURL('apply-update.html');
  if (stored[work]!=null) {
    // Claim before opening anything. Worker startup and onInstalled may both fire.
    await chrome.storage.local.remove([key,work]);
    if (ch?.work!==true || ch.silent!==false || ch.extensionId!==chrome.runtime.id ||
        !/^[a-f0-9]{32}$/.test(ch.id||'') || ch.id!==stored[work] ||
        !Number.isSafeInteger(ch.at) || ch.at>Date.now() || Date.now()-ch.at>=60000 ||
        !Number.isInteger(tabId) || tabId<0 || ch.pageTabId!==tabId ||
        !Number.isInteger(ch.windowId) || ch.windowId<0) return;
    try {
      if (ch.version!==version || ch.build!==(manifest.version_name||'')) throw Error('目标构建未加载');
      const windowId=ch.windowId;
      const target=page+'?work=1&ack='+ch.id+'&resume='+ch.at;
      const original=await chrome.tabs.get(tabId).catch(()=>null);
      const href=original?.pendingUrl || original?.url || '';
      // With a sole tab, Chrome can keep the id but replace its document with
      // the built-in new tab page. Its URL is hidden without tabs permission.
      const solePlaceholder=ch.onlyTab===true && original?.windowId===windowId && !href &&
        chrome.runtime.getContexts && !(await chrome.runtime.getContexts({tabIds:[tabId]})).length;
      if (original && !solePlaceholder) {
        if (original.windowId!==windowId || href.split(/[?#]/,1)[0]!==page) throw Error('更新页已移动或离开');
        const params=new URL(href).searchParams;
        if (params.get('work')!=='1' || params.getAll('work').length!==1 ||
            params.getAll('silent').includes('1') || params.get('ack')!==ch.id ||
            params.getAll('ack').length!==1) throw Error('更新页请求已更改');
        await chrome.tabs.update(tabId,{url:target});
      } else {
        // Chrome may destroy its own updater during reload. Never use the focused window.
        const win=await chrome.windows.get(windowId);
        if (win?.id!==windowId || win.type!=='normal') throw Error('原浏览器窗口已关闭');
        const tabs=await chrome.tabs.query({windowId});
        if (solePlaceholder ? tabs.length!==1 || tabs[0].id!==tabId || tabs[0].url || tabs[0].pendingUrl :
            tabs.some(t=>t.id===tabId)) throw Error('无法确认原更新页状态');
        if (Date.now()-ch.at>=60000) throw Error('更新请求已过期');
        await chrome.tabs.create({windowId,url:target,active:true});
      }
      // The packaged page binds its actual tab id before requesting the native receipt.
    } catch (error) {
      console.warn('办公更新未完成',error);
      await chrome.action?.setTitle?.({title:'办公更新未完成，请重新打开办公快捷方式'});
      await chrome.action?.setBadgeText?.({text:'重试'});
    }
    return;
  }
  const tab=Number.isInteger(tabId)?await chrome.tabs.get(tabId).catch(()=>null):null;
  const href=tab?.pendingUrl || tab?.url || '';
  const receipt=await nativeOffice({operation:'companion_loaded',version});
  if (!receipt?.ok || !Number.isInteger(tabId)) return;
  await chrome.storage.local.remove(key);
  // Older updaters only saved a tab id. They can reuse their own page, never open one.
  if (href.split(/[?#]/,1)[0]!==page) return;
  const params=new URL(href).searchParams;
  if (params.get('work')!=='1' || params.getAll('silent').includes('1')) return;
  if (params.has('ack') && (ch?.silent===true || ch?.id!==params.get('ack') || ch.version!==version ||
      ch.pageTabId!==tabId || !Number.isSafeInteger(ch.at) || ch.at>Date.now() || Date.now()-ch.at>=60000)) return;
  const live=await chrome.tabs.get(tabId).catch(()=>null);
  if (live?.windowId===tab.windowId && (live?.pendingUrl || live?.url)===href)
    await chrome.tabs.update(tabId,{url:'https://gemini.google.com/app?hl=zh-CN'});
}
if (chrome.runtime.onInstalled && chrome.runtime.onStartup) {
  // Extension reloads and browser startups are separate events. Recover an unfinished update on either path.
  if (chrome.storage?.local?.get) {
    void Promise.all([
      Promise.resolve(chrome.storage.local.get('goOfficeUpdateTab')).catch(()=>null),
      Promise.resolve(chrome.storage.local.get('goOfficeUpdateChallenge')).catch(()=>null)
    ]).then(([tabStored,chStored])=>{
      const ch=chStored?.goOfficeUpdateChallenge;
      const freshSilent=Boolean(ch?.silent===true && /^[a-f0-9]{32}$/.test(ch?.id||'') &&
        Number.isFinite(Number(ch?.at)) && Date.now()-Number(ch.at)<120000);
      if(Number.isInteger(tabStored?.goOfficeUpdateTab) || freshSilent)return acknowledgeCompanion();
    }).catch(()=>{});
  }
  chrome.runtime.onInstalled.addListener(details=>{
    const isInstallOrUpdate=details?.reason==='install' || details?.reason==='update';
    if (!isOnDemandHelperV3() || isInstallOrUpdate) {
      void acknowledgeCompanion().catch(()=>{});
    } else {
      void hasHelperDemand().then(needed=>{if(needed)return acknowledgeCompanion();}).catch(()=>{});
    }
    void wakeBusinessSmart(true).catch(()=>{});
  });
  chrome.runtime.onStartup.addListener(()=>{
    if (!isOnDemandHelperV3()) {
      void acknowledgeCompanion().catch(()=>{});
    } else {
      void hasHelperDemand().then(needed=>{if(needed)return acknowledgeCompanion();}).catch(()=>{});
    }
    void wakeBusinessSmart(true).catch(()=>{});
    void broadcastSwRevived().catch(()=>{});
  });
}
// Tabs share native folder reads, while the operating-system picker and binds
// always run for the initiating tab. Keep this short-lived cache in memory.
const descriptions=new Map(), inFlightDescriptions=new Map();
const tabToolScopes=new Map();
const toolScopeKey=id=>'native-tool-scope:'+id;
let restoredToolScopes;
function restoreToolScopes() {
  if (!restoredToolScopes) restoredToolScopes=(async()=>{
    const store=chrome.storage?.session;
    if (!store?.get) return;
    const keys=store.getKeys?(await store.getKeys()).filter(k=>k.startsWith('native-tool-scope:')):null;
    if (keys && !keys.length) return;
    for (const [key,scope] of Object.entries(await store.get(keys))) {
      const id=/^native-tool-scope:(\d+)$/.exec(key)?.[1];
      if (id && scope?.ticket && typeof scope.route==='string') tabToolScopes.set(Number(id),scope);
    }
  })().catch(()=>{});
  return restoredToolScopes;
}
const rootDraftPath=/^\/(?:u\/\d+\/?)?$/;
const draftFamily=p=>{const c=canonicalRoute(p);return rootDraftPath.test(c)?(c==='/'?'/app':c+'/app'):c;};
const promotesDraft=(draft,chat)=>draftPath.test(draft) && chatPath.test(chat) && draftFamily(draft)===canonicalRoute(chat).replace(/\/[^/]+$/,'');
function releaseToolScope(tabId) {
  const scope=tabToolScopes.get(tabId);
  if (!scope) return;
  tabToolScopes.delete(tabId);
  void chrome.storage?.session?.remove?.(toolScopeKey(tabId)).catch(()=>{});
  void nativeOffice({operation:'native_catalog',catalog_mode:'release_scope',binding_ticket:scope.ticket}).catch(()=>{});
}
chrome.storage?.onChanged?.addListener(async(changes,area)=>{
  if (area==='local' && changes.goFeatureFlags) {
    applySwFeatureFlags(changes.goFeatureFlags.newValue);
    if (!isOnDemandHelperV3()) {
      void wakeBusinessSmart(true).catch(()=>{});
    } else if (helperPort) {
      scheduleHelperIdle(helperPort);
    }
  }
  if (area!=='local' || !Object.keys(changes).some(k=>/^gemini-office:(?:chat|project):/.test(k))) return;
  await restoreToolScopes();
  for (const [id,scope] of tabToolScopes) {
    const chat=changes['gemini-office:chat:'+scope.route], project=changes['gemini-office:project:'+scope.project];
    if (chat && (chat.newValue?.project||'')!==scope.project ||
        project && (!project.newValue || (project.newValue.folderKey||'')!==scope.key || project.newValue.archived)) releaseToolScope(id);
  }
});
chrome.tabs?.onUpdated?.addListener(async(id,change)=>{
  if (!change.url) return;
  await restoreToolScopes();
  const scope=tabToolScopes.get(id);
  const u=new URL(change.url),route=canonicalRoute(u.pathname);
  if (u.origin==='https://gemini.google.com') {
    if (helperIdle) {clearTimeout(helperIdle);helperIdle=null;}
    if (typeof wakeBusiness==='function' && isOnDemandHelperV3()) void wakeBusiness(true).catch(()=>{});
  } else if (helperPort && isOnDemandHelperV3()) {
    scheduleHelperIdle(helperPort);
  }
  if (scope && !(u.origin==='https://gemini.google.com' && (route===scope.route ||
      promotesDraft(scope.route,route)))) releaseToolScope(id);
  if (!draftPath.test(route) || u.origin!=='https://gemini.google.com') {
    void chrome.storage?.session?.remove?.('native-draft-project:'+id).catch(()=>{});
  }
  if (u.origin==='https://gemini.google.com' && chatPath.test(route)) {
    void hydrateWatchRegistry().then(()=>{
      for (const w of watchRegistry.values()) {
        if (w?.pending_route_delivery && w.delivered!==true && w.chat_route && canonicalRoute(w.chat_route)===route) {
          w.tab_id=id;
          watchRegistry.set(w.watch_id,w);
          void deliverWatchEventToOwner(w,synthesizeWatchEvent(w)).catch(()=>{});
        }
      }
    }).catch(()=>{});
  }
});
const textUpdates=new Map();
const windowBindings=new Set();
const chatPath=/^\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+)\/[\w-]+\/?$/;
const draftPath=/^\/(?:(?:u\/\d+\/)?(?:app|gem\/[\w-]+)\/?|u\/\d+\/?)?$/;
const geminiSurfacePath=/^\/(?:(?:u\/\d+\/)?(?:app(?:\/[\w-]+)?|gem\/[\w-]+(?:\/[\w-]+)?)|u\/\d+)\/?$|^\/$/;
const geminiFolderPath=/^(?:\/u\/\d+)?(?:\/(?:app(?:\/[\w-]+)?|gem\/[\w-]+(?:\/[\w-]+)?))?\/?$/;
const accountScope=p=>String(p||'').match(/^\/u\/\d+/)?.[0]||'';
async function requestDocumentRoute(sender){
  let timer;
  try{
    return await Promise.race([
      chrome.tabs.sendMessage(sender.tab.id,{type:'gemini-office:window-route'},{documentId:sender.documentId}),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(null),400);})
    ]);
  }finally{clearTimeout(timer);}
}
async function resolveLiveRoute(sender,source) {
  if(sender.documentLifecycle && sender.documentLifecycle!=='active')throw Error('发起请求的聊天文档已离开');
  // Chrome retains the URL at document creation in sender.url after a same-document navigation.
  const tab=chrome.tabs?.get?await chrome.tabs.get(sender.tab.id).catch(()=>null):sender.tab;
  let route;
  if(tab?.url) {
    const current=new URL(tab.url);
    if(current.origin!==source.origin)throw Error('当前标签页已离开原账号的 Gemini 对话');
    route=current.pathname;
  }
  const canonicalPath=route?canonicalRoute(route):'';
  const needsDocFallback=!route || canonicalPath==='/' || /^\/u\/\d+$/.test(canonicalPath);
  if(needsDocFallback && sender.documentId && chrome.tabs?.sendMessage){
    try{
      const documentRoute=(await requestDocumentRoute(sender))?.route;
      if(typeof documentRoute==='string' && documentRoute) route=documentRoute;
    }catch{}
  }
  return typeof route==='string' && route ? route : source.pathname;
}
async function currentChatRoute(sender,source) {
  if(!source||source.origin!=='https://gemini.google.com')throw Error('当前标签页已离开原账号的 Gemini 对话');
  const rawRoute=await resolveLiveRoute(sender,source);
  const route=typeof rawRoute==='string'?rawRoute.split(/[?#]/)[0]:rawRoute;
  if(typeof route!=='string'||!geminiSurfacePath.test(route)||accountScope(source.pathname)!==accountScope(route))
    throw Error('当前标签页已离开原账号的 Gemini 对话');
  return route;
}
function isConfirmedDraftPromotion(route,requested,proof) {
  if(!promotesDraft(requested,route) || accountScope(requested)!==accountScope(route)) return false;
  if(!proof || typeof proof!=='object') return false;
  if(proof.rejected===true || proof.userNavToOtherChat===true) return false;
  if(proof.existingTargetRun && proof.existingTargetRun.run_id &&
     proof.existingTargetRun.run_id!==proof.runId &&
     proof.existingTargetRun.token!==proof.token) {
    return false;
  }
  if(proof.existingTargetChat && typeof proof.existingTargetChat.project==='string' &&
     proof.projectId!==undefined && proof.existingTargetChat.project!==proof.projectId) {
    return false;
  }
  if(proof.clientPromoted===true) return true;
  const gotToken=typeof proof.draftSessionToken==='string'?proof.draftSessionToken.trim():'';
  const expToken=typeof proof.expectedDraftSessionToken==='string'?proof.expectedDraftSessionToken.trim():'';
  if(gotToken && expToken && gotToken===expToken) return true;
  const gotAnchor=typeof proof.anchor==='string'?proof.anchor.trim():'';
  const expAnchor=typeof proof.expectedAnchor==='string'?proof.expectedAnchor.trim():'';
  if(gotAnchor && expAnchor && gotAnchor===expAnchor) return true;
  return false;
}
function matchRequestedRoute(route,requested,allowDraftHandoff=false,handoffProof=null) {
  const opts=allowDraftHandoff && typeof allowDraftHandoff==='object'
    ? allowDraftHandoff
    : (handoffProof && typeof handoffProof==='object' ? handoffProof : null);
  if(allowDraftHandoff) {
    const sameRoute=route===requested;
    const promoted=opts
      ? isConfirmedDraftPromotion(route,requested,opts)
      : (promotesDraft(requested,route) && accountScope(requested)===accountScope(route));
    const stillDraft=draftPath.test(requested) && draftPath.test(route) && accountScope(requested)===accountScope(route);
    if(sameRoute || promoted || stillDraft) return route;
    throw Error('原会话地址已变化，正在保留本机进度');
  }
  if(!chatPath.test(route) || requested!==route)
    throw Error('原会话地址已变化，正在保留本机进度');
  return route;
}
async function verifiedChatRoute(sender,source,requested,allowDraftHandoff=false,handoffProof=null) {
  return matchRequestedRoute(await currentChatRoute(sender,source),requested,allowDraftHandoff,handoffProof);
}
let helperPort,helperIdle,helperReconnectTimer=null,helperReconnectAttempt=0,helperReconnectPaused=false;
const helperRequests=new Map();
// Strict monotonic timeout chain (#28/#29 / P1-01):
// Normal: 170s (engine) > 160s (relay local) > 150s (pipe read) > 145s (relay wire / BrowserPipe reply) > 140s (executor-server) > 135s (gateway) > 125s (guard) > 115s (fastWriter) > 92s (reader/pty).
// Heavy writers (deliver/fill_template/resume/publish & files compress/extract/copy/move & heavy batch):
//   660s (engine) > 645s (relay local) > 635s (pipe read) > 630s (relay wire / BrowserPipe reply) > 625s (executor-server) > 620s (gateway) > 610s (guard) > 595s (writer).
const HELPER_RPC_TIMEOUT_MS=160000;
const DEFAULT_HELPER_RPC_WIRE_TIMEOUT_MS=145000;
const HEAVY_HELPER_RPC_WIRE_TIMEOUT_MS=630000;
const HEAVY_HELPER_RPC_TIMEOUT_MS=645000;
const HELPER_LOCAL_TIMEOUT_GRACE_MS=15000;
const HEAVY_WRITER_TOOL_NAMES=new Set(['office.deliver','office.fill_template','office.resume','office.publish']);
const HEAVY_FILES_ACTIONS=new Set(['compress','extract','copy','move']);
const LONG_EXEC_TOOL_NAMES=new Set(['office.python_script','office.code_exec','office.code_check']);
function isHeavyWriterCall(name,args) {
  if (HEAVY_WRITER_TOOL_NAMES.has(name)) return true;
  if (name==='office.files' && HEAVY_FILES_ACTIONS.has(args?.action)) return true;
  if (name==='office.batch' && Array.isArray(args?.steps)) {
    return args.steps.some(st=>{
      const raw=String(st?.tool || '').trim();
      const full=raw.includes('.')?raw:('office.'+raw);
      return full!=='office.batch' && isHeavyWriterCall(full,st?.args || st?.arguments);
    });
  }
  return false;
}
function resolveDynamicLongTimeoutMs(name,args) {
  if (name==='office.inspect' && args?.mode==='extract_to_file' && args.ocr===true && /\.pdf$/i.test(args.path)) return 240000;
  if (name==='office.subagent') {
    const act=String(args?.action||'run').trim().toLowerCase();
    if (act==='run' && args?.async!==true) {
      const sec=Number(args?.timeout_seconds);
      const requestedMs=Number.isFinite(sec)&&sec>0?Math.round(sec*1000):600000;
      return Math.min(HEAVY_HELPER_RPC_WIRE_TIMEOUT_MS,Math.max(240000,requestedMs+30000));
    }
    return 0;
  }
  if (LONG_EXEC_TOOL_NAMES.has(name)) {
    const sec=Number(args?.timeout_seconds);
    if (Number.isFinite(sec) && sec>120) {
      const requestedTimeoutMs=Math.round(sec*1000);
      return Math.min(360000,Math.max(160000,requestedTimeoutMs+30000));
    }
  }
  if (name==='office.exec_pty') {
    const yieldMs=Number(args?.yield_ms);
    if (Number.isFinite(yieldMs) && yieldMs>60000) {
      return Math.min(360000,Math.max(160000,Math.round(yieldMs)+30000));
    }
  }
  if (name==='office.batch' && Array.isArray(args?.steps)) {
    let maxMs=0;
    for (const st of args.steps) {
      const raw=String(st?.tool || '').trim();
      const full=raw.includes('.')?raw:('office.'+raw);
      if (full && full!=='office.batch') {
        const sub=resolveDynamicLongTimeoutMs(full,st?.args || st?.arguments);
        if (sub>maxMs) maxMs=sub;
      }
    }
    return maxMs;
  }
  return 0;
}
function resolveHelperLocalTimeoutMs(request) {
  const wire=Number(request?.timeout_ms);
  const rawDeadline=Number(request?.deadline_ms);
  const hasDeadline=Number.isFinite(rawDeadline) && rawDeadline>0;
  let localMs=HELPER_RPC_TIMEOUT_MS;
  if (Number.isFinite(wire) && wire>=5000) {
    const clamped=Math.min(660000,Math.round(wire));
    localMs=Math.max(HELPER_RPC_TIMEOUT_MS,clamped+HELPER_LOCAL_TIMEOUT_GRACE_MS);
  }
  if (hasDeadline) {
    const remainingLocal=Math.max(5000+HELPER_LOCAL_TIMEOUT_GRACE_MS,Math.round(rawDeadline-Date.now())+HELPER_LOCAL_TIMEOUT_GRACE_MS);
    localMs=Math.min(localMs,remainingLocal);
  }
  return localMs;
}
const HELPER_IDLE_MS=Number(globalThis.__goHelperIdleMs)>0?Number(globalThis.__goHelperIdleMs):300000;
const HELPER_RECONNECT_DELAYS=[1000,3000,10000,20000,30000];
const HELPER_RECONNECT_MAX_ATTEMPTS=6;
let activeNativeCalls=0,swKeepaliveTimer=null;

// Durable watch registry & duplex event stream state (Req 1: Patient Waiting).
const WATCH_REGISTRY_KEY='go-watch-registry-v1';
const COOLDOWN_STORE_KEY='go-cooldown-tabs-v1';
const TAB_HUD_SESSIONS_KEY='go-tab-hud-sessions-v1';
const TAB_RUN_PHASE_KEY='go-tab-run-phase-v1';
const RUN_PTR_PREFIX='go-run-ptr:';
const PROGRAM_WAIT_PREFIX='office-program-wait:';
const WATCH_ALARM_NAME='go-watch-watchdog';
const RUN_KEEPALIVE_ALARM='go-run-keepalive';
const COOLDOWN_ALARM_PREFIX='go-cooldown:';
const TERMINAL_WATCH_STATUSES=new Set(['settled','completed','needs_intervention','stalled','failed','cancelled','timed_out']);
const WAKE_SUPPRESSED_PHASES=new Set(['waiting_external','cooldown','interrupting','paused_user']);
const PENDING_EVENT_TTL_MS=24*3600000;
const watchRegistry=new Map(); // watch_id -> record
const tabPorts=new Map(); // tabId -> chrome.runtime.Port ('go-native-tab')
const cardStudioPorts=new Set(); // standalone card-studio.html keepalive ports
const portRpcControllers=new Map(); // tabId -> document-bound pending RPCs
const activeDirectBrowserControllers=new Map();
const pickedMediaByTab=new Map();
const tabLastHeartbeat=new Map(); // tabId -> last active timestamp (ms)
const tabPortDisconnectedAt=new Map(); // tabId -> timestamp when port explicitly disconnected in this SW lifetime
const LEASE_HEARTBEAT_STALE_MS=30000;
const hiddenSubmitTimers=new Map(); // tabId -> intervalId (legacy alias / submit wake)
const runWakeTimers=new Map(); // tabId -> { timer, submit: boolean, run: boolean }
const tabRunPhase=new Map(); // tabId -> active run phase for wake suppression (mirrored in chrome.storage.session)
const tabSessionCache=new Map(); // tabId -> slim session binding meta (<4KB)
const NATIVE_RUN_PREFIX='native-run:';
const ROUTE_RUN_PREFIX='route-run:';
const runSessionCache=new Map(); // runId -> slim session binding meta (<4KB)
globalThis.geminiOfficeReviewOwner=async(tabId,identity)=>{
  const runId=identity?.run_id||identity?.runId;
  const key='native-turn:'+tabId;
  const owner=(runId&&runSessionCache.get(runId)) || tabSessionCache.get(tabId) ||
    (Number.isInteger(tabId)?(await chrome.storage?.session?.get?.(key).catch(()=>null))?.[key]:null);
  if(!owner || runId&&owner.runId!==runId || identity?.turnToken&&owner.token!==identity.turnToken ||
     identity?.route&&owner.route!==identity.route)return null;
  return owner;
};
async function noninteractiveReply(result,receipt,owner,tabId){
  const guard=globalThis.geminiOfficeReviewGuard;
  const blocked=guard?.restricted(receipt);
  if(!blocked||!await guard.unattended(tabId,owner))return null;
  const {programApproval,review,externalWait,...rest}=result;
  return {...rest,ok:false,content:[JSON.stringify(blocked),...(result.content?.slice(1)||[])]};
}
const routeRunIndex=new Map(); // routeRunKey -> runId
const tabHudSessions=new Map(); // tabId -> latest CUA HUD session_key for onRemoved release (mirrored in chrome.storage.session)
const dirtyHudTabs=new Set();
const dirtyPhaseTabs=new Set();
const memoryCheckpoints=new Map(); // fallback ONLY when indexedDB is unavailable (VM unit tests)
const pendingWatchAcks=new Map(); // delivery_id -> { watch_id, seq, status, ts }
const pendingTabOpenByRoute=new Map(); // canonicalRoute -> timestamp (15s dedup)
const cooldownTabs=new Map(); // runId -> { tabId, route, until }
const pendingProgramApprovals=new Set(); // approval_id strings currently awaiting user action
const tabStateLocks=new Map(); // tabId/routeKey -> Promise chain serializing RMW
let lastEventSeq=0,watchesHydrated=null,cooldownsHydrated=null,tabHudHydrated=null,tabPhaseHydrated=null,tabHudHydratedDone=false,tabPhaseHydratedDone=false;

async function persistTabHudSessions(){
  if(!chrome.storage?.session?.set)return;
  if(!tabHudHydratedDone) await hydrateTabHudSessions();
  const snapshot={};
  for(const [tid,sess] of tabHudSessions.entries()){
    if(Number.isInteger(tid)&&typeof sess==='string'&&sess)snapshot[String(tid)]=sess;
  }
  await chrome.storage.session.set({[TAB_HUD_SESSIONS_KEY]:snapshot}).catch(()=>{});
}
function hydrateTabHudSessions(){
  if(tabHudHydrated)return tabHudHydrated;
  tabHudHydrated=(async()=>{
    try{
      const saved=(await chrome.storage?.session?.get?.(TAB_HUD_SESSIONS_KEY))?.[TAB_HUD_SESSIONS_KEY];
      if(saved&&typeof saved==='object'){
        for(const [k,v] of Object.entries(saved)){
          const tid=Number(k);
          if(Number.isInteger(tid)&&typeof v==='string'&&v&&!dirtyHudTabs.has(tid)&&!tabHudSessions.has(tid)){
            tabHudSessions.set(tid,v);
          }
        }
      }
    }catch{}
    finally{tabHudHydratedDone=true;}
  })();
  return tabHudHydrated;
}
function setTabHudSession(tabId,sessionKey){
  if(!Number.isInteger(tabId)||typeof sessionKey!=='string'||!sessionKey)return;
  dirtyHudTabs.add(tabId);
  tabHudSessions.set(tabId,sessionKey);
  void persistTabHudSessions();
}
function deleteTabHudSession(tabId){
  if(!Number.isInteger(tabId))return;
  dirtyHudTabs.add(tabId);
  if(tabHudSessions.delete(tabId)||!tabHudHydratedDone)void persistTabHudSessions();
}
async function persistTabRunPhase(){
  if(!chrome.storage?.session?.set)return;
  if(!tabPhaseHydratedDone) await hydrateTabRunPhase();
  const snapshot={};
  for(const [tid,phase] of tabRunPhase.entries()){
    if(Number.isInteger(tid)&&typeof phase==='string'&&phase)snapshot[String(tid)]=phase;
  }
  await chrome.storage.session.set({[TAB_RUN_PHASE_KEY]:snapshot}).catch(()=>{});
}
function hydrateTabRunPhase(){
  if(tabPhaseHydrated)return tabPhaseHydrated;
  tabPhaseHydrated=(async()=>{
    try{
      const saved=(await chrome.storage?.session?.get?.(TAB_RUN_PHASE_KEY))?.[TAB_RUN_PHASE_KEY];
      if(saved&&typeof saved==='object'){
        for(const [k,v] of Object.entries(saved)){
          const tid=Number(k);
          if(Number.isInteger(tid)&&typeof v==='string'&&v&&!dirtyPhaseTabs.has(tid)&&!tabRunPhase.has(tid)){
            tabRunPhase.set(tid,v);
          }
        }
      }
    }catch{}
    finally{tabPhaseHydratedDone=true;}
  })();
  return tabPhaseHydrated;
}
const tabGraceRetainedPhase=new Set(); // tabIds whose tabRunPhase is carried across disconnect grace awaiting live reaffirmation
function setTabRunPhase(tabId,phase){
  if(!Number.isInteger(tabId)||typeof phase!=='string'||!phase)return;
  dirtyPhaseTabs.add(tabId);
  tabGraceRetainedPhase.delete(tabId);
  tabRunPhase.set(tabId,phase);
  void persistTabRunPhase();
}
function deleteTabRunPhase(tabId){
  if(!Number.isInteger(tabId))return;
  dirtyPhaseTabs.add(tabId);
  tabGraceRetainedPhase.delete(tabId);
  if(tabRunPhase.delete(tabId)||!tabPhaseHydratedDone)void persistTabRunPhase();
}
void hydrateTabHudSessions();
void hydrateTabRunPhase();

// Wave 6C (Web Gemini Swarm): Persistent Worker Tab Registry, Zero-Focus Background Spawner,
// Per-Tab Control-Plane Router & Global 429 Staggered Submit Governor.
const SWARM_TABS_KEY='go-swarm-tabs-v1';
const SWARM_POOL_KEY='go-swarm-idle-tabs-v1';
const swarmTabPool=new Map(); // tabId -> parked worker with its owning window, group and account
const SWARM_SUBMIT_DEFAULT_CONCURRENCY=3;
const SWARM_SUBMIT_MIN_CONCURRENCY=2;
const SWARM_SUBMIT_MAX_CONCURRENCY=4;
const SWARM_MAX_TOTAL_CONCURRENCY=5;
const SWARM_STAGGER_MIN_MS=2000;
const SWARM_STAGGER_MAX_MS=2000;
const SWARM_429_BACKOFF_STEPS_MS=Object.freeze([30000,60000,120000]);
const SWARM_SLOT_TTL_MS=35000;
const SWARM_STREAM_LEASE_TTL_MS=90000;
const SWARM_GOVERNOR_KEY='go-swarm-rate-v2';
const SWARM_RECOVERY_SUCCESS_THRESHOLD=3;
const swarmTabs=new Map(); // tabId -> { swarm_id, worker_name, role, workspace_mode, owned_paths, gem_id, brief, brief_seq, nonce, route, window_id, group_id, registered_at, updated_at, last_seq_seen }
const swarmPendingSpawns=new Map(); // nonce -> spawn metadata
const swarmGroups=new Map(); // swarm_id -> tabGroupId
const swarmGroupLocks=new Map(),swarmSpawns=new Map();
const swarmPanelSubscribers=new Map(); // tabId -> { swarm_id, subscribed_at } for expanded Swarm monitor drawers
const SWARM_SUBSCRIBERS_KEY='go-swarm-subscribers-v1';
const dirtySwarmSubscribers=new Set();
let subscriberWrite=Promise.resolve();
const swarmRecoveries=new Map();
function setSwarmPanelSubscription(tabId,rec){
  if(!swarmTabsHydratedDone)dirtySwarmSubscribers.add(tabId);
  if(rec)swarmPanelSubscribers.set(tabId,rec);
  else swarmPanelSubscribers.delete(tabId);
  subscriberWrite=subscriberWrite.then(hydrateSwarmTabs).then(()=>chrome.storage?.session?.set?.({
    [SWARM_SUBSCRIBERS_KEY]:Object.fromEntries(swarmPanelSubscribers)
  })).catch(()=>{});
  return subscriberWrite;
}
const hostClosingSwarmTabs=new Set(); // tabIds explicitly being closed by swarm_close_tab
const dirtySwarmTabs=new Set();
const SWARM_HEARTBEAT_ALARM='go-swarm-heartbeat';
let swarmProbeArmed=false;
function syncSwarmProbeAlarm(){
  const needed=swarmTabs.size>0;
  if(needed===swarmProbeArmed)return;
  swarmProbeArmed=needed;
  if(needed)chrome.alarms?.create?.(SWARM_HEARTBEAT_ALARM,{periodInMinutes:0.5});
  else void chrome.alarms?.clear?.(SWARM_HEARTBEAT_ALARM);
}
let swarmTabsHydrated=null,swarmTabsHydratedDone=false;

function sanitizeSwarmCtx(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const swarm_id=typeof raw.swarm_id==='string'?raw.swarm_id.trim().slice(0,80):'';
  const worker_name=typeof raw.worker_name==='string'?raw.worker_name.trim().toLowerCase().slice(0,24)
    :(typeof raw.name==='string'?raw.name.trim().toLowerCase().slice(0,24):'');
  if(!swarm_id||!worker_name)return null;
  const rawMode=String(raw.workspace_mode??raw.workspace??'inherit').trim().toLowerCase();
  const workspace_mode=['inherit','lease','worktree','coordinator'].includes(rawMode)?rawMode:'inherit';
  return {swarm_id,worker_name,workspace_mode};
}
function parseGemIdFromUrlOrPath(raw){
  if(typeof raw!=='string'||!raw)return '';
  let pathname=raw;
  if(/^https?:\/\//i.test(raw)){
    try{pathname=new URL(raw).pathname;}catch{return '';}
  }
  const m=pathname.split(/[?#]/,1)[0].match(/^(?:\/u\/\d+)?\/gem\/([\w-]+)(?:\/[\w-]+)?\/?$/);
  return m?m[1]:'';
}
async function persistSwarmTabs(){
  if(!chrome.storage?.session?.set)return;
  if(!swarmTabsHydratedDone)await hydrateSwarmTabs();
  const snapshot={};
  for(const [tid,rec] of swarmTabs.entries()){
    if(Number.isInteger(tid)&&rec&&typeof rec==='object'&&rec.swarm_id&&rec.worker_name){
      snapshot[String(tid)]=rec;
    }
  }
  await chrome.storage.session.set({[SWARM_TABS_KEY]:snapshot,[SWARM_POOL_KEY]:Object.fromEntries(swarmTabPool)}).catch(()=>{});
}
function hydrateSwarmTabs(){
  if(swarmTabsHydrated)return swarmTabsHydrated;
  swarmTabsHydrated=(async()=>{
    try{
      const storage=await chrome.storage?.session?.get?.([SWARM_TABS_KEY,SWARM_POOL_KEY]);
      const saved=storage?.[SWARM_TABS_KEY];
      for(const [key,rec] of Object.entries(storage?.[SWARM_POOL_KEY]||{})){
        const id=Number(key);
        if(Number.isInteger(id)&&rec?.tab_id===id&&Number.isInteger(rec.window_id)&&!dirtySwarmTabs.has(id))swarmTabPool.set(id,rec);
      }
      const subscribers=(await chrome.storage?.session?.get?.(SWARM_SUBSCRIBERS_KEY))?.[SWARM_SUBSCRIBERS_KEY];
      for(const [key,rec] of Object.entries(subscribers||{})){
        const tid=Number(key);
        if(Number.isInteger(tid)&&rec&&typeof rec.swarm_id==='string'&&!dirtySwarmSubscribers.has(tid))
          swarmPanelSubscribers.set(tid,rec);
      }
      if(saved&&typeof saved==='object'){
        for(const [k,v] of Object.entries(saved)){
          const tid=Number(k);
          if(Number.isInteger(tid)&&v&&typeof v==='object'&&v.swarm_id&&v.worker_name&&!dirtySwarmTabs.has(tid)&&!swarmTabs.has(tid)){
            swarmTabs.set(tid,v);
          }
        }
      }
    }catch{}
    finally{swarmTabsHydratedDone=true;dirtySwarmSubscribers.clear();syncSwarmProbeAlarm();}
  })();
  return swarmTabsHydrated;
}
function setSwarmTabRecord(tabId,record){
  if(!Number.isInteger(tabId)||!record||typeof record!=='object')return;
  dirtySwarmTabs.add(tabId);
  swarmTabs.set(tabId,record);
  syncSwarmProbeAlarm();
  void persistSwarmTabs();
  syncRunKeepalive();
}
function deleteSwarmTabRecord(tabId){
  if(!Number.isInteger(tabId))return null;
  dirtySwarmTabs.add(tabId);
  const prev=swarmTabs.get(tabId)||null;
  if(swarmTabs.delete(tabId)||!swarmTabsHydratedDone)void persistSwarmTabs();
  syncSwarmProbeAlarm();
  syncRunKeepalive();
  return prev;
}
function findSwarmTabId(swarmId,workerName){
  const sid=String(swarmId||'').trim();
  const wname=String(workerName||'').trim().toLowerCase();
  if(!sid||!wname)return null;
  for(const [tid,rec] of swarmTabs.entries()){
    if(rec?.swarm_id===sid&&String(rec.worker_name||'').toLowerCase()===wname)return tid;
  }
  return null;
}
void hydrateSwarmTabs().then(async()=>{
  if(!chrome.runtime?.connectNative)return;
  if(isOnDemandHelperV3() && !await hasHelperDemand())return;
  // A port opened by another startup path already started reconciliation.
  if(!helperPort)await reconcileSwarmTabs();
}).catch(()=>{});

function createSwarmSubmitGovernor(options={}){
  const nowFn=typeof options.now==='function'?options.now:(()=>Date.now());
  const randFn=typeof options.random==='function'?options.random:(()=>Math.random());
  const setTimer=typeof options.setTimeout==='function'?options.setTimeout:((fn,ms)=>setTimeout(fn,ms));
  const clearTimer=typeof options.clearTimeout==='function'?options.clearTimeout:(id=>clearTimeout(id));
  const clampConc=v=>{
    const n=Math.round(Number(v));
    if(!Number.isFinite(n))return SWARM_SUBMIT_DEFAULT_CONCURRENCY;
    return Math.max(SWARM_SUBMIT_MIN_CONCURRENCY,Math.min(SWARM_SUBMIT_MAX_CONCURRENCY,n));
  };
  let baseMaxConcurrency=clampConc(options.maxConcurrency??SWARM_SUBMIT_DEFAULT_CONCURRENCY);
  let currentMaxConcurrency=baseMaxConcurrency;
  let staggerMinMs=Number.isFinite(Number(options.staggerMinMs))?Math.max(0,Number(options.staggerMinMs)):SWARM_STAGGER_MIN_MS;
  let staggerMaxMs=Number.isFinite(Number(options.staggerMaxMs))?Math.max(staggerMinMs,Number(options.staggerMaxMs)):SWARM_STAGGER_MAX_MS;
  let backoffStepsMs=Array.isArray(options.backoffStepsMs)&&options.backoffStepsMs.length?options.backoffStepsMs.map(Number):[...SWARM_429_BACKOFF_STEPS_MS];
  let slotTtlMs=Number.isFinite(Number(options.slotTtlMs))&&Number(options.slotTtlMs)>0?Math.min(SWARM_SLOT_TTL_MS,Number(options.slotTtlMs)):SWARM_SLOT_TTL_MS;
  let recoveryThreshold=Number.isInteger(options.recoveryThreshold)&&options.recoveryThreshold>0?options.recoveryThreshold:SWARM_RECOVERY_SUCCESS_THRESHOLD;

  const activeSlots=new Map(); // slotId -> { slotId, tabId, swarmId, workerName, acquiredAt, expiresAt }
  function persist(){
    options.persist?.({backoffLevel,backoffUntil,currentMaxConcurrency,baseMaxConcurrency,
      cleanCompletionsSince429,nextStaggerTargetAt,lastGrantAt,slotSeq,streams:[...activeSlots.values()]});
  }
  function restore(raw){
    if(!raw||typeof raw!=='object')return;
    const now=nowFn();
    baseMaxConcurrency=clampConc(raw.baseMaxConcurrency);
    currentMaxConcurrency=Math.max(1,Math.min(baseMaxConcurrency,Number(raw.currentMaxConcurrency)||baseMaxConcurrency));
    backoffLevel=Math.min(backoffStepsMs.length,Math.max(0,Number(raw.backoffLevel)||0));
    backoffUntil=Number(raw.backoffUntil)||0;
    cleanCompletionsSince429=Number(raw.cleanCompletionsSince429)||0;
    nextStaggerTargetAt=Number(raw.nextStaggerTargetAt)||0;
    lastGrantAt=Number(raw.lastGrantAt)||0;
    slotSeq=Number(raw.slotSeq)||0;
    for(const s of Array.isArray(raw.streams)?raw.streams:[]){
      if(s?.streamExpiresAt>now&&typeof s.slotId==='string'&&Number.isInteger(s.tabId))activeSlots.set(s.slotId,s);
    }
  }
  const waitQueue=[]; // [{ req, requestedAt, deadlineAt, resolve }]
  let lastGrantAt=0;
  let nextStaggerTargetAt=0;
  let backoffLevel=0;
  let backoffUntil=0;
  let cleanCompletionsSince429=0;
  let slotSeq=0;
  let pumpTimer=null;

  function pickStaggerMs(){
    if(staggerMaxMs<=staggerMinMs)return staggerMinMs;
    const r=Math.max(0,Math.min(1,Number(randFn())||0));
    return Math.round(staggerMinMs+r*(staggerMaxMs-staggerMinMs));
  }
  function pruneExpired(now){
    let removed=0;
    for(const [id,slot] of [...activeSlots.entries()]){
      if(slot.streamExpiresAt<=now){activeSlots.delete(id);removed++;}
    }
    return removed;
  }
  function nextAvailableDelayMs(now,req){
    pruneExpired(now);
    let waitMs=Math.max(0,backoffUntil-now);
    const slots=[...activeSlots.values()];
    const own=Number.isInteger(req.tabId)&&slots.find(s=>s.tabId===req.tabId);
    if(own)waitMs=Math.max(waitMs,own.streamExpiresAt-now);
    const coordinator=req.priority==='coordinator';
    const peers=slots.filter(s=>(s.priority==='coordinator')===coordinator);
    if(!coordinator)waitMs=Math.max(waitMs,nextStaggerTargetAt-now);
    if(peers.length>=(coordinator?1:currentMaxConcurrency)){
      waitMs=Math.max(waitMs,Math.min(...peers.map(s=>s.streamExpiresAt))-now);
    }
    if(slots.length>=SWARM_MAX_TOTAL_CONCURRENCY){
      waitMs=Math.max(waitMs,Math.min(...slots.map(s=>s.streamExpiresAt))-now);
    }
    return waitMs;
  }
  function grantNow(req,requestedAt,now){
    const slotId='sws-'+(++slotSeq)+'-'+now.toString(36);
    activeSlots.set(slotId,{
      slotId,
      tabId:Number.isInteger(req.tabId)?req.tabId:null,
      swarmId:String(req.swarmId||''),
      workerName:String(req.workerName||''),
      priority:req.priority,
      acquiredAt:now,
      expiresAt:now+slotTtlMs,
      streamExpiresAt:now+SWARM_STREAM_LEASE_TTL_MS
    });
    lastGrantAt=now;
    nextStaggerTargetAt=now+pickStaggerMs();
    persist();
    return {
      ok:true,
      granted:true,
      slot_id:slotId,
      waited_ms:Math.max(0,now-requestedAt),
      expires_at:now+slotTtlMs,
      stream_expires_at:now+SWARM_STREAM_LEASE_TTL_MS,
      active:activeSlots.size,
      max_concurrency:currentMaxConcurrency,
      base_max_concurrency:baseMaxConcurrency,
      backoff_until:backoffUntil
    };
  }
  function schedulePump(delayMs){
    if(pumpTimer!==null){clearTimer(pumpTimer);pumpTimer=null;}
    if(!waitQueue.length)return;
    const d=Math.max(1,Math.ceil(delayMs));
    pumpTimer=setTimer(()=>{
      pumpTimer=null;
      pump();
    },d);
    pumpTimer?.unref?.();
  }
  function pump(){
    const now=nowFn();
    pruneExpired(now);
    // Drop timed-out waiters first.
    for(let i=waitQueue.length-1;i>=0;i--){
      const item=waitQueue[i];
      if(item.deadlineAt>0&&now>=item.deadlineAt){
        waitQueue.splice(i,1);
        item.resolve({
          ok:true,
          granted:false,
          timed_out:true,
          retry_after_ms:nextAvailableDelayMs(now,item.req),
          active:activeSlots.size,
          max_concurrency:currentMaxConcurrency,
          backoff_until:backoffUntil
        });
      }
    }
    while(waitQueue.length){
      const curNow=nowFn();
      const delays=waitQueue.map(item=>nextAvailableDelayMs(curNow,item.req));
      const waitMs=Math.min(...delays);
      if(waitMs>0){
        let minDeadlineWait=waitMs;
        for(const item of waitQueue){
          if(item.deadlineAt>0)minDeadlineWait=Math.min(minDeadlineWait,Math.max(1,item.deadlineAt-curNow));
        }
        schedulePump(minDeadlineWait);
        return;
      }
      const coordinator=waitQueue.findIndex((item,i)=>delays[i]===0&&item.req.priority==='coordinator');
      const [next]=waitQueue.splice(coordinator>=0?coordinator:delays.indexOf(0),1);
      next.resolve(grantNow(next.req,next.requestedAt,curNow));
    }
  }
  function cancelWait(tabId,waitId,reason='cancelled'){
    const i=Number.isInteger(tabId)?waitQueue.findIndex(x=>x.req.tabId===tabId&&(!waitId||x.req.waitId===waitId)):-1;
    if(i<0)return {ok:true,cancelled:false};
    const [old]=waitQueue.splice(i,1);
    old.resolve({ok:false,granted:false,cancelled:true,reason});
    return {ok:true,cancelled:true};
  }
  function retireSameTabStreamLeases(now,tabId){
    if(!Number.isInteger(tabId))return false;
    let changed=false;
    for(const [id,s] of activeSlots){
      if(s.tabId!==tabId)continue;
      if(now>=s.expiresAt){
        activeSlots.delete(id);
        changed=true;
      }else if(s.streamExpiresAt>s.expiresAt){
        s.streamExpiresAt=s.expiresAt;
        changed=true;
      }
    }
    return changed;
  }
  function acquire(req={}){
    const now=nowFn();
    cancelWait(req.tabId,null,'superseded');
    if(retireSameTabStreamLeases(now,req.tabId))persist();
    const waitMs=nextAvailableDelayMs(now,req);
    if(waitMs===0&&waitQueue.length===0){
      return Promise.resolve(grantNow(req,now,now));
    }
    if(req.nonBlocking===true||req.non_blocking===true){
      return Promise.resolve({
        ok:true,
        granted:false,
        retry_after_ms:waitMs,
        active:activeSlots.size,
        max_concurrency:currentMaxConcurrency,
        base_max_concurrency:baseMaxConcurrency,
        backoff_until:backoffUntil
      });
    }
    const maxWait=Number(req.maxWaitMs??req.max_wait_ms);
    const deadlineAt=Number.isFinite(maxWait)&&maxWait>0?now+maxWait:0;
    return new Promise(resolve=>{
      waitQueue.push({req,requestedAt:now,deadlineAt,resolve});
      pump();
    });
  }
  function release(slotId,{ok=true,status=200,tabId,reason}={}){
    const slot=activeSlots.get(slotId);
    if(slot&&slot.tabId===tabId&&reason==='first_response_byte'){
      slot.expiresAt=Math.min(slot.expiresAt,nowFn());
      persist();
      return {ok:true,released:true,stream_active:true};
    }
    const own=!Number.isInteger(tabId)||activeSlots.get(slotId)?.tabId===tabId;
    const existed=Boolean(slotId&&own&&activeSlots.delete(slotId));
    const now=nowFn();
    if(existed&&ok!==false&&Number(status)!==429&&now>=backoffUntil){
      cleanCompletionsSince429++;
      if(currentMaxConcurrency<baseMaxConcurrency&&cleanCompletionsSince429>=recoveryThreshold){
        currentMaxConcurrency=Math.min(baseMaxConcurrency,currentMaxConcurrency+1);
        cleanCompletionsSince429=0;
        if(currentMaxConcurrency>=baseMaxConcurrency){
          backoffLevel=0;
        }
      }
    }
    if(existed)persist();
    pump();
    return {
      ok:true,
      released:existed,
      active:activeSlots.size,
      max_concurrency:currentMaxConcurrency,
      base_max_concurrency:baseMaxConcurrency,
      backoff_level:backoffLevel
    };
  }
  function releaseForTab(tabId){
    if(!Number.isInteger(tabId))return 0;
    let count=0;
    for(const [id,slot] of [...activeSlots.entries()]){
      if(slot.tabId===tabId){activeSlots.delete(id);count++;}
    }
    for(let i=waitQueue.length-1;i>=0;i--){
      if(waitQueue[i].req?.tabId===tabId){
        const [removed]=waitQueue.splice(i,1);
        removed.resolve({ok:false,granted:false,cancelled:true,reason:'tab_closed'});
      }
    }
    if(count>0){persist();pump();}
    return count;
  }
  function report429(info={}){
    const now=nowFn();
    const slotId=info.slotId||info.slot_id;
    if(slotId&&(!Number.isInteger(info.tabId)||activeSlots.get(slotId)?.tabId===info.tabId))activeSlots.delete(slotId);
    currentMaxConcurrency=Math.max(1,Math.floor(currentMaxConcurrency/2));
    const stepIdx=Math.min(backoffLevel,backoffStepsMs.length-1);
    const backoffMs=backoffStepsMs[stepIdx];
    backoffLevel=Math.min(backoffLevel+1,backoffStepsMs.length);
    backoffUntil=Math.max(backoffUntil,now+backoffMs);
    cleanCompletionsSince429=0;
    persist();
    pump();
    return {
      ok:true,
      current_max_concurrency:currentMaxConcurrency,
      base_max_concurrency:baseMaxConcurrency,
      backoff_ms:backoffMs,
      backoff_until:backoffUntil,
      backoff_level:backoffLevel
    };
  }
  function configure(patch={}){
    if(patch.maxConcurrency!==undefined||patch.max_concurrency!==undefined){
      const max=Number(patch.maxConcurrency??patch.max_concurrency);
      if(!Number.isInteger(max)||max>SWARM_SUBMIT_MAX_CONCURRENCY)return {ok:false,code:'swarm_concurrency_limit',max_workers:4,max_total:5};
      baseMaxConcurrency=clampConc(max);
      currentMaxConcurrency=Math.min(currentMaxConcurrency,baseMaxConcurrency);
      if(backoffLevel===0)currentMaxConcurrency=baseMaxConcurrency;
    }
    if(Number.isFinite(Number(patch.staggerMinMs)))staggerMinMs=Math.max(0,Number(patch.staggerMinMs));
    if(Number.isFinite(Number(patch.staggerMaxMs)))staggerMaxMs=Math.max(staggerMinMs,Number(patch.staggerMaxMs));
    if(Number.isInteger(patch.recoveryThreshold)&&patch.recoveryThreshold>0)recoveryThreshold=patch.recoveryThreshold;
    if(Number.isFinite(Number(patch.slotTtlMs))&&Number(patch.slotTtlMs)>0)slotTtlMs=Math.min(SWARM_SLOT_TTL_MS,Number(patch.slotTtlMs));
    persist();pump();return snapshot();
  }
  function snapshot(){
    const now=nowFn();
    pruneExpired(now);
    const inFlightSlots=[...activeSlots.values()].map(s=>({
      slot_id:s.slotId,
      tab_id:s.tabId,
      swarm_id:s.swarmId,
      worker_name:s.workerName,
      acquired_at:s.acquiredAt,
      expires_at:s.expiresAt,
      stream_expires_at:s.streamExpiresAt
    }));
    return {
      base_max_concurrency:baseMaxConcurrency,
      current_max_concurrency:currentMaxConcurrency,
      active:activeSlots.size,
      max_total:SWARM_MAX_TOTAL_CONCURRENCY,
      submit_slots:[...activeSlots.values()].filter(s=>s.expiresAt>now).length,
      queued:waitQueue.length,
      stagger_min_ms:staggerMinMs,
      stagger_max_ms:staggerMaxMs,
      backoff_level:backoffLevel,
      backoff_until:backoffUntil,
      backoff_remaining_ms:Math.max(0,backoffUntil-now),
      clean_completions_since_429:cleanCompletionsSince429,
      last_grant_at:lastGrantAt,
      next_stagger_at:nextStaggerTargetAt,
      in_flight_slots:inFlightSlots
    };
  }
  function reset(){
    if(pumpTimer!==null){clearTimer(pumpTimer);pumpTimer=null;}
    activeSlots.clear();
    while(waitQueue.length){
      const item=waitQueue.shift();
      item.resolve({ok:false,granted:false,cancelled:true,reason:'reset'});
    }
    currentMaxConcurrency=baseMaxConcurrency;
    lastGrantAt=0;
    nextStaggerTargetAt=0;
    backoffLevel=0;
    backoffUntil=0;
    cleanCompletionsSince429=0;
  }
  return {acquire,cancelWait,release,releaseForTab,report429,configure,snapshot,reset,restore};
}

let governorPersistence=Promise.resolve();
const swarmSubmitGovernor=createSwarmSubmitGovernor({persist:state=>{
  const snapshot=structuredClone(state);
  governorPersistence=governorPersistence.then(()=>chrome.storage?.session?.set?.({[SWARM_GOVERNOR_KEY]:snapshot})).catch(()=>{});
}});
const swarmGovernorReady=Promise.resolve(chrome.storage?.session?.get?.(SWARM_GOVERNOR_KEY))
  .then(saved=>swarmSubmitGovernor.restore(saved?.[SWARM_GOVERNOR_KEY])).catch(()=>{});
function buildSwarmGovernorOverview(){
  const snap=swarmSubmitGovernor.snapshot();
  return {
    ...snap,
    maxConcurrency:snap.current_max_concurrency,
    baseMaxConcurrency:snap.base_max_concurrency,
    activeCount:snap.active,
    queuedCount:snap.queued,
    backoffUntilMs:snap.backoff_until,
    backoffRemainingMs:snap.backoff_remaining_ms,
    backoffLevel:snap.backoff_level,
    inFlightSlots:Array.isArray(snap.in_flight_slots)?snap.in_flight_slots:[]
  };
}
globalThis.createGeminiOfficeSwarmSubmitGovernor=createSwarmSubmitGovernor;
globalThis.geminiOfficeSwarmGovernor=swarmSubmitGovernor;

async function spawnOrReportFailure(ev){
  let result;
  try{result=await handleSwarmSpawnTab(ev);}catch(err){result={ok:false,error:String(err?.message||err)};}
  if(!result?.ok)await nativeOffice({operation:'swarm_tab_closed',swarm_id:ev.swarm_id,worker_name:ev.worker_name,
    nonce:ev.nonce,browser_instance:ev.browser_instance,reason:'spawn_tab_failed'}).catch(()=>{});
  return result;
}
function checkForMissingSpawn(reply){
  if(reply?.ok!==true||!reply.swarm_id)return;
  const workers=Array.isArray(reply.spawned)?reply.spawned:[reply.member||reply];
  const timer=setTimeout(()=>{
    const missing=workers.some(worker=>{
      const name=worker?.name||worker?.worker_name;
      const record=swarmTabs.get(findSwarmTabId(reply.swarm_id,name));
      const nonce=worker?.nonce||reply.nonce;
      return !record||(nonce?record.nonce!==nonce:worker?.brief_seq&&record.brief_seq!==worker.brief_seq);
    });
    if(missing)void reconcileSwarmTabs().catch(()=>{});
  },800);
  timer?.unref?.();
}
let swarmReconciliation=null;
function reconcileSwarmTabs(){
  if(swarmReconciliation)return swarmReconciliation;
  swarmReconciliation=(async()=>{
    await hydrateSwarmTabs();
    const instance=await resolveScopedBrowserInstance();
    if(!instance)return;
    const knownSwarmIds=[...new Set([...swarmTabs.values(),...swarmTabPool.values()].map(r=>r.swarm_id))];
    const result=await nativeOffice({operation:'swarm_list',active_only:true,reconcile:true,browser_instance:instance,
      known_swarm_ids:knownSwarmIds});
    if(!result?.ok)return;
    if(Array.isArray(result.swarms)){
      const active=new Set(result.swarms.filter(s=>s.status==='active').map(s=>s.swarm_id));
      for(const rec of [...swarmTabPool.values()]){
        if(!active.has(rec.swarm_id))await withTabStateLock(SWARM_POOL_KEY,()=>discardParkedTab(rec));
      }
    }
    for(const ev of result?.repairs||[]){
      if(ev.browser_instance!==instance)continue;
      if(ev.event==='swarm_spawn_tab'){await spawnOrReportFailure(ev);continue;}
      if(ev.event==='swarm_close_tab'){await handleSwarmCloseTab(ev);continue;}
      if(ev.event!=='swarm_reconcile_wakes')continue;
      const rec=swarmTabs.get(ev.tab_id);
      if(ev.worker_name!=='coordinator'&&(!rec||rec.nonce!==ev.nonce||rec.swarm_id!==ev.swarm_id))continue;
      if(ev.worker_name==='coordinator'){
        const tab=await chrome.tabs.get(ev.tab_id).catch(()=>null);
        if(!tab?.url||new URL(tab.url).origin!=='https://gemini.google.com'||new URL(tab.url).pathname!==ev.chat_route)continue;
      }
      let since=Math.max(ev.since||0,rec?.last_seq_seen||0);
      while(since<ev.head_seq){
        const page=await nativeOffice({operation:'swarm_read',swarm_id:ev.swarm_id,since,limit:20,browser_instance:instance});
        const posts=page?.posts||[];
        if(!posts.length||posts.at(-1).seq<=since)break;
        const addressed=posts.filter(p=>p.seq>since&&p.seq<=ev.head_seq&&p.from!==ev.worker_name&&p.kind!=='brief'&&
          (p.mentions?.includes(ev.worker_name)||p.mentions?.includes('all')));
        if(addressed.length)await handleSwarmWakeEvent({...ev,posts:addressed,since_seq:since});
        since=posts.at(-1).seq;
      }
    }
  })().finally(()=>{swarmReconciliation=null;});
  return swarmReconciliation;
}
async function handleSwarmSpawnTab(ev){
  if(!ev?.nonce)return withTabStateLock(SWARM_POOL_KEY,()=>createSwarmTab(ev));
  await hydrateSwarmTabs();
  if(swarmSpawns.has(ev.nonce))return swarmSpawns.get(ev.nonce);
  const task=withTabStateLock(SWARM_POOL_KEY,()=>createSwarmTab(ev)).finally(()=>swarmSpawns.delete(ev.nonce));
  swarmSpawns.set(ev.nonce,task);
  return task;
}
async function anchoredWindowId(storedId,ownerTabId){
  let id=storedId;
  if(!Number.isInteger(id)&&Number.isInteger(ownerTabId))id=(await chrome.tabs.get(ownerTabId).catch(()=>null))?.windowId;
  if(!Number.isInteger(id)&&typeof chrome.tabs?.query==='function'){
    const gemTabs=await chrome.tabs.query({url:'https://gemini.google.com/*'}).catch(()=>[]);
    const picked=gemTabs.find(t=>t?.active&&Number.isInteger(t.windowId))||gemTabs.find(t=>Number.isInteger(t?.windowId));
    if(picked)id=picked.windowId;
  }
  if(!Number.isInteger(id)||id<0)return null;
  if(chrome.windows?.get&&!await chrome.windows.get(id).catch(()=>null))return null;
  return id;
}
async function parkedWorkerAvailable(rec){
  const tab=await chrome.tabs.get(rec.tab_id).catch(()=>null);
  return tab&&!tab.active&&tab.windowId===rec.window_id&&(tab.pendingUrl||tab.url)==='about:blank';
}
async function discardParkedTab(rec){
  if(swarmTabPool.get(rec.tab_id)!==rec)return;
  if(await parkedWorkerAvailable(rec))await chrome.tabs.remove(rec.tab_id).catch(()=>{});
  swarmTabPool.delete(rec.tab_id);
  await persistSwarmTabs();
}
async function createSwarmTab(ev){
  if(!ev||typeof ev!=='object')return {ok:false,error:'invalid_spawn_event'};
  const swarmId=String(ev.swarm_id||'').trim();
  const workerName=String(ev.worker_name||ev.name||'').trim().toLowerCase();
  const nonce=String(ev.nonce||'').trim()||(typeof crypto?.randomUUID==='function'?crypto.randomUUID().replaceAll('-',''):Date.now().toString(36));
  if(!swarmId||!workerName)return {ok:false,error:'missing_swarm_identity'};
  if(typeof chrome.tabs?.create!=='function')return {ok:false,error:'tabs_api_unavailable'};

  await hydrateSwarmTabs();
  let coordTab=null;
  const coordTabId=Number.isInteger(ev.coordinator_tab_id)?ev.coordinator_tab_id:null;
  if(coordTabId!==null&&typeof chrome.tabs?.get==='function'){
    coordTab=await chrome.tabs.get(coordTabId).catch(()=>null);
  }
  let acct=typeof ev.account_scope==='string'&&/^\/u\/\d+$/.test(ev.account_scope.trim())?ev.account_scope.trim():'';
  if(!acct&&typeof ev.coordinator_route==='string')acct=accountScope(ev.coordinator_route);
  if(!acct&&typeof coordTab?.url==='string'){
    try{acct=accountScope(new URL(coordTab.url).pathname);}catch{}
  }
  let gemId=typeof ev.gem_id==='string'&&/^[\w-]+$/.test(ev.gem_id.trim())?ev.gem_id.trim():'';
  if(!gemId&&typeof ev.coordinator_route==='string')gemId=parseGemIdFromUrlOrPath(ev.coordinator_route);
  if(!gemId&&typeof coordTab?.url==='string')gemId=parseGemIdFromUrlOrPath(coordTab.url);

  const basePath=gemId?(acct+'/gem/'+gemId):(acct+'/app');
  const hash='#go-swarm='+encodeURIComponent(swarmId)+':'+encodeURIComponent(workerName)+':'+encodeURIComponent(nonce);
  const url='https://gemini.google.com'+basePath+hash;
  const targetWindowId=await anchoredWindowId(ev.window_id,coordTabId);
  if(targetWindowId===null)return {ok:false,code:'swarm_window_unavailable',error:'swarm_window_unavailable'};
  const previous=[...swarmTabs.values()].find(r=>r.swarm_id===swarmId&&r.worker_name===workerName);
  if(previous?.nonce===nonce){
    const tab=await chrome.tabs.get(previous.tab_id).catch(()=>null);
    if(tab?.windowId===targetWindowId){
      const current=new URL(tab.pendingUrl||tab.url);
      if(current.origin==='https://gemini.google.com'&&current.pathname===previous.route)return {ok:true,tab_id:tab.id,existing:true};
      return {ok:false,code:'swarm_tab_changed'};
    }
    if(tab)return {ok:false,code:'swarm_window_unavailable',error:'swarm_window_unavailable'};
    deleteSwarmTabRecord(previous.tab_id);
  }

  // Strict zero-focus background spawn: NEVER active:true or focused:true!
  const createOpts={
    url,
    active:false,
    windowId:targetWindowId
  };
  // A service worker can be suspended between tabs.create and persisting the returned handle.
  const openTabs=await chrome.tabs.query({url:'https://gemini.google.com/*'});
  let created=openTabs.find(tab=>tab.windowId===targetWindowId&&(tab.pendingUrl===url||tab.url===url));
  const workerIds=new Set([...swarmTabs.values()].filter(r=>r.worker_name!=='coordinator').map(r=>r.tab_id));
  for(const tab of openTabs){
    if(/#go-swarm=/.test(tab.pendingUrl||tab.url||''))workerIds.add(tab.id);
  }
  let reusable=null;
  for(const rec of [...swarmTabPool.values()]){
    if(!await parkedWorkerAvailable(rec)){swarmTabPool.delete(rec.tab_id);continue;}
    workerIds.add(rec.tab_id);
    if(!reusable&&rec.window_id===targetWindowId&&rec.account_scope===acct)reusable=rec;
  }
  if(!created&&previous&&ev.respawn&&previous.nonce!==nonce){
    const tab=await chrome.tabs.get(previous.tab_id).catch(()=>null);
    if(tab&&tab.windowId===targetWindowId&&!tab.active){
      const current=new URL(tab.pendingUrl||tab.url);
      if(current.origin==='https://gemini.google.com'&&current.pathname===previous.route&&accountScope(current.pathname)===acct){
        await pushToTab(tab.id,{type:'gemini-office:swarm-kill',swarm_id:swarmId,worker_name:workerName,nonce:previous.nonce});
        reusable=previous;
      }
    }
  }
  if(!created&&reusable){
    created=await chrome.tabs.update(reusable.tab_id,{url,active:false,autoDiscardable:false});
    swarmTabPool.delete(reusable.tab_id);
    if(reusable===previous)deleteSwarmTabRecord(reusable.tab_id);
    swarmPendingSpawns.delete(reusable.nonce);
  }
  if(!created){
    if(workerIds.size>=SWARM_SUBMIT_MAX_CONCURRENCY)return {ok:false,code:'swarm_concurrency_limit',max_workers:4,max_total:5,active_workers:workerIds.size};
    try{created=await chrome.tabs.create(createOpts);}
    catch(error){
      if(await anchoredWindowId(targetWindowId,null)===null)return {ok:false,code:'swarm_window_unavailable',error:'swarm_window_unavailable'};
      throw error;
    }
  }
  if(!created||!Number.isInteger(created.id)){
    return {ok:false,error:'tab_create_failed'};
  }
  const tabId=created.id;
  if(typeof chrome.tabs?.update==='function'){
    await chrome.tabs.update(tabId,{autoDiscardable:false}).catch(()=>{});
  }
  let groupId=null;
  const groupKey=targetWindowId+'|'+swarmId;
  if(typeof chrome.tabs?.group==='function'){
    const groupTask=(swarmGroupLocks.get(swarmId)||Promise.resolve()).then(async()=>{
      const existingGroup=swarmGroups.get(groupKey)??[...swarmTabs.values(),...(reusable?[reusable]:[])].find(r=>r.swarm_id===swarmId&&r.window_id===targetWindowId&&Number.isInteger(r.group_id))?.group_id;
      if(Number.isInteger(existingGroup)){
        const localGroup=await chrome.tabs.query({windowId:targetWindowId,groupId:existingGroup}).catch(()=>[]);
        if(localGroup.some(t=>t.windowId===targetWindowId&&t.groupId===existingGroup)){
          groupId=await chrome.tabs.group({groupId:existingGroup,tabIds:[tabId]}).catch(()=>null);
        }
      }
      if(!Number.isInteger(groupId)){
        groupId=await chrome.tabs.group({tabIds:[tabId],createProperties:{windowId:targetWindowId}}).catch(()=>null);
      }
      if(Number.isInteger(groupId))swarmGroups.set(groupKey,groupId);
    });
    swarmGroupLocks.set(swarmId,groupTask);
    try{await groupTask;}finally{if(swarmGroupLocks.get(swarmId)===groupTask)swarmGroupLocks.delete(swarmId);}
  }
  const rawMode=String(ev.workspace_mode??ev.workspace??'inherit').trim().toLowerCase();
  const workspaceMode=['inherit','lease','worktree'].includes(rawMode)?rawMode:'inherit';
  const rec={
    swarm_id:swarmId,
    worker_name:workerName,
    role:String(ev.role||'worker').trim().toLowerCase(),
    workspace_mode:workspaceMode,
    owned_paths:Array.isArray(ev.owned_paths)?ev.owned_paths.slice(0,64):[],
    gem_id:gemId,
    brief:typeof ev.brief==='string'?ev.brief:'',
    brief_seq:Number.isFinite(Number(ev.brief_seq))?Number(ev.brief_seq):0,
    project_root:ev.project_root||'',preferred_model:ev.preferred_model||'',
    nonce,
    route:basePath,
    tab_id:tabId,
    window_id:Number.isInteger(created.windowId)?created.windowId:(targetWindowId??null),
    group_id:Number.isInteger(groupId)?groupId:null,
    registered_at:Date.now(),
    updated_at:Date.now(),
    last_seq_seen:0
  };
  const registered=swarmTabs.get(tabId);
  if(registered && (registered.nonce!==nonce || registered.swarm_id!==swarmId || registered.worker_name!==workerName))
    return {ok:false,error:'swarm_tab_changed'};
  if(!registered)swarmPendingSpawns.set(nonce,rec);
  if(swarmPendingSpawns.size>64)swarmPendingSpawns.delete(swarmPendingSpawns.keys().next().value);
  setSwarmTabRecord(tabId,registered ? {...rec,...registered,group_id:rec.group_id} : rec);
  try{
    globalThis.geminiOfficeNotify?.registerSwarmMember?.({
      swarm_id:swarmId,
      worker_name:workerName,
      role:rec.role,
      state:'working',
      tab_id:tabId,
      window_id:rec.window_id
    });
  }catch{}
  return {ok:true,tab_id:tabId,url,gem_id:gemId,group_id:rec.group_id,swarm_id:swarmId,worker_name:workerName};
}

function handleSwarmCloseTab(ev){
  return withTabStateLock(SWARM_POOL_KEY,()=>closeSwarmWorker(ev));
}
async function closeSwarmWorker(ev){
  if(!ev||typeof ev!=='object')return {ok:false,error:'invalid_close_event'};
  await hydrateSwarmTabs();
  const sid=String(ev.swarm_id||'').trim();
  const wname=String(ev.worker_name||ev.name||'').trim().toLowerCase();
  const matches=rec=>rec&&rec.swarm_id===sid&&rec.worker_name===wname&&(!ev.nonce||rec.nonce===ev.nonce);
  let tabId=ev.tab_id;
  if(tabId==null){
    const candidates=[...swarmTabs].filter(([,rec])=>matches(rec));
    if(candidates.length!==1)return {ok:false,reason:'swarm_tab_not_identified'};
    tabId=candidates[0][0];
  }
  const owned=swarmTabs.get(tabId);
  if(!Number.isInteger(tabId)||!matches(owned))return {ok:false,reason:'swarm_tab_mismatch'};
  if(hostClosingSwarmTabs.has(tabId))return {ok:true,closing:true};
  hostClosingSwarmTabs.add(tabId);
  try{
    const stillOwned=async()=>{
      const tab=await chrome.tabs.get(tabId);
      const url=new URL(tab.pendingUrl||tab.url);
      return swarmTabs.get(tabId)===owned&&url.origin==='https://gemini.google.com'&&
        (url.pathname===owned.route||url.pathname===ev.chat_route)&&
        (!url.hash.startsWith('#go-swarm=')||url.hash==='#go-swarm='+sid+':'+wname+':'+owned.nonce);
    };
    if(!await stillOwned())return {ok:false,reason:'swarm_tab_changed'};
    await pushToTab(tabId,{type:'gemini-office:swarm-kill',swarm_id:sid,worker_name:wname,nonce:owned.nonce});
    if(!await stillOwned())return {ok:false,reason:'swarm_tab_changed'};
    swarmSubmitGovernor.releaseForTab(tabId);
    const board=await nativeOffice({operation:'swarm_get_overview',swarm_id:sid,board_limit:1,
      browser_instance:await resolveScopedBrowserInstance()}).catch(()=>null);
    if(!await stillOwned())return {ok:false,reason:'swarm_tab_changed'};
    const tab=await chrome.tabs.get(tabId);
    if(board?.swarm_id===sid&&board.status==='active'&&!tab.active&&tab.windowId===owned.window_id){
      await chrome.tabs.update(tabId,{url:'about:blank',active:false,autoDiscardable:false});
      swarmTabPool.set(tabId,{tab_id:tabId,window_id:tab.windowId,swarm_id:sid,account_scope:accountScope(owned.route),
        group_id:owned.group_id,nonce:owned.nonce});
    }else await chrome.tabs.remove(tabId);
    swarmPendingSpawns.delete(owned.nonce);
    if(swarmTabs.get(tabId)===owned)deleteSwarmTabRecord(tabId);
  }catch{return {ok:false,reason:'swarm_tab_unavailable'};}
  finally{hostClosingSwarmTabs.delete(tabId);}
  if(sid&&wname){
    try{
      void globalThis.geminiOfficeNotify?.handleSwarmBoardEvent?.({
        event:'swarm_board_event',
        kind:'kill',
        swarm_id:sid,
        member:wname,
        tab_id:tabId
      });
    }catch{}
  }
  return {ok:true,tab_id:tabId,closed:true,pooled:swarmTabPool.has(tabId)};
}

async function handleSwarmFocusMemberTab(req){
  if(!req||typeof req!=='object')return {ok:false,error:'invalid_focus_request'};
  await hydrateSwarmTabs();
  let tabId=Number.isInteger(req.tab_id)&&req.tab_id>=0
    ? req.tab_id
    : (Number.isInteger(req.tabId)&&req.tabId>=0 ? req.tabId : null);
  if(tabId===null){
    tabId=findSwarmTabId(req.swarm_id,req.worker_name||req.name);
  }
  const routeHint=typeof (req.chat_route||req.route)==='string'?String(req.chat_route||req.route).trim():'';
  if(tabId===null&&routeHint&&chrome.tabs?.query){
    const norm=canonicalRoute(routeHint);
    const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'}).catch(()=>[]);
    const match=(tabs||[]).find(t=>{
      try{return canonicalRoute(new URL(t.url).pathname)===norm;}catch{return false;}
    });
    if(Number.isInteger(match?.id))tabId=match.id;
  }
  if(tabId===null||typeof chrome.tabs?.get!=='function'){
    return {ok:false,error:'未找到该成员对应的标签页'};
  }
  const tab=await chrome.tabs.get(tabId).catch(()=>null);
  if(!tab||!Number.isInteger(tab.id)){
    return {ok:false,error:'目标标签页已关闭或不存在'};
  }
  if(Number.isInteger(tab.windowId)&&typeof chrome.windows?.update==='function'){
    const win=typeof chrome.windows.get==='function'?await chrome.windows.get(tab.windowId).catch(()=>null):null;
    const winPatch={focused:true};
    if(win?.state==='minimized')winPatch.state='normal';
    await chrome.windows.update(tab.windowId,winPatch).catch(()=>{});
  }
  if(typeof chrome.tabs?.update==='function'){
    await chrome.tabs.update(tab.id,{active:true});
  }
  return {ok:true,tab_id:tab.id,window_id:tab.windowId??null};
}

async function handleSwarmWakeEvent(ev){
  if(!ev||typeof ev!=='object')return {ok:false,delivered:false};
  await hydrateSwarmTabs();
  let targetTabId=Number.isInteger(ev.tab_id)?ev.tab_id:(Number.isInteger(ev.chat_tab_id)?ev.chat_tab_id:null);
  if(targetTabId===null){
    targetTabId=findSwarmTabId(ev.swarm_id,ev.worker_name||ev.agent_id||ev.name);
  }
  if(targetTabId===null&&typeof ev.chat_route==='string'&&chatPath.test(ev.chat_route)&&chrome.tabs?.query){
    const routeNorm=canonicalRoute(ev.chat_route);
    const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'}).catch(()=>[]);
    const match=(tabs||[]).find(t=>{
      try{return canonicalRoute(new URL(t.url).pathname)===routeNorm;}catch{return false;}
    });
    if(Number.isInteger(match?.id))targetTabId=match.id;
  }
  if(targetTabId===null)return {ok:false,delivered:false,reason:'target_tab_not_found'};
  const sent=await pushToTab(targetTabId,{type:'gemini-office:swarm-wake',event:ev});
  return {ok:sent,delivered:sent,tab_id:targetTabId};
}

async function handleSwarmBoardEvent(ev){
  if(!ev||typeof ev!=='object')return {ok:false,delivered:false};
  await hydrateSwarmTabs();
  if(ev.kind==='member_stopped' && ev.nonce && Number.isInteger(ev.control_version) &&
      ev.browser_instance===await resolveScopedBrowserInstance()){
    await pushSwarmSoftStop({...ev,worker_name:ev.member,stopped:true});
  }
  if(ev.nonce){const {nonce,...panelEvent}=ev;ev=panelEvent;}
  let targetTabId=Number.isInteger(ev.tab_id)?ev.tab_id:null;
  if(targetTabId===null&&ev.member){
    targetTabId=findSwarmTabId(ev.swarm_id,ev.member);
  }
  const evSwarmId=String(ev.swarm_id||'').trim();
  const payload={type:'gemini-office:swarm-board-event',event:ev};
  const panelPayload={type:'gemini-office:swarm-panel-event',event:ev};
  const deliveredTabs=new Set();
  const panelDeliveredTabs=new Set();
  const pushToPanelTab=async tid=>{
    if(!Number.isInteger(tid)||panelDeliveredTabs.has(tid))return false;
    let sent=false;
    if(typeof chrome.tabs?.sendMessage==='function'){
      sent=await chrome.tabs.sendMessage(tid,panelPayload).then(()=>true,()=>false);
    }else{
      sent=await pushToTab(tid,panelPayload);
    }
    if(sent){
      panelDeliveredTabs.add(tid);
      deliveredTabs.add(tid);
    }
    return sent;
  };
  if(targetTabId!==null){
    const sent=await pushToTab(targetTabId,payload);
    if(sent)deliveredTabs.add(targetTabId);
    // Notify the page's workspace-panel / swarm-panel listener via runtime message channel as well.
    await pushToPanelTab(targetTabId);
  }
  if(Number.isInteger(ev.coordinator_tab_id)){
    if(!deliveredTabs.has(ev.coordinator_tab_id)&&await pushToTab(ev.coordinator_tab_id,payload))deliveredTabs.add(ev.coordinator_tab_id);
    await pushToPanelTab(ev.coordinator_tab_id);
  }
  for(const [subTabId,sub] of [...swarmPanelSubscribers.entries()]){
    if(panelDeliveredTabs.has(subTabId))continue;
    if(sub?.swarm_id&&evSwarmId&&sub.swarm_id!==evSwarmId)continue;
    const sent=await pushToPanelTab(subTabId);
    if(!sent&&!tabPorts.has(subTabId)&&!await chrome.tabs?.get?.(subTabId).catch(()=>null))
      await setSwarmPanelSubscription(subTabId,null);
  }
  try{
    if(typeof globalThis.geminiOfficeNotify?.handleSwarmBoardEvent==='function'){
      void Promise.resolve(globalThis.geminiOfficeNotify.handleSwarmBoardEvent(ev)).catch(()=>{});
    }
  }catch{}
  return {
    ok:true,
    delivered:deliveredTabs.size>0,
    tab_id:targetTabId,
    delivered_tabs:[...deliveredTabs],
    panel_tabs:[...panelDeliveredTabs]
  };
}
globalThis.geminiOfficeSwarmHandlers=Object.freeze({
  spawnTab:handleSwarmSpawnTab,
  closeTab:handleSwarmCloseTab,
  focusMemberTab:handleSwarmFocusMemberTab,
  wake:handleSwarmWakeEvent,
  boardEvent:handleSwarmBoardEvent,
  tabs:swarmTabs,
  panelSubscribers:swarmPanelSubscribers,
  governor:swarmSubmitGovernor,
  governorOverview:buildSwarmGovernorOverview
});

class LeaseError extends Error {
  constructor(message, ownerTabId) {
    super(message);
    this.leaseLost=true;
    this.ownerTabId=ownerTabId;
  }
}
const canonicalRoute=p=>String(p||'').replace(/\/$/,'')||'/';
const nativeRunKey=runId=>runId?(NATIVE_RUN_PREFIX+runId):'';
const routeRunKey=routePath=>routePath?(ROUTE_RUN_PREFIX+accountScope(routePath)+'|'+canonicalRoute(routePath)):'';
const ptrKeyFor=routePath=>RUN_PTR_PREFIX+accountScope(routePath)+'|'+canonicalRoute(routePath);
const draftPtrKeyFor=(routePath,tabId)=>RUN_PTR_PREFIX+accountScope(routePath)+'|draft:tab-'+tabId;
const effectivePtrKey=(routePath,tabId)=>draftPath.test(routePath||'')?draftPtrKeyFor(routePath,tabId):ptrKeyFor(routePath);
async function readRunSessionMeta(runId){
  if(!runId)return null;
  if(runSessionCache.has(runId))return runSessionCache.get(runId);
  const rk=nativeRunKey(runId);
  const found=(await chrome.storage?.session?.get?.(rk).catch(()=>null))?.[rk]||null;
  if(found&&typeof found==='object'){
    runSessionCache.set(runId,found);
    if(runSessionCache.size>128)runSessionCache.delete(runSessionCache.keys().next().value);
    return found;
  }
  return null;
}
async function readRouteRunId(routePath){
  if(!routePath||!chatPath.test(routePath))return '';
  const idxKey=routeRunKey(routePath);
  if(routeRunIndex.has(idxKey))return routeRunIndex.get(idxKey)||'';
  const found=(await chrome.storage?.session?.get?.(idxKey).catch(()=>null))?.[idxKey];
  const rid=typeof found==='string'?found:(typeof found?.runId==='string'?found.runId:'');
  if(rid){
    routeRunIndex.set(idxKey,rid);
    if(routeRunIndex.size>128)routeRunIndex.delete(routeRunIndex.keys().next().value);
  }
  return rid;
}
async function writeRunSessionMeta(meta,{updateTabSlot=true,tabId=null}={}){
  if(!meta||typeof meta!=='object')return;
  const patch={};
  if(meta.runId){
    runSessionCache.set(meta.runId,meta);
    if(runSessionCache.size>128)runSessionCache.delete(runSessionCache.keys().next().value);
    patch[nativeRunKey(meta.runId)]=meta;
  }
  if(meta.runId&&meta.route&&chatPath.test(meta.route)){
    const idxKey=routeRunKey(meta.route);
    routeRunIndex.set(idxKey,meta.runId);
    if(routeRunIndex.size>128)routeRunIndex.delete(routeRunIndex.keys().next().value);
    patch[idxKey]=meta.runId;
  }
  if(updateTabSlot&&Number.isInteger(tabId)){
    tabSessionCache.set(tabId,meta);
    patch['native-turn:'+tabId]=meta;
  }
  if(Object.keys(patch).length&&chrome.storage?.session?.set){
    await chrome.storage.session.set(patch).catch(()=>{});
  }
}
const safeClone=v=>{
  if(v===undefined||v===null)return v;
  if(typeof structuredClone==='function'){try{return structuredClone(v);}catch{}}
  try{return JSON.parse(JSON.stringify(v));}catch{return v;}
};
function isRunActive(ptr){
  if(!ptr||typeof ptr!=='object'||!ptr.run_id||!ptr.token)return false;
  return isOpenRunState(ptr);
}
function isOpenRunState(st){
  if(!st || st.stopped)return false;
  return !(st.completedNotified ?? st.completed_notified) || st.phase==='paused_user' ||
    ['partial','waiting_user','paused_user'].includes(st.outcomePhase ?? st.outcome_phase);
}
function buildSessionMeta(st,checkpointDbKey='',tabId,draftDocumentId=''){
  const callMeta={};
  const rawCalls=st?.calls&&typeof st.calls==='object'?st.calls:{};
  const entries=Object.entries(rawCalls).slice(-128);
  for(const [id,c] of entries){
    if(!c||typeof c!=='object')continue;
    callMeta[id]={
      name:String(c.name||'').slice(0,80),
      phase:String(c.phase||'').slice(0,32),
      ...(typeof c.ok==='boolean'?{ok:c.ok}:{}),
      ...(c.readId?{readId:String(c.readId).slice(0,64)}:{}),
      ...(c.spillId?{spillId:String(c.spillId).slice(0,80)}:{}),
      ...(c.request_id?{request_id:String(c.request_id).slice(0,96)}:{}),
      ...(c.operation_id?{operation_id:c.operation_id}:{}),
      ...(c.watch?.watch_id?{watchId:String(c.watch.watch_id).slice(0,80)}:{})
    };
  }
  const meta={
    v:2,
    runId:String(st?.runId||st?.run_id||'').slice(0,96),
    token:String(st?.token||'').slice(0,96),
    route:String(st?.route||'').slice(0,240),
    ...(typeof st?.anchor==='string'&&st.anchor?{anchor:st.anchor.slice(0,128)}:{}),
    ...(draftDocumentId&&draftPath.test(st.route)?{draftDocumentId}:{}),
    ...(typeof st?.draftSessionToken==='string'&&st.draftSessionToken?{draftSessionToken:st.draftSessionToken.slice(0,128)}:{}),
    ...(typeof st?.projectBinding==='string'?{projectBinding:st.projectBinding,projectId:st.projectId||''}:{}),
    ...(st?.grant?.reviewOnly?{readOnlyTurn:true}:{}),
    ...(st?.accessMode==='autonomous'?{accessMode:'autonomous'}:{}),
    ...(st?.grant?.projectOnly?{projectOnly:true}:{}),
    ...(st?.grant?.explainOnly?{explainOnly:true}:{}),
    ...(st?.taintedExternal===true||st?.tainted_external===true?{taintedExternal:true}:{}),
    round:Number(st?.round)||1,
    phase:String(st?.phase||'').slice(0,32),
    stopped:!!st?.stopped,
    completedNotified:!!(st?.completedNotified??st?.completed_notified),
    outcomePhase:st?.outcomePhase??st?.outcome_phase??null,
    startedAt:Number(st?.startedAt??st?.started_at)||0,
    savedAt:Date.now(),
    saveRevision:Number(st?.saveRevision??st?.checkpoint_revision)||0,
    ...(Number.isInteger(tabId)?{tabId}:Number.isInteger(st?.tabId)?{tabId:st.tabId}:{}),
    checkpointDbKey:String(checkpointDbKey||st?.checkpointDbKey||st?.checkpoint_db_key||'').slice(0,360),
    callMeta
  };
  // Enforce strict <4KB per-tab session metadata budget.
  if(JSON.stringify(meta).length>3800){
    const prioritized=Object.entries(callMeta).sort(([,a],[,b])=>{
      const score=x=>(x.phase==='issued'||x.phase==='waiting_external')?2:x.readId?1:0;
      return score(b)-score(a);
    });
    const trimmed={};
    for(const [id,val] of prioritized){
      trimmed[id]=val;
      meta.callMeta=trimmed;
      if(JSON.stringify(meta).length>3600){delete trimmed[id];break;}
    }
    meta.callMeta=trimmed;
  }
  return meta;
}

function withTabStateLock(tabId,fn){
  const prev=tabStateLocks.get(tabId)||Promise.resolve();
  const job=prev.catch(()=>{}).then(fn);
  tabStateLocks.set(tabId,job);
  return job.finally(()=>{if(tabStateLocks.get(tabId)===job)tabStateLocks.delete(tabId);});
}
let checkpointDatabase;
let nextPointerCleanup=0;
function routeCheckpoint(key,value){
  if(typeof indexedDB==='undefined'){
    if(value===undefined)return Promise.resolve(memoryCheckpoints.has(key)?safeClone(memoryCheckpoints.get(key)):undefined);
    if(value===null){memoryCheckpoints.delete(key);return Promise.resolve();}
    memoryCheckpoints.delete(key);
    memoryCheckpoints.set(key,safeClone(value));
    if(memoryCheckpoints.size>24)memoryCheckpoints.delete(memoryCheckpoints.keys().next().value);
    return Promise.resolve();
  }
  checkpointDatabase??=new Promise((resolve,reject)=>{
    const open=indexedDB.open('gemini-office-run-checkpoints',1);
    open.onupgradeneeded=()=>open.result.createObjectStore('routes');
    open.onsuccess=()=>{
      const db=open.result,connection=checkpointDatabase;
      db.onclose=()=>{if(checkpointDatabase===connection)checkpointDatabase=null;};
      db.onversionchange=()=>{db.onclose();db.close();};
      resolve(db);
    };
    open.onerror=()=>reject(open.error);
  }).catch(error=>{checkpointDatabase=null;throw error;});
  return checkpointDatabase.then(db=>new Promise((resolve,reject)=>{
    const tx=db.transaction('routes',value===undefined?'readonly':'readwrite');
    const store=tx.objectStore('routes');
    const protocol=globalThis.GeminiOfficeProtocol;
    const packed=value && protocol?.packCheckpoint?protocol.packCheckpoint(value):value;
    const catalog=packed?.catalogSnapshot;
    const catalogKey=catalog && packed.runId && protocol?.sha256HexSync?
      'catalog|'+packed.runId+'|'+protocol.sha256HexSync(JSON.stringify(catalog)):'';
    let result,failure;
    const fail=error=>{failure=error;tx.abort();};
    const existing=store.get(key);
    existing.onsuccess=()=>{
      const old=existing.result,oldKey=old?.catalogDbKey;
      if(value===undefined){
        result=old;
        if(oldKey){
          const read=store.get(oldKey);
          read.onsuccess=()=>{
            if(!read.result || oldKey!=='catalog|'+old.runId+'|'+protocol.sha256HexSync(JSON.stringify(read.result))){
              fail(Error('检查点工具目录缺失或摘要不符'));return;
            }
            const {catalogDbKey,...rest}=old;
            result={...rest,catalogSnapshot:read.result};
          };
        }
        return;
      }
      if(oldKey && oldKey!==catalogKey){
        const release=store.get(oldKey+'|refs');
        release.onsuccess=()=>{
          if(release.result>1)store.put(release.result-1,oldKey+'|refs');
          else{store.delete(oldKey);store.delete(oldKey+'|refs');}
        };
      }
      if(catalogKey && catalogKey!==oldKey){
        const acquire=store.get(catalogKey+'|refs');
        acquire.onsuccess=()=>{
          if(!acquire.result)store.put(catalog,catalogKey);
          store.put((acquire.result||0)+1,catalogKey+'|refs');
        };
      }
      if(!packed){store.delete(key);return;}
      if(catalogKey){
        const {catalogSnapshot,...rest}=packed;store.put({...rest,catalogDbKey:catalogKey},key);
      }else store.put(packed,key);
    };
    tx.oncomplete=()=>{
      try{resolve(result && protocol?.unpackCheckpoint?protocol.unpackCheckpoint(result):result);}
      catch(error){reject(error);}
    };
    tx.onabort=tx.onerror=()=>reject(failure||tx.error||existing.error);
  }));
}
async function restoreCheckpointCatalog(checkpoint,digest){
  if(!digest)return checkpoint;
  if(typeof indexedDB==='undefined' || !/^[a-f0-9]{64}$/.test(digest) || !checkpoint?.runId)return null;
  const snapshot=await routeCheckpoint('catalog|'+checkpoint.runId+'|'+digest).catch(()=>null);
  if(!snapshot || globalThis.GeminiOfficeProtocol.sha256HexSync(JSON.stringify(snapshot))!==digest)return null;
  return {...checkpoint,catalogSnapshot:snapshot};
}
async function hydratePendingProgramApprovals(syncClear=false){
  const store=chrome.storage?.session;
  if(!store?.get)return;
  try{
    let keys;
    if(typeof store.getKeys==='function'){
      keys=(await store.getKeys()).filter(k=>k.startsWith(PROGRAM_WAIT_PREFIX));
    }else{
      const all=await store.get(null).catch(()=>null);
      keys=all&&typeof all==='object'?Object.keys(all).filter(k=>k.startsWith(PROGRAM_WAIT_PREFIX)):[];
    }
    const derived=new Set();
    for(const k of keys){
      const rest=k.slice(PROGRAM_WAIT_PREFIX.length);
      const sep=rest.lastIndexOf(':');
      const id=sep>0?rest.slice(0,sep):rest;
      if(/^[a-zA-Z0-9_-]{8,128}$/.test(id))derived.add(id);
    }
    if(syncClear)pendingProgramApprovals.clear();
    for(const id of derived)pendingProgramApprovals.add(id);
  }catch{}
}
void hydratePendingProgramApprovals();

function hasActiveRunWork(){
  return tabPorts.size>0||cardStudioPorts.size>0||activeNativeCalls>0||activeWatchCount()>0||pendingProgramApprovals.size>0||cooldownTabs.size>0||tabDiscardGraceTimers.size>0||swarmTabs.size>0||pickedMediaByTab.size>0;
}
function syncRunKeepalive(){
  const need=hasActiveRunWork();
  if(need){
    if(!swKeepaliveTimer&&typeof setInterval==='function'){
      swKeepaliveTimer=setInterval(()=>{
        if(!hasActiveRunWork()){
          clearInterval(swKeepaliveTimer);swKeepaliveTimer=null;
          try{void chrome.alarms?.clear?.(RUN_KEEPALIVE_ALARM)?.catch?.(()=>{});}catch{}
          return;
        }
        try{chrome.runtime?.getPlatformInfo?.(()=>{});}catch{}
        if(!helperPort)try{void chrome.storage?.session?.get?.('keepalive')?.catch?.(()=>{});}catch{}
        const ts=Date.now();
        for(const [tabId,port] of [...tabPorts.entries()]){
          try{port.postMessage({type:'gemini-office:sw-ping',ts});}
          catch{disconnectFailedTabPort(port);}
        }
      },20000);
      swKeepaliveTimer?.unref?.();
    }
    if(chrome.alarms?.create){
      try{chrome.alarms.create(RUN_KEEPALIVE_ALARM,{periodInMinutes:1});}catch{}
    }
    if(helperIdle){clearTimeout(helperIdle);helperIdle=null;}
  }else{
    if(swKeepaliveTimer&&typeof clearInterval==='function'){
      clearInterval(swKeepaliveTimer);swKeepaliveTimer=null;
    }
    if(chrome.alarms?.clear){
      try{void chrome.alarms.clear(RUN_KEEPALIVE_ALARM)?.catch?.(()=>{});}catch{}
    }
    if(helperPort)scheduleHelperIdle(helperPort);
    maybeFlushPendingSilentReload();
  }
}
function persistCooldownTabs(){
  const now=Date.now();
  const serial={};
  for(const [runId,rec] of [...cooldownTabs.entries()]){
    if(rec?.until&&now-rec.until>3600000){cooldownTabs.delete(runId);continue;}
    serial[runId]=rec;
  }
  if(chrome.storage?.local?.set){
    try{void chrome.storage.local.set({[COOLDOWN_STORE_KEY]:serial})?.catch?.(()=>{});}catch{}
  }
}
async function hydrateCooldownTabs(){
  if(cooldownsHydrated)return cooldownsHydrated;
  cooldownsHydrated=(async()=>{
    try{
      const saved=(await chrome.storage?.local?.get?.(COOLDOWN_STORE_KEY))?.[COOLDOWN_STORE_KEY];
      if(saved&&typeof saved==='object'){
        const now=Date.now();
        for(const [runId,rec] of Object.entries(saved)){
          if(!rec||typeof rec!=='object')continue;
          if(rec.until&&now-rec.until>3600000)continue;
          if(!cooldownTabs.has(runId))cooldownTabs.set(runId,rec);
        }
      }
    }catch{}
  })();
  return cooldownsHydrated;
}
void hydrateCooldownTabs();

function activeWatchCount(){
  let n=0;
  for(const w of watchRegistry.values()){
    if(!TERMINAL_WATCH_STATUSES.has(w.status))n++;
  }
  return n;
}
function syncWatchAlarm(){
  if(!chrome.alarms?.create||!chrome.alarms?.clear)return;
  if(activeWatchCount()>0){
    try{chrome.alarms.create(WATCH_ALARM_NAME,{periodInMinutes:1});}catch{}
  }else{
    try{void chrome.alarms.clear(WATCH_ALARM_NAME)?.catch?.(()=>{});}catch{}
  }
}
const MAX_PERSISTED_WATCHES=96;
let watchPersistTimer=null;
function isUnroutableTerminalWatch(rec){
  if(!rec||typeof rec!=='object'||!TERMINAL_WATCH_STATUSES.has(rec.status))return false;
  if(chatPath.test(rec.chat_route||''))return false;
  if(rec.status==='cancelled'||rec.kind==='swarm_board'||!Number.isInteger(rec.tab_id))return true;
  return !tabPorts.has(rec.tab_id)&&(Date.now()-(rec.updated_at||0)>60000);
}
function flushWatchRegistryNow(){
  if(watchPersistTimer!==null){clearTimeout(watchPersistTimer);watchPersistTimer=null;}
  const now=Date.now();
  for(const [id,rec] of [...watchRegistry.entries()]){
    const maxAge=rec.delivered===true?300000:PENDING_EVENT_TTL_MS;
    if((TERMINAL_WATCH_STATUSES.has(rec.status)&&now-(rec.updated_at||0)>maxAge)||isUnroutableTerminalWatch(rec)){
      const s=Math.max(Number(rec?.pending_event?.seq)||0,Number(rec?.last_seq)||0);
      if(s>lastEventSeq)lastEventSeq=s;
      watchRegistry.delete(id);
    }
  }
  if(watchRegistry.size>MAX_PERSISTED_WATCHES){
    const overflow=[...watchRegistry.entries()]
      .filter(([,r])=>TERMINAL_WATCH_STATUSES.has(r?.status))
      .sort((a,b)=>(Number(a[1]?.updated_at)||0)-(Number(b[1]?.updated_at)||0));
    while(watchRegistry.size>MAX_PERSISTED_WATCHES&&overflow.length){
      const [oldId,oldRec]=overflow.shift();
      const s=Math.max(Number(oldRec?.pending_event?.seq)||0,Number(oldRec?.last_seq)||0);
      if(s>lastEventSeq)lastEventSeq=s;
      watchRegistry.delete(oldId);
    }
  }
  const serial=Object.fromEntries(watchRegistry.entries());
  syncWatchAlarm();
  if(chrome.storage?.local?.set){
    try{void chrome.storage.local.set({[WATCH_REGISTRY_KEY]:{watches:serial,last_seq:lastEventSeq}})?.catch?.(()=>{});}catch{}
  }
}
function persistWatchRegistry(immediate=false){
  if(immediate || typeof setTimeout!=='function'){
    flushWatchRegistryNow();
    return;
  }
  syncWatchAlarm();
  if(watchPersistTimer!==null)return;
  watchPersistTimer=setTimeout(()=>{
    watchPersistTimer=null;
    flushWatchRegistryNow();
  },120);
  watchPersistTimer?.unref?.();
}
async function hydrateWatchRegistry(){
  if(watchesHydrated)return watchesHydrated;
  watchesHydrated=(async()=>{
    try{
      const saved=(await chrome.storage?.local?.get?.(WATCH_REGISTRY_KEY))?.[WATCH_REGISTRY_KEY];
      let pruned=false;
      if(saved&&typeof saved==='object'){
        if(Number.isFinite(saved.last_seq))lastEventSeq=Math.max(lastEventSeq,Number(saved.last_seq));
        if(saved.watches&&typeof saved.watches==='object'){
          const now=Date.now();
          for(const [id,rec] of Object.entries(saved.watches)){
            if(!rec||typeof rec!=='object'){pruned=true;continue;}
            const maxAge=rec.delivered===true?300000:PENDING_EVENT_TTL_MS;
            if((TERMINAL_WATCH_STATUSES.has(rec.status)&&now-(rec.updated_at||0)>maxAge)||isUnroutableTerminalWatch(rec)){
              const s=Math.max(Number(rec.pending_event?.seq)||0,Number(rec.last_seq)||0);
              if(s>lastEventSeq)lastEventSeq=s;
              pruned=true;
              continue;
            }
            if(!watchRegistry.has(id))watchRegistry.set(id,rec);
          }
          if(watchRegistry.size>MAX_PERSISTED_WATCHES)pruned=true;
        }
      }
      if(pruned)flushWatchRegistryNow();
      else syncWatchAlarm();
    }catch{}
  })();
  return watchesHydrated;
}
void hydrateWatchRegistry();

function pushToTab(tabId,payload){
  if(!Number.isInteger(tabId))return Promise.resolve(false);
  const port=tabPorts.get(tabId);
  if(port){
    try{port.postMessage(payload);return Promise.resolve(true);}catch{disconnectFailedTabPort(port);}
  }
  if(chrome.tabs?.sendMessage){
    return chrome.tabs.sendMessage(tabId,payload).then(()=>true,()=>false);
  }
  return Promise.resolve(false);
}

function synthesizeWatchEvent(w){
  if(w?.pending_event&&typeof w.pending_event==='object')return w.pending_event;
  return {
    event:'async_job',
    seq:Number(w?.last_seq)||0,
    watch_id:w?.watch_id||'',
    kind:w?.kind||'unknown',
    status:w?.status||'running',
    run_id:w?.run_id||'',
    chat_route:w?.chat_route||'',
    progress:w?.progress??null,
    result:w?.result!==undefined?w.result:null,
    ts:w?.updated_at||Date.now()
  };
}

function matchesWatchFilter(w,opts={}){
  if(!w||typeof w!=='object')return false;
  if(opts.run_id&&w.run_id&&w.run_id!==opts.run_id)return false;
  if(opts.chat_route&&w.chat_route&&canonicalRoute(w.chat_route)!==canonicalRoute(opts.chat_route))return false;
  return true;
}

async function acknowledgeWatchDelivery(ack){
  await hydrateWatchRegistry();
  if(!ack||typeof ack!=='object')return {ok:false};
  const deliveryId=typeof ack.delivery_id==='string'?ack.delivery_id:'';
  const pending=deliveryId?pendingWatchAcks.get(deliveryId):null;
  if(pending)pendingWatchAcks.delete(deliveryId);
  const watchId=(typeof ack.watch_id==='string'&&ack.watch_id)||pending?.watch_id||'';
  if(!watchId)return {ok:false};
  const rec=watchRegistry.get(watchId);
  if(!rec)return {ok:true,missing:true};
  if(ack.accepted===false)return {ok:true,accepted:false};
  const ackSeq=Number(ack.seq)||Number(pending?.seq)||Number(rec.pending_event?.seq)||0;
  const ackStatus=ack.status||pending?.status||rec.pending_event?.status||rec.status;
  const currentPendingSeq=Number(rec.pending_event?.seq)||0;
  const statusMatches=!TERMINAL_WATCH_STATUSES.has(rec.status)||ackStatus===rec.status||TERMINAL_WATCH_STATUSES.has(ackStatus);
  const seqCovers=!currentPendingSeq||!ackSeq||ackSeq>=currentPendingSeq;
  if(statusMatches&&seqCovers){
    rec.delivered=true;
    rec.last_seq=Math.max(rec.last_seq||0,ackSeq);
    if(ackSeq>lastEventSeq)lastEventSeq=ackSeq;
    delete rec.pending_event;
    delete rec.pending_route_delivery;
    rec.updated_at=Date.now();
    watchRegistry.set(watchId,rec);
    persistWatchRegistry();
    syncRunKeepalive();
    return {ok:true,delivered:true,watch_id:watchId,seq:rec.last_seq};
  }
  return {ok:true,delivered:false,staleAck:true};
}

function makeWatchDeliveryId(watchId,seq){
  return watchId+':'+(Number(seq)||0)+':'+Date.now()+':'+Math.random().toString(36).slice(2,6);
}

function promotedWatchRoute(existing,incoming){
  return draftPath.test(incoming||'')&&chatPath.test(existing||'')&&promotesDraft(incoming,existing)?existing:incoming||existing||'';
}
async function promoteOwnedWatchRoutes(tab,runId,from,to){
  if(!runId||!promotesDraft(from,to))return;
  await hydrateWatchRegistry();
  let changed=false;
  for(const rec of watchRegistry.values()){
    if(rec.tab_id!==tab.id||rec.run_id!==runId||canonicalRoute(rec.chat_route)!==canonicalRoute(from))continue;
    rec.chat_route=to;
    if(Number.isInteger(tab.windowId))rec.window_id=tab.windowId;
    if(rec.pending_event)rec.pending_event={...rec.pending_event,chat_route:to};
    changed=true;
  }
  if(changed)persistWatchRegistry();
}
async function deliverWatchEventToOwner(rec,event){
  const delivery_id=makeWatchDeliveryId(rec?.watch_id||event?.watch_id||'w',event?.seq);
  const payload={type:'gemini-office:watch-event',delivery_id,event};
  const now=Date.now();
  if(pendingWatchAcks.size>128){
    for(const [k,v] of pendingWatchAcks.entries()){
      if(now-(v?.ts||0)>300000)pendingWatchAcks.delete(k);
    }
  }
  const route=promotedWatchRoute(rec?.chat_route,event.chat_route);
  if(route!==event.chat_route)payload.event={...event,chat_route:route};
  const hasConcreteRoute=chatPath.test(route);
  const routeNorm=hasConcreteRoute?canonicalRoute(route):'';
  const tabMatchesExpectedRoute=async tabId=>{
    if(!hasConcreteRoute||!chrome.tabs?.get)return {matches:true,exists:true};
    const tab=await chrome.tabs.get(tabId).catch(()=>null);
    if(!tab)return {matches:false,exists:false};
    if(Number.isInteger(rec?.window_id)&&tab.windowId!==rec.window_id)return {matches:false,exists:true,navigatedAway:true};
    if(tab.discarded===true)return {matches:false,exists:true,discarded:true};
    if(typeof tab.url==='string'&&tab.url){
      try{
        const u=new URL(tab.url);
        const matches=u.origin==='https://gemini.google.com'&&canonicalRoute(u.pathname)===routeNorm;
        return {matches,exists:true,navigatedAway:!matches};
      }catch{
        return {matches:false,exists:true,navigatedAway:true};
      }
    }
    return {matches:true,exists:true};
  };
  const sendToTab=async tabId=>{
    if(!Number.isInteger(tabId))return {dispatched:false,acked:false};
    const port=tabPorts.get(tabId);
    if(port){
      pendingWatchAcks.set(delivery_id,{watch_id:rec.watch_id,seq:Number(event.seq)||0,status:event.status||rec.status,ts:now});
      try{
        port.postMessage(payload);
        if(rec?.pending_route_delivery){delete rec.pending_route_delivery;persistWatchRegistry();}
        return {dispatched:true,acked:false};
      }catch{
        pendingWatchAcks.delete(delivery_id);
        disconnectFailedTabPort(port);
      }
    }
    if(chrome.tabs?.sendMessage){
      const reply=await chrome.tabs.sendMessage(tabId,payload).catch(()=>null);
      if(reply){
        const acked=reply.accepted===true||reply.ack===true;
        if(rec?.pending_route_delivery){delete rec.pending_route_delivery;persistWatchRegistry();}
        if(acked){
          await acknowledgeWatchDelivery({
            delivery_id,watch_id:rec.watch_id,seq:Number(event.seq)||0,status:event.status||rec.status,accepted:true
          });
        }
        return {dispatched:true,acked};
      }
    }
    return {dispatched:false,acked:false};
  };

  let ownerTabNavigatedAway=false;
  if(Number.isInteger(rec?.tab_id)){
    const routeCheck=await tabMatchesExpectedRoute(rec.tab_id);
    if(routeCheck.matches){
      const direct=await sendToTab(rec.tab_id);
      if(direct.dispatched)return direct;
    }else if(routeCheck.navigatedAway){
      ownerTabNavigatedAway=true;
    }
  }
  // The home composer has the same URL in every new window. Leave its
  // receipt pending until its own tab or run reconnects.
  if(hasConcreteRoute&&chrome.tabs?.query){
    try{
      const windowId=await anchoredWindowId(rec?.window_id??event.window_id,rec?.coordinator_tab_id??event.coordinator_tab_id??rec?.tab_id);
      if(windowId===null)return {dispatched:false,acked:false,reason:'swarm_window_unavailable',pending_route_delivery:true};
      const tabs=await chrome.tabs.query({windowId,url:'https://gemini.google.com/*'});
      const match=tabs.find(t=>{
        try{return t.windowId===windowId&&canonicalRoute(new URL(t.url).pathname)===routeNorm;}catch{return false;}
      });
      if(match?.id!=null){
        if(match.discarded&&chrome.tabs.reload){
          if(rec){rec.tab_id=match.id;persistWatchRegistry();}
          await chrome.tabs.reload(match.id).catch(()=>{});
          // Never mark delivered on reload — wait for content script to boot and ACK.
          return {dispatched:false,acked:false,reloading:true};
        }
        if(rec)rec.tab_id=match.id;
        const sent=await sendToTab(match.id);
        if(sent.dispatched)return sent;
      }
      if(ownerTabNavigatedAway){
        if(rec){
          rec.pending_route_delivery=true;
          rec.pending_event=event;
          rec.updated_at=now;
          watchRegistry.set(rec.watch_id,rec);
          persistWatchRegistry();
        }
        if(TERMINAL_WATCH_STATUSES.has(event.status)){
          void globalThis.geminiOfficeNotify?.dispatch?.({
            dedupKey:'watch-pending:'+rec.watch_id,
            kind:'completed',
            level:'info',
            category:'watch_update',
            attention:'quiet',
            title:'后台等待任务已有结果，切回原对话后自动继续',
            body:String(event.progress?.summary||event.result?.summary||rec.kind||'原对话等待已完成').slice(0,200),
            route,
            turnToken:rec.token||'',
            actionPrimary:{label:'回到原对话',op:'focus_tab'}
          })?.catch?.(()=>{});
        }
        return {dispatched:false,acked:false,pending_route_delivery:true};
      }
      if(TERMINAL_WATCH_STATUSES.has(event.status)&&chrome.tabs?.create&&chatPath.test(route)){
        const openKey=windowId+'|'+routeNorm;
        const lastOpen=pendingTabOpenByRoute.get(openKey)||0;
        if(now-lastOpen>=15000){
          pendingTabOpenByRoute.set(openKey,now);
          const created=await chrome.tabs.create({windowId,url:'https://gemini.google.com'+route,active:false}).catch(()=>null);
          if(!created)return {dispatched:false,acked:false,reason:'swarm_window_unavailable'};
          if(created?.id!=null&&rec){rec.tab_id=created.id;persistWatchRegistry();}
        }
        // Never mark delivered on tabs.create — wait for content script to boot and ACK.
        return {dispatched:false,acked:false,created:true};
      }
    }catch{}
  }
  if(ownerTabNavigatedAway&&rec){
    rec.pending_route_delivery=true;
    rec.pending_event=event;
    rec.updated_at=now;
    watchRegistry.set(rec.watch_id,rec);
    persistWatchRegistry();
    return {dispatched:false,acked:false,pending_route_delivery:true};
  }
  return {dispatched:false,acked:false};
}

async function broadcastSwRevived(){
  if(!chrome.tabs?.sendMessage)return {notified:[],activeRunIds:[]};
  await Promise.allSettled([hydrateWatchRegistry(),hydrateTabRunPhase(),hydrateCooldownTabs()]);
  const targetTabs=new Set();
  const activeRoutes=new Set();
  const activeRunIds=new Set();
  const terminalPhases=new Set(['completed','answered','failed','stopped','cancelled','idle']);
  for(const [tid,phase] of tabRunPhase.entries()){
    if(Number.isInteger(tid)&&phase&&!terminalPhases.has(phase))targetTabs.add(tid);
  }
  for(const w of watchRegistry.values()){
    if(w&&(!TERMINAL_WATCH_STATUSES.has(w.status)||w.delivered!==true)){
      if(Number.isInteger(w.tab_id))targetTabs.add(w.tab_id);
      if(w.chat_route&&chatPath.test(w.chat_route))activeRoutes.add(canonicalRoute(w.chat_route));
      if(w.run_id)activeRunIds.add(w.run_id);
    }
  }
  const now=Date.now();
  for(const [rid,rec] of cooldownTabs.entries()){
    if(rec&&(!rec.until||rec.until>now)){
      if(Number.isInteger(rec.tabId))targetTabs.add(rec.tabId);
      if(rec.route&&chatPath.test(rec.route))activeRoutes.add(canonicalRoute(rec.route));
      if(rid)activeRunIds.add(rid);
    }
  }
  const sessStore=chrome.storage?.session;
  if(sessStore?.get){
    try{
      let all={};
      if(typeof sessStore.getKeys==='function'){
        const ks=await sessStore.getKeys();
        if(ks?.length)all=(await sessStore.get(ks))||{};
      }else{
        all=(await sessStore.get(null))||{};
      }
      for(const [k,v] of Object.entries(all||{})){
        if(!v||typeof v!=='object')continue;
        if(k.startsWith(NATIVE_RUN_PREFIX)||k.startsWith('native-turn:')){
          if(isOpenRunState(v)){
            if(Number.isInteger(v.tabId))targetTabs.add(v.tabId);
            if(k.startsWith('native-turn:')){
              const parsed=Number(k.slice('native-turn:'.length));
              if(Number.isInteger(parsed))targetTabs.add(parsed);
            }
            if(v.route&&chatPath.test(v.route))activeRoutes.add(canonicalRoute(v.route));
            if(v.runId)activeRunIds.add(v.runId);
          }
        }else if(k.startsWith(RUN_PTR_PREFIX)&&isRunActive(v)){
          if(Number.isInteger(v.tab_id))targetTabs.add(v.tab_id);
          if(v.route&&chatPath.test(v.route))activeRoutes.add(canonicalRoute(v.route));
          if(v.run_id)activeRunIds.add(v.run_id);
        }
      }
    }catch{}
  }
  if(!targetTabs.size&&!activeRoutes.size&&!activeRunIds.size)return {notified:[],activeRunIds:[]};
  if(chrome.tabs?.query){
    try{
      const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'});
      for(const t of tabs||[]){
        if(!Number.isInteger(t?.id)||t.discarded||targetTabs.has(t.id))continue;
        if(t.url){
          try{
            const u=new URL(t.url);
            if(u.origin==='https://gemini.google.com'&&activeRoutes.has(canonicalRoute(u.pathname))){
              targetTabs.add(t.id);
            }
          }catch{}
        }
      }
    }catch{}
  }
  const notified=[];
  const payload={type:'gemini-office:sw-revived',ts:Date.now(),active_run_ids:[...activeRunIds]};
  for(const tid of targetTabs){
    if(tabPorts.has(tid))continue;
    const ok=await chrome.tabs.sendMessage(tid,payload).then(()=>true,()=>false);
    if(ok)notified.push(tid);
  }
  return {notified,activeRunIds:[...activeRunIds]};
}
void Promise.resolve().then(()=>broadcastSwRevived()).catch(()=>{});

async function handleAsyncJobEvent(event,opts={}){
  await hydrateWatchRegistry();
  if(!event||typeof event!=='object'||typeof event.watch_id!=='string'||!event.watch_id)return;
  const seq=Number(event.seq)||0;
  const existing=watchRegistry.get(event.watch_id)||{watch_id:event.watch_id};
  if(seq&&seq<Math.max(existing.last_seq||0,existing.pending_event?.seq||0))return;
  if(existing.delivered===true&&existing.status===event.status&&
     ((existing.last_seq&&seq&&seq<=existing.last_seq)||(seq===0&&TERMINAL_WATCH_STATUSES.has(existing.status))))return;
  const resolvedTabId=Number.isInteger(existing.tab_id)
    ? existing.tab_id
    : (Number.isInteger(event.tab_id)?event.tab_id:(Number.isInteger(event.chat_tab_id)?event.chat_tab_id:undefined));
  const mergedRoute=promotedWatchRoute(existing.chat_route,event.chat_route);
  const candidate={
    ...existing,
    watch_id:event.watch_id,
    kind:event.kind||existing.kind||'unknown',
    status:event.status||existing.status||'running',
    run_id:event.run_id||existing.run_id||'',
    chat_route:mergedRoute,
    ...(Number.isInteger(resolvedTabId)?{tab_id:resolvedTabId}:{})
  };
  if(isUnroutableTerminalWatch(candidate)&&(!Number.isInteger(resolvedTabId)||!tabPorts.has(resolvedTabId))){
    if(seq>lastEventSeq)lastEventSeq=seq;
    if(watchRegistry.delete(event.watch_id)&&!opts.skipPersist)persistWatchRegistry();
    return;
  }
  const updated={
    ...candidate,
    progress:event.progress??existing.progress??null,
    result:event.result!==undefined?event.result:existing.result,
    last_seq:existing.last_seq||0,
    delivered:false,
    pending_event:event,
    updated_at:Date.now()
  };
  watchRegistry.set(event.watch_id,updated);
  if(!opts.skipPersist)persistWatchRegistry();
  syncRunKeepalive();
  if(TERMINAL_WATCH_STATUSES.has(updated.status)&&Number.isInteger(updated.tab_id)&&
     activeWatchCountForTab(updated.tab_id)===0&&tabRunPhase.get(updated.tab_id)==='waiting_external'){
    deleteTabRunPhase(updated.tab_id);
  }
  // Delivery never marks delivered=true or advances lastEventSeq until real content-script ACK arrives.
  await deliverWatchEventToOwner(updated,event);
  if(updated.status==='needs_intervention'){
    const title='外部等待需要您协助';
    const body=String(event.progress?.summary||event.result?.error||event.result?.reason||updated.kind||'请查看原对话状态').slice(0,200);
    void globalThis.geminiOfficeNotify?.dispatch?.({
      dedupKey:'watch:'+updated.watch_id,
      kind:'urgent',
      level:'urgent',
      category:'watch_update',
      attention:'input_required',
      title,
      body,
      route:updated.chat_route,
      turnToken:updated.token||'',
      tabId:Number.isInteger(updated.tab_id)?updated.tab_id:undefined,
      actionPrimary:{label:'查看对话',op:'focus_tab'}
    })?.catch?.(()=>{});
  }else if(updated.status==='stalled'||updated.status==='failed'||updated.status==='timed_out'){
    const title=updated.status==='stalled'?'后台等待疑似停滞，请查看'
      :updated.status==='timed_out'?'后台等待已超时，请查看'
      :'后台等待异常中断，请查看';
    const body=String(event.progress?.summary||event.result?.error||event.result?.reason||updated.kind||'请查看原对话状态').slice(0,200);
    void globalThis.geminiOfficeNotify?.dispatch?.({
      dedupKey:'watch:'+updated.watch_id,
      kind:'intervention',
      level:'warn',
      category:'watch_update',
      attention:'interrupted',
      title,
      body,
      route:updated.chat_route,
      turnToken:updated.token||'',
      tabId:Number.isInteger(updated.tab_id)?updated.tab_id:undefined,
      actionPrimary:{label:'查看对话',op:'focus_tab'}
    })?.catch?.(()=>{});
  }else if(updated.status==='completed'||updated.status==='settled'||updated.status==='cancelled'){
    globalThis.geminiOfficeNotify?.dismiss?.('watch:'+updated.watch_id);
  }
}

async function resubscribeActiveWatches(opts={}){
  await hydrateWatchRegistry();
  const hasSwPending=[...watchRegistry.values()].some(w=>matchesWatchFilter(w,opts)&&w.delivered!==true&&TERMINAL_WATCH_STATUSES.has(w.status));
  if(!opts.force&&activeWatchCount()===0&&!hasSwPending)return null;
  let res=null;
  try{
    res=await nativeOffice({
      operation:'native_subscribe',
      since_seq:Number.isFinite(opts.since_seq)?opts.since_seq:lastEventSeq,
      ...(Number.isSafeInteger(opts.until_seq)?{until_seq:opts.until_seq}:{}),
      ...(opts.run_id?{run_id:opts.run_id}:{}),
      ...(opts.chat_route?{chat_route:opts.chat_route}:{})
    });
  }catch{res=null;}
  const nativeOk=!!(res&&res.ok!==false);
  if(nativeOk&&Array.isArray(res.active_watches)){
    for(const w of res.active_watches){
      if(!w?.watch_id)continue;
      const prev=watchRegistry.get(w.watch_id)||{};
      // Never overwrite an SW-resolved terminal watch (e.g. download_browser) with stale running state.
      if(TERMINAL_WATCH_STATUSES.has(prev.status)&&!TERMINAL_WATCH_STATUSES.has(w.status))continue;
      watchRegistry.set(w.watch_id,{...prev,...w,chat_route:promotedWatchRoute(prev?.chat_route,w.chat_route),updated_at:Date.now()});
    }
  }
  const mergedEvents=[];
  const seenEventKeys=new Set();
  const eventKey=ev=>(ev?.watch_id||'')+':'+(ev?.status||'')+':'+(Number(ev?.seq)||0);
  if(nativeOk&&Array.isArray(res.events)){
    const sorted=[...res.events].sort((a,b)=>(Number(a?.seq)||0)-(Number(b?.seq)||0));
    for(const ev of sorted){
      if(!ev?.watch_id)continue;
      seenEventKeys.add(eventKey(ev));
      mergedEvents.push(ev);
      await handleAsyncJobEvent(ev,{skipPersist:true});
    }
  }
  // Merge SW-local undelivered terminal/pending watch events (covers download_browser after tab close/discard).
  for(const w of watchRegistry.values()){
    if(!matchesWatchFilter(w,opts))continue;
    if(w.delivered===true)continue;
    if(!TERMINAL_WATCH_STATUSES.has(w.status)&&!w.pending_event)continue;
    const ev=synthesizeWatchEvent(w);
    const k=eventKey(ev);
    if(!seenEventKeys.has(k)){
      seenEventKeys.add(k);
      mergedEvents.push(ev);
      if(Number.isInteger(opts.replayToTabId)){
        w.tab_id=opts.replayToTabId;
        watchRegistry.set(w.watch_id,w);
        void deliverWatchEventToOwner(w,ev).catch(()=>{});
      }
    }
  }
  // Only advance lastEventSeq up to before the lowest unacknowledged terminal event seq.
  if(nativeOk&&Number.isFinite(res.latest_seq)){
    let minUnackedTerminalSeq=Infinity;
    for(const w of watchRegistry.values()){
      if(w.delivered!==true&&TERMINAL_WATCH_STATUSES.has(w.status)){
        const s=Number(w.pending_event?.seq)||0;
        if(s>0&&s<minUnackedTerminalSeq)minUnackedTerminalSeq=s;
      }
    }
    const pageLatest=res.has_more&&Number.isSafeInteger(res.next_seq)?res.next_seq:res.latest_seq;
    const safeLatest=Math.min(pageLatest,minUnackedTerminalSeq-1);
    if(safeLatest>lastEventSeq)lastEventSeq=safeLatest;
  }
  const activeById=new Map();
  if(nativeOk&&Array.isArray(res.active_watches)){
    for(const w of res.active_watches)if(w?.watch_id)activeById.set(w.watch_id,w);
  }
  for(const w of watchRegistry.values()){
    if(!matchesWatchFilter(w,opts))continue;
    if(!TERMINAL_WATCH_STATUSES.has(w.status)){
      if(!activeById.has(w.watch_id))activeById.set(w.watch_id,w);
    }else if(activeById.has(w.watch_id)){
      activeById.delete(w.watch_id);
    }
  }
  persistWatchRegistry();
  if(!nativeOk&&(opts.requireNative||(!mergedEvents.length&&!activeById.size)))return res;
  return {
    ...(nativeOk?res:{}),
    ok:true,
    latest_seq:lastEventSeq,
    ...(nativeOk&&res.has_more?{replay_through_seq:res.latest_seq}:{}),
    active_watches:[...activeById.values()],
    events:mergedEvents
  };
}

async function recoverEventPipe(message){
  if(!message.browser_instance||message.browser_instance!==await resolveScopedBrowserInstance())return;
  await hydrateWatchRegistry();
  let cursor=Math.min(lastEventSeq,Number(message.since_seq)||0),through;
  await Promise.all([reconcileSwarmTabs(),(async()=>{
    let pages=0;
    for(;;){
      const page=await resubscribeActiveWatches({force:true,since_seq:cursor,until_seq:through});
      pages++;
      if(!page?.has_more||!Number.isSafeInteger(page.next_seq)||page.next_seq<=cursor)break;
      through??=page.replay_through_seq;
      if(pages>=8){
        if(Number.isSafeInteger(through)&&through>lastEventSeq){lastEventSeq=through;persistWatchRegistry();}
        break;
      }
      cursor=page.next_seq;
    }
  })()]);
}
function helperRecoveryNeeded(){
  return activeWatchCount()>0 || swarmTabs.size>0 || cardStudioPorts.size>0 || activeNativeCalls>0 ||
    [...tabRunPhase.values()].some(phase=>phase&&!TERMINAL_RUN_PHASES.has(phase)) ||
    [...tabPorts.keys()].some(id=>!tabRunPhase.has(id));
}
let pendingHelperSubscription=null;
function refreshHelperSubscription(){
  if(pendingHelperSubscription)return pendingHelperSubscription;
  pendingHelperSubscription=resubscribeActiveWatches({force:true,requireNative:true}).catch(()=>null).then(res=>{
    pendingHelperSubscription=null;
    if(res?.ok){helperReconnectAttempt=0;helperReconnectPaused=false;}
    else scheduleHelperReconnect();
  });
  return pendingHelperSubscription;
}
function scheduleHelperReconnect(){
  if(helperReconnectTimer||pendingHelperSubscription||!helperRecoveryNeeded())return;
  if(helperReconnectAttempt>=HELPER_RECONNECT_MAX_ATTEMPTS){
    helperReconnectPaused=true;
    return;
  }
  helperReconnectPaused=false;
  const delay=HELPER_RECONNECT_DELAYS[Math.min(helperReconnectAttempt,HELPER_RECONNECT_DELAYS.length-1)];
  helperReconnectAttempt++;
  helperReconnectTimer=setTimeout(()=>{
    helperReconnectTimer=null;
    if(!helperRecoveryNeeded())return;
    void refreshHelperSubscription();
  },delay);
  helperReconnectTimer?.unref?.();
}

let lastAlarmReconnectAt=-Infinity;
function wakeHelperReconnectIfPaused(reason){
  if(!helperReconnectPaused||!helperRecoveryNeeded())return;
  if(reason==='alarm_keepalive'){
    const now=Date.now();
    if(now-lastAlarmReconnectAt<60000)return;
    lastAlarmReconnectAt=now;
  }
  helperReconnectPaused=false;
  helperReconnectAttempt=0;
  scheduleHelperReconnect();
}

chrome.tabs?.onActivated?.addListener?.(info=>{
  wakeHelperReconnectIfPaused();
  if (isOnDemandHelperV3() && Number.isInteger(info?.tabId) && typeof chrome.tabs?.get==='function') {
    void chrome.tabs.get(info.tabId).then(tab=>{
      if (typeof tab?.url==='string' && tab.url.startsWith('https://gemini.google.com/')) {
        if (helperIdle) {clearTimeout(helperIdle);helperIdle=null;}
        if (typeof wakeBusiness==='function') void wakeBusiness(true).catch(()=>{});
      }
    }).catch(()=>{});
  }
});
chrome.tabs?.onCreated?.addListener?.(tab=>{
  wakeHelperReconnectIfPaused();
  const u=typeof tab?.url==='string'&&tab.url?tab.url:(typeof tab?.pendingUrl==='string'?tab.pendingUrl:'');
  if (isOnDemandHelperV3() && u.startsWith('https://gemini.google.com/')) {
    if (helperIdle) {clearTimeout(helperIdle);helperIdle=null;}
    if (typeof wakeBusiness==='function') void wakeBusiness(true).catch(()=>{});
  }
});

function matchesBrowserDownload(w,delta,item){
  if(w.download_id!=null)return w.download_id===delta.id;
  const filename=String(item?.filename||delta.filename?.current||'').trim();
  const url=String(item?.finalUrl||item?.url||'').trim();
  if(!filename&&!url)return false;
  if(w.filename_pattern){
    if(!filename)return false;
    const pat=String(w.filename_pattern).trim();
    const base=filename.split(/[\\/]/).pop()||filename;
    const re=new RegExp('^'+pat.replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.')+'$','i');
    if(!re.test(base)&&!base.toLowerCase().includes(pat.toLowerCase()))return false;
  }
  if(w.url){
    if(!url)return false;
    if(!url.startsWith(w.url)&&url!==w.url){
      try{
        if(new URL(url).hostname!==new URL(w.url).hostname)return false;
      }catch{return false;}
    }
  }
  if(item?.startTime){
    const started=Date.parse(item.startTime);
    const created=Number(w.created_at||w.updated_at||0);
    if(Number.isFinite(started)&&created>0&&started<created-5000)return false;
  }
  return Boolean(w.filename_pattern||w.url||item?.startTime);
}

chrome.alarms?.onAlarm?.addListener(alarm=>{
  const name=alarm?.name||'';
  if(name===SWARM_HEARTBEAT_ALARM){
    void hydrateSwarmTabs().then(()=>{
      for(const [tabId,rec] of swarmTabs){
        void pushToTab(tabId,{type:'gemini-office:swarm-heartbeat-probe',swarm_id:rec.swarm_id,
          worker_name:rec.worker_name,nonce:rec.nonce}).catch(()=>{});
      }
    });
    return;
  }
  if(name===RUN_KEEPALIVE_ALARM){
    void Promise.all([
      hydrateWatchRegistry(),
      hydrateCooldownTabs(),
      hydrateTabHudSessions(),
      hydrateTabRunPhase(),
      hydratePendingProgramApprovals(true),hydrateSwarmTabs()
    ]).then(()=>{
      wakeHelperReconnectIfPaused('alarm_keepalive');
      syncRunKeepalive();
      const ts=Date.now();
      for(const [tabId,port] of [...tabPorts.entries()]){
        try{port.postMessage({type:'gemini-office:sw-ping',ts});}
        catch{disconnectFailedTabPort(port);}
      }
    }).catch(()=>{});
    return;
  }
  if(name===WATCH_ALARM_NAME){
    void hydrateWatchRegistry().then(async()=>{
      wakeHelperReconnectIfPaused('alarm_keepalive');
      if(activeWatchCount()===0){
        syncWatchAlarm();
        return;
      }
      // An active watch's watchdog can take the first retry immediately. Later
      // attempts keep their backoff and concurrent ticks share the native RPC.
      if(helperReconnectTimer&&helperReconnectAttempt===1){
        clearTimeout(helperReconnectTimer);
        helperReconnectTimer=null;
      }
      if(!helperReconnectPaused&&!helperReconnectTimer)await refreshHelperSubscription();
      for(const [tabId] of tabPorts.entries()){
        void pushToTab(tabId,{type:'gemini-office:heartbeat',seq:lastEventSeq,active_watches:activeWatchCount(),ts:Date.now()});
      }
    }).catch(()=>{});
    return;
  }
  if(name.startsWith(COOLDOWN_ALARM_PREFIX)){
    const runId=name.slice(COOLDOWN_ALARM_PREFIX.length);
    void hydrateCooldownTabs().then(async()=>{
      const target=cooldownTabs.get(runId);
      cooldownTabs.delete(runId);
      if(Number.isInteger(target?.tabId)&&tabRunPhase.get(target.tabId)==='cooldown'){
        deleteTabRunPhase(target.tabId);
      }
      persistCooldownTabs();
      syncRunKeepalive();
      const payload={type:'gemini-office:cooldown-done',run_id:runId};
      if(target?.tabId!=null && await pushToTab(target.tabId,payload))return;
      if(chatPath.test(target?.route||'') && chrome.tabs?.query){
        try{
          const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'});
          const routeNorm=canonicalRoute(target.route);
          const match=tabs.find(t=>{
            try{return canonicalRoute(new URL(t.url).pathname)===routeNorm;}catch{return false;}
          });
          if(match?.id!=null){
            if(match.discarded&&chrome.tabs.reload){await chrome.tabs.reload(match.id).catch(()=>{});return;}
            if(await pushToTab(match.id,payload))return;
          }
        }catch{}
      }
      for(const tabId of tabPorts.keys())void pushToTab(tabId,payload);
    }).catch(()=>{});
  }
});

// Zero-debugger browser download completion fast-path (Req 1).
chrome.downloads?.onChanged?.addListener(delta=>{
  if(!delta||!Number.isInteger(delta.id))return;
  const stateChanged=delta.state?.current==='complete'||delta.state?.current==='interrupted';
  const filenameReady=!!delta.filename?.current;
  if(!stateChanged&&!filenameReady)return;
  void hydrateWatchRegistry().then(async()=>{
    const browserWatches=[...watchRegistry.values()].filter(w=>!TERMINAL_WATCH_STATUSES.has(w.status)&&(w.kind==='download_browser'||w.kind==='download_fs'));
    if(!browserWatches.length)return;
    let item=null;
    if(chrome.downloads?.search){
      const found=await chrome.downloads.search({id:delta.id}).catch(()=>[]);
      item=found?.[0]||null;
    }
    for(const w of browserWatches){
      if(w.kind==='download_browser'&&matchesBrowserDownload(w,delta,item)){
        if(w.download_id==null){w.download_id=delta.id;watchRegistry.set(w.watch_id,w);persistWatchRegistry();}
        const status=delta.state?.current==='complete'?'completed':delta.state?.current==='interrupted'?'failed':'progress';
        await handleAsyncJobEvent({
          event:'async_job',
          seq:0,
          watch_id:w.watch_id,
          kind:'download_browser',
          status,
          run_id:w.run_id,
          chat_route:w.chat_route,
          progress:{
            summary:status==='completed'?'浏览器下载已完成':status==='failed'?'浏览器下载中断':'下载文件已就绪',
            bytes_done:item?.bytesReceived||0,
            bytes_total:item?.totalBytes||0,
            filename:item?.filename||delta.filename?.current||''
          },
          result:status==='completed'?{ok:true,download_id:delta.id,filename:item?.filename||delta.filename?.current||'',bytes:item?.fileSize||item?.bytesReceived||0,url:item?.finalUrl||item?.url||''}
            :status==='failed'?{ok:false,download_id:delta.id,error:delta.error?.current||item?.error||'download_interrupted'}:null,
          ts:Date.now()
        });
      }
    }
  }).catch(()=>{});
});

function activeWatchCountForTab(tabId){
  let n=0;
  for(const w of watchRegistry.values()){
    if(w.tab_id===tabId&&!TERMINAL_WATCH_STATUSES.has(w.status))n++;
  }
  return n;
}
function isTabCooldownActive(tabId){
  const now=Date.now();
  for(const rec of cooldownTabs.values()){
    if(rec?.tabId===tabId&&(!rec.until||rec.until>now))return true;
  }
  return false;
}
function isTabWakeSuppressed(tabId,explicitPhase){
  const phase=explicitPhase||tabRunPhase.get(tabId)||'';
  if(WAKE_SUPPRESSED_PHASES.has(phase))return true;
  if(isTabCooldownActive(tabId))return true;
  if(!phase&&activeWatchCountForTab(tabId)>0)return true;
  return false;
}
function stopTabRunWake(tabId){
  const rec=runWakeTimers.get(tabId);
  if(rec?.timer)clearInterval(rec.timer);
  runWakeTimers.delete(tabId);
  const legacy=hiddenSubmitTimers.get(tabId);
  if(legacy){clearInterval(legacy);hiddenSubmitTimers.delete(tabId);}
}
function pauseTabRunWake(tabId){
  const rec=runWakeTimers.get(tabId);
  if(!rec)return;
  rec.run=false;
  if(!rec.submit)stopTabRunWake(tabId);
}
const ACTIVE_FAST_WAKE_PHASES=new Set(['inserting','submitting','responses']);
const TAB_DISCARD_GRACE_MS=15000;
const TAB_RECONNECT_RETRY_MS=1500;
const tabDiscardGraceTimers=new Map(); // tabId -> reconnect grace timeout preserving autoDiscardable:false & tabRunPhase
const tabReconnectRetryTimers=new Map(); // tabId -> 1500ms secondary reconnect-port push timer
const TERMINAL_RUN_PHASES=new Set(['idle','stopped','completed','complete','done','answered','failed','cancelled']);
function clearTabDiscardGrace(tabId){
  const t=tabDiscardGraceTimers.get(tabId);
  if(t){clearTimeout(t);tabDiscardGraceTimers.delete(tabId);}
  const rt=tabReconnectRetryTimers.get(tabId);
  if(rt){clearTimeout(rt);tabReconnectRetryTimers.delete(tabId);}
}
function isFrameWakeEligible(tabId,explicitPhase){
  if(isTabWakeSuppressed(tabId,explicitPhase))return false;
  const rec=runWakeTimers.get(tabId);
  if(rec?.run||rec?.submit)return true;
  const phase=explicitPhase||tabRunPhase.get(tabId)||'';
  return phase==='submitting'||phase==='inserting';
}
function runWakeIntervalFor(tabId,kind,phase){
  const p=phase||tabRunPhase.get(tabId)||'';
  if(kind==='submit'||ACTIVE_FAST_WAKE_PHASES.has(p))return 350;
  return 1500;
}
function ensureTabRunWake(tabId,port,kind,phase){
  if(kind==='run'&&isTabWakeSuppressed(tabId,phase)){
    pauseTabRunWake(tabId);
    syncRunKeepalive();
    return;
  }
  if(typeof setInterval!=='function')return;
  const wantIntervalMs=runWakeIntervalFor(tabId,kind,phase);
  let rec=runWakeTimers.get(tabId);
  if(!rec){
    rec={timer:null,submit:false,run:false,intervalMs:0};
    runWakeTimers.set(tabId,rec);
  }
  if(kind==='submit')rec.submit=true;
  if(kind==='run')rec.run=true;
  if(rec.timer&&rec.intervalMs===wantIntervalMs)return;
  if(rec.timer){clearInterval(rec.timer);rec.timer=null;}
  rec.intervalMs=wantIntervalMs;
  rec.timer=setInterval(()=>{
    if(tabPorts.get(tabId)!==port){stopTabRunWake(tabId);return;}
    if(rec.run&&isTabWakeSuppressed(tabId)){
      rec.run=false;
      if(!rec.submit){stopTabRunWake(tabId);return;}
    }
    const ts=Date.now();
    try{
      if(rec.run)port.postMessage({type:'gemini-office:run-wake',ts});
      if(rec.submit)port.postMessage({type:'gemini-office:wake-submit',ts});
    }catch{disconnectFailedTabPort(port);}
  },wantIntervalMs);
  rec.timer?.unref?.();
}

const tabPortDisconnectHandlers=new WeakMap();
function disconnectFailedTabPort(port){
  try{port.disconnect();}catch{}
  // Chrome may notify only the other endpoint of a locally initiated disconnect.
  // Run the same idempotent onDisconnect handler on the next task if the event was lost.
  const handler=tabPortDisconnectHandlers.get(port);
  if(handler)setTimeout(handler,0);
}
function abortPortRpcs(tabId,runId,reason){
  const group=portRpcControllers.get(tabId);
  if(!group)return;
  if(!runId)portRpcControllers.delete(tabId);
  for(const rpc of group.requests.values()){
    if(!runId||rpc.runId===runId)rpc.controller.abort(reason);
  }
  if(!runId)group.requests.clear();
}
function deliverPortReceipt(group,id,rpc){
  if(!rpc.receipt||!group.port)return;
  try{
    group.port.postMessage(rpc.receipt);
    group.requests.delete(id);
  }catch{disconnectFailedTabPort(group.port);}
}
function rebindPortRpcs(tabId,port){
  const sender=port.sender;
  let group=portRpcControllers.get(tabId);
  if(group){
    const previous=group.sender;
    const sameDocument=sender.documentId&&sender.documentId===previous.documentId&&
      accountScope(new URL(sender.url).pathname)===accountScope(new URL(previous.url).pathname);
    if(!sameDocument||(group.disconnectedAt!=null&&Date.now()-group.disconnectedAt>=TAB_DISCARD_GRACE_MS)){
      abortPortRpcs(tabId,null,Error('原请求文档已离开'));
      group=null;
    }
  }
  if(!group){
    group={sender,requests:new Map()};
    portRpcControllers.set(tabId,group);
  }
  group.port=port;
  group.disconnectedAt=null;
  for(const [id,rpc] of group.requests)deliverPortReceipt(group,id,rpc);
  return group;
}
// Long-lived SW <-> Content port for active runs/watches (defeats Chromium 60s hidden-tab timer throttling).
chrome.runtime?.onConnect?.addListener(port=>{
  if(port?.name==='go-card-studio-tab'){
    const csSender=port.sender;
    if(csSender?.id!==chrome.runtime.id || csSender?.url?.split(/[?#]/,1)[0]!==chrome.runtime.getURL('card-studio.html'))return;
    cardStudioPorts.add(port);
    wakeHelperReconnectIfPaused();
    syncRunKeepalive();
    port.onMessage.addListener(msg=>{
      if(msg?.type==='ping'){
        try{port.postMessage({type:'pong',ts:Date.now()});}catch{}
      }
    });
    port.onDisconnect.addListener(()=>{
      void chrome.runtime.lastError;
      cardStudioPorts.delete(port);
      syncRunKeepalive();
    });
    return;
  }
  if(port?.name!=='go-native-tab')return;
  const tabId=port.sender?.tab?.id;
  const sender=port.sender;
  if(!Number.isInteger(tabId))return;
  const rpcSource=sender.id===chrome.runtime.id&&sender.frameId===0&&sender.url?.startsWith('https://gemini.google.com/');
  const oldPort=tabPorts.get(tabId);
  if(!rpcSource&&(oldPort?.sender?.frameId===0||portRpcControllers.has(tabId)))return;
  if(oldPort&&oldPort!==port)stopTabRunWake(tabId);
  clearTabDiscardGrace(tabId);
  tabPorts.set(tabId,port);
  tabPortDisconnectedAt.delete(tabId);
  tabLastHeartbeat.set(tabId,Date.now());
  wakeHelperReconnectIfPaused();
  let frameTimer=null;
  const rpcGroup=rpcSource?rebindPortRpcs(tabId,port):null;
  if(oldPort&&oldPort!==port){try{oldPort.disconnect();}catch{}}
  // Prevent Edge Sleeping Tabs / Chromium tab discard while an autonomous run is active.
  try{void chrome.tabs?.update?.(tabId,{autoDiscardable:false})?.catch?.(()=>{});}catch{}
  syncRunKeepalive();
  port.onMessage.addListener(msg=>{
    if(tabPorts.get(tabId)!==port||!msg||typeof msg!=='object')return;
    tabLastHeartbeat.set(tabId,Date.now());
    if(msg.type==='gemini-office:rpc-ping')return;
    if(msg.type==='gemini-office:rpc-req'){
      const id=msg.rpc_id;
      if(typeof id!=='string'||!id||id.length>120||rpcGroup?.requests.has(id))return;
      if(!rpcSource||!['call','execute_wave','ready_calls','cancel_rpc','archive_receipt'].includes(msg.op)){
        try{port.postMessage({type:'gemini-office:rpc-res',rpc_id:id,result:{ok:false,error:'请求来源或操作无效'}});}catch{}
        return;
      }
      const binding=tabSessionCache.get(tabId);
      const runId=msg.payload?.run_id||(binding?.token===msg.payload?.token?binding?.runId:'');
      const rpc={runId,controller:new AbortController(),receipt:null};
      rpcGroup.requests.set(id,rpc);
      const respond=result=>{
        if(rpcGroup.requests.get(id)!==rpc)return;
        rpc.receipt={type:'gemini-office:rpc-res',rpc_id:id,result};
        deliverPortReceipt(rpcGroup,id,rpc);
      };
      handleRelayMessage({...msg.payload,type:'gemini-office:native',op:msg.op},sender,respond,rpc.controller.signal);
      return;
    }
    if(msg.type==='frame_wake'){
      const wakePhase=typeof msg.phase==='string'&&msg.phase?msg.phase:'';
      if((wakePhase==='submitting'||wakePhase==='inserting')&&(!tabRunPhase.get(tabId)||tabGraceRetainedPhase.has(tabId))){
        setTabRunPhase(tabId,wakePhase);
      }
      if(frameTimer===null&&isFrameWakeEligible(tabId,wakePhase)){
        frameTimer=setTimeout(()=>{
          frameTimer=null;
          if(tabPorts.get(tabId)===port&&isFrameWakeEligible(tabId,wakePhase)){
            try{port.postMessage({type:'gemini-office:frame-wake'});}catch{}
          }
        },100);
      }
      return;
    }
    if(msg.type==='ping'){
      try{port.postMessage({type:'pong',ts:Date.now(),...(rpcSource?{rpc_version:1}:{})});}catch{}
      return;
    }
    if(msg.type==='watch_event_ack'){
      void acknowledgeWatchDelivery(msg).catch(()=>{});
      return;
    }
    if(msg.type==='run_wake_start'){
      if(typeof msg.phase==='string'&&msg.phase)setTabRunPhase(tabId,msg.phase);
      ensureTabRunWake(tabId,port,'run',msg.phase);
    }else if(msg.type==='run_wake_stop'){
      pauseTabRunWake(tabId);
    }else if(msg.type==='submit_wake_start'){
      ensureTabRunWake(tabId,port,'submit');
    }else if(msg.type==='submit_wake_stop'){
      const rec=runWakeTimers.get(tabId);
      if(rec){rec.submit=false;if(!rec.run)stopTabRunWake(tabId);}
      const t=hiddenSubmitTimers.get(tabId);
      if(t){clearInterval(t);hiddenSubmitTimers.delete(tabId);}
    }else if(msg.type==='resubscribe'){
      void resubscribeActiveWatches({force:true,since_seq:msg.since_seq,run_id:msg.run_id,chat_route:msg.chat_route,replayToTabId:tabId});
    }
  });
  const onDisconnect=(tabClosed=false)=>{
    clearTimeout(frameTimer);
    void chrome.runtime.lastError;
    if(tabPorts.get(tabId)===port){
      const prevPhase=tabRunPhase.get(tabId)||'';
      const prevWake=runWakeTimers.get(tabId);
      const hadActiveWake=!!(prevWake?.run||prevWake?.submit);
      const hadActivePhase=!!(prevPhase&&!TERMINAL_RUN_PHASES.has(prevPhase)&&!tabGraceRetainedPhase.has(tabId));
      const hadActiveWatches=activeWatchCountForTab(tabId)>0;
      if(rpcGroup){rpcGroup.port=null;rpcGroup.disconnectedAt=Date.now();}
      const wasActiveRun=!tabClosed&&(hadActiveWake||hadActivePhase||hadActiveWatches||rpcGroup?.requests.size>0);
      tabPorts.delete(tabId);
      tabPortDisconnectedAt.set(tabId,Date.now());
      tabSessionCache.delete(tabId);
      tabLastHeartbeat.delete(tabId);
      stopTabRunWake(tabId);
      if(wasActiveRun){
        // Wave 6A Conflict #2: MV3 5-min port disconnect resilience — preserve tabRunPhase & autoDiscardable:false
        // across the 15s grace window, push reconnect-port immediately, and send a 1500ms secondary push.
        if(prevPhase)tabGraceRetainedPhase.add(tabId);
        clearTabDiscardGrace(tabId);
        const graceTimer=setTimeout(()=>{
          if(tabDiscardGraceTimers.get(tabId)===graceTimer)tabDiscardGraceTimers.delete(tabId);
          const rt=tabReconnectRetryTimers.get(tabId);
          if(rt){clearTimeout(rt);tabReconnectRetryTimers.delete(tabId);}
          if(!tabPorts.has(tabId)){
            abortPortRpcs(tabId,null,Error('标签页重连宽限已结束'));
            deleteTabRunPhase(tabId);
            try{void chrome.tabs?.update?.(tabId,{autoDiscardable:true})?.catch?.(()=>{});}catch{}
          }
          syncRunKeepalive();
        },TAB_DISCARD_GRACE_MS);
        graceTimer?.unref?.();
        tabDiscardGraceTimers.set(tabId,graceTimer);
        const pushReconnect=attempt=>{
          if(tabPorts.has(tabId))return;
          try{
            void chrome.tabs?.sendMessage?.(tabId,{
              type:'gemini-office:reconnect-port',
              reason:'port_disconnect',
              prevPhase:prevPhase||'active',
              attempt,
              ts:Date.now()
            })?.catch?.(()=>{});
          }catch{}
        };
        pushReconnect(1);
        const retryTimer=setTimeout(()=>{
          if(tabReconnectRetryTimers.get(tabId)===retryTimer)tabReconnectRetryTimers.delete(tabId);
          if(!tabPorts.has(tabId))pushReconnect(2);
        },TAB_RECONNECT_RETRY_MS);
        retryTimer?.unref?.();
        tabReconnectRetryTimers.set(tabId,retryTimer);
      }else{
        abortPortRpcs(tabId,null,Error('标签页已关闭或断开'));
        deleteTabRunPhase(tabId);
        clearTabDiscardGrace(tabId);
        try{void chrome.tabs?.update?.(tabId,{autoDiscardable:true})?.catch?.(()=>{});}catch{}
      }
      syncRunKeepalive();
    }
  };
  tabPortDisconnectHandlers.set(port,onDisconnect);
  port.onDisconnect.addListener(()=>onDisconnect());
});

function startSwKeepalive() {
  activeNativeCalls++;
  syncRunKeepalive();
}
function stopSwKeepalive() {
  activeNativeCalls=Math.max(0,activeNativeCalls-1);
  syncRunKeepalive();
}
function waitForRecovery(ms,signal){
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const abort=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},ms);
    signal?.addEventListener('abort',abort,{once:true});
  });
}
function buildReconcileCall(name,args) {
  if (!args || typeof args!=='object') return null;
  const projectRoot=typeof args.project_root==='string' && args.project_root?{project_root:args.project_root}:{};
  if (name==='windows.Window' && typeof args.request_id==='string' && args.request_id && Number.isSafeInteger(args.hwnd)) {
    return {name:'windows.Window',arguments:{action:'status',request_id:args.request_id,hwnd:args.hwnd}};
  }
  if (name==='windows.App' && args.mode==='open_target' && typeof args.target==='string' && args.target && typeof args.request_id==='string' && args.request_id) {
    return {name,arguments:{...args,mode:'launch_status'}};
  }
  if (name==='windows.App' && (args.mode??'launch')==='launch' && typeof args.app_id==='string' && args.app_id && typeof args.request_id==='string' && args.request_id) {
    return {name,arguments:{mode:'launch_status',app_id:args.app_id,request_id:args.request_id}};
  }
  if (name==='windows.App' && args.mode==='launch_executable' && typeof args.executable==='string' && args.executable) {
    return {name,arguments:{mode:'launch_status',executable:args.executable,...(args.cwd?{cwd:args.cwd}:{})}};
  }
  if (name==='windows.App' && args.mode==='launch' && args.kind==='game' && args.name && args.folder && args.request_id) {
    return {name,arguments:{mode:'launch_status',kind:'game',name:args.name,folder:args.folder,request_id:args.request_id,
      ...(args.include_snapshot===true?{include_snapshot:true}:{})}};
  }
  if (name==='office.wait' && (typeof args.watch_id==='string' && args.watch_id || typeof args.request_id==='string' && args.request_id)) {
    return {name:'office.wait',arguments:{action:'status',...(args.watch_id?{watch_id:args.watch_id}:{}),...(args.request_id?{request_id:args.request_id}:{})}};
  }
  if (name==='office.browser' && typeof args.request_id==='string' && args.request_id) {
    const {action,tab_id,request_id}=args;
    if (!['open','attach','navigate','act','run_plan','reload','close','cancel','watch_download','wait_until_settled'].includes(action)) return null;
    let surface=args.surface;
    if (surface!=null && surface!=='daily' && surface!=='work') return null;
    if (tab_id!=null) {
      if (!Number.isSafeInteger(tab_id)) return null;
      const tabSurface=tab_id>=0?'daily':'work';
      if (surface && surface!==tabSurface) return null;
      surface=tabSurface;
    }
    if (action==='attach') {
      if (surface==='work') return null;
      surface='daily';
    } else if (action==='open') {
      surface=surface || 'work';
    } else if (!surface || (tab_id==null && action!=='cancel')) return null;
    // The same request ID can exist in both ledgers. Only ask the original owner.
    return {name,arguments:{action:'status',surface,request_id,...(tab_id!=null?{tab_id}:{})}};
  }
  if ((name==='office.code_exec' || name==='office.python_script') && typeof args.run_id==='string' && args.run_id) {
    return {name,arguments:{action:'status',run_id:args.run_id,...projectRoot}};
  }
  if (name==='office.batch' && (typeof args.request_id==='string' && args.request_id || typeof args.batch_id==='string' && args.batch_id)) {
    return {name:'office.batch',arguments:{action:'status',...(args.request_id?{request_id:args.request_id}:{}),...(args.batch_id?{batch_id:args.batch_id}:{}),...projectRoot}};
  }
  if ((name==='office.deliver' || name==='office.fill_template') && typeof args.job_id==='string' && args.job_id) {
    return {name:'office.status',arguments:{job_id:args.job_id,...projectRoot}};
  }
  return null;
}
const DIRECT_DAILY_READ_ACTIONS=new Set(['tabs','snapshot','extract','diagnostics','console_logs','network_errors','screenshot','network','downloads','status']);
const DIRECT_DAILY_WRITE_ACTIONS=new Set(['open','attach','navigate','act','run_plan','reload','close','cancel','eval']);
const DIRECT_DAILY_IMAGE_REMINDER='截图须以 Gemini 实际收到的图片附件为准。若没有图片附件，不要声称看到了截图；可用页面文字继续读取，或报告图片传输未完成。';
const DIRECT_DAILY_SNAPSHOT_INLINE_CHARS=6000;
const DIRECT_DAILY_INLINE_CHARS=12000;
const DIRECT_DAILY_EVAL_UNSAFE_RE=/(?:169\.254\.(?:169\.254|170\.2|\d{1,3}\.\d{1,3})|100\.100\.100\.200|fd00:ec2::254|metadata\.google\.internal|metadata\.goog|metadata\.azure\.internal|(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|0\.0\.0\.0):3006|\bdocument\.cookie\b|\bnavigator\.credentials\b|\bchrome\.(?:runtime|storage|tabs|cookies|debugger)\b)/i;
const DIRECT_DAILY_EVAL_EXFIL_RE=/\b(?:localStorage|sessionStorage)\b[\s\S]{0,400}\b(?:fetch|XMLHttpRequest|sendBeacon|WebSocket)\b|\b(?:fetch|XMLHttpRequest|sendBeacon|WebSocket)\b[\s\S]{0,400}\b(?:localStorage|sessionStorage)\b/i;

function checkDailyDirectUrlSafety(rawUrl) {
  if (typeof rawUrl!=='string' || !rawUrl.trim()) return {ok:true};
  let parsed;
  try {parsed=new URL(rawUrl);} catch {
    return {ok:false,reason:'invalid_url',error:'无效的网页地址'};
  }
  const host=parsed.hostname.toLowerCase().replace(/\.$/,'');
  const bare=host.startsWith('[') && host.endsWith(']') ? host.slice(1,-1) : host;
  const isMeta=typeof globalThis.geminiOfficeIsCloudMetadataHost==='function'
    ? globalThis.geminiOfficeIsCloudMetadataHost(bare)
    : (bare==='169.254.169.254' || bare==='169.254.170.2' || bare==='100.100.100.200' || bare==='fd00:ec2::254' || bare.startsWith('169.254.') || /^fe80:/i.test(bare) || bare==='metadata.google.internal' || bare==='metadata.goog' || bare==='metadata.azure.internal');
  if (isMeta) {
    return {ok:false,reason:'cloud_metadata_blocked',error:'cloud_metadata_blocked：禁止通过日常页访问云元数据或链路本地地址'};
  }
  if (typeof globalThis.geminiOfficeWorkUrl==='function') {
    try {globalThis.geminiOfficeWorkUrl(parsed.href);}
    catch (err) {
      const msg=String(err?.message || err);
      const reason=msg.startsWith('cloud_metadata_blocked')?'cloud_metadata_blocked':'protected_page';
      return {ok:false,reason,error:msg};
    }
  } else {
    const isLoop=(bare==='localhost' || bare.endsWith('.localhost') || bare==='::1' || bare==='0.0.0.0' || /^127\./.test(bare));
    if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password || (isLoop && parsed.port==='3006')) {
      return {ok:false,reason:'protected_page',error:'protected_page：禁止访问受保护地址或内部网关端口'};
    }
  }
  return {ok:true};
}

function checkDailyDirectEvalSafety(args) {
  const code=String(args?.script ?? args?.expression ?? args?.code ?? '');
  if (!code.trim()) return {ok:true};
  if (DIRECT_DAILY_EVAL_UNSAFE_RE.test(code) || DIRECT_DAILY_EVAL_EXFIL_RE.test(code)) {
    return {ok:false,reason:'unsafe_eval_blocked',error:'unsafe_eval_blocked：禁止在日常页 eval 中访问云元数据、内部网关 :3006 或读取/外传凭据与扩展接口'};
  }
  return {ok:true};
}

const DIRECT_DAILY_CONTROL_COLUMNS=['ref','parent_ref','role','name','label','value','point_1000','rect_1000','automation_id','patterns','mark',
  'focused','enabled','disabled','checked','selected','window_label','name_truncated','value_truncated'];
const DIRECT_DAILY_MARK_COLUMNS=['mark','id','source','role','name','point_1000','rect_1000','text'];

function encodeDirectDailyColumnar(rows,primaryKey,baseColumns) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const extra=[];
  for (const row of rows) {
    if (!row || typeof row!=='object') continue;
    for (const key of Object.keys(row)) {
      if (!baseColumns.includes(key) && !extra.includes(key)) extra.push(key);
    }
  }
  const filled=key=>rows.reduce((n,row)=>n+(row?.[key]!==undefined && row?.[key]!==null?1:0),0);
  const cols=[...baseColumns,...extra]
    .map((key,index)=>({key,index,count:filled(key)}))
    .filter(c=>c.count>0)
    .sort((a,b)=>(a.key===primaryKey?-1:b.key===primaryKey?1:b.count-a.count || a.index-b.index))
    .map(c=>c.key);
  const encoded=rows.map(row=>{
    const cells=cols.map(key=>row?.[key]===undefined?null:row[key]);
    let end=cells.length;
    while (end>0 && cells[end-1]===null) end--;
    return cells.slice(0,end);
  });
  return {cols,rows:encoded};
}

function columnarDirectDailyTarget(target) {
  if (!target || typeof target!=='object' || Array.isArray(target)) return target;
  const isObs=Boolean(target.view || target.surface || target.tab_id!==undefined || Array.isArray(target.frames) || Array.isArray(target.controls));
  if (!isObs) return target;
  const copy={...target};
  if (Array.isArray(copy.controls) && copy.controls.length) {
    copy.controls=encodeDirectDailyColumnar(copy.controls,'ref',DIRECT_DAILY_CONTROL_COLUMNS);
  }
  if (Array.isArray(copy.marks) && copy.marks.length) {
    const pk=copy.marks.some(r=>r && r.mark!==undefined)?'mark':'id';
    copy.marks=encodeDirectDailyColumnar(copy.marks,pk,DIRECT_DAILY_MARK_COLUMNS);
  }
  if (Array.isArray(copy.frames)) {
    copy.frames=copy.frames.map(frame=>{
      if (!frame || typeof frame!=='object') return frame;
      const fc={...frame};
      if (Array.isArray(fc.controls) && fc.controls.length) {
        fc.controls=encodeDirectDailyColumnar(fc.controls,'ref',DIRECT_DAILY_CONTROL_COLUMNS);
      }
      if (Array.isArray(fc.marks) && fc.marks.length) {
        const pk=fc.marks.some(r=>r && r.mark!==undefined)?'mark':'id';
        fc.marks=encodeDirectDailyColumnar(fc.marks,pk,DIRECT_DAILY_MARK_COLUMNS);
      }
      return fc;
    });
  }
  return copy;
}

function columnarDirectDailyObservation(record) {
  if (!record || typeof record!=='object' || Array.isArray(record)) return record;
  let out=columnarDirectDailyTarget(record);
  if (out.snapshot && typeof out.snapshot==='object') {
    out={...out,snapshot:columnarDirectDailyTarget(out.snapshot)};
  }
  if (out.observation && typeof out.observation==='object') {
    out={...out,observation:columnarDirectDailyTarget(out.observation)};
  }
  return out;
}

function isColumnarTable(val) {
  return Boolean(val && !Array.isArray(val) && Array.isArray(val.cols) && Array.isArray(val.rows));
}

function fitDirectDailyArray(items,build,budget) {
  if (!Array.isArray(items) || !items.length) return {count:0,out:build([],0)};
  let lo=0,hi=items.length,bestCount=0,bestOut=build([],0);
  while (lo<=hi) {
    const mid=Math.floor((lo+hi)/2);
    const cand=build(items.slice(0,mid),mid);
    if (JSON.stringify(cand).length<=budget) {
      bestCount=mid;bestOut=cand;lo=mid+1;
    } else {
      hi=mid-1;
    }
  }
  return {count:bestCount,out:bestOut};
}

function trimDirectDailySnapshot(snap,budget) {
  if (!snap || typeof snap!=='object' || Array.isArray(snap)) return snap;
  if (JSON.stringify(snap).length<=budget) return snap;
  const out={...snap};
  const maxTextChars=Math.max(400,Math.min(1800,Math.floor(budget*0.30)));
  if (typeof out.main_text==='string' && out.main_text.length>maxTextChars) {
    out.main_text=out.main_text.slice(0,maxTextChars);
    out.main_text_truncated=true;
  }
  if (typeof out.text==='string' && out.text.length>maxTextChars) {
    out.text=out.text.slice(0,maxTextChars);
    out.text_truncated=true;
  }
  if (Array.isArray(out.frames) && out.frames.length) {
    // Frame-aware budget trimming: preserve frames[0] controls instead of wiping frames[]!
    const frames=out.frames.map((f,idx)=>{
      const copy={...f};
      if (out.main_text && copy.text) delete copy.text;
      if (out.main_text && copy.main_text && idx===0) delete copy.main_text;
      if (typeof copy.main_text==='string' && copy.main_text.length>400) {
        copy.main_text=copy.main_text.slice(0,400);
        copy.main_text_truncated=true;
      }
      if (Array.isArray(copy.tables) && copy.tables.length) {
        copy.tables=copy.tables.slice(0,2).map(t=>Array.isArray(t)?t.slice(0,6):t);
        if (f.tables.length>2 || f.tables.some(t=>Array.isArray(t) && t.length>6)) copy.truncated=true;
      }
      if (Array.isArray(copy.controls)) {
        copy.controls=copy.controls.map(c=>c && typeof c==='object' && Array.isArray(c.options) && c.options.length>6
          ? {...c,options:c.options.slice(0,6),options_truncated:true} : c);
      }
      return copy;
    });
    out.frames=frames;
    if (JSON.stringify(out).length>budget) {
      for (const f of frames) {
        if (Array.isArray(f.tables) && f.tables.length) {f.tables=[];f.tables_truncated=true;f.truncated=true;}
      }
    }
    if (JSON.stringify(out).length>budget) {
      // Trim secondary frames first, then binary-search frames[0].controls to fit cleanly inside budget.
      for (let fi=frames.length-1;fi>=1 && JSON.stringify(out).length>budget;fi--) {
        const f=frames[fi];
        if (isColumnarTable(f.controls) && f.controls.rows.length) {
          const total=f.controls.rows.length;
          const sliced=f.controls.rows.slice(0,Math.min(5,total));
          f.controls={cols:f.controls.cols,rows:sliced};
          if (sliced.length<total) {
            f.controls_shown=sliced.length;
            f.controls_total=f.control_count ?? total;
            f.controls_truncated=true;
            f.truncated=true;
          }
        } else if (Array.isArray(f.controls) && f.controls.length) {
          const total=f.controls.length;
          f.controls=f.controls.slice(0,Math.min(5,total));
          if (f.controls.length<total) {
            f.controls_shown=f.controls.length;
            f.controls_total=f.control_count ?? total;
            f.controls_truncated=true;
            f.truncated=true;
          }
        }
      }
      const f0=frames[0];
      if (f0 && (Array.isArray(f0.controls) || isColumnarTable(f0.controls)) && JSON.stringify(out).length>budget) {
        const colWrap=isColumnarTable(f0.controls);
        const origControls=colWrap ? f0.controls.rows : f0.controls;
        const origCols=colWrap ? f0.controls.cols : null;
        const origTotal=f0.control_count ?? origControls.length;
        const fitted=fitDirectDailyArray(origControls,(rows,n)=>{
          const nextF0={
            ...f0,
            controls:colWrap ? {cols:origCols,rows} : rows,
            ...(n<origControls.length ? {
              controls_shown:n,
              controls_total:origTotal,
              controls_truncated:true,
              next_control_offset:(f0.control_offset || 0)+n,
              truncated:true
            } : {})
          };
          return {...out,frames:[nextF0,...frames.slice(1)],truncated:true,
            next:'快照已按内联预算截断，请用 query/role/region_1000/in_viewport 或 control_offset 精确筛选。'};
        },budget);
        return fitted.out;
      }
    }
  }
  for (const listKey of ['controls','added_controls','changed_controls','items','tables']) {
    if (isColumnarTable(out[listKey]) && JSON.stringify(out).length>budget) {
      const orig=out[listKey];
      const fitted=fitDirectDailyArray(orig.rows,(rows,n)=>({
        ...out,[listKey]:{cols:orig.cols,rows},
        ...(n<orig.rows.length?{[listKey+'_shown']:n,[listKey+'_total']:orig.rows.length,truncated:true}:{})
      }),budget);
      Object.assign(out,fitted.out);
    } else if (Array.isArray(out[listKey]) && JSON.stringify(out).length>budget) {
      const orig=out[listKey];
      const fitted=fitDirectDailyArray(orig,(rows,n)=>({
        ...out,[listKey]:rows,
        ...(n<orig.length?{[listKey+'_shown']:n,[listKey+'_total']:orig.length,truncated:true}:{})
      }),budget);
      Object.assign(out,fitted.out);
    }
  }
  if (JSON.stringify(out).length>budget && typeof out.main_text==='string' && out.main_text.length>200) {
    const excess=JSON.stringify(out).length-budget+120;
    out.main_text=out.main_text.slice(0,Math.max(120,out.main_text.length-excess));
    out.main_text_truncated=true;
    out.truncated=true;
  }
  if (JSON.stringify(out).length>budget && typeof out.preview==='string' && out.preview.length>200) {
    const excess=JSON.stringify(out).length-budget+120;
    out.preview=out.preview.slice(0,Math.max(120,out.preview.length-excess));
    out.truncated=true;
  }
  return out;
}

function applyDirectDailyInlineBudget(body,action) {
  if (!body || typeof body!=='object' || Array.isArray(body)) return body;
  const budget=action==='snapshot' ? DIRECT_DAILY_SNAPSHOT_INLINE_CHARS : DIRECT_DAILY_INLINE_CHARS;
  let next=body;
  if (next.observation && typeof next.observation==='object') {
    const obsBudget=Math.min(DIRECT_DAILY_SNAPSHOT_INLINE_CHARS,Math.max(2000,budget-1800));
    if (JSON.stringify(next.observation).length>obsBudget) {
      next={...next,observation:trimDirectDailySnapshot(next.observation,obsBudget)};
    }
  }
  if (JSON.stringify(next).length>budget) {
    next=trimDirectDailySnapshot(next,budget);
  }
  return next;
}

async function buildDirectDailyImageEnvelopes(images) {
  const ids=[];
  const envelopes=[];
  for (const img of images.slice(0,3)) {
    if (!img || typeof img.data!=='string' || !img.data.length || !['image/png','image/jpeg','image/webp'].includes(img.mimeType)) continue;
    const bin=atob(img.data);
    const bytes=new Uint8Array(bin.length);
    for (let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
    const hashBuf=await crypto.subtle.digest('SHA-256',bytes);
    const sha256=[...new Uint8Array(hashBuf)].map(b=>b.toString(16).padStart(2,'0')).join('');
    const id=crypto.randomUUID();
    ids.push(id);
    const env={v:1,id,mime:img.mimeType,bytes:bytes.length,sha256,
      ...(Number.isInteger(img.preview_width)&&img.preview_width>0&&Number.isInteger(img.preview_height)&&img.preview_height>0
        ? {preview_width:img.preview_width,preview_height:img.preview_height} : {}),
      data:img.data};
    envelopes.push(`[[GEMINI_OFFICE_IMAGE_V1 ${JSON.stringify(env)}]]`);
  }
  return {ids,envelopes};
}
async function formatDirectDailyEnvelope(raw,action='') {
  const {_image,_images,...rest}=raw && typeof raw==='object' && !Array.isArray(raw)
    ? raw
    : {ok:false,error:'日常页执行回执无效'};
  const columnar=columnarDirectDailyObservation({surface:'daily',...rest});
  const body=applyDirectDailyInlineBudget(columnar,action);
  const imgs=Array.isArray(_images)?_images:(_image?[_image]:[]);
  const content=[];
  if (imgs.length) {
    const {ids,envelopes}=await buildDirectDailyImageEnvelopes(imgs);
    if (ids.length) {
      delete body.image_receipt_ids;
      content.push(JSON.stringify({image_receipt_ids:ids,...body}));
      for (const env of envelopes) content.push(env);
      content.push(DIRECT_DAILY_IMAGE_REMINDER);
    } else {
      content.push(JSON.stringify(body));
    }
  } else {
    content.push(JSON.stringify(body));
  }
  return {ok:body.ok!==false,direct_daily:true,content};
}
function withRelaySignal(promise,signal){
  if(!signal)return promise;
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    if(signal.aborted)abort();
    else signal.addEventListener('abort',abort,{once:true});
    Promise.resolve(promise).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
  });
}
function stopDirectBrowserRun(runId,reason){
  for(const controller of activeDirectBrowserControllers.get(runId)||[])controller.abort(reason);
}
async function tryDirectDailyBrowserCall(message,ctx,signal){
  if(message?.name!=='office.browser'||!ctx.callRunId)return directDailyBrowserCall(message,ctx,signal);
  const runId=ctx.callRunId,controller=new AbortController();
  let controllers=activeDirectBrowserControllers.get(runId);
  if(!controllers)activeDirectBrowserControllers.set(runId,controllers=new Set());
  controllers.add(controller);
  const abort=()=>controller.abort(signal.reason);
  if(signal?.aborted)abort();
  else signal?.addEventListener('abort',abort,{once:true});
  try{return await withRelaySignal(directDailyBrowserCall(message,ctx,controller.signal),controller.signal);}
  finally{
    signal?.removeEventListener('abort',abort);
    controllers.delete(controller);
    if(!controllers.size)activeDirectBrowserControllers.delete(runId);
  }
}
async function directDailyBrowserCall(message,ctx,signal) {
  if (message?.name!=='office.browser' || typeof officeBrowser!=='function') return {handled:false};
  if (message.reference_targets!==undefined || message.recover_only===true || message.operation_id) return {handled:false};
  const args=message.args;
  if (!args || typeof args!=='object' || Array.isArray(args)) return {handled:false};
  if (args.surface==='work' || args.work_origin || args.cdp_url || args.result_view!==undefined) return {handled:false};
  const action=String(args.action || '');
  const isRead=DIRECT_DAILY_READ_ACTIONS.has(action);
  const isWrite=DIRECT_DAILY_WRITE_ACTIONS.has(action);
  if (!isRead && !isWrite) return {handled:false};
  let targetTab=null;
  if (args.surface==='daily') {
    if (args.tab_id!=null && (!Number.isInteger(args.tab_id) || args.tab_id<0)) return {handled:false};
    if (Number.isInteger(args.tab_id) && typeof chrome?.tabs?.get==='function') {
      targetTab=await chrome.tabs.get(args.tab_id).catch(()=>null);
    }
  } else if (args.surface==null) {
    if (!Number.isInteger(args.tab_id) || args.tab_id<=0) return {handled:false};
    targetTab=typeof chrome?.tabs?.get==='function'
      ? await chrome.tabs.get(args.tab_id).catch(()=>null)
      : null;
    if (!targetTab || targetTab.id!==args.tab_id) return {handled:false};
  } else {
    return {handled:false};
  }
  const emitDirectTrace=(ok,startedAt,tabId)=>{
    if (!ctx?.callRunId || !ctx?.owned?.run_owner || typeof nativeOffice!=='function') return;
    void nativeOffice({
      operation:'run_journal',
      action:'append',
      run_id:ctx.callRunId,
      run_owner:ctx.owned.run_owner,
      ...(Number.isInteger(ctx.bound?.round)?{round:ctx.bound.round}:{}),
      kind:'daily_browser_direct',
      summary:`office.browser(${action}) direct SW (${ok?'ok':'error'}, ${Date.now()-startedAt}ms)`,
      data:{
        tool:'office.browser',
        surface:'daily',
        action,
        tab_id:Number.isInteger(tabId)?tabId:null,
        ok,
        direct_daily:true,
        elapsed_ms:Date.now()-startedAt
      }
    }).catch(()=>{});
  };
  const startedAt=Date.now();
  // Close 2-hop SSRF / cloud-metadata / protected-host bypass on BOTH args.url and live tab.url.
  for (const candidateUrl of [args.url,targetTab?.url]) {
    const urlCheck=checkDailyDirectUrlSafety(candidateUrl);
    if (!urlCheck.ok) {
      const blocked={ok:false,direct_daily:true,content:[JSON.stringify({ok:false,surface:'daily',status:'blocked',reason:urlCheck.reason,error:urlCheck.error})]};
      emitDirectTrace(false,startedAt,args.tab_id);
      return {handled:true,result:blocked};
    }
  }
  if (action==='eval') {
    const evalCheck=checkDailyDirectEvalSafety(args);
    if (!evalCheck.ok) {
      const blocked={ok:false,direct_daily:true,content:[JSON.stringify({ok:false,surface:'daily',status:'blocked',reason:evalCheck.reason,error:evalCheck.error})]};
      emitDirectTrace(false,startedAt,args.tab_id);
      return {handled:true,result:blocked};
    }
  }
  if (isWrite) {
    if (ctx?.bound?.readOnlyTurn===true) {
      const blocked={ok:false,direct_daily:true,content:[JSON.stringify({ok:false,surface:'daily',status:'readonly',error:'当前电脑权限为只读'})]};
      emitDirectTrace(false,startedAt,args.tab_id);
      return {handled:true,result:blocked};
    }
    let policyStatus=null;
    if (typeof getDesktopStatus==='function') {
      // Cached 500ms TTL + instant invalidation via stop_state_changed host event frame & mode toggles.
      policyStatus=await getDesktopStatus(false).catch(()=>null);
    }
    if (!policyStatus?.ok) {
      const blocked={ok:false,direct_daily:true,content:[JSON.stringify({ok:false,surface:'daily',status:'readonly',error:'当前电脑权限为只读'})]};
      emitDirectTrace(false,startedAt,args.tab_id);
      return {handled:true,result:blocked};
    }
    if (policyStatus.desktop_stopped===true) {
      const blocked={ok:false,direct_daily:true,content:[JSON.stringify({ok:false,surface:'daily',status:'desktop_stopped',error:'桌面操作已由组合键停止，可在办公面板恢复'})]};
      emitDirectTrace(false,startedAt,args.tab_id);
      return {handled:true,result:blocked};
    }
    const mode=typeof normalizeAccessMode==='function'
      ? normalizeAccessMode(policyStatus.access_mode)
      : String(policyStatus.access_mode || 'background').trim().toLowerCase();
    if (mode==='readonly') {
      const blocked={ok:false,direct_daily:true,content:[JSON.stringify({ok:false,surface:'daily',status:'readonly',error:'当前电脑权限为只读'})]};
      emitDirectTrace(false,startedAt,args.tab_id);
      return {handled:true,result:blocked};
    }
    if (action==='eval' && mode==='background') {
      // In background mode, route daily eval through host policy/approval gate rather than bypassing it.
      return {handled:false};
    }
  }
  const {surface:_s,chat_session_id:_cs1,_chat_session_id:_cs2,chatSessionId:_cs3,chat_tab_id:_ct1,tabId:_ct2,
    ownerChatTabId:_ct3,owner_chat_tab_id:_ct4,holder_label:_hl,...cleanArgs}=args;
  signal?.throwIfAborted();
  const directTask={...cleanArgs,surface:'daily',chat_session_id:ctx.chatSessionId,run_id:ctx.callRunId||''};
  globalThis.geminiOfficeReviewGuard?.bindDaily(directTask,ctx.sender?.tab?.id,ctx.bound);
  let envelope;
  let resolvedTabId=Number.isInteger(args.tab_id)?args.tab_id:null;
  const notifyAbort=()=>{
    if(Number.isInteger(resolvedTabId)&&ctx.callRunId){
      void chrome.tabs.sendMessage(resolvedTabId,{type:'daily_abort',action:'daily_abort',run_id:ctx.callRunId}).catch(()=>{});
    }
  };
  const dispatch=queued=>{
    signal?.throwIfAborted();
    signal?.addEventListener('abort',notifyAbort,{once:true});
    return queued?executeDailyTask(directTask,{_inTabQueue:true}):officeBrowser(directTask);
  };
  try {
    // Check the signal again when this tab's existing FIFO actually grants the turn.
    const useQueue=Number.isInteger(resolvedTabId)&&!['status','cancel'].includes(action)&&
      typeof enqueueDailyTab==='function'&&typeof executeDailyTask==='function';
    const raw=await withRelaySignal(useQueue?enqueueDailyTab(resolvedTabId,()=>dispatch(true)):dispatch(false),signal);
    if (Number.isInteger(raw?.tab_id)) resolvedTabId=raw.tab_id;
    envelope=await formatDirectDailyEnvelope(raw,action);
  } catch (err) {
    signal?.throwIfAborted();
    const msg=String(err?.message || err);
    const isSiteDisabled=err?.code==='site_disabled'||/^site_disabled\b/.test(msg);
    const payload=isSiteDisabled
      ? {
          ok:false,
          surface:'daily',
          code:'site_disabled',
          all_sites_disabled:Boolean(err?.allSitesDisabled),
          ...(typeof err?.siteOrigin==='string'&&err.siteOrigin?{origin:err.siteOrigin}:{}),
          error:msg,
          hint:'可在侧栏开启日常标签页访问（全站访问），或改用 surface:"work" 在独立工作标签页打开'
        }
      : {ok:false,surface:'daily',error:msg};
    envelope={ok:false,direct_daily:true,content:[JSON.stringify(payload)]};
  }finally{signal?.removeEventListener('abort',notifyAbort);}
  emitDirectTrace(envelope.ok,startedAt,resolvedTabId);
  return {handled:true,result:envelope};
}
class HelperDisconnected extends Error {
  constructor(reason) {
    super('本机连接中断，请核对原作业状态'+(reason?' ('+reason+')':''));
  }
}
class HelperTimeout extends Error {
  constructor(timeoutMs) {
    super('请求超时('+Math.round(timeoutMs/1000)+'s)');
    this.code='ETIMEDOUT';
  }
}
function isPortDisconnect(error) {
  return error instanceof HelperDisconnected || /本机连接中断|disconnected|Message channel closed/i.test(error?.message);
}
const browserBridgeState={wanted:false,handler:null,onReady:null,onDisconnect:null};
const notifierBridgeState={port:null};
const eventsBridgeSubs=new Set();
const hostTransportStats={rpc:{errors:0},events:{errors:0},notify:{errors:0},browser:{errors:0}};
const HOST_TRANSPORT_CHANNELS=Object.freeze(['rpc','events','notify']);
function openRawNativePort() {
  if (typeof chrome?.runtime?.connectNative!=='function') throw Error('Native messaging unavailable');
  return chrome.runtime.connectNative('com.gemini_office.folders');
}
const NM_CHUNK_MAX_INFLIGHT=64;
const NM_CHUNK_MAX_TOTAL=64;
const NM_CHUNK_MAX_BYTES=18*1024*1024;
const NM_CHUNK_TTL_MS=60000;
const nmChunkBuffers=new Map();
function discardNativeChunk(buffers,id,reason,rpcId){
  const entry=buffers.get(id);
  if(entry){
    clearTimeout(entry.timer);
    buffers.delete(id);
    rpcId=entry.rpcId||rpcId;
  }
  if(reason&&rpcId){
    const call=helperRequests.get(rpcId);
    if(call){
      clearTimeout(call.timer);
      helperRequests.delete(rpcId);
      call.resolve({ok:false,error_code:'native_chunk_reassembly_failed',reason,status:'needs_verification',error:'本机回执分块未能还原'});
      if(call.port===helperPort)scheduleHelperIdle(helperPort);
      maybeFlushPendingSilentReload();
    }
  }
  return {pending:true,error:reason};
}
function reassembleNativeChunk(message,buffers=nmChunkBuffers) {
  if(!message||typeof message!=='object'||message.__go_nm_chunk!==true)return {passthrough:true,message};
  const now=Date.now();
  for(const [k,v] of buffers.entries()){
    if(now-v.touchedAt>=NM_CHUNK_TTL_MS)discardNativeChunk(buffers,k,'stale_chunk');
  }
  const {id,seq,total,data}=message;
  const rpcId=message.rpc_id;
  if(typeof id!=='string'||!id||id.length>128||
     !Number.isInteger(total)||total<1||total>NM_CHUNK_MAX_TOTAL||
     !Number.isInteger(seq)||seq<0||seq>=total||
     typeof data!=='string'||data.length>900000||
     (rpcId!=null&&(typeof rpcId!=='string'||!rpcId||rpcId.length>120))){
    return discardNativeChunk(buffers,id,'invalid_chunk',rpcId);
  }
  let entry=buffers.get(id);
  if(!entry){
    if(buffers.size>=NM_CHUNK_MAX_INFLIGHT){
      const oldest=buffers.keys().next().value;
      if(oldest!==undefined)discardNativeChunk(buffers,oldest,'lru_evicted');
    }
    entry={total,parts:new Array(total),received:0,bytes:0,rpcId,touchedAt:now};
    buffers.set(id,entry);
  }else if(entry.total!==total||entry.rpcId!==rpcId){
    return discardNativeChunk(buffers,id,'total_mismatch',rpcId);
  }
  if(entry.parts[seq]!==undefined&&entry.parts[seq]!==data)return discardNativeChunk(buffers,id,'conflicting_chunk');
  if(entry.parts[seq]===undefined){
    entry.parts[seq]=data;
    entry.received++;
    entry.bytes+=new TextEncoder().encode(data).length;
    if(entry.bytes>NM_CHUNK_MAX_BYTES)return discardNativeChunk(buffers,id,'chunk_overflow');
    entry.touchedAt=now;
    buffers.delete(id);buffers.set(id,entry);
    let sum=0;
    for(const rec of buffers.values())sum+=rec.bytes;
    while(sum>2*NM_CHUNK_MAX_BYTES){
      const [oldest,rec]=buffers.entries().next().value;
      sum-=rec.bytes;
      discardNativeChunk(buffers,oldest,'lru_evicted');
    }
    clearTimeout(entry.timer);
    if(entry.received<entry.total){
      entry.timer=setTimeout(()=>{if(buffers.get(id)===entry)discardNativeChunk(buffers,id,'stale_chunk');},NM_CHUNK_TTL_MS);
      entry.timer?.unref?.();
    }
  }
  if(entry.received<entry.total)return {pending:true};
  buffers.delete(id);
  try{
    const assembled=JSON.parse(entry.parts.join(''));
    if(!assembled||typeof assembled!=='object'||(rpcId&&assembled.id!==rpcId))
      return discardNativeChunk(buffers,id,'invalid_assembled_json',rpcId);
    return {assembled:true,message:assembled};
  }catch{
    return discardNativeChunk(buffers,id,'invalid_assembled_json',rpcId);
  }
}
function forgetHelperPort(port,error,opts={}) {
  if(helperPort!==port)return;
  helperPort=null;
  clearTimeout(helperIdle);
  helperIdle=null;
  for(const id of nmChunkBuffers.keys())discardNativeChunk(nmChunkBuffers,id);
  for(const call of helperRequests.values()){
    try {
      if(call.timer)clearTimeout(call.timer);
      call.reject(error);
    } catch {hostTransportStats.rpc.errors++;}
  }
  helperRequests.clear();
  if (browserBridgeState.wanted) {
    browserBridgeState.wanted=false;
    const cb=browserBridgeState.onDisconnect;
    browserBridgeState.onDisconnect=null;
    if (typeof cb==='function') {
      try {cb({idleRelease:opts?.idleRelease===true});} catch {hostTransportStats.browser.errors++;}
    }
  }
  if (notifierBridgeState.port) {
    const vp=notifierBridgeState.port;
    notifierBridgeState.port=null;
    try {vp._fireDisconnect(error);} catch {hostTransportStats.notify.errors++;}
  }
  if (eventsBridgeSubs.size) {
    for (const sub of [...eventsBridgeSubs]) {
      try {sub._fireDisconnect?.(error);} catch {hostTransportStats.events.errors++;}
    }
  }
}
const resolveOnDemandIdleMs=()=>Number(globalThis.__goOnDemandIdleMs)>0?Number(globalThis.__goOnDemandIdleMs):60000;
async function queryActiveGeminiTabs() {
  if (typeof chrome.tabs?.query!=='function') return null;
  try {
    const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'});
    return Array.isArray(tabs)?tabs:[];
  } catch {return null;}
}
async function hasHelperDemand() {
  if (hasActiveRunWork() || helperRequests.size>0 || notifierBridgeState.port) return true;
  if (chrome.storage?.local?.get) {
    try {
      const [tabStored,chStored]=await Promise.all([
        Promise.resolve(chrome.storage.local.get('goOfficeUpdateTab')).catch(()=>null),
        Promise.resolve(chrome.storage.local.get('goOfficeUpdateChallenge')).catch(()=>null)
      ]);
      if (Number.isInteger(tabStored?.goOfficeUpdateTab)) return true;
      const ch=chStored?.goOfficeUpdateChallenge;
      if (ch?.silent===true && /^[a-f0-9]{32}$/.test(ch?.id||'') && Number.isFinite(Number(ch?.at)) && Date.now()-Number(ch.at)<120000) return true;
    } catch {}
  }
  const tabs=await queryActiveGeminiTabs();
  if (Array.isArray(tabs)) return tabs.length>0;
  return !isOnDemandHelperV3();
}
globalThis.geminiOfficeHasHelperDemand=hasHelperDemand;
let onDemandIdleProbeSeq=0;
function scheduleHelperIdle(port) {
  if(helperPort!==port||helperRequests.size||hasActiveRunWork()||notifierBridgeState.port)return;
  clearTimeout(helperIdle);
  helperIdle=null;
  if (!isOnDemandHelperV3() || typeof chrome.tabs?.query!=='function') {
    if(browserBridgeState.wanted)return;
    helperIdle=setTimeout(()=>{
      helperIdle=null;
      if(helperPort!==port || helperRequests.size || hasActiveRunWork() || browserBridgeState.wanted || notifierBridgeState.port)return;
      // A local disconnect only fires onDisconnect at the peer.
      forgetHelperPort(port);
      port.disconnect();
    },HELPER_IDLE_MS);
    helperIdle?.unref?.();
    return;
  }
  const seq=++onDemandIdleProbeSeq;
  void queryActiveGeminiTabs().then(tabs=>{
    if(seq!==onDemandIdleProbeSeq || helperPort!==port)return;
    if(helperRequests.size || hasActiveRunWork() || notifierBridgeState.port)return;
    if(Array.isArray(tabs) && tabs.length===0){
      clearTimeout(helperIdle);
      helperIdle=setTimeout(()=>{
        helperIdle=null;
        if(helperPort!==port || helperRequests.size || hasActiveRunWork() || notifierBridgeState.port)return;
        void queryActiveGeminiTabs().then(freshTabs=>{
          if(helperPort!==port || helperRequests.size || hasActiveRunWork() || notifierBridgeState.port)return;
          if(Array.isArray(freshTabs) && freshTabs.length>0)return;
          forgetHelperPort(port,undefined,{idleRelease:true});
          port.disconnect();
        }).catch(()=>{});
      },resolveOnDemandIdleMs());
      helperIdle?.unref?.();
      return;
    }
    if(browserBridgeState.wanted)return;
    clearTimeout(helperIdle);
    helperIdle=setTimeout(()=>{
      helperIdle=null;
      if(helperPort!==port || helperRequests.size || hasActiveRunWork() || browserBridgeState.wanted || notifierBridgeState.port)return;
      forgetHelperPort(port);
      port.disconnect();
    },HELPER_IDLE_MS);
    helperIdle?.unref?.();
  }).catch(()=>{});
}
let pendingSilentReload=null;
let silentReloadInFlight=false;
globalThis.geminiOfficePendingSilentReload=()=>pendingSilentReload?{...pendingSilentReload}:null;
function currentBrowserBrand() {
  if (typeof navigator==='undefined') return 'chromium';
  const ua=String(navigator.userAgent||'');
  return /Edg\//.test(ua)?'edge':/Chrome\//.test(ua)?'chrome':'chromium';
}
async function verifyDiskManifestCompatibleForSilentReload() {
  if (typeof fetch!=='function' || typeof chrome.runtime?.getURL!=='function') return {ok:true,skipped:true};
  try {
    const resp=await fetch(chrome.runtime.getURL('manifest.json'),{cache:'no-store'});
    if (!resp?.ok) return {ok:true,skipped:true};
    const disk=await resp.json();
    if (!disk || typeof disk!=='object') return {ok:false,reason:'invalid_manifest'};
    if (Object.hasOwn(disk,'key') || Object.hasOwn(disk,'debugger')) return {ok:false,reason:'contract1_violation'};
    const curPerms=new Set(Array.isArray(chrome.runtime.getManifest?.()?.permissions)?chrome.runtime.getManifest().permissions:[]);
    const diskPerms=Array.isArray(disk.permissions)?disk.permissions:[];
    if (diskPerms.includes('debugger') || diskPerms.includes('notifications')) return {ok:false,reason:'disallowed_permission'};
    if (curPerms.size && diskPerms.some(p=>!curPerms.has(p))) return {ok:false,reason:'new_permission_requires_interactive'};
    return {ok:true,version:typeof disk.version==='string'?disk.version:''};
  } catch {
    return {ok:true,skipped:true};
  }
}
async function executeSilentReload(req) {
  if (!isSilentReloadV3() || silentReloadInFlight) return false;
  if (typeof chrome.runtime?.reload!=='function') return false;
  silentReloadInFlight=true;
  try {
    const compat=await verifyDiskManifestCompatibleForSilentReload();
    if (!compat.ok) {
      pendingSilentReload=null;
      return false;
    }
    const challenge=typeof req?.update_request==='string' && /^[a-f0-9]{32}$/.test(req.update_request)?req.update_request:'';
    const version=(typeof req?.version==='string' && req.version.trim()) || compat.version || chrome.runtime.getManifest?.()?.version || '';
    if (challenge && chrome.storage?.local?.set) {
      await Promise.resolve(chrome.storage.local.set({
        goOfficeUpdateChallenge:{id:challenge,version,silent:true,at:Date.now()}
      })).catch(()=>{});
    }
    pendingSilentReload=null;
    chrome.runtime.reload();
    return true;
  } finally {
    silentReloadInFlight=false;
  }
}
function handleReloadExtensionFrame(frame) {
  if (!isSilentReloadV3() || !frame || typeof frame!=='object') return {accepted:false,reason:'disabled'};
  const targetBrand=typeof frame.browser_brand==='string'?frame.browser_brand.trim().toLowerCase():'';
  if (targetBrand && targetBrand!=='all' && typeof navigator!=='undefined' && targetBrand!==currentBrowserBrand()) {
    return {accepted:false,reason:'brand_mismatch'};
  }
  const req={
    version:typeof frame.version==='string'?frame.version.trim():'',
    update_request:typeof frame.update_request==='string'?frame.update_request.trim():'',
    browser_brand:targetBrand,
    reason:typeof frame.reason==='string'?frame.reason.trim():'update',
    received_at:Date.now()
  };
  if (hasActiveRunWork() || helperRequests.size>0) {
    pendingSilentReload=req;
    return {accepted:true,deferred:true};
  }
  void executeSilentReload(req).catch(()=>{});
  return {accepted:true,deferred:false};
}
function maybeFlushPendingSilentReload() {
  if (!pendingSilentReload || silentReloadInFlight || !isSilentReloadV3()) return false;
  if (hasActiveRunWork() || helperRequests.size>0) return false;
  const req=pendingSilentReload;
  pendingSilentReload=null;
  void executeSilentReload(req).catch(()=>{});
  return true;
}
globalThis.geminiOfficeHandleReloadExtension=handleReloadExtensionFrame;
function enableBrowserPipe(port) {
  if (!chrome.storage?.local?.get || typeof navigator==='undefined' || !chrome.runtime.getManifest) {
    port.postMessage({channel:'browser_enable'});return;
  }
  void profileOwner().then(id=>{
    if (helperPort===port && browserBridgeState.wanted) port.postMessage({channel:'browser_enable',browser_instance:id});
  }).catch(()=>{if(helperPort===port){forgetHelperPort(port);port.disconnect();scheduleHelperReconnect();}});
}
async function broadcastWorkspaceChanged(evt){
  const payload={
    type:'gemini-office:workspace-changed',
    event:'workspace_changed',
    rev:Number.isFinite(Number(evt?.rev))?Number(evt.rev):0,
    source_instance:typeof evt?.source_instance==='string'?evt.source_instance:''
  };
  const targets=new Set(tabPorts.keys());
  if(chrome.tabs?.query){
    const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'}).catch(()=>[]);
    for(const t of tabs||[])if(Number.isInteger(t?.id))targets.add(t.id);
  }
  for(const tabId of targets){
    const port=tabPorts.get(tabId);
    let sentViaPort=false;
    if(port){
      try{port.postMessage(payload);sentViaPort=true;}
      catch{disconnectFailedTabPort(port);}
    }
    if(!sentViaPort && chrome.tabs?.sendMessage){
      void chrome.tabs.sendMessage(tabId,payload).catch(()=>{});
    }
  }
}
function connectHelperPort(browserInstance = cachedProfileOwner) {
  if(helperPort)return helperPort;
  const port=helperPort=openRawNativePort();
  port.onMessage.addListener(rawMessage=>{
    if(helperPort!==port||!rawMessage||typeof rawMessage!=='object')return;
    let message=rawMessage;
    if(message.__go_nm_chunk===true){
      const reassembled=reassembleNativeChunk(message,nmChunkBuffers);
      if(!reassembled.assembled||!reassembled.message||typeof reassembled.message!=='object')return;
      message=reassembled.message;
    }
    if(message.channel==='browser'){
      if(message.ready){
        try {browserBridgeState.onReady?.();} catch {}
        return;
      }
      if(!message.id || typeof browserBridgeState.handler!=='function')return;
      Promise.resolve().then(()=>browserBridgeState.handler(message.task))
        .catch(e=>({ok:false,status:'needs_review',reason:e?.message || String(e)}))
        .then(reply=>{
          if(helperPort===port){
            try {port.postMessage({channel:'browser_reply',id:message.id,reply});} catch {}
          }
        });
      return;
    }
    if(message.channel==='notifier'){
      const vp=notifierBridgeState.port;
      if(vp){try {vp._fireMessage(message);} catch {hostTransportStats.notify.errors++;}}
      return;
    }
    // Duplex event push frames (no 'id' field): heartbeat & async_job updates from native host.
    if(!Object.hasOwn(message,'id')&&typeof message.event==='string'){
      if(eventsBridgeSubs.size){
        for(const sub of [...eventsBridgeSubs]){
          try {sub._fireMessage?.(message);} catch {hostTransportStats.events.errors++;}
        }
      }
      if(message.event==='event_pipe_resumed'){
        void recoverEventPipe(message).catch(()=>{});
        return;
      }
      if(message.event==='heartbeat'){
        if(Number.isFinite(message.seq))lastEventSeq=Math.max(lastEventSeq,Number(message.seq));
        if((Number(message.active_watches)||0)>0||activeWatchCount()>0)clearTimeout(helperIdle);
        for(const tabId of tabPorts.keys()){
          void pushToTab(tabId,{type:'gemini-office:heartbeat',seq:lastEventSeq,active_watches:message.active_watches??activeWatchCount(),ts:message.ts||Date.now()});
        }
        return;
      }
      if(message.event==='edit_diagnostics'){
        if(message.browser_instance===cachedProfileOwner){
          void pushToTab(message.chat_tab_id,{type:'gemini-office:edit-diagnostics',event:message});
        }
        return;
      }
      if(message.event==='async_job'){
        void handleAsyncJobEvent(message).catch(()=>{});
        return;
      }
      if(message.event==='workspace_changed'){
        void broadcastWorkspaceChanged(message).catch(()=>{});
        return;
      }
      if(message.event==='stop_state_changed'){
        if(typeof invalidateDesktopStatusCache==='function'){
          invalidateDesktopStatusCache(message);
        }else if(typeof globalThis.geminiOfficeInvalidateDesktopStatusCache==='function'){
          globalThis.geminiOfficeInvalidateDesktopStatusCache(message);
        }else{
          globalThis.geminiOfficeDesktopStatusCache=null;
        }
        if(typeof message.desktop_stopped==='boolean'){
          const snapshot={
            ok:true,
            desktop_stopped:message.desktop_stopped,
            ...(message.access_mode?{access_mode:typeof normalizeAccessMode==='function'?normalizeAccessMode(message.access_mode):String(message.access_mode)}:{})
          };
          if(chrome.storage?.session?.set){
            void chrome.storage.session.set({goDesktopModeStatus:{at:Date.now(),status:snapshot}}).catch(()=>{});
          }
          for(const tabId of tabPorts.keys()){
            void pushToTab(tabId,{type:'gemini-office:mode-changed',status:snapshot,invalidateCatalog:true});
          }
        }
        return;
      }
      if(message.event==='run_soft_stopped'){
        void forwardRunSoftStop(message).catch(()=>{});
        return;
      }
      if(message.event==='rpc_deadline_extend'){
        handleRpcDeadlineExtend(message);
        return;
      }
      if(message.event==='desktop_lease'||message.event==='lease_acquired'||message.event==='lease_queued'||message.event==='lease_released'){
        updateDesktopLeaseSnapshot(message);
        return;
      }
      if(message.event==='reload_extension'){
        handleReloadExtensionFrame(message);
        return;
      }
      if(message.event==='swarm_spawn_tab'){
        void spawnOrReportFailure(message);
        return;
      }
      if(message.event==='swarm_close_tab'){
        void handleSwarmCloseTab(message).catch(()=>{});
        return;
      }
      if(message.event==='swarm_wake'){
        void handleSwarmWakeEvent(message).catch(()=>{});
        return;
      }
      if(message.event==='swarm_board_event'){
        void handleSwarmBoardEvent(message).catch(()=>{});
        return;
      }
      return;
    }
    const call=helperRequests.get(message.id);
    if(!call)return;
    helperRequests.delete(message.id);
    if(call.timer)clearTimeout(call.timer);
    call.resolve(message.reply??message);
    scheduleHelperIdle(port);
    maybeFlushPendingSilentReload();
  });
  port.onDisconnect.addListener(()=>{
    const reason=chrome.runtime.lastError?.message;
    if(helperPort!==port)return;
    forgetHelperPort(port,new HelperDisconnected(reason));
    scheduleHelperReconnect();
  });
  try {
    const inst=typeof browserInstance==='string'&&browserInstance?browserInstance:cachedProfileOwner;
    port.postMessage(inst?{operation:'connect_helpers',browser_instance:inst}:{operation:'connect_helpers'});
    void reconcileSwarmTabs().catch(()=>{});
    if (!inst && typeof navigator!=='undefined' && chrome.runtime?.getManifest && chrome.storage?.local?.get) {
      void profileOwner().then(id=>{
        if (id && helperPort===port) {
          try { port.postMessage({channel:'browser_instance',browser_instance:id}); } catch {}
        }
      }).catch(()=>{});
    }
    if (browserBridgeState.wanted) {
      enableBrowserPipe(port);
    }
  } catch(error) {
    forgetHelperPort(port,error);
    port.disconnect();
    throw isPortDisconnect(error)?new HelperDisconnected(error.message):error;
  }
  return port;
}
const RPC_DEADLINE_EXTEND_MAX_MS=180000;
const desktopLeaseSnapshot={active:false,leaseId:'',updatedAt:0,expiresAt:0,ownerSession:''};
function updateDesktopLeaseSnapshot(ev){
  if(!ev||typeof ev!=='object')return;
  const now=Date.now();
  const name=String(ev.event||ev.state||'').toLowerCase();
  if(name==='lease_released'||ev.active===false){
    desktopLeaseSnapshot.active=false;
    desktopLeaseSnapshot.leaseId='';
    desktopLeaseSnapshot.updatedAt=now;
    desktopLeaseSnapshot.expiresAt=0;
    desktopLeaseSnapshot.ownerSession='';
    return;
  }
  const ttlMs=Math.max(5000,Math.min(180000,Number(ev.extend_ms)||Number(ev.ttl_ms)||45000));
  desktopLeaseSnapshot.active=true;
  desktopLeaseSnapshot.leaseId=String(ev.lease_id||desktopLeaseSnapshot.leaseId||'');
  desktopLeaseSnapshot.updatedAt=now;
  desktopLeaseSnapshot.expiresAt=Math.max(desktopLeaseSnapshot.expiresAt,now+ttlMs);
  if(typeof ev.session_key==='string'&&ev.session_key)desktopLeaseSnapshot.ownerSession=ev.session_key;
}
function hasActiveDesktopCuaRpc(){
  for(const entry of helperRequests.values()){
    if(entry?.isDesktopCua===true)return true;
  }
  return false;
}
globalThis.geminiOfficeDesktopLease={
  isActive(){
    const now=Date.now();
    if(desktopLeaseSnapshot.active&&desktopLeaseSnapshot.expiresAt>now)return true;
    if(desktopLeaseSnapshot.active&&desktopLeaseSnapshot.expiresAt<=now)desktopLeaseSnapshot.active=false;
    return hasActiveDesktopCuaRpc();
  },
  async checkActive(timeoutMs=250){
    if(this.isActive())return true;
    if(!helperPort)return false;
    try{
      const probe=nativeOffice({operation:'cua_hud',action:'status'}).then(res=>{
        if(!res||typeof res!=='object')return false;
        const lease=res.desktop_lease||res.lease||null;
        const active=Boolean(
          res.desktop_lease_active===true||
          res.lease_active===true||
          lease?.active===true||
          (typeof lease?.holder==='string'&&lease.holder)||
          (Number(lease?.queue_length)>0)
        );
        if(active)updateDesktopLeaseSnapshot({event:'lease_acquired',lease_id:lease?.id||'',ttl_ms:15000});
        return active;
      }).catch(()=>false);
      const timer=new Promise(resolve=>{const t=setTimeout(()=>resolve(false),timeoutMs);t?.unref?.();});
      return await Promise.race([probe,timer]);
    }catch{return false;}
  }
};
function armHelperRequestTimer(id,call,port,delayMs){
  if(call.timer){clearTimeout(call.timer);call.timer=null;}
  if(!Number.isFinite(delayMs)||delayMs<=0||typeof setTimeout!=='function')return;
  const t=setTimeout(()=>{
    const pending=helperRequests.get(id);
    if(!pending)return;
    // Distinct HelperTimeout prevents nativeOffice from silently auto-replaying a timed-out RPC.
    const totalMs=Math.round((pending.baseTimeoutMs||delayMs)+(pending.extendedMs||0));
    const err=new HelperTimeout(totalMs);
    if(pending.cancel){pending.cancel(err);return;}
    helperRequests.delete(id);
    pending.reject(err);
    if(helperPort===port)scheduleHelperIdle(port);
    maybeFlushPendingSilentReload();
  },delayMs);
  t?.unref?.();
  call.timer=t;
}
function handleRpcDeadlineExtend(msg){
  if(!msg||typeof msg!=='object')return;
  updateDesktopLeaseSnapshot(msg);
  const reqId=typeof msg.req_id==='string'&&msg.req_id?msg.req_id:(typeof msg.request_id==='string'?msg.request_id:'');
  const rawExtend=Number(msg.extend_ms);
  const wantExtend=Number.isFinite(rawExtend)&&rawExtend>0?Math.min(90000,Math.max(5000,Math.round(rawExtend))):45000;
  let matchedCall=reqId?helperRequests.get(reqId):null;
  let matchedId=reqId;
  if(!matchedCall&&reqId){
    for(const [k,v] of helperRequests.entries()){
      if(v.reqId===reqId){matchedCall=v;matchedId=k;break;}
    }
  }
  let appliedMs=wantExtend;
  let totalExtendedMs=wantExtend;
  let targetTabId=Number.isInteger(msg.tab_id)?msg.tab_id:null;
  let callId=typeof msg.call_id==='string'?msg.call_id:'';
  let runId=typeof msg.run_id==='string'?msg.run_id:'';
  if(matchedCall){
    const prevExt=Number(matchedCall.extendedMs)||0;
    const room=Math.max(0,RPC_DEADLINE_EXTEND_MAX_MS-prevExt);
    appliedMs=Math.min(wantExtend,room);
    if(appliedMs>0){
      matchedCall.extendedMs=prevExt+appliedMs;
      const now=Date.now();
      matchedCall.deadlineAt=Math.max(Number(matchedCall.deadlineAt)||now,now)+appliedMs;
      armHelperRequestTimer(matchedId,matchedCall,matchedCall.port||helperPort,Math.max(1000,matchedCall.deadlineAt-now));
    }
    totalExtendedMs=Number(matchedCall.extendedMs)||0;
    if(Number.isInteger(matchedCall.tabId))targetTabId=matchedCall.tabId;
    if(!callId&&matchedCall.callId)callId=matchedCall.callId;
    if(!runId&&matchedCall.runId)runId=matchedCall.runId;
  }
  const notice={
    type:'gemini-office:rpc-deadline-extend',
    req_id:reqId,
    call_id:callId,
    run_id:runId,
    lease_id:String(msg.lease_id||''),
    paused_ms:Math.max(0,Number(msg.paused_ms)||0),
    extend_ms:appliedMs,
    total_extended_ms:totalExtendedMs,
    ts:Date.now()
  };
  if(Number.isInteger(targetTabId)){
    void pushToTab(targetTabId,notice);
  }else{
    for(const tid of tabPorts.keys())void pushToTab(tid,notice);
  }
}
const MAX_HOST_REQUEST_BYTES=7.5*1024*1024;
function hostRequestTooLarge(frame){
  const json=JSON.stringify(frame);
  if(json.length>MAX_HOST_REQUEST_BYTES)return true;
  if(json.length<=MAX_HOST_REQUEST_BYTES/3)return false;
  return new TextEncoder().encode(json).length>MAX_HOST_REQUEST_BYTES;
}
function sendHelperRequest(payload,timeoutMs=HELPER_RPC_TIMEOUT_MS,browserInstance=cachedProfileOwner,meta=null) {
  const id=(typeof meta?.id==='string'&&meta.id)?meta.id:crypto.randomUUID();
  const frame={id,payload};
  if(payload.length>MAX_HOST_REQUEST_BYTES||hostRequestTooLarge(frame))
    return Promise.resolve({ok:false,error_code:'request_too_large',error:'请求体超过本机发送上限'});
  meta?.signal?.throwIfAborted();
  const port=connectHelperPort(browserInstance);
  clearTimeout(helperIdle);
  let onAbort;
  return new Promise((resolve,reject)=>{
    const call={
      resolve,
      reject,
      timer:null,
      port,
      reqId:(typeof meta?.reqId==='string'&&meta.reqId)?meta.reqId:id,
      tabId:Number.isInteger(meta?.tabId)?meta.tabId:null,
      callId:typeof meta?.callId==='string'?meta.callId:'',
      runId:typeof meta?.runId==='string'?meta.runId:'',
      sessionId:meta?.sessionId||'',
      isDesktopCua:meta?.isDesktopCua===true,
      baseTimeoutMs:Number.isFinite(timeoutMs)&&timeoutMs>0?timeoutMs:HELPER_RPC_TIMEOUT_MS,
      extendedMs:0,
      deadlineAt:Number.isFinite(timeoutMs)&&timeoutMs>0?(Date.now()+timeoutMs):0
    };
    if(meta?.trackable||meta?.signal){
      call.cancel=reason=>{
        if(helperRequests.get(id)!==call)return Promise.resolve({ok:true,cancelled:false});
        clearTimeout(call.timer);
        helperRequests.delete(id);
        reject(reason);
        scheduleHelperIdle(port);
        maybeFlushPendingSilentReload();
        if(!meta.trackable||(!call.runId&&!(meta.mediaPick&&call.callId))||!call.sessionId||!Number.isInteger(call.tabId))return Promise.resolve({ok:true,cancelled:false});
        return nativeOffice({operation:'cancel_rpc',id,call_id:call.callId,run_id:call.runId,
          chat_session_id:call.sessionId,chat_tab_id:call.tabId}).then(reply=>({...reply,cancelled:reply?.ok===true}),
          error=>({ok:false,cancelled:false,error:String(error?.message||error)}));
      };
      onAbort=()=>call.cancel(meta.signal.reason||Error('原请求已取消'));
      meta.signal?.addEventListener('abort',onAbort,{once:true});
    }
    if(Number.isFinite(timeoutMs)&&timeoutMs>0){
      armHelperRequestTimer(id,call,port,timeoutMs);
    }
    helperRequests.set(id,call);
    try {port.postMessage(frame);}
    catch(error) {
      if(isPortDisconnect(error)){
        forgetHelperPort(port,new HelperDisconnected(error.message));
        port.disconnect();
      }else{
        // A rejected payload (e.g. size limit) leaves sibling requests in flight.
        if(call.timer)clearTimeout(call.timer);
        helperRequests.delete(id);
        reject(error);
        scheduleHelperIdle(port);
        maybeFlushPendingSilentReload();
      }
    }
  }).finally(()=>{if(onAbort)meta.signal?.removeEventListener('abort',onAbort);});
}
const REPLAYABLE_HELPER_OPS=new Set([
  'native_catalog','native_chunk','describe','skill_library','skill_documents',
  'read_local_image','stat_local_paths','window_wait_status','watch_status','watch_list','program_approval_status',
  'desktop_status'
]);
const storedJournalParts=new Set();
const hostRunTickets=new Map();
let profileOwnerPromise;
let cachedProfileOwner='';
function profileOwner(){
  if(!profileOwnerPromise)profileOwnerPromise=(async()=>{
    const key='gemini-office:run-owner';
    const saved=(await chrome.storage.local.get(key))[key];
    if(saved){cachedProfileOwner=saved;return saved;}
    const id=crypto.randomUUID();
    await chrome.storage.local.set({[key]:id});
    cachedProfileOwner=id;
    return id;
  })().catch(error=>{profileOwnerPromise=null;throw error;});
  return profileOwnerPromise;
}
if(typeof navigator!=='undefined'&&chrome.runtime?.getManifest&&chrome.storage?.local?.get){
  void profileOwner().catch(()=>{});
}
async function resolveScopedBrowserInstance(){
  if(cachedProfileOwner)return cachedProfileOwner;
  if(chrome.storage?.local?.get){
    try{return await profileOwner();}catch{}
  }
  return '';
}
async function pushSwarmSoftStop(res){
  await hydrateSwarmTabs();
  const bound=swarmTabs.get(res.tab_id);
  if(!bound||bound.swarm_id!==res.swarm_id||bound.worker_name!==res.worker_name||
      (res.nonce&&res.nonce!==bound.nonce)||(Number.isInteger(res.control_version)&&
      Number.isInteger(bound.control_version)&&res.control_version<=bound.control_version))return false;
  bound.control_version=res.control_version;
  if(res.stopped)swarmSubmitGovernor.releaseForTab(res.tab_id);
  const delivered=await pushToTab(res.tab_id,{type:'gemini-office:swarm-soft-stop',swarm_id:res.swarm_id,
    worker_name:res.worker_name,nonce:bound.nonce,control_version:res.control_version,resume:!res.stopped});
  if(!delivered&&bound.control_version===res.control_version)delete bound.control_version;
  return delivered;
}
async function forwardRunSoftStop(message){
  if(typeof message.run_id!=='string' || !message.run_id || typeof message.stopped!=='boolean')return;
  if(message.browser_instance && message.browser_instance!==await resolveScopedBrowserInstance())return;
  if(message.swarm_member){
    await pushSwarmSoftStop({...message.swarm_member,stopped:message.stopped});
    return;
  }
  const owner=await readRunSessionMeta(message.run_id);
  for(const tabId of tabPorts.keys()){
    const bound=tabSessionCache.get(tabId) || (owner?.tabId===tabId?owner:null);
    if(bound?.runId===message.run_id && (!Number.isInteger(owner?.tabId)||owner.tabId===tabId)){
      await pushToTab(tabId,{type:'gemini-office:run-soft-stopped',run_id:message.run_id,
        stopped:message.stopped,reason:message.reason,ts:message.ts});
    }
  }
}
function scopedTabSessionKey(tabId,browserInstance=cachedProfileOwner){
  const inst=typeof browserInstance==='string'&&browserInstance.trim()?browserInstance.trim().slice(0,64):'';
  return inst?('tab:'+inst+':'+tabId):('tab:'+tabId);
}
function scopedRouteOrTabSessionKey(route,tabId,browserInstance=cachedProfileOwner){
  if(typeof route==='string'&&chatPath.test(route))return 'chat:'+canonicalRoute(route);
  return scopedTabSessionKey(tabId,browserInstance);
}
async function refreshScopedCatalogs(resetOwner=false){
  await restoreToolScopes();
  for(const tabId of new Set([...tabToolScopes.keys(),...tabPorts.keys()])){
    if(resetOwner)releaseToolScope(tabId);
    void pushToTab(tabId,{type:'gemini-office:mode-changed',invalidateCatalog:true});
  }
}
async function broadcastHostPermissionsChanged(){
  if(!chrome.permissions?.contains)return;
  const active=await chrome.permissions.contains({origins:['http://*/*','https://*/*']}).catch(()=>null);
  if(typeof active!=='boolean')return;
  const targets=new Set(tabPorts.keys());
  if(chrome.tabs?.query){
    const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'}).catch(()=>[]);
    for(const t of tabs||[])if(Number.isInteger(t?.id))targets.add(t.id);
  }
  const payload={type:'gemini-office:host-permissions-changed',host_permissions_active:active};
  for(const tabId of targets){
    void pushToTab(tabId,payload);
  }
}
chrome.permissions?.onAdded?.addListener(()=>{void refreshScopedCatalogs();void broadcastHostPermissionsChanged();});
chrome.permissions?.onRemoved?.addListener(()=>{void refreshScopedCatalogs();void broadcastHostPermissionsChanged();});
chrome.storage?.onChanged?.addListener((changes,area)=>{
  const owner=changes['gemini-office:run-owner'];
  if(area==='local'&&owner?.oldValue&&owner.oldValue!==owner.newValue){
    profileOwnerPromise=null;cachedProfileOwner=typeof owner.newValue==='string'?owner.newValue:'';
    hostRunTickets.clear();void refreshScopedCatalogs(true);
  }
});
async function hostRunOwner(runId,expectedEpoch,refresh=false,includeCheckpoint=false,opts=null){
  const forceTakeover=opts?.force===true;
  const forceReason=typeof opts?.force_reason==='string'&&opts.force_reason.trim()?opts.force_reason.trim():'';
  if(!refresh&&!includeCheckpoint&&!forceTakeover&&expectedEpoch===undefined&&hostRunTickets.has(runId))return {ok:true,run_owner:hostRunTickets.get(runId)};
  const ownerId=await profileOwner();
  const request={operation:'run_journal',action:'acquire_owner',run_id:runId,owner_id:ownerId,
    ...(includeCheckpoint?{include_checkpoint:true}:{}),
    ...(expectedEpoch===undefined?{}:{expected_epoch:expectedEpoch}),
    ...(forceTakeover?{force:true,force_reason:forceReason||'user_takeover'}:{})};
  let reply;
  try{reply=await journalRequest(request);}
  catch(error){
    if(expectedEpoch===undefined||!isPortDisconnect(error))throw error;
    // The compare-and-swap may have committed before its reply was lost.
    const {expected_epoch,...lookup}=request;
    reply=await journalRequest(lookup);
    if(reply?.ok&&reply.run_owner?.epoch!==expectedEpoch+1)throw error;
  }
  if(reply?.ok&&reply.run_owner){
    if(reply.run_owner.id!==ownerId||!Number.isSafeInteger(reply.run_owner.epoch)||reply.run_owner.epoch<1)
      throw Error('本机任务执行权回执无效');
    if(reply.run_owner.epoch>=(hostRunTickets.get(runId)?.epoch||0))hostRunTickets.set(runId,reply.run_owner);
    if(hostRunTickets.size>128)hostRunTickets.delete(hostRunTickets.keys().next().value);
  }
  return reply;
}
async function journalDigest(bytes){
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(n=>n.toString(16).padStart(2,'0')).join('');
}
const JOURNAL_PART_MAX_BYTES=240*1024;
async function journalTextRef(runId,text){
  const encoder=new TextEncoder(),bytes=encoder.encode(text),parts=[];
  for(let start=0;start<text.length;){
    let end=Math.min(start+JOURNAL_PART_MAX_BYTES,text.length);
    if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;
    let part=text.slice(start,end);
    let wireBytes=encoder.encode(JSON.stringify(part)).length;
    while(wireBytes>JOURNAL_PART_MAX_BYTES&&end>start+1){
      end=start+Math.max(1,Math.floor((end-start)*JOURNAL_PART_MAX_BYTES/wireBytes)-1);
      if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;
      part=text.slice(start,end);
      wireBytes=encoder.encode(JSON.stringify(part)).length;
    }
    const sha256=await journalDigest(encoder.encode(part)),key=runId+'|'+sha256;
    if(!storedJournalParts.has(key)){
      const put=await nativeOffice({operation:'run_journal',action:'put_part',run_id:runId,sha256,text:part});
      if(!put?.ok||put.sha256!==sha256)throw Error(put?.error||'本机日志分块未确认');
      storedJournalParts.add(key);
      if(storedJournalParts.size>2048)storedJournalParts.delete(storedJournalParts.values().next().value);
    }
    parts.push(sha256);start=end;
  }
  return {v:1,bytes:bytes.length,sha256:await journalDigest(bytes),parts};
}
async function readJournalText(runId,ref){
  if(ref?.v!==1||!Array.isArray(ref.parts)||ref.parts.length>8192)throw Error('本机日志引用无效');
  const parts=[];
  for(const sha256 of ref.parts){
    const part=await nativeOffice({operation:'run_journal',action:'get_part',run_id:runId,sha256});
    if(!part?.ok||part.sha256!==sha256||typeof part.text!=='string')throw Error(part?.error||'本机日志分块缺失');
    parts.push(part.text);
  }
  const text=parts.join(''),bytes=new TextEncoder().encode(text);
  if(bytes.length!==ref.bytes||await journalDigest(bytes)!==ref.sha256)throw Error('本机日志摘要不符');
  return text;
}
const journalConfirmedRuns=new Map();
const runStoreCache=new Map();
function isStoredRunPointer(v){
  return Boolean(v && typeof v==='object' && (
    typeof v.run_id==='string' || Number.isInteger(v.tab_id) ||
    Number.isFinite(v.updated_at) || typeof v.checkpoint_version==='number'
  ));
}
function sameRunPointerMeta(a,b){
  if(!a||!b)return false;
  if(a.run_id!==b.run_id || a.token!==b.token || a.route!==b.route || a.phase!==b.phase ||
     a.round!==b.round || a.tab_id!==b.tab_id || a.lease_epoch!==b.lease_epoch ||
     !!a.stopped!==!!b.stopped || !!a.completed_notified!==!!b.completed_notified ||
     (a.outcome_phase||null)!==(b.outcome_phase||null) ||
     (a.checkpoint_revision||0)!==(b.checkpoint_revision||0) ||
     (a.checkpoint_db_key||'')!==(b.checkpoint_db_key||'') || !!a.checkpoint!==!!b.checkpoint)return false;
  const wa=Array.isArray(a.active_watches)?a.active_watches:[];
  const wb=Array.isArray(b.active_watches)?b.active_watches:[];
  return wa.length===wb.length && wa.every((x,i)=>x===wb[i]);
}
async function readRunPointer(pKey){
  if(!pKey)return null;
  if(chrome.storage?.session?.get){
    try{
      const sess=(await chrome.storage.session.get(pKey))?.[pKey];
      if(isStoredRunPointer(sess)){
        runStoreCache.set(pKey,sess);
        return sess;
      }
    }catch{}
  }
  if(chrome.storage?.local?.get){
    try{
      const loc=(await chrome.storage.local.get(pKey))?.[pKey];
      if(isStoredRunPointer(loc)){
        runStoreCache.set(pKey,loc);
        return loc;
      }
    }catch{}
  }
  return null;
}
async function readRunPointers(keys){
  const out={};
  const list=[...new Set((keys||[]).filter(Boolean))];
  if(!list.length)return out;
  if(chrome.storage?.local?.get){
    try{
      const loc=await chrome.storage.local.get(list);
      for(const k of list)if(isStoredRunPointer(loc?.[k]))out[k]=loc[k];
    }catch{}
  }
  if(chrome.storage?.session?.get){
    try{
      const sess=await chrome.storage.session.get(list);
      for(const k of list)if(isStoredRunPointer(sess?.[k]))out[k]=sess[k];
    }catch{}
  }
  return out;
}
async function pruneLocalRunPointer(pKey,expectedRunId=''){
  if(!pKey||!chrome.storage?.local?.remove)return;
  try{
    if(expectedRunId && chrome.storage.local.get){
      const cur=(await chrome.storage.local.get(pKey))?.[pKey];
      if(!cur || (cur.run_id && cur.run_id!==expectedRunId))return;
    }
    await chrome.storage.local.remove(pKey);
  }catch{}
}
async function persistRunPointer(pKey,pointer,{isDraft=false,needsCheckpoint=true,runId=''}={}){
  if(!pKey||!pointer)return {writtenLocal:false};
  // A hydrated legacy pointer may carry both copies. The durable IndexedDB key recovers
  // the full responses checkpoint, including in offline pure-read intermediate rounds.
  if(pointer.phase==='responses' && pointer.checkpoint && pointer.checkpoint_db && pointer.checkpoint_db_key &&
     typeof indexedDB!=='undefined' && await routeCheckpoint(pointer.checkpoint_db_key).catch(()=>null)){
    const {checkpoint,...compact}=pointer;pointer=compact;
  }
  runStoreCache.set(pKey,pointer);
  if(runStoreCache.size>128)runStoreCache.delete(runStoreCache.keys().next().value);
  if(chrome.storage?.session?.set){
    await chrome.storage.session.set({[pKey]:pointer}).catch(()=>{});
  }
  // Clean RunStore:
  // 1) Transient /app drafts never write go-run-ptr:* into chrome.storage.local (covered by <4KB session + routeCheckpoint).
  // 2) Active/closed runs already confirmed on disk RunJournal skip redundant chrome.storage.local writes
  //    (live lease/route recovery is served by <4KB chrome.storage.session + disk RunJournal).
  // 3) Offline host / pre-confirmation runs gracefully fall back to chrome.storage.local with write dedup.
  const effectiveRunId=runId||pointer.run_id||'';
  const diskJournalCovers=Boolean(!isDraft && effectiveRunId && journalConfirmedRuns.has(effectiveRunId) && helperPort);
  if(isDraft){
    return {writtenLocal:false,coveredBy:'session'};
  }
  if(diskJournalCovers){
    void pruneLocalRunPointer(pKey,effectiveRunId);
    return {writtenLocal:false,coveredBy:'run_journal'};
  }
  if(!chrome.storage?.local?.set)return {writtenLocal:false};
  let localExisting=null;
  if(chrome.storage.local.get){
    try{
      const raw=(await chrome.storage.local.get(pKey))?.[pKey];
      if(isStoredRunPointer(raw))localExisting=raw;
    }catch{}
  }
  if(!needsCheckpoint && !localExisting){
    return {writtenLocal:false,coveredBy:'session'};
  }
  if(sameRunPointerMeta(localExisting,pointer)){
    return {writtenLocal:false,deduped:true};
  }
  await chrome.storage.local.set({[pKey]:pointer});
  return {writtenLocal:true,coveredBy:'local_fallback'};
}
async function removeRunPointer(pKey){
  if(!pKey)return;
  runStoreCache.delete(pKey);
  await Promise.allSettled([
    chrome.storage?.session?.remove?.(pKey),
    chrome.storage?.local?.remove?.(pKey)
  ]);
}
async function journalRequest(req){
  if(req.checkpoint){
    if(req.checkpoint.catalogSnapshot){
      const {catalogSnapshot,...rest}=req.checkpoint;
      req.checkpoint={...rest,catalogSnapshotRef:await journalTextRef(req.run_id,JSON.stringify(catalogSnapshot))};
    }
    const text=JSON.stringify(req.checkpoint);
    if(text.length>26000&&new TextEncoder().encode(text).length>80*1024){
      req.checkpoint_ref=await journalTextRef(req.run_id,text);
      delete req.checkpoint;
    }
  }else if(req.action==='put_image'){
    const hostImageId=req.image_id || req.image?.image_id;
    if(typeof hostImageId==='string' && hostImageId.trim()){
      const {data:_drop,...meta}=req.image || {};
      req.image_id=hostImageId.trim();
      req.image={...meta,image_id:req.image_id};
    }else{
      const {data,...meta}=req.image || {};
      if(typeof data!=='string')throw Error('缺少原始图像回执');
      req.blob_ref=await journalTextRef(req.run_id,data);
      req.image=meta;
    }
  }
  if(req.include_checkpoint)req.prefer_refs=true;
  const reply=await nativeOffice(req);
  if(req.operation==='run_journal' && req.run_id && reply?.ok && !reply.stale && !reply.leaseLost){
    if((['upsert','pause','resume'].includes(req.action) && (req.checkpoint || req.checkpoint_ref)) || req.action==='close'){
      journalConfirmedRuns.set(req.run_id,{at:Date.now(),closed:req.action==='close'});
      if(journalConfirmedRuns.size>128)journalConfirmedRuns.delete(journalConfirmedRuns.keys().next().value);
      const routeHint=typeof req.chat_route==='string' && chatPath.test(req.chat_route) ? req.chat_route : '';
      if(routeHint)void pruneLocalRunPointer(ptrKeyFor(routeHint),req.run_id);
    }
  }
  if(reply?.checkpoint_ref)reply.checkpoint=JSON.parse(await readJournalText(req.run_id,reply.checkpoint_ref));
  if(reply?.checkpoint?.catalogSnapshotRef){
    const {catalogSnapshotRef,...rest}=reply.checkpoint;
    reply.checkpoint={...rest,catalogSnapshot:JSON.parse(await readJournalText(req.run_id,catalogSnapshotRef))};
  }
  if(reply?.checkpoint && globalThis.GeminiOfficeProtocol?.unpackCheckpoint)
    reply.checkpoint=globalThis.GeminiOfficeProtocol.unpackCheckpoint(reply.checkpoint);
  if(req.action==='get_image'&&reply?.blob_ref)reply.image={...reply.image,data:await readJournalText(req.run_id,reply.blob_ref)};
  return reply;
}
const stopPrefix='gemini-office:pending-stop:';
async function deliverStop(runId,request=null){
  const key=stopPrefix+runId,store=chrome.storage.local;
  return withTabStateLock(key,async()=>{
    let pending=(await store.get(key))[key];
    if(!pending&&!request)return null;
    const previous=pending?.client_stamp,current=request?.client_stamp;
    if(previous&&current&&(current.token===previous.token?current.saveRevision>previous.saveRevision:current.startedAt>previous.startedAt))
      pending=null;
    if(!pending){
      const {run_id,phase,client_stamp,chat_session_id,chat_tab_id,chat_route}=request;
      pending={operation:'run_journal',action:'close',run_id,phase,client_stamp,chat_session_id,chat_tab_id,chat_route,
        ...(hostRunTickets.has(runId)?{run_owner:hostRunTickets.get(runId)}:{})};
    }
    const {stop_attempts=0,...closeRequest}=pending;
    const attempts=Number.isSafeInteger(stop_attempts)&&stop_attempts>=0?stop_attempts:0;
    const finish=async reply=>{
      await store.remove(key);
      await chrome.alarms?.clear?.(key);
      return reply;
    };
    if(attempts>=10)return finish({ok:false,pending:false,error:'stop_retry_exhausted'});
    await store.set({[key]:{...closeRequest,stop_attempts:attempts+1}});
    chrome.alarms?.create?.(key,{delayInMinutes:1});
    let reply;
    try{
      if(!closeRequest.run_owner){
        const owner=await hostRunOwner(runId,undefined,true);
        if(owner?.run_owner){
          closeRequest.run_owner=owner.run_owner;
          await store.set({[key]:{...closeRequest,stop_attempts:attempts+1}});
        }else if(!owner?.ok)reply=owner;
      }
      reply??=await journalRequest(closeRequest);
    }catch(error){reply={ok:false,error:error.message};}
    if(reply?.ok||reply?.leaseLost||reply?.closed||reply?.phase==='not_found'||
       reply?.error==='revision_conflict'||reply?.error==='checkpoint_revision_conflict')return finish(reply);
    if(attempts+1>=10)return finish({...reply,ok:false,pending:false,retry_exhausted:true});
    return {...reply,ok:false,pending:true};
  });
}
chrome.alarms?.onAlarm?.addListener(alarm=>{
  if(alarm?.name?.startsWith(stopPrefix))void deliverStop(alarm.name.slice(stopPrefix.length)).catch(()=>{});
});
async function restorePendingStops(){
  const store=chrome.storage?.local;
  if(!store?.get||!store.remove)return;
  const keys=store.getKeys?await store.getKeys():Object.keys(await store.get(null));
  await Promise.all(keys.filter(k=>k.startsWith(stopPrefix)).map(k=>deliverStop(k.slice(stopPrefix.length))));
}
void restorePendingStops().catch(()=>{});
const BROWSER_INSTANCE_OPS=new Set([
  'native_catalog','native_call','native_chunk','native_archive_receipt','execute_wave',
  'native_subscribe','watch_start','watch_status','watch_cancel','watch_extend','watch_list',
  'run_journal','sync_run_journal','cua_hud','workspace_registry','capsule_save','capsule_load',
  'turn_telemetry','soft_stop_run','window_handoff','window_background_resume','companion_loaded','companion_page_ready'
]);
// Picker sessions belong to one extension document in one active Gemini tab. Only
// the native file picker supplies a file identity. Page data never supplies a path.
async function releasePickedMedia(session){
  session.controller.abort();
  if(pickedMediaByTab.get(session.tabId)===session){
    pickedMediaByTab.delete(session.tabId);
    syncRunKeepalive();
  }
  if(!session.id)return;
  const id=session.id;
  session.id=null;
  await nativeOffice({operation:'native_media',action:'release',...session.scope,id});
}
function invalidatePickedMedia(session){
  if(!session)return;
  session.controller.abort();
  void releasePickedMedia(session).catch(()=>{});
}
chrome.tabs?.onActivated?.addListener(({tabId,windowId})=>{
  for(const session of pickedMediaByTab.values())
    if(session.windowId===windowId && session.tabId!==tabId)invalidatePickedMedia(session);
});
chrome.tabs?.onRemoved?.addListener(tabId=>invalidatePickedMedia(pickedMediaByTab.get(tabId)));
chrome.tabs?.onUpdated?.addListener((tabId,change)=>{
  const session=pickedMediaByTab.get(tabId);
  if(session && (change.status==='loading' || change.url && change.url!==session.href))invalidatePickedMedia(session);
});
async function pickedMediaRequest(message,sender){
  if(sender.id!==chrome.runtime.id || sender.frameId!==0 || !sender.documentId || !Number.isInteger(sender.tab?.id) || sender.tab.incognito ||
     (sender.documentLifecycle && sender.documentLifecycle!=='active') ||
     new URL(sender.url).origin!=='https://gemini.google.com')throw Error('媒体附件来源无效');
  const tabId=sender.tab.id,active=pickedMediaByTab.get(tabId);
  if(message.action==='release'){
    if(active && active.doc===sender.documentId && active.id===message.id)await releasePickedMedia(active);
    return {ok:true};
  }
  const tab=await chrome.tabs.get(tabId);
  const live=new URL(tab.url);
  if(!tab.active || tab.incognito || sender.url!==tab.url || live.origin!=='https://gemini.google.com' || live.pathname!==message.route ||
    !geminiSurfacePath.test(live.pathname))throw Error('原对话标签已变化');
  const current=async session=>{
    const fresh=await chrome.tabs.get(tabId);
    return pickedMediaByTab.get(tabId)===session && fresh.active && !fresh.incognito && fresh.url===session.href;
  };
  if(message.action==='pick' || message.action==='claim'){
    if(pickedMediaByTab.has(tabId))throw Error('已有媒体附件正在选择或读取');
    const browserInstance=await resolveScopedBrowserInstance();
    if(!browserInstance || pickedMediaByTab.has(tabId))throw Error('无法开始本次选择');
    const session={tabId,windowId:tab.windowId,doc:sender.documentId,href:tab.url,id:null,counts:null,controller:new AbortController(),scope:{
      browser_instance:browserInstance,chat_tab_id:tabId,chat_session_id:scopedRouteOrTabSessionKey(live.pathname,tabId,browserInstance)}};
    let claim;
    if(message.action==='claim'){
      const key='native-turn:'+tabId;
      const bound=tabSessionCache.get(tabId) || (await chrome.storage.session.get(key))[key];
      if(!bound?.runId || bound.stopped || message.run_id!==bound.runId ||
         !/^[a-f0-9-]{36}$/i.test(message.grant_id||''))throw Error('原任务附件授权已变化');
      if(!chatPath.test(live.pathname))session.scope.chat_session_id='draft:'+bound.token;
      claim={grant_id:message.grant_id,run_id:bound.runId};
    }
    if(pickedMediaByTab.has(tabId))throw Error('已有媒体附件正在读取');
    pickedMediaByTab.set(tabId,session);
    syncRunKeepalive();
    try{
      if(!await current(session))throw Error('原对话标签已变化');
      const reply=claim
        ? await nativeOffice({operation:'native_media',action:'claim',...session.scope,...claim},session.controller.signal)
        : await nativeOffice({operation:'native_media',action:'pick',...session.scope,call_id:crypto.randomUUID(),timeout_ms:185000},session.controller.signal);
      if(!reply?.ok || !reply.id){
        await releasePickedMedia(session);
        return {ok:false,cancelled:reply?.cancelled===true || reply?.status==='cancelled',error:reply?.error||'文件未选取'};
      }
      session.id=reply.id;
      if(!await current(session))throw Error('原对话标签已变化');
      const describe=({id,name,mime,bytes,sha256,count})=>({id,name,mime,bytes,sha256,count});
      const items=Array.isArray(reply.attachments)?reply.attachments.map(describe):[describe(reply)];
      if(!items.length || items.length>10 || items.some(item=>!item.id || !Number.isSafeInteger(item.count) || item.count<1))
        throw Error('无效媒体附件清单');
      session.counts=new Map(items.map(item=>[item.id,item.count]));
      return reply.attachments?{ok:true,id:reply.id,attachments:items}:{ok:true,...items[0]};
    }catch(err){await releasePickedMedia(session).catch(()=>{});throw err;}
  }
  if(message.action!=='chunk' || !active || active.doc!==sender.documentId || active.href!==tab.url ||
    !active.counts?.has(message.id) || !Number.isSafeInteger(message.index) || message.index<0 || message.index>=active.counts.get(message.id))
    throw Error('媒体附件与本次选择不匹配');
  const reply=await nativeOffice({operation:'native_media',action:'chunk',...active.scope,id:message.id,index:message.index},active.controller.signal);
  if(!await current(active) || !reply?.ok || typeof reply.line!=='string' || reply.line.length>264192)
    throw Error('媒体读取已中断');
  return {ok:true,line:reply.line};
}
async function decodeChunkedNativeReply(raw,signal){
  signal?.throwIfAborted();
  if(!raw?.chunk)return raw;
  const first=raw.chunk;
  if(!Number.isInteger(first.bytes)||first.bytes<1||first.bytes>18*1024*1024)throw Error('回执长度无效');
  const bytes=new Uint8Array(first.bytes);
  const utf8Encoder=new TextEncoder();
  let piece=first,offset=0;
  while(piece){
    signal?.throwIfAborted();
    if(!piece.ok||piece.id!==first.id||piece.offset!==offset||piece.sha256!==first.sha256)throw Error('回执片段不一致');
    let chunkLen=0;
    if(piece.encoding==='utf8'){
      if(typeof piece.data!=='string')throw Error('回执片段编码无效');
      const enc=utf8Encoder.encode(piece.data);
      chunkLen=enc.length;
      if(offset+chunkLen>bytes.length)throw Error('回执片段长度越界');
      bytes.set(enc,offset);
    }else if(typeof Uint8Array.fromBase64==='function'){
      const enc=Uint8Array.fromBase64(piece.data);
      chunkLen=enc.length;
      if(offset+chunkLen>bytes.length)throw Error('回执片段长度越界');
      bytes.set(enc,offset);
    }else{
      const bin=atob(piece.data);
      chunkLen=bin.length;
      if(offset+chunkLen>bytes.length)throw Error('回执片段长度越界');
      for(let i=0;i<chunkLen;i++)bytes[offset+i]=bin.charCodeAt(i);
    }
    offset+=chunkLen;
    if(piece.next_offset===null)break;
    if(piece.next_offset!==offset||!chunkLen)throw Error('回执片段位置无效');
    piece=await nativeOffice({operation:'native_chunk',id:first.id,offset,chunk_encoding:'utf8'},signal);
  }
  const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
  signal?.throwIfAborted();
  if(offset!==bytes.length||digest!==first.sha256)throw Error('回执未通过 SHA-256 核对');
  return JSON.parse(new TextDecoder().decode(bytes));
}
async function nativeOffice(request,signal) {
  let ownerInstance=cachedProfileOwner;
  if (typeof navigator!=='undefined' && chrome.runtime.getManifest && chrome.storage?.local?.get) {
    if (!ownerInstance || BROWSER_INSTANCE_OPS.has(request.operation)) {
      ownerInstance=await profileOwner();
    }
    if (BROWSER_INSTANCE_OPS.has(request.operation)) {
      request={...request,browser_instance:ownerInstance,browser_brand:/Edg\//.test(navigator.userAgent)?'edge':/Chrome\//.test(navigator.userAgent)?'chrome':'chromium'};
      if ((request.operation==='native_catalog' || request.operation==='execute_wave') && chrome.permissions?.contains) {
        request.host_permissions_active=await chrome.permissions.contains({origins:['http://*/*','https://*/*']}).catch(()=>false);
        request.browser_capabilities={visible_capture:typeof chrome.tabs?.captureVisibleTab==='function',downloads:!!chrome.downloads,
          debugger:!!chrome.debugger && await chrome.permissions.contains({permissions:['debugger']}).catch(()=>false)};
        if (request.operation==='native_catalog' && chrome.storage?.local?.get) {
          const sitePref=await chrome.storage.local.get('office-all-sites').catch(()=>null);
          if (sitePref && typeof sitePref['office-all-sites']==='boolean') request.all_sites_enabled=sitePref['office-all-sites'];
        }
      }
      if(request.operation==='companion_loaded'||request.operation==='companion_page_ready'){
        const challenge=(await chrome.storage.local.get('goOfficeUpdateChallenge')).goOfficeUpdateChallenge;
        if(challenge?.version===request.version && Number.isSafeInteger(challenge.at) && challenge.at<=Date.now() &&
           Date.now()-challenge.at<120000 && /^[a-f0-9]{32}$/.test(challenge.id) &&
           (challenge.extensionId==null || challenge.extensionId===chrome.runtime.id) &&
           (challenge.build==null || challenge.build===(chrome.runtime.getManifest().version_name||'')) &&
           (request.operation==='companion_loaded'||challenge.pageTabId===request.chat_tab_id)) request.update_request=challenge.id;
      }
    }
  }
  signal?.throwIfAborted();
  if (!chrome.runtime.connectNative || ['choose','choose_bind','choose_link'].includes(request.operation)){
    if(hostRequestTooLarge(request))return {ok:false,error_code:'request_too_large',error:'请求体超过本机发送上限'};
    return withRelaySignal(chrome.runtime.sendNativeMessage('com.gemini_office.folders',request),signal);
  }
  const reqId=(typeof request.req_id==='string'&&request.req_id)?request.req_id:crypto.randomUUID();
  const mediaPick=request.operation==='native_media'&&request.action==='pick';
  const isTrackableRpc=request.operation==='native_call'||request.operation==='execute_wave'||mediaPick;
  const wireRequest=isTrackableRpc&&!request.req_id?{...request,req_id:reqId}:request;
  const isDesktopCua=Boolean(
    (request.operation==='native_call'&&typeof request.name==='string'&&request.name.startsWith('windows.'))||
    (request.operation==='execute_wave'&&Array.isArray(request.calls)&&request.calls.some(c=>typeof c?.name==='string'&&c.name.startsWith('windows.')))
  );
  const reqMeta={
    id:isTrackableRpc?crypto.randomUUID():reqId,
    reqId,
    tabId:Number.isInteger(request.chat_tab_id)?request.chat_tab_id:(Number.isInteger(request.tabId)?request.tabId:null),
    callId:typeof request.call_id==='string'?request.call_id:'',
    runId:typeof request.run_id==='string'?request.run_id:'',
    sessionId:request.chat_session_id,trackable:isTrackableRpc,mediaPick,signal,
    isDesktopCua
  };
  const payload=JSON.stringify(wireRequest);
  const localTimeoutMs=resolveHelperLocalTimeoutMs(wireRequest);
  try {return await sendHelperRequest(payload,localTimeoutMs,ownerInstance,reqMeta);}
  catch(error) {
    if(!(error instanceof HelperDisconnected))throw error;
    const replayable=(REPLAYABLE_HELPER_OPS.has(request.operation)&&request.catalog_mode!=='release_scope') ||
      (request.operation==='workspace_registry' && ['get','search_capsules','task_threads','card_studio_get_prefs','card_studio_list_projects','card_studio_agent_status','subagent_get_config'].includes(request.action)) ||
      (request.operation==='run_journal' && ['get','list_active','get_part','get_image','capsule_load'].includes(request.action)) ||
      (request.operation==='native_call' && !request.operation_id && !request.arguments?._stage_large_input &&
        !request.arguments?._spill_user_input && globalThis.GeminiOfficeProtocol?.pure({name:request.name,args:request.arguments})) ||
      (request.operation==='execute_wave' && request.reads_only===true && request.calls?.every(c=>
        !c.args?._stage_large_input&&!c.args?._spill_user_input&&globalThis.GeminiOfficeProtocol?.pure(c)));
    if(!replayable)throw error;
    return sendHelperRequest(payload,localTimeoutMs,ownerInstance,reqMeta);
  }
}
function createNotifyTransportChannel() {
  let closed=false,connected=false,lastErr=null;
  const msgListeners=new Set(),discListeners=new Set();
  const channel={
    channel:'notify',
    onMessage:{addListener(fn){if(typeof fn==='function')msgListeners.add(fn);},removeListener(fn){msgListeners.delete(fn);}},
    onDisconnect:{addListener(fn){if(typeof fn==='function')discListeners.add(fn);},removeListener(fn){discListeners.delete(fn);}},
    isConnected(){return !closed&&connected&&Boolean(helperPort)&&notifierBridgeState.port===channel;},
    lastError(){return lastErr;},
    _fireMessage(msg){
      if(closed)return;
      for(const fn of [...msgListeners]){
        try{fn(msg);}catch(err){lastErr=err;hostTransportStats.notify.errors++;}
      }
    },
    _fireDisconnect(err=null){
      if(closed)return;
      closed=true;connected=false;
      if(err)lastErr=err;
      if(notifierBridgeState.port===channel)notifierBridgeState.port=null;
      for(const fn of [...discListeners]){
        try{fn();}catch(cbErr){lastErr=cbErr;hostTransportStats.notify.errors++;}
      }
    },
    postMessage(msg){
      if(closed)throw Error('Attempting to use a disconnected notify channel');
      if(!connected){
        const port=connectHelperPort();
        clearTimeout(helperIdle);
        if(notifierBridgeState.port && notifierBridgeState.port!==channel){
          try{notifierBridgeState.port._fireDisconnect();}catch{}
        }
        notifierBridgeState.port=channel;
        connected=true;
        if(msg && msg.operation==='connect_notifier'){
          if(Object.hasOwn(msg,'op')){
            try{port.postMessage({channel:'notifier',payload:msg});}
            catch(err){
              lastErr=err;hostTransportStats.notify.errors++;
              if(isPortDisconnect(err)){forgetHelperPort(port,new HelperDisconnected(err.message));try{port.disconnect();}catch{}}
              else{channel._fireDisconnect(err);}
              throw err;
            }
          }
          return;
        }
      }
      const port=helperPort;
      if(!port || notifierBridgeState.port!==channel) throw Error('disconnected port');
      try{
        port.postMessage({channel:'notifier',payload:msg});
      }catch(err){
        lastErr=err;hostTransportStats.notify.errors++;
        // Channel-level error isolation: a non-disconnect notifier payload error ONLY closes the notify channel
        // without tearing down helperPort or rejecting sibling in-flight RPCs.
        if(isPortDisconnect(err)){
          forgetHelperPort(port,new HelperDisconnected(err.message));
          try{port.disconnect();}catch{}
        }else{
          channel._fireDisconnect(err);
        }
        throw err;
      }
    },
    disconnect(){
      if(closed)return;
      closed=true;connected=false;
      const owned=notifierBridgeState.port===channel;
      if(owned)notifierBridgeState.port=null;
      if(owned && helperPort){
        try{helperPort.postMessage({channel:'notifier_close'});}catch{hostTransportStats.notify.errors++;}
        scheduleHelperIdle(helperPort);
      }
    }
  };
  return channel;
}
function createEventsTransportChannel() {
  let closed=false,lastErr=null;
  const msgListeners=new Set(),discListeners=new Set();
  const channel={
    channel:'events',
    onEvent:{addListener(fn){if(typeof fn==='function')msgListeners.add(fn);},removeListener(fn){msgListeners.delete(fn);}},
    onMessage:{addListener(fn){if(typeof fn==='function')msgListeners.add(fn);},removeListener(fn){msgListeners.delete(fn);}},
    onDisconnect:{addListener(fn){if(typeof fn==='function')discListeners.add(fn);},removeListener(fn){discListeners.delete(fn);}},
    isConnected(){return !closed&&Boolean(helperPort);},
    lastError(){return lastErr;},
    _fireMessage(msg){
      if(closed)return;
      for(const fn of [...msgListeners]){
        try{fn(msg);}catch(err){lastErr=err;hostTransportStats.events.errors++;}
      }
    },
    _fireDisconnect(err=null){
      if(closed)return;
      if(err)lastErr=err;
      for(const fn of [...discListeners]){
        try{fn();}catch(cbErr){lastErr=cbErr;hostTransportStats.events.errors++;}
      }
    },
    disconnect(){
      if(closed)return;
      closed=true;
      eventsBridgeSubs.delete(channel);
      msgListeners.clear();
      discListeners.clear();
    }
  };
  eventsBridgeSubs.add(channel);
  return channel;
}
function createRpcTransportChannel() {
  let closed=false;
  return {
    channel:'rpc',
    request(req){
      if(closed)return Promise.reject(Error('Attempting to use a closed rpc channel'));
      return nativeOffice(req);
    },
    send(payload,timeoutMs=HELPER_RPC_TIMEOUT_MS){
      if(closed)return Promise.reject(Error('Attempting to use a closed rpc channel'));
      const wire=typeof payload==='string'?payload:JSON.stringify(payload);
      return sendHelperRequest(wire,timeoutMs);
    },
    isConnected(){return !closed&&Boolean(helperPort);},
    disconnect(){closed=true;}
  };
}
function attachBrowserTransport(handler,onReady,onDisconnect){
  if(typeof handler!=='function')return false;
  browserBridgeState.handler=handler;
  browserBridgeState.onReady=onReady||null;
  browserBridgeState.onDisconnect=onDisconnect||null;
  browserBridgeState.wanted=true;
  clearTimeout(helperIdle);
  try {
    const existed=Boolean(helperPort);
    const port=connectHelperPort();
    if(existed) enableBrowserPipe(port);
    return true;
  } catch {
    browserBridgeState.wanted=false;
    browserBridgeState.onDisconnect=null;
    return false;
  }
}
function detachBrowserTransport(opts={}){
  browserBridgeState.wanted=false;
  browserBridgeState.handler=null;
  browserBridgeState.onReady=null;
  browserBridgeState.onDisconnect=null;
  if(helperPort){
    if(opts?.idleRelease===true && !helperRequests.size && !hasActiveRunWork() && !notifierBridgeState.port){
      const p=helperPort;
      forgetHelperPort(p,undefined,{idleRelease:true});
      p.disconnect();
    }else{
      scheduleHelperIdle(helperPort);
    }
  }
}
function openHostTransportChannel(channelName) {
  if(channelName==='rpc') return createRpcTransportChannel();
  if(channelName==='events') return createEventsTransportChannel();
  if(channelName==='notify') return createNotifyTransportChannel();
  throw Error('Unknown host transport channel: '+String(channelName));
}
globalThis.GeminiOfficeHostTransport=Object.freeze({
  channels:HOST_TRANSPORT_CHANNELS,
  openChannel:openHostTransportChannel,
  request(req){return nativeOffice(req);},
  attachBrowser:attachBrowserTransport,
  detachBrowser:detachBrowserTransport,
  getStats(){
    return {
      connected:Boolean(helperPort),
      inFlightRpc:helperRequests.size,
      notifyOpen:Boolean(notifierBridgeState.port),
      eventSubscribers:eventsBridgeSubs.size,
      browserAttached:Boolean(browserBridgeState.wanted),
      errors:{
        rpc:hostTransportStats.rpc.errors,
        events:hostTransportStats.events.errors,
        notify:hostTransportStats.notify.errors,
        browser:hostTransportStats.browser.errors
      }
    };
  }
});
globalThis.geminiOfficeMultiplex={
  request(req){
    return globalThis.GeminiOfficeHostTransport.request(req);
  },
  attachBrowser(handler,onReady,onDisconnect){
    return globalThis.GeminiOfficeHostTransport.attachBrowser(handler,onReady,onDisconnect);
  },
  detachBrowser(opts){
    globalThis.GeminiOfficeHostTransport.detachBrowser(opts);
  },
  createVirtualNotifierPort(){
    return globalThis.GeminiOfficeHostTransport.openChannel('notify');
  }
};
function folderKey(account,path) {return account+'|'+path.replace(/\//g,'\\').replace(/([^:\\])\\+$/,'$1').toLowerCase();}
if (typeof wakeBusiness==='function' && chrome.runtime?.connectNative && chrome.runtime?.onStartup) {
  void wakeBusinessSmart(true).catch(()=>{});
}
function nativeFolder(operation,path,account,refresh,linked) {
  const describes=operation==='describe';
  const key=typeof path==='string'?folderKey(account,path):'';
  if (describes) {
    const cached=descriptions.get(key);
    if (!refresh && cached && Date.now()-cached.checked_at<10000) return Promise.resolve(cached);
    if (inFlightDescriptions.has(key)) return inFlightDescriptions.get(key);
  }
  const payload=operation==='choose' || operation==='choose_bind'?{operation}:{operation,path};
  if (operation==='remove_link') payload.linked=linked;
  const request=nativeOffice(payload).then(info=>{
    if (!info?.ok || typeof info.root!=='string' || !Array.isArray(info.skills)) {
      if (describes && inFlightDescriptions.get(key)===request) descriptions.delete(key);
      return info;
    }
    const result={...info,checked_at:Date.now()};
    if (describes && inFlightDescriptions.get(key)!==request) return result;
    const canonical=folderKey(account,info.root);
    if (!describes) inFlightDescriptions.delete(canonical);
    // Only cache the native host's canonical local path.
    descriptions.delete(canonical);descriptions.set(canonical,result);
    if (descriptions.size>32) descriptions.delete(descriptions.keys().next().value);
    return result;
  }).catch(error=>{
    if (describes && inFlightDescriptions.get(key)===request) descriptions.delete(key);
    throw error;
  }).finally(()=>{
    if (describes && inFlightDescriptions.get(key)===request) inFlightDescriptions.delete(key);
  });
  if (describes) inFlightDescriptions.set(key,request);
  return request;
}

// A duplicated tab inherits the opener's page sessionStorage. Give it a different
// image queue while retaining the original tab's queue across a page reload.
let imageBinding=Promise.resolve();
function updateImageBinding(action) {
  const result=imageBinding.then(action);
  imageBinding=result.catch(()=>{});
  return result;
}
function imageOwner(id,previous) {
  return updateImageBinding(async()=>{
    const store=chrome.storage.session, tabKey='go-image-tab:'+id;
    const current=(await store.get(tabKey))[tabKey];
    if (current) return current;
    let owner=previous;
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(owner || '') ||
        (await store.get('go-image-owner:'+owner))['go-image-owner:'+owner]!==undefined) owner=crypto.randomUUID();
    await store.set({[tabKey]:owner,['go-image-owner:'+owner]:id});
    return owner;
  });
}
chrome.tabs?.onRemoved?.addListener(id=>{
  if(!swarmTabsHydratedDone||swarmPanelSubscribers.has(id))void setSwarmPanelSubscription(id,null);
  if(swarmTabPool.delete(id))void persistSwarmTabs();
  const hostClosedSwarm=hostClosingSwarmTabs.delete(id);
  const syncSwarmRec=swarmTabs.get(id)||null;
  swarmSubmitGovernor.releaseForTab(id);
  const reportSwarmTabClosed=rec=>{
    if(!rec||hostClosedSwarm)return;
    void (async()=>{
      const browserInstance=await resolveScopedBrowserInstance().catch(()=>cachedProfileOwner||'');
      await nativeOffice({
        operation:'swarm_tab_closed',
        nonce:rec.nonce,
        swarm_id:rec.swarm_id,
        worker_name:rec.worker_name,
        name:rec.worker_name,
        tab_id:id,
        ...(browserInstance?{browser_instance:browserInstance}:{}),
        reason:'tab_removed'
      }).catch(()=>{});
    })();
  };
  if(syncSwarmRec){
    deleteSwarmTabRecord(id);
    reportSwarmTabClosed(syncSwarmRec);
  }
  const syncHudSession=tabHudSessions.get(id);
  const releaseHud=sessionKey=>{
    if (!sessionKey || [...tabHudSessions.values()].includes(sessionKey)) return;
    void nativeOffice({
      operation:'cua_hud',
      action:'release',
      session_key:sessionKey,
      chat_tab_id:id,
      tabId:id,
      reason:'tab_removed'
    }).catch(()=>{});
  };
  if (syncHudSession) {
    deleteTabHudSession(id);
    releaseHud(syncHudSession);
  }
  stopTabRunWake(id);
  clearTabDiscardGrace(id);
  if (tabPhaseHydratedDone) deleteTabRunPhase(id);
  void restoreToolScopes().then(()=>releaseToolScope(id));
  tabSessionCache.delete(id);
  const closedPort=tabPorts.get(id);
  if(closedPort)tabPortDisconnectHandlers.get(closedPort)?.(true);
  abortPortRpcs(id,null,Error('标签页已关闭'));
  tabLastHeartbeat.delete(id);
  tabPortDisconnectedAt.delete(id);
  if (helperPort && isOnDemandHelperV3()) scheduleHelperIdle(helperPort);
  void (async()=>{
    const store=chrome.storage?.session;
    if (!syncSwarmRec) {
      try {
        await hydrateSwarmTabs();
        let recoveredSwarm=swarmTabs.get(id)||null;
        if (!recoveredSwarm && store?.get) {
          const persisted=(await store.get(SWARM_TABS_KEY).catch(()=>null))?.[SWARM_TABS_KEY];
          recoveredSwarm=persisted && typeof persisted==='object' ? (persisted[String(id)]||null) : null;
        }
        if (recoveredSwarm) {
          deleteSwarmTabRecord(id);
          reportSwarmTabClosed(recoveredSwarm);
        }
      } catch {}
    }
    if (!syncHudSession) {
      try {
        await hydrateTabHudSessions();
        let recovered=tabHudSessions.get(id);
        if (!recovered && store?.get) {
          const persisted=(await store.get(TAB_HUD_SESSIONS_KEY).catch(()=>null))?.[TAB_HUD_SESSIONS_KEY];
          recovered=persisted && typeof persisted==='object' ? persisted[String(id)] : '';
        }
        deleteTabHudSession(id);
        if (typeof recovered==='string' && recovered) {
          releaseHud(recovered);
        }
      } catch {}
    }
    await hydrateTabRunPhase().catch(()=>{});
    deleteTabRunPhase(id);
    if(store?.get&&store?.remove){
      try{
        const suffix=':'+id;
        const draftSuffix='|draft:tab-'+id;
        let keys=[];
        let draftSessionKeys=[];
        if(typeof store.getKeys==='function'){
          const allKeys=await store.getKeys();
          keys=allKeys.filter(k=>k.startsWith(PROGRAM_WAIT_PREFIX)&&k.endsWith(suffix));
          draftSessionKeys=allKeys.filter(k=>k.startsWith(RUN_PTR_PREFIX)&&k.endsWith(draftSuffix));
        }else{
          const all=await store.get(null).catch(()=>null);
          if(all&&typeof all==='object'){
            const allKeys=Object.keys(all);
            keys=allKeys.filter(k=>k.startsWith(PROGRAM_WAIT_PREFIX)&&k.endsWith(suffix));
            draftSessionKeys=allKeys.filter(k=>k.startsWith(RUN_PTR_PREFIX)&&k.endsWith(draftSuffix));
          }
        }
        if(draftSessionKeys.length){
          const entries=await store.get(draftSessionKeys).catch(()=>({}));
          for(const [dk,p] of Object.entries(entries||{})){
            runStoreCache.delete(dk);
            if(p?.checkpoint_db&&p.checkpoint_db_key)await routeCheckpoint(p.checkpoint_db_key,null).catch(()=>{});
          }
        }
        const removeKeys=['native-turn:'+id,'native-draft-project:'+id,...keys,...draftSessionKeys];
        await store.remove(removeKeys).catch(()=>{});
      }catch{}
      await hydratePendingProgramApprovals(true);
    }
    if(chrome.storage?.local?.getKeys&&chrome.storage?.local?.remove){
      try{
        const draftSuffix='|draft:tab-'+id;
        const pKeys=(await chrome.storage.local.getKeys()).filter(k=>k.startsWith(RUN_PTR_PREFIX)&&k.endsWith(draftSuffix));
        if(pKeys.length){
          const entries=await chrome.storage.local.get(pKeys).catch(()=>({}));
          for(const [dk,p] of Object.entries(entries||{})){
            runStoreCache.delete(dk);
            if(p?.checkpoint_db&&p.checkpoint_db_key)await routeCheckpoint(p.checkpoint_db_key,null).catch(()=>{});
          }
          await chrome.storage.local.remove(pKeys).catch(()=>{});
        }
      }catch{}
    }
    syncRunKeepalive();
  })().catch(()=>{});
  void updateImageBinding(async()=>{
    const store=chrome.storage?.session;
    if(!store?.get||!store?.remove)return;
    const tabKey='go-image-tab:'+id, owner=(await store.get(tabKey))[tabKey];
    if (owner) await store.remove([tabKey,'go-image-owner:'+owner]);
  }).catch(()=>{});
});
function handleRelayMessage(message,sender,respond,signal){
  wakeHelperReconnectIfPaused();
  if (isOnDemandHelperV3() && typeof sender?.url==='string' && sender.url.startsWith('https://gemini.google.com/')) {
    if (helperIdle) {clearTimeout(helperIdle);helperIdle=null;}
    if (typeof wakeBusiness==='function') void wakeBusiness(true).catch(()=>{});
  }
  if (message?.type==='gemini-office:host-permissions' && sender?.id===chrome.runtime.id &&
      typeof sender?.url==='string' && sender.url.startsWith('https://gemini.google.com/')) {
    const brand=currentBrowserBrand();
    if (!chrome.permissions?.contains) {
      respond({ok:true,host_permissions_active:null,brand,extension_id:chrome.runtime.id||''});
      return false;
    }
    chrome.permissions.contains({origins:['http://*/*','https://*/*']})
      .then(active=>respond({ok:true,host_permissions_active:Boolean(active),brand,extension_id:chrome.runtime.id||''}))
      .catch(()=>respond({ok:true,host_permissions_active:null,brand,extension_id:chrome.runtime.id||''}));
    return true;
  }
  if (message?.type==='gemini-office:open-extension-details' && sender?.id===chrome.runtime.id &&
      typeof sender?.url==='string' && sender.url.startsWith('https://gemini.google.com/')) {
    const brand=currentBrowserBrand();
    const scheme=brand==='edge'?'edge':'chrome';
    const extId=chrome.runtime.id || '';
    const url=extId?(scheme+'://extensions/?id='+extId):(scheme+'://extensions/');
    if (!chrome.tabs?.create) {respond({ok:false,error:'无法打开扩展管理页'});return false;}
    chrome.tabs.create({url,...(Number.isInteger(sender?.tab?.id)?{openerTabId:sender.tab.id}:{})})
      .then(()=>respond({ok:true,url}),e=>respond({ok:false,error:String(e?.message||e)}));
    return true;
  }
  if (message?.type==='go-office:ack-update' && sender.id===chrome.runtime.id &&
      sender.url?.split('?')[0]===chrome.runtime.getURL('apply-update.html')) {
    nativeOffice({operation:'companion_loaded',version:chrome.runtime.getManifest().version})
        .then(respond,error=>respond({ok:false,error:String(error?.message||error).slice(0,180)}));return true;
  }
  if (message?.type==='gemini-office:approve-program' && sender.id===chrome.runtime.id &&
      sender.url?.split(/[?#]/,1)[0]===chrome.runtime.getURL('business-site.html') && /^[a-f0-9]{64}$/.test(message.id)) {
    (async()=>{
      const result=await nativeOffice({operation:'approve_program',
        approval_id:message.id,remember:message.remember===true,trust_project:message.trust_project===true});
      if (result?.ok || ['denied','cancelled','expired'].includes(result?.resume?.phase)) {
        const executing=globalThis.GeminiOfficeProtocol.awaitingApprovedResult(result);
        if(!executing)pendingProgramApprovals.delete(message.id);
        globalThis.geminiOfficeNotify?.dismiss?.('program:'+message.id);
        const prefix=PROGRAM_WAIT_PREFIX+message.id+':';
        if (chrome.storage?.session?.get) {
          for (const [key,binding] of Object.entries((await chrome.storage.session.get(null).catch(()=>({})))||{})) {
            if (!key.startsWith(prefix)) continue;
            try {
              if (result.resume || executing) {
                const opts=binding.documentId?{documentId:binding.documentId}:undefined;
                const receipt=executing?{...(result.resume||{}),awaiting_approved_result:true}:result.resume;
                await chrome.tabs.sendMessage(binding.tabId,{type:'gemini-office:program-result',id:message.id,result:receipt},opts);
              }
            } catch {} finally {if(!executing)await chrome.storage.session.remove?.(key)?.catch?.(()=>{});}
          }
        }
        syncRunKeepalive();
      }
      return result;
    })().then(respond,e=>respond({ok:false,error:e.message}));
    return true;
  }
  if (message?.type==='gemini-office:native-proxy' && sender.id===chrome.runtime.id &&
      sender.url?.split(/[?#]/,1)[0]===chrome.runtime.getURL('business-site.html') &&
      message.request && typeof message.request==='object') {
    const req=message.request;
    const allowedOps=new Set([
      'desktop_status','desktop_autonomous','desktop_supervised','desktop_full','desktop_readonly','desktop_parallel','desktop_resume',
      'set_desktop_mode','repair_policy','set_policy_v2',
      'program_review','program_reviews','program_approval_status','forget_program','untrust_project'
    ]);
    if (!allowedOps.has(req.operation)) {
      respond({ok:false,proxied:true,proxyError:'不允许的本机操作'});return true;
    }
    const modeOps=new Set(['desktop_autonomous','desktop_supervised','desktop_full','desktop_readonly','desktop_parallel','desktop_resume','set_desktop_mode','repair_policy','set_policy_v2']);
    if (modeOps.has(req.operation)) {
      globalThis.geminiOfficeInvalidateDesktopStatusCache?.();
      globalThis.geminiOfficeDesktopStatusCache=null;
      descriptions.clear();
    }
    nativeOffice(req).then(result=>{
      if (result?.ok && (req.operation==='desktop_status' || modeOps.has(req.operation))) {
        const snapshot={at:Date.now(),status:result};
        globalThis.geminiOfficeDesktopStatusCache=snapshot;
        if (chrome.storage?.session?.set) {
          void chrome.storage.session.set({goDesktopModeStatus:snapshot}).catch(()=>{});
        }
      }
      respond({ok:true,proxied:true,result});
    },e=>respond({ok:false,proxied:true,proxyError:String(e?.message||e||'本机服务暂不可用')}));
    return true;
  }
  if (message?.type==='gemini-office:card-studio-rpc' && sender.id===chrome.runtime.id &&
      sender.url?.split(/[?#]/,1)[0]===chrome.runtime.getURL('card-studio.html')) {
    const op=String(message.op||message.action||'').trim();
    if (op==='open_local_file') {
      if (typeof message.path!=='string' || !message.path.trim() || message.path.length>32767) {
        respond({ok:false,error:'本地文件路径无效'});return false;
      }
      const mode=message.mode==='reveal'?'reveal':'open';
      nativeOffice({operation:'open_local_file',path:message.path.trim(),mode})
        .then(respond,err=>respond({ok:false,error:String(err?.message||err||'无法打开本地目录')}));
      return true;
    }
    const ALLOWED_STUDIO_OPS=new Set([
      'card_studio_get_prefs','card_studio_save_prefs','card_studio_upload_chunk',
      'card_studio_list_projects','card_studio_skill','card_studio_generate',
      'card_studio_agent_status','card_studio_agent_cancel',
      'subagent_get_config','subagent_upsert_profile','subagent_set_profile_enabled',
      'subagent_delete_profile','subagent_test_profile','subagent_list_api_models'
    ]);
    if (!ALLOWED_STUDIO_OPS.has(op)) {
      respond({ok:false,error:'不支持的制卡工坊操作：'+op});
      return false;
    }
    const {type:_t,op:_o,...rest}=message;
    const isLongOp=(op==='card_studio_generate' || op==='card_studio_skill' || op==='subagent_test_profile' || op==='subagent_list_api_models');
    startSwKeepalive();
    nativeOffice({
      ...rest,
      operation:'workspace_registry',
      action:op,
      ...(isLongOp?{timeout_ms:HEAVY_HELPER_RPC_WIRE_TIMEOUT_MS}:{})
    }).then(respond,err=>respond({ok:false,error:String(err?.message||err||'card_studio_host_error')}))
      .finally(stopSwKeepalive);
    return true;
  }
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab || !Number.isInteger(sender.tab.id) || typeof sender.url!=='string') return;
  const source = new URL(sender.url);
  if (message?.type==='gemini-office:notify' && source.origin==='https://gemini.google.com') {
    const notify=globalThis.geminiOfficeNotify;
    if (!notify) {respond({ok:false,error:'通知模块未加载'});return true;}
    const run=async()=>{
      if (message.op==='show') return notify.dispatch(message.event,sender.tab);
      if (message.op==='dismiss') return notify.dismiss(message.dedupKey || message.id);
      if (message.op==='dismiss_route') return notify.dismissRoute(sender.tab.id,message.route);
      if (message.op==='test') return notify.test(sender.tab);
      return {ok:false,error:'未知通知操作'};
    };
    run().then(respond,e=>respond({ok:false,error:e.message}));
    return true;
  }
  if(message?.type==='gemini-office:picked-media'){
    pickedMediaRequest(message,sender).then(respond,err=>respond({ok:false,error:String(err?.message||err||'所选附件不可用或原对话已变化')}));
    return true;
  }
  if (message?.type==='gemini-office:local-media' && source.origin==='https://gemini.google.com') {
    const run=async()=>{
      const op=message.op;
      if (op==='read_local_image') {
        if (typeof message.path!=='string' || !message.path.trim() || message.path.length>32767)
          return {ok:false,error:'本地图片路径无效。'};
        return nativeOffice({operation:'read_local_image',path:message.path});
      }
      if (op==='open_local_file') {
        if (typeof message.path!=='string' || !message.path.trim() || message.path.length>32767)
          return {ok:false,error:'本地文件路径无效。'};
        const mode=message.mode==='reveal'?'reveal':'open';
        return nativeOffice({operation:'open_local_file',path:message.path,mode});
      }
      if (op==='stat_local_paths') {
        const paths=message.paths;
        if (!Array.isArray(paths) || !paths.length || paths.length>24 ||
            !paths.every(p=>typeof p==='string' && p.length<=32767))
          return {ok:false,error:'本地路径列表无效。'};
        return nativeOffice({operation:'stat_local_paths',paths});
      }
      return {ok:false,error:'未知本地媒体操作。'};
    };
    run().then(respond,e=>respond({ok:false,error:e.message || '本地媒体服务暂不可用'}));
    return true;
  }
  if (message?.type==='gemini-office:subagent' && source.origin==='https://gemini.google.com') {
    const op=String(message.op||message.action||'').trim();
    const ALLOWED_SUBAGENT_OPS=new Set([
      'subagent_get_config','subagent_save_config','subagent_upsert_profile','subagent_set_profile_enabled',
      'subagent_delete_profile','subagent_test_profile','subagent_list_api_models','subagent_list_runs','subagent_cancel_run',
      'subagent_compact_memo','subagent_list_custom_agents','subagent_save_custom_agent','subagent_delete_custom_agent',
      'ext_mcp_get_config','ext_mcp_set_enabled','ext_mcp_upsert_server','ext_mcp_delete_server',
      'card_studio_list_projects'
    ]);
    if (!ALLOWED_SUBAGENT_OPS.has(op)) {
      respond({ok:false,error:'不支持的子代理控制指令'});
      return false;
    }
    const {type:_t,op:_o,...rest}=message;
    nativeOffice({
      ...rest,
      operation:'workspace_registry',
      action:op
    }).then(respond,err=>respond({ok:false,error:String(err?.message||err||'subagent_host_error')}));
    return true;
  }
  if (message?.type==='gemini-office:swarm' && source.origin==='https://gemini.google.com') {
    const runSwarm=async()=>{
      const op=String(message.op||message.operation||'').trim();
      await swarmGovernorReady;
      const tabId=sender.tab.id;
      if(op==='swarm_submit_slot'||op==='submit_slot'){
        await hydrateSwarmTabs();
        const registered=swarmTabs.get(tabId);
        return swarmSubmitGovernor.acquire({
          tabId,
          swarmId:String(message.swarm_id||''),
          workerName:String(message.worker_name||message.name||''),
          waitId:String(message.wait_id||''),
          priority:message.priority==='coordinator'&&message.worker_name==='coordinator'&&
            (!registered||registered.worker_name==='coordinator')?'coordinator':'normal',
          nonBlocking:message.non_blocking===true||message.nonBlocking===true,
          maxWaitMs:message.max_wait_ms??message.maxWaitMs
        });
      }
      if(op==='swarm_cancel_wait'&&message.wait_id)return swarmSubmitGovernor.cancelWait(tabId,String(message.wait_id));
      if(op==='swarm_release_slot'||op==='release_slot'){
        return swarmSubmitGovernor.release(String(message.slot_id||''),{
          tabId,ok:message.ok!==false,
          status:Number(message.status)||200,reason:message.reason
        });
      }
      if(op==='swarm_report_429'||op==='report_429'){
        return swarmSubmitGovernor.report429({
          tabId,
          swarmId:String(message.swarm_id||''),
          workerName:String(message.worker_name||message.name||''),
          slotId:String(message.slot_id||'')
        });
      }
      if(op==='swarm_governor_status'||op==='governor_status'){
        if(message.configure&&typeof message.configure==='object'){
          return {ok:true,...swarmSubmitGovernor.configure(message.configure)};
        }
        return {ok:true,...swarmSubmitGovernor.snapshot()};
      }
      if(op==='swarm_spawn_tab'){
        if(!Number.isInteger(sender.tab.windowId)||
           (Number.isInteger(message.window_id)&&message.window_id!==sender.tab.windowId))return {ok:false,code:'swarm_window_unavailable'};
        return handleSwarmSpawnTab({
          ...message,
          coordinator_tab_id:Number.isInteger(message.coordinator_tab_id)?message.coordinator_tab_id:tabId,
          account_scope:accountScope(source.pathname),window_id:sender.tab.windowId
        });
      }
      if(op==='swarm_close_tab'){
        return handleSwarmCloseTab(message);
      }
      if(op==='swarm_focus_member_tab'||op==='focus_member_tab'){
        return handleSwarmFocusMemberTab(message);
      }
      if(op==='swarm_panel_subscribe'||op==='panel_subscribe'){
        await setSwarmPanelSubscription(tabId,{
          swarm_id:typeof message.swarm_id==='string'?message.swarm_id.trim():'',
          subscribed_at:Date.now()
        });
        return {ok:true,subscribed:true,tab_id:tabId};
      }
      if(op==='swarm_panel_unsubscribe'||op==='panel_unsubscribe'){
        await setSwarmPanelSubscription(tabId,null);
        return {ok:true,subscribed:false,tab_id:tabId};
      }
      let liveRoute=source.pathname;
      try{liveRoute=await resolveLiveRoute(sender,source);}catch{
        if(['swarm_register_tab','register_tab','swarm_heartbeat','heartbeat'].includes(op))
          return {ok:false,code:'swarm_document_changed'};
      }
      const browserInstance=await resolveScopedBrowserInstance();
      if(op==='swarm_recover_member'){
        await hydrateSwarmTabs();
        const swarm_id=String(message.swarm_id||''),worker_name=String(message.worker_name||'');
        const caller=swarmTabs.get(tabId);
        if(caller && caller.swarm_id!==swarm_id)return {ok:false,error:'工作组不匹配'};
        const overview=await nativeOffice({operation:'swarm_get_overview',swarm_id,browser_instance:browserInstance,
          tab_id:tabId,chat_route:liveRoute,board_limit:1});
        const member=overview?.members?.find(m=>m.name===worker_name);
        const owned=swarmTabs.get(member?.tab_id);
        if(overview?.swarm_id!==swarm_id||overview?.status!=='active'||!member||member.soft_stopped||
            ['stopped','killed'].includes(member.state)||member.browser_instance!==browserInstance||
            !owned?.nonce||owned.swarm_id!==swarm_id||owned.worker_name!==worker_name||
            (member.brief_seq && owned.brief_seq!==member.brief_seq))return {ok:false,error:'成员当前不可恢复'};
        const target=await chrome.tabs.get(member.tab_id).catch(()=>null);
        if(!target || swarmTabs.get(member.tab_id)!==owned)return {ok:false,error:'成员标签页已变化'};
        const url=new URL(target.pendingUrl||target.url||'about:blank');
        if(url.origin!=='https://gemini.google.com'||url.pathname!==owned.route||
            (url.hash.startsWith('#go-swarm=')&&url.hash!=='#go-swarm='+swarm_id+':'+worker_name+':'+owned.nonce))
          return {ok:false,error:'成员标签页已变化'};
        const key=owned.nonce;
        if(swarmRecoveries.has(key))return swarmRecoveries.get(key);
        swarmSubmitGovernor.releaseForTab(member.tab_id);
        const task=chrome.tabs.sendMessage(member.tab_id,{type:'gemini-office:swarm-retry-brief',swarm_id,worker_name,
          nonce:key}).catch(()=>({ok:false,error:'成员标签页未响应'})).finally(()=>swarmRecoveries.delete(key));
        swarmRecoveries.set(key,task);
        return task;
      }
      if(op==='swarm_get_overview'||op==='get_overview'){
        await hydrateSwarmTabs();
        const boardLimit=Number.isFinite(Number(message.board_limit))
          ? Math.max(1,Math.min(100,Math.floor(Number(message.board_limit))))
          : 30;
        const hostRes=await nativeOffice({
          operation:'swarm_get_overview',
          ...(typeof message.swarm_id==='string'&&message.swarm_id.trim()?{swarm_id:message.swarm_id.trim()}:{}),
          board_limit:boardLimit,
          tab_id:tabId,
          chat_tab_id:tabId,
          chat_route:liveRoute,
          ...(browserInstance?{browser_instance:browserInstance}:{})
        }).catch(err=>({ok:false,error:String(err?.message||err||'host_unavailable')}));
        const governor=buildSwarmGovernorOverview();
        const merged=(hostRes&&typeof hostRes==='object')
          ? {...hostRes,governor}
          : {ok:false,error:'invalid_overview_reply',governor};
        if(Array.isArray(merged.members)&&merged.swarm_id){
          merged.members=merged.members.map(m=>{
            if(!m||typeof m!=='object'||Number.isInteger(m.tab_id))return m;
            const knownTab=findSwarmTabId(merged.swarm_id,m.name||m.worker_name);
            return knownTab!==null?{...m,tab_id:knownTab}:m;
          });
        }
        return merged;
      }
      if(op==='swarm_user_post'||op==='user_post'){
        const {type:_t,op:_o,operation:_op,...rest}=message;
        return nativeOffice({
          ...rest,
          operation:'swarm_user_post',
          from:'user',
          kind:typeof rest.kind==='string'&&rest.kind.trim()?rest.kind.trim():'directive',
          tab_id:tabId,
          chat_tab_id:tabId,
          chat_route:liveRoute,
          ...(browserInstance?{browser_instance:browserInstance}:{})
        });
      }
      if(op==='swarm_soft_stop_member'||op==='soft_stop_member'){
        await hydrateSwarmTabs();
        const {type:_t,op:_o,operation:_op,...rest}=message;
        const targetName=String(rest.worker_name||rest.name||'').trim().toLowerCase();
        const targetTabId=Number.isInteger(rest.tab_id)?rest.tab_id:findSwarmTabId(rest.swarm_id,targetName);
        const res=await nativeOffice({
          ...rest,
          operation:'swarm_soft_stop_member',
          ...(targetName?{name:targetName,worker_name:targetName}:{}),
          ...(Number.isInteger(targetTabId)?{member_tab_id:targetTabId}:{}),
          tab_id:tabId,
          chat_tab_id:tabId,
          chat_route:liveRoute,
          ...(browserInstance?{browser_instance:browserInstance}:{})
        });
        if(res?.ok&&res.swarm_id===rest.swarm_id&&res.worker_name===targetName&&
            (!res.browser_instance||res.browser_instance===browserInstance))await pushSwarmSoftStop(res);
        return res;
      }
      if(op==='swarm_respawn_member'||op==='respawn_member'){
        const {type:_t,op:_o,operation:_op,...rest}=message;
        const targetName=String(rest.worker_name||rest.name||'').trim().toLowerCase();
        const result=await nativeOffice({
          ...rest,
          operation:'swarm_respawn_member',
          window_id:sender.tab.windowId,
          ...(targetName?{name:targetName,worker_name:targetName}:{}),
          tab_id:tabId,
          chat_tab_id:tabId,
          chat_route:liveRoute,
          ...(browserInstance?{browser_instance:browserInstance}:{})
        });
        checkForMissingSpawn(result);
        return result;
      }
      if(op==='swarm_register_tab'||op==='register_tab'){
        await hydrateSwarmTabs();
        const swarmId=String(message.swarm_id||'').trim();
        const workerName=String(message.worker_name||message.name||'').trim().toLowerCase();
        const nonce=typeof message.nonce==='string'?message.nonce.trim():'';
        if(!swarmId||!workerName)return {ok:false,error:'missing_swarm_identity'};
        const pending=nonce?swarmPendingSpawns.get(nonce):null;
        const existing=swarmTabs.get(tabId)||null;
        if(!existing&&!pending&&!nonce)return {ok:false,code:'missing_registration_nonce',teardown:true};
        if(hostClosingSwarmTabs.has(tabId)||(pending&&pending.tab_id!==tabId)||
            (existing&&(existing.swarm_id!==swarmId||existing.worker_name!==workerName||
            (existing.nonce&&existing.nonce!==nonce))))return {ok:false,teardown:true,code:'tab_mismatch'};
        const gemId=(typeof message.gem_id==='string'&&message.gem_id.trim())
          ||pending?.gem_id||existing?.gem_id||parseGemIdFromUrlOrPath(liveRoute);
        if(typeof chrome.tabs?.update==='function'){
          void chrome.tabs.update(tabId,{autoDiscardable:false}).catch(()=>{});
        }
        const hostRes=await nativeOffice({
          operation:'swarm_register_tab',
          swarm_id:swarmId,
          worker_name:workerName,
          name:workerName,
          ...(nonce?{nonce}:{}),
          tab_id:tabId,
          route:liveRoute,
          chat_route:liveRoute,
          ...(typeof message.run_id==='string'&&message.run_id?{run_id:message.run_id}:{}),
          ...(gemId?{gem_id:gemId}:{}),
          ...(browserInstance?{browser_instance:browserInstance}:{})
        }).catch(err=>({ok:false,error:String(err?.message||err||'host_unavailable'),host_unavailable:true}));
        if(hostClosingSwarmTabs.has(tabId)||(existing&&swarmTabs.get(tabId)!==existing))
          return {ok:false,teardown:true,code:'tab_changed'};
        if(hostRes?.ok===false&&(!hostRes.host_unavailable||(!pending&&!existing))){
          return hostRes;
        }
        const member=(hostRes?.member&&typeof hostRes.member==='object')?hostRes.member:{};
        const mergedBrief=(typeof hostRes?.brief==='string'&&hostRes.brief.trim())
          ? hostRes.brief
          : ((typeof member.brief==='string'&&member.brief.trim())?member.brief:(pending?.brief||existing?.brief||''));
        const mergedWorkspace=hostRes?.workspace_mode??hostRes?.workspace??member.workspace_mode??member.workspace??pending?.workspace_mode??existing?.workspace_mode??'inherit';
        const mergedOwned=Array.isArray(hostRes?.owned_paths)?hostRes.owned_paths
          :(Array.isArray(member.owned_paths)?member.owned_paths:(pending?.owned_paths||existing?.owned_paths||[]));
        const mergedRole=hostRes?.role||member.role||pending?.role||existing?.role||'worker';
        const mergedBriefSeq=Number(hostRes?.brief_seq??member.brief_seq??pending?.brief_seq??existing?.brief_seq)||0;
        const rec={
          ...(existing||{}),
          ...(pending||{}),
          project_root:hostRes?.project_root??pending?.project_root??existing?.project_root??'',
          preferred_model:hostRes?.preferred_model??pending?.preferred_model??existing?.preferred_model??'',
          nonce,
          swarm_id:swarmId,
          worker_name:workerName,
          role:mergedRole,
          workspace_mode:mergedWorkspace,
          owned_paths:mergedOwned,
          gem_id:hostRes?.gem_id||member.gem_id||gemId,
          brief:mergedBrief,
          brief_seq:mergedBriefSeq,
          route:liveRoute,
          tab_id:tabId,
          window_id:sender.tab.windowId??existing?.window_id??pending?.window_id??null,
          registered_at:existing?.registered_at||Date.now(),
          updated_at:Date.now(),
          last_seq_seen:Math.max(Number(existing?.last_seq_seen)||0,Number(member.last_seq_seen)||0)
        };
        if(nonce)swarmPendingSpawns.delete(nonce);
        setSwarmTabRecord(tabId,rec);
        try{
          globalThis.geminiOfficeNotify?.registerSwarmMember?.({
            swarm_id:swarmId,
            worker_name:workerName,
            role:rec.role,
            state:'working',
            tab_id:tabId,
            window_id:rec.window_id
          });
        }catch{}
        return {
          ...(hostRes&&typeof hostRes==='object'?hostRes:{}),
          ok:true,
          tab_id:tabId,
          swarm_id:swarmId,
          worker_name:workerName,
          role:rec.role,
          workspace_mode:rec.workspace_mode,
          owned_paths:rec.owned_paths,
          gem_id:rec.gem_id,
          brief:rec.brief,
          brief_seq:rec.brief_seq,
          project_root:rec.project_root,
          preferred_model:rec.preferred_model,
          member:{...member,swarm_id:swarmId,worker_name:workerName,name:workerName,role:rec.role,workspace_mode:rec.workspace_mode,owned_paths:rec.owned_paths,gem_id:rec.gem_id,brief:rec.brief,brief_seq:rec.brief_seq}
        };
      }
      if(op==='swarm_heartbeat'||op==='heartbeat'){
        await hydrateSwarmTabs();
        const prev=swarmTabs.get(tabId);
        const swarmId=String(message.swarm_id||prev?.swarm_id||'').trim();
        const workerName=String(message.worker_name||message.name||prev?.worker_name||'').trim().toLowerCase();
        if(!swarmId||!workerName)return {ok:false,error:'missing_swarm_identity'};
        const coord=!prev&&workerName==='coordinator';
        if(!prev&&!coord)return {ok:false,code:'registration_required'};
        if(!coord&&(prev.swarm_id!==swarmId||prev.worker_name!==workerName||
            (message.nonce&&message.nonce!==prev.nonce)||hostClosingSwarmTabs.has(tabId)))
          return {ok:false,code:'swarm_tab_mismatch',teardown:true};
        if(prev){
          prev.route=liveRoute;
          prev.updated_at=Date.now();
          if(Number.isFinite(Number(message.last_seq_seen))){
            prev.last_seq_seen=Math.max(prev.last_seq_seen||0,Number(message.last_seq_seen));
          }
          setSwarmTabRecord(tabId,prev);
        }
        return nativeOffice({
          operation:'swarm_heartbeat',
          swarm_id:swarmId,
          worker_name:workerName,
          name:workerName,
          nonce:prev?.nonce,coordinator_probe:coord,
          tokens:message.tokens,total_calls:message.total_calls,fault_count:message.fault_count,last_fault:message.last_fault,
          ...(Number.isInteger(message.rounds)?{rounds:message.rounds}:{}),
          ...(['blocked','working'].includes(message.state)?{state:message.state,stop_reason:message.stop_reason}:{}),
          tab_id:tabId,
          route:liveRoute,
          chat_route:liveRoute,
          ...(typeof message.run_id==='string'&&message.run_id?{run_id:message.run_id}:{}),
          ...(Number.isFinite(Number(message.last_seq_seen))?{last_seq_seen:Number(message.last_seq_seen)}:{}),
          ...(browserInstance?{browser_instance:browserInstance}:{})
        }).catch(()=>({ok:false,unavailable:true}));
      }
      const allowedProxyOps=new Set([
        'swarm_create','swarm_spawn','swarm_status','swarm_post','swarm_read',
        'swarm_wait','swarm_post_and_wait','swarm_claim_files','swarm_merge','swarm_kill','swarm_list'
      ]);
      if(allowedProxyOps.has(op)){
        const {type:_t,op:_o,operation:_op,...rest}=message;
        if(op==='swarm_list')delete rest.reconcile;
        const proxyRes=await nativeOffice({
          ...rest,
          operation:op,
          tab_id:tabId,
          chat_tab_id:tabId,
          chat_route:liveRoute,
          ...(browserInstance?{browser_instance:browserInstance}:{})
        });
        if(op==='swarm_kill'&&proxyRes?.ok!==false&&!rest.name&&!rest.worker_name&&rest.swarm_id){
          try{
            void globalThis.geminiOfficeNotify?.handleSwarmBoardEvent?.({
              event:'swarm_board_event',
              kind:'kill',
              swarm_id:String(rest.swarm_id),
              status:'killed'
            });
          }catch{}
        }
        return proxyRes;
      }
      return {ok:false,error:'未知蜂群操作'};
    };
    runSwarm().then(respond,e=>respond({ok:false,error:String(e?.message||e||'蜂群控制请求失败')}));
    return true;
  }
  if(message?.type==='gemini-office:native' && source.origin==='https://gemini.google.com') {
    if(message.op==='cancel_rpc'){
      for(const call of helperRequests.values()){
        if(call.cancel&&call.tabId===sender.tab.id&&call.reqId===message.req_id&&call.callId===message.call_id&&
            call.runId&&call.runId===message.run_id&&call.sessionId&&call.sessionId===message.chat_session_id){
          void call.cancel(Error('原请求已取消')).then(respond);
          return true;
        }
      }
      respond({ok:true,cancelled:false});return true;
    }
    const key='native-turn:'+sender.tab.id;
    if(Number.isInteger(sender.tab?.id)){
      tabLastHeartbeat.set(sender.tab.id,Date.now());
      tabPortDisconnectedAt.delete(sender.tab.id);
    }
    const checkLeaseOwnerAlive=async(ptr,requesterTabId)=>{
      try{
        if(!ptr||!Number.isInteger(ptr.tab_id))return {alive:false,ownedBySelf:false};
        if(ptr.tab_id===requesterTabId)return {alive:true,ownedBySelf:true};
        const ownerTabId=ptr.tab_id;
        const hasPort=tabPorts.has(ownerTabId);
        const tab=chrome.tabs?.get?await chrome.tabs.get(ownerTabId).catch(()=>null):null;
        if(!tab)return {alive:false,ownedBySelf:false,closed:true};
        if(tab.discarded===true)return {alive:false,ownedBySelf:false,discarded:true};
        const expectedRoute=canonicalRoute(ptr.route);
        let routeMatches=false;
        let probedReply=null;
        if(tab.url){
          try{
            const u=new URL(tab.url);
            routeMatches=u.origin==='https://gemini.google.com'&&canonicalRoute(u.pathname)===expectedRoute;
          }catch{routeMatches=false;}
          if(!routeMatches)return {alive:false,ownedBySelf:false,navigatedAway:true};
        }else{
          if(hasPort){
            routeMatches=true;
          }else if(chrome.tabs?.sendMessage){
            probedReply=await Promise.race([
              chrome.tabs.sendMessage(ownerTabId,{type:'gemini-office:window-route'}).catch(()=>null),
              new Promise(r=>setTimeout(()=>r(null),400))
            ]);
            routeMatches=typeof probedReply?.route==='string'&&canonicalRoute(probedReply.route)===expectedRoute;
          }
          if(!routeMatches)return {alive:false,ownedBySelf:false,routeUnknown:true};
        }
        if(hasPort&&tabPorts.has(ownerTabId))return {alive:true,ownedBySelf:false,via:'port'};
        const ownerSess=tabSessionCache.get(ownerTabId)||
          (await chrome.storage?.session?.get?.('native-turn:'+ownerTabId).catch(()=>null))?.['native-turn:'+ownerTabId];
        if(ownerSess&&(ownerSess.stopped===true||(ptr.token&&ownerSess.token&&ownerSess.token!==ptr.token))){
          return {alive:false,ownedBySelf:false,stopped:true};
        }
        const now=Date.now();
        const lastAliveAt=Math.max(
          Number(ptr.lease_updated_at)||0,
          Number(ptr.updated_at)||0,
          Number(ownerSess?.savedAt)||0,
          Number(tabLastHeartbeat.get(ownerTabId))||0
        );
        const isFresh=lastAliveAt>0&&(now-lastAliveAt)<=LEASE_HEARTBEAT_STALE_MS;
        const portDropped=tabPortDisconnectedAt.has(ownerTabId);
        if(!portDropped&&ownerSess&&ownerSess.token===ptr.token&&!ownerSess.stopped&&isFresh){
          return {alive:true,ownedBySelf:false,via:'session'};
        }
        // F-08: Never assume alive just because a tab shell exists without a live port or fresh active session.
        // Only treat as alive if an active content-script probe explicitly confirms live ownership of this run.
        if(chrome.tabs?.sendMessage){
          const liveProbe=await Promise.race([
            chrome.tabs.sendMessage(ownerTabId,{type:'gemini-office:lease-probe',runId:ptr.run_id,token:ptr.token}).catch(()=>null),
            new Promise(r=>setTimeout(()=>r(null),400))
          ]);
          const reply=liveProbe||probedReply;
          if(reply&&typeof reply.route==='string'&&canonicalRoute(reply.route)===expectedRoute&&
             reply.live===true&&((ptr.run_id&&reply.runId===ptr.run_id)||(ptr.token&&reply.token===ptr.token))){
            tabLastHeartbeat.set(ownerTabId,now);
            return {alive:true,ownedBySelf:false,via:'probe'};
          }
        }
        return {alive:false,ownedBySelf:false,stale:true};
      }catch{
        return {alive:false,ownedBySelf:false,error:true};
      }
    };
    const readAllStorage=async area=>{
      if(!area?.get)return {};
      try{
        if(typeof area.getKeys==='function'){
          const keys=await area.getKeys();
          return keys?.length?(await area.get(keys)):{};
        }
        return (await area.get(null))||{};
      }catch{return {};}
    };
    const rebindRunResources=async(runId,routePath,newTabId,opts={})=>{
      const {oldTabId=null,token='',documentId=''}=opts||{};
      await Promise.all([hydrateWatchRegistry(),hydrateCooldownTabs(),hydrateTabHudSessions(),hydrateTabRunPhase()]);
      const routeNorm=canonicalRoute(routePath);
      let watchesChanged=false;
      for(const [id,w] of watchRegistry.entries()){
        if((runId&&w.run_id===runId)||(routePath&&w.chat_route&&canonicalRoute(w.chat_route)===routeNorm)){
          if(w.tab_id!==newTabId){
            w.tab_id=newTabId;
            watchRegistry.set(id,w);
            watchesChanged=true;
          }
        }
      }
      if(watchesChanged)persistWatchRegistry();
      let cooldownChanged=false;
      for(const [cid,rec] of cooldownTabs.entries()){
        if((runId&&cid===runId)||(routePath&&rec?.route&&canonicalRoute(rec.route)===routeNorm)){
          if(rec.tabId!==newTabId){
            cooldownTabs.set(cid,{...rec,tabId:newTabId});
            cooldownChanged=true;
          }
        }
      }
      if(cooldownChanged)persistCooldownTabs();

      // 1. Rebind tabHudSessions and remove oldTabId so closing old tab cannot kill new tab's CUA HUD.
      const routeHudKey=routePath?('chat:'+routeNorm):'';
      let movedHudSession='';
      let hudChanged=false;
      for(const [tid,sessKey] of [...tabHudSessions.entries()]){
        if(tid===newTabId)continue;
        const sessStr=String(sessKey||'');
        const sessRoute=sessStr.startsWith('chat:')?canonicalRoute(sessStr.slice(5)):'';
        const matchesRoute=Boolean(routeHudKey && sessRoute===routeNorm);
        const matchesOldTab=Number.isInteger(oldTabId)&&tid===oldTabId;
        if(matchesRoute || (matchesOldTab && (!routeHudKey || !sessRoute || matchesRoute))){
          if(!movedHudSession && sessStr)movedHudSession=sessStr;
          dirtyHudTabs.add(tid);
          tabHudSessions.delete(tid);
          hudChanged=true;
        }
      }
      if(movedHudSession){
        dirtyHudTabs.add(newTabId);
        tabHudSessions.set(newTabId,movedHudSession);
        hudChanged=true;
      }
      if(hudChanged)void persistTabHudSessions();

      // 2, 3, 4. Rebind session-stored browser review owners, program approval waits, and active rd_* tracked-read callMeta.
      const readCallMeta={};
      const sessStore=chrome.storage?.session;
      const sessAll=await readAllStorage(sessStore);
      const sessSet={}, sessRemove=[];
      const rPrefix=typeof reviewPrefix==='string'?reviewPrefix:'office-browser-review:';
      const ownerPrefix=rPrefix+'owner:';
      for(const [k,val] of Object.entries(sessAll)){
        if(!val||typeof val!=='object')continue;
        if(k.startsWith(ownerPrefix)){
          const matchesReview=(token && val.token===token) ||
            (runId && val.runId===runId) ||
            (routePath && val.route && canonicalRoute(val.route)===routeNorm) ||
            (!token && !runId && Number.isInteger(oldTabId) && val.chatId===oldTabId);
          if(matchesReview && val.chatId!==newTabId){
            sessSet[k]={...val,chatId:newTabId};
            globalThis.geminiOfficeNotify?.bindTab?.('review:'+k.slice(ownerPrefix.length),newTabId);
          }
          continue;
        }
        if(k.startsWith(PROGRAM_WAIT_PREFIX)){
          const rest=k.slice(PROGRAM_WAIT_PREFIX.length);
          const sep=rest.lastIndexOf(':');
          if(sep<=0)continue;
          const approvalId=rest.slice(0,sep);
          const keyTabId=Number(rest.slice(sep+1));
          const matchesWait=(token && val.token===token) ||
            (runId && val.runId===runId) ||
            (routePath && val.route && canonicalRoute(val.route)===routeNorm) ||
            (Number.isInteger(oldTabId) && (val.tabId===oldTabId || keyTabId===oldTabId) && (!token || !val.token));
          if(matchesWait){
            const nextKey=PROGRAM_WAIT_PREFIX+approvalId+':'+newTabId;
            if(k!==nextKey || val.tabId!==newTabId){
              const nextBinding={...val,tabId:newTabId};
              if(documentId)nextBinding.documentId=documentId;
              else delete nextBinding.documentId;
              sessSet[nextKey]=nextBinding;
              if(k!==nextKey)sessRemove.push(k);
              globalThis.geminiOfficeNotify?.bindTab?.('program:'+approvalId,newTabId);
            }
          }
          continue;
        }
      }
      // Preserve any active rd_* tracked-read callMeta from oldTabId session cache/storage so newTabId can poll/resume.
      const collectReadMeta=sess=>{
        if(!sess||typeof sess!=='object')return;
        const matchesRun=(token&&sess.token===token)||(runId&&sess.runId===runId)||(routePath&&sess.route&&canonicalRoute(sess.route)===routeNorm);
        if(!matchesRun)return;
        const lookup=sess.callMeta||sess.calls||{};
        for(const [cid,entry] of Object.entries(lookup)){
          if(entry&&typeof entry==='object'&&typeof entry.readId==='string'&&/^rd_(?:draft_)?[a-f0-9]{32}$/.test(entry.readId)){
            if(!Object.hasOwn(readCallMeta,cid))readCallMeta[cid]={...entry};
          }
        }
      };
      if(runId){
        collectReadMeta(runSessionCache.get(runId));
        collectReadMeta(sessAll[nativeRunKey(runId)]);
      }
      if(Number.isInteger(oldTabId)&&oldTabId!==newTabId){
        collectReadMeta(tabSessionCache.get(oldTabId));
        collectReadMeta(sessAll['native-turn:'+oldTabId]);
      }
      if(Object.keys(sessSet).length && sessStore?.set){
        await sessStore.set(sessSet).catch(()=>{});
      }
      if(sessRemove.length && sessStore?.remove){
        await sessStore.remove(sessRemove).catch(()=>{});
      }

      // 5. Rebind local-stored go-window-wait:<oldTabId>:<ticket> entries for this route to newTabId.
      const locStore=chrome.storage?.local;
      if(locStore?.get && routePath){
        const locAll=await readAllStorage(locStore);
        const locSet={}, locRemove=[];
        for(const [k,rec] of Object.entries(locAll)){
          if(!k.startsWith('go-window-wait:') || !rec || typeof rec!=='object')continue;
          if(!rec.route || canonicalRoute(rec.route)!==routeNorm)continue;
          const ticket=rec.ticket || k.split(':').slice(2).join(':');
          if(!ticket)continue;
          const nextKey='go-window-wait:'+newTabId+':'+ticket;
          if(k!==nextKey){
            locSet[nextKey]=rec;
            locRemove.push(k);
            globalThis.geminiOfficeNotify?.bindTab?.('handoff:'+ticket,newTabId);
          }
        }
        if(Object.keys(locSet).length && locStore.set){
          await locStore.set(locSet).catch(()=>{});
        }
        if(locRemove.length && locStore.remove){
          await locStore.remove(locRemove).catch(()=>{});
        }
      }
      return {readCallMeta};
    };
    const resolveLiveRouteHint=async()=>{
      let route=source.pathname;
      try{
        const tab=chrome.tabs?.get?await chrome.tabs.get(sender.tab.id):null;
        if(tab?.url){
          const u=new URL(tab.url);
          if(u.origin===source.origin)route=u.pathname;
        }else if(sender.documentId&&chrome.tabs?.sendMessage){
          const reply=await requestDocumentRoute(sender).catch(()=>null);
          if(typeof reply?.route==='string')route=reply.route;
        }
      }catch{}
      return route;
    };
    const hydrateFullStateFromSession=async(rawSess,fallbackCheckpoint=null)=>{
      if(!rawSess||typeof rawSess!=='object')return null;
      if(rawSess.v!==2)return rawSess;
      let full=rawSess.checkpointDbKey?await routeCheckpoint(rawSess.checkpointDbKey).catch(()=>null):null;
      if(!full&&fallbackCheckpoint&&fallbackCheckpoint.token===rawSess.token&&fallbackCheckpoint.runId===rawSess.runId){
        full=fallbackCheckpoint;
      }
      if(full&&typeof full==='object'){
        if(rawSess.route&&full.route!==rawSess.route)full={...full,route:rawSess.route};
        return full;
      }
      if(rawSess.stopped){
        return {
          runId:rawSess.runId,token:rawSess.token,route:rawSess.route,round:rawSess.round,
          phase:rawSess.phase,stopped:true,completedNotified:rawSess.completedNotified,
          outcomePhase:rawSess.outcomePhase,startedAt:rawSess.startedAt,saveRevision:rawSess.saveRevision,calls:{}
        };
      }
      return null;
    };
    const writeRunPointer=async(st,opts={})=>{
      if(!st||typeof st!=='object'||!st.route)return {skipped:true,dbKey:''};
      const tabId=sender.tab.id;
      const isDraft=draftPath.test(st.route);
      const pKey=effectivePtrKey(st.route,tabId);
      const needsCheckpoint=isOpenRunState(st);
      if(!chrome.storage?.local?.set&&!chrome.storage?.session?.set){
        // Minimal VM test harness without storage APIs: still persist checkpoint in routeCheckpoint/memoryCheckpoints.
        if(needsCheckpoint){
          const dbKey=pKey+'|'+(st.token||'')+'|'+(st.saveRevision||0);
          await routeCheckpoint(dbKey,st);
          return {pointer:null,dbKey};
        }
        return {pointer:null,dbKey:''};
      }
      const existing=await readRunPointer(pKey);
      if(!isDraft&&!opts.forceLease&&isRunActive(existing)&&Number.isInteger(existing.tab_id)&&existing.tab_id!==tabId){
        const lc=await checkLeaseOwnerAlive(existing,tabId);
        if(lc.alive&&(existing.run_id===st.runId||existing.token===st.token||(existing.started_at||0)>=(st.startedAt||0))){
          throw new LeaseError('此任务已由另一标签页接管',existing.tab_id);
        }
      }
      if(!opts.forceLease){
        if(existing?.token!==st.token && existing?.started_at>st.startedAt)return {skipped:true,dbKey:existing?.checkpoint_db_key||''};
        if(existing?.run_id===st.runId && existing?.token===st.token &&
           (existing.checkpoint_revision>(st.saveRevision||0) ||
            !isOpenRunState(existing)&&isOpenRunState(st))){
          return {skipped:true,dbKey:existing?.checkpoint_db_key||''};
        }
      }
      const leaseChanged=Number.isInteger(existing?.tab_id)&&existing.tab_id!==tabId;
      const leaseEpoch=opts.leaseEpoch||((existing?.lease_epoch||0)+(leaseChanged||!existing?.lease_epoch?1:0));
      const pointer={
        run_id:st.runId||'',
        token:st.token||'',
        anchor:st.anchor||'',
        route:st.route,
        phase:st.phase||'',
        round:Number(st.round)||1,
        project:String(st.project||'').slice(0,320),
        intent:String(st.intent||'').slice(0,400),
        stopped:!!st.stopped,
        completed_notified:!!st.completedNotified,
        outcome_phase:st.outcomePhase||null,
        checkpoint_version:2,
        checkpoint_revision:st.saveRevision||0,
        started_at:st.startedAt||0,
        tab_id:tabId,
        lease_epoch:leaseEpoch,
        lease_updated_at:Date.now(),
        active_watches:Object.values(st.calls||{}).filter(c=>c?.phase==='waiting_external'&&c.watch?.watch_id).map(c=>c.watch.watch_id),
        updated_at:Date.now()
      };
      if(needsCheckpoint){
        const dbKey=pKey+'|'+pointer.token+'|'+pointer.checkpoint_revision;
        try{
          await routeCheckpoint(dbKey,st);
          pointer.checkpoint_db=true;
          pointer.checkpoint_db_key=dbKey;
        }catch{pointer.checkpoint=st;}
        try{await persistRunPointer(pKey,pointer,{isDraft,needsCheckpoint:true,runId:st.runId||''});}
        catch(error){
          if(existing?.checkpoint_db_key!==dbKey)await routeCheckpoint(dbKey,null).catch(()=>{});
          throw error;
        }
      }else{
        await persistRunPointer(pKey,pointer,{isDraft,needsCheckpoint:false,runId:st.runId||''});
      }
      const oldDbKey=existing?.checkpoint_db&&(existing.checkpoint_db_key||pKey);
      if(oldDbKey&&oldDbKey!==pointer.checkpoint_db_key)await routeCheckpoint(oldDbKey,null).catch(()=>{});
      // Bounded LRU prune of stale offline-fallback run pointers (>7 days or >80 entries).
      if(chrome.storage?.local?.getKeys&&Date.now()>=nextPointerCleanup){
        nextPointerCleanup=Date.now()+10*60000;
        void chrome.storage.local.getKeys().then(async keys=>{
          const pKeys=keys.filter(k=>k.startsWith(RUN_PTR_PREFIX));
          if(pKeys.length<=80)return;
          const all=await chrome.storage.local.get(pKeys);
          const cutoff=Date.now()-7*86400000;
          const finished=pKeys.filter(k=>k!==pKey&&!isOpenRunState(all[k]));
          const stale=finished.filter(k=>(all[k]?.updated_at||0)<cutoff);
          const rem=finished.filter(k=>!stale.includes(k));
          const extra=rem.length>64?rem.sort((a,b)=>(all[a]?.updated_at||0)-(all[b]?.updated_at||0)).slice(0,rem.length-64):[];
          const drop=[...stale,...extra];
          for(const dKey of drop)await withTabStateLock(dKey,async()=>{
            const current=(await chrome.storage.local.get(dKey))[dKey];
            if(current?.updated_at===all[dKey]?.updated_at && current?.token===all[dKey]?.token){
              if(current?.checkpoint_db&&current.checkpoint_db_key)await routeCheckpoint(current.checkpoint_db_key,null).catch(()=>{});
              await chrome.storage.local.remove(dKey);
            }
          });
        }).catch(()=>{});
      }
      return {pointer,dbKey:pointer.checkpoint_db_key||''};
    };
    const draftKey='native-draft-project:'+sender.tab.id;
    const requestHandoffOpts=()=>({
      clientPromoted:message.client_promoted===true,
      draftSessionToken:typeof message.draft_session_token==='string'&&message.draft_session_token.trim()
        ? message.draft_session_token.trim().slice(0,128) : '',
      anchor:typeof message.turn_anchor==='string'&&message.turn_anchor.trim()
        ? message.turn_anchor.trim().slice(0,128) : ''
    });
    const buildDraftHandoffProof=async(targetRoute,requestedRoute,meta=null)=>{
      if(!promotesDraft(requestedRoute,targetRoute))return {rejected:true};
      const normTarget=canonicalRoute(targetRoute);
      const existingTargetRun=await readRunPointer(ptrKeyFor(normTarget)).catch(()=>null);
      const store=chrome.storage?.local;
      const chatKey='gemini-office:chat:'+normTarget;
      const existingTargetChat=store?(await store.get(chatKey).catch(()=>null))?.[chatKey]||null:null;
      const runId=meta?.runId||meta?.run_id||message.run_id||message.state?.runId||'';
      const token=meta?.token||message.token||message.state?.token||'';
      const projectId=meta?.projectId??message.state?.projectId;
      const reqOpts=requestHandoffOpts();
      const expDraftToken=typeof meta?.draftSessionToken==='string'&&meta.draftSessionToken
        ? meta.draftSessionToken
        : (typeof tabToolScopes.get(sender.tab.id)?.draftSessionToken==='string'?tabToolScopes.get(sender.tab.id).draftSessionToken:'');
      const expAnchor=typeof meta?.anchor==='string'&&meta.anchor
        ? meta.anchor
        : (typeof message.state?.anchor==='string'?message.state.anchor:'');
      return {
        clientPromoted:reqOpts.clientPromoted||message.state?.draftPromotedConfirmedRoute===normTarget,
        draftSessionToken:reqOpts.draftSessionToken,
        expectedDraftSessionToken:expDraftToken,
        anchor:reqOpts.anchor,
        expectedAnchor:expAnchor,
        existingTargetRun,
        existingTargetChat,
        runId,
        token,
        projectId,
        userNavToOtherChat:message.user_nav_to_other_chat===true
      };
    };
    const sessionFromPointer=async ptr=>{
      const ckpt=ptr.checkpoint_db
        ?(await routeCheckpoint(ptr.checkpoint_db_key).catch(()=>null))||ptr.checkpoint
        :(ptr.checkpoint||null);
      return buildSessionMeta(ckpt||{
        runId:ptr.run_id,token:ptr.token,route:ptr.route,round:ptr.round,
        phase:ptr.phase,stopped:!!ptr.stopped,completedNotified:!!ptr.completed_notified,
        outcomePhase:ptr.outcome_phase,startedAt:ptr.started_at,saveRevision:ptr.checkpoint_revision
      },ptr.checkpoint_db_key||'',ptr.tab_id);
    };
    const promoteBoundRoute=async(cur,liveCandidate,ownedDraft=null)=>{
      const callDraftProof=draftPath.test(cur.route)&&chatPath.test(liveCandidate)
        ? await buildDraftHandoffProof(liveCandidate,cur.route,cur)
        : null;
      // A bare Stop from the original draft document carries only run_id. Its own draft
      // pointer and an unclaimed new chat on that document also prove the first handoff.
      if(callDraftProof&&ownedDraft?.tab_id===sender.tab.id&&ownedDraft.run_id===cur.runId&&
         ownedDraft.token===cur.token&&sender.documentId&&cur.draftDocumentId===sender.documentId&&
         !callDraftProof.existingTargetChat&&!callDraftProof.existingTargetRun){
        callDraftProof.clientPromoted=true;
      }
      const nextRoute=matchRequestedRoute(liveCandidate,cur.route,callDraftProof||true);
      if(chatPath.test(nextRoute)){
        const livePtr=await readRunPointer(ptrKeyFor(nextRoute));
        if(isRunActive(livePtr)&&(livePtr.token===cur.token||livePtr.run_id===cur.runId)&&
           Number.isInteger(livePtr.tab_id)&&livePtr.tab_id!==sender.tab.id){
          const lc=await checkLeaseOwnerAlive(livePtr,sender.tab.id);
          if(lc.alive)throw new LeaseError('此任务已由另一标签页接管',livePtr.tab_id);
        }
      }
      if(nextRoute!==cur.route){
        const prevRoute=cur.route;
        const targetKey=effectivePtrKey(nextRoute,sender.tab.id);
        await withTabStateLock(targetKey,async()=>{
          const oldKey=effectivePtrKey(prevRoute,sender.tab.id);
          const oldPtr=await readRunPointer(oldKey);
          const target=await readRunPointer(targetKey);
          if(target&&isRunActive(target)&&(target.run_id!==cur.runId||target.token!==cur.token)){
            throw new LeaseError('目标对话已由另一任务占用',target.tab_id);
          }
          const fullCkpt=await hydrateFullStateFromSession(cur,oldPtr?.checkpoint);
          if(!fullCkpt&&cur.checkpointDbKey)throw Error('原对话检查点暂时不可用');
          cur={...cur,route:nextRoute};
          if(fullCkpt&&typeof fullCkpt==='object'){
            const promotedState={
              ...fullCkpt,
              route:nextRoute,
              ...(Array.isArray(fullCkpt.chatRoutes)&&!fullCkpt.chatRoutes.includes(nextRoute)
                ?{chatRoutes:[...fullCkpt.chatRoutes,nextRoute]}:{})
            };
            const saved=await writeRunPointer(promotedState);
            if(saved.skipped)throw Error('任务检查点已改变');
            if(cur.v===2)cur.checkpointDbKey=saved.dbKey;
          }else if(chrome.storage?.local?.set||chrome.storage?.session?.set){
            const saved=await writeRunPointer({...cur,route:nextRoute,calls:cur.calls||{}});
            if(saved.skipped)throw Error('任务检查点已改变');
            if(cur.v===2)cur.checkpointDbKey=saved.dbKey;
          }
          await writeRunSessionMeta(cur,{updateTabSlot:true,tabId:sender.tab.id});
          await promoteOwnedWatchRoutes(sender.tab,cur.runId,prevRoute,nextRoute);
          if(draftPath.test(prevRoute)&&oldPtr?.run_id===cur.runId&&oldPtr.token===cur.token){
            await removeRunPointer(oldKey);
            if(oldPtr.checkpoint_db_key&&oldPtr.checkpoint_db_key!==cur.checkpointDbKey){
              await routeCheckpoint(oldPtr.checkpoint_db_key,null).catch(()=>{});
            }
          }
        });
      }
      return {bound:cur,liveRoute:nextRoute};
    };
    const toolScope=(route,bound=null,handoffOpts=null)=>withTabStateLock(toolScopeKey(sender.tab.id),async()=>{
      await restoreToolScopes();
      route=canonicalRoute(route);
      const store=chrome.storage?.local;
      const chatKey='gemini-office:chat:'+route;
      const chat=chatPath.test(route) && store?(await store.get(chatKey))[chatKey]:null;
      const draft=draftPath.test(route)?(await chrome.storage?.session?.get?.(draftKey))?.[draftKey]:null;
      const previous=tabToolScopes.get(sender.tab.id);
      const draftOrigin=previous?.route===route?previous.draftOrigin:previous?.route;
      const handoff=!!draftOrigin && promotesDraft(draftOrigin,route);
      let turn=bound;
      if (!turn && !chat && handoff) {
        turn=tabSessionCache.get(sender.tab.id) || (await chrome.storage?.session?.get?.(key))?.[key];
      }
      const existingTargetPtr=handoff && chatPath.test(route)
        ? await readRunPointer(ptrKeyFor(route)).catch(()=>null)
        : null;
      const targetBelongsToOtherRun=Boolean(existingTargetPtr && existingTargetPtr.run_id && turn?.runId &&
        existingTargetPtr.run_id!==turn.runId && existingTargetPtr.token!==turn.token);
      const expDraftToken=turn?.draftSessionToken || previous?.draftSessionToken || '';
      const handoffConfirmed=Boolean(
        handoff && !targetBelongsToOtherRun && (
          handoffOpts?.clientPromoted===true ||
          (handoffOpts?.draftSessionToken && expDraftToken && handoffOpts.draftSessionToken===expDraftToken) ||
          (handoffOpts?.anchor && turn?.anchor && handoffOpts.anchor===turn.anchor) ||
          (turn && canonicalRoute(turn.route||'')===route)
        )
      );
      const promoting=!chat && handoff && handoffConfirmed && turn && !turn.stopped &&
        (turn.route===draftOrigin || canonicalRoute(turn.route||'')===route) && turn.projectId===previous.project && turn.projectBinding===previous.key;
      const project=chat?.project || (draft?.route===route?draft.project:'') || (promoting?previous.project:'');
      const recordKey='gemini-office:project:'+project;
      const record=project && store?(await store.get(recordKey))[recordKey]:null;
      const folder=record&&!record.archived?record.folderKey||'':'';
      if (folder && !/^[a-f0-9]{64}$/.test(folder)) throw Error('项目绑定记录无效');
      if (bound && typeof bound.projectBinding==='string' &&
          (folder!==bound.projectBinding || project!==bound.projectId)) throw Error('项目绑定已改变，原轮次的操作未派发');
      const same=previous && (previous.route===route || promotesDraft(previous.route,route) && (promoting || !!chat)) &&
        previous.project===project && previous.key===folder;
      if (!same) releaseToolScope(sender.tab.id);
      const scopeDraftToken=draftPath.test(route)
        ? (bound?.draftSessionToken || turn?.draftSessionToken || handoffOpts?.draftSessionToken || (same?previous.draftSessionToken:''))
        : (promoting ? expDraftToken : '');
      const scope={
        route,project,key:folder,ticket:same?previous.ticket:crypto.randomUUID(),
        ...(promoting?{draftOrigin}:{}),
        ...(scopeDraftToken?{draftSessionToken:scopeDraftToken}:{})
      };
      tabToolScopes.set(sender.tab.id,scope);
      if (!same || previous.route!==route || scope.draftOrigin!==previous.draftOrigin || scope.draftSessionToken!==previous.draftSessionToken) {
        await chrome.storage?.session?.set?.({[toolScopeKey(sender.tab.id)]:scope});
      }
      return scope;
    });
    const handle=async()=>{
      source.pathname=await currentChatRoute(sender,source);
      const isDetachedTailSave=message.op==='save'&&message.detachedTailFlush===true&&typeof message.state?.runId==='string'&&Boolean(message.state.runId);
      if(message.route&&!isDetachedTailSave){
        const routeDraftProof=draftPath.test(message.route)&&chatPath.test(source.pathname)
          ? await buildDraftHandoffProof(source.pathname,message.route,message.state||tabSessionCache.get(sender.tab.id)||null)
          : null;
        matchRequestedRoute(source.pathname,message.route,routeDraftProof||true);
      }
      if(message.op==='draft_project'){
        const route=canonicalRoute(await verifiedChatRoute(sender,source,message.route||source.pathname,true));
        if(!draftPath.test(route))throw Error('草稿地址已改变');
        const store=chrome.storage.session;
        if(Object.hasOwn(message,'project')){
          const project=String(message.project||'');
          if(project && !(await chrome.storage.local.get('gemini-office:project:'+project))['gemini-office:project:'+project])throw Error('项目不存在');
          if(project)await store.set({[draftKey]:{route,project}});
          else await store.remove(draftKey);
          if(tabToolScopes.get(sender.tab.id)?.project!==project)releaseToolScope(sender.tab.id);
        }
        const draft=(await store.get(draftKey))[draftKey];
        return {ok:true,project:draft?.route===route?draft.project:''};
      }
      if(message.op==='watch_ack'){
        return acknowledgeWatchDelivery(message);
      }
      if(message.op==='turn_telemetry'){
        const telemetryPayload={operation:'turn_telemetry'};
        const ALLOWED_TELEMETRY_FIELDS=[
          'turn_id','run_id','round','event_type','tool','outcome',
          'receipt_chars_per_round','barrier_rejected_calls','read_cache_hits','read_diff_hits',
          'saved_chars_est','receipt_spill_count','cross_handoff_l1_hash','cross_handoff_l2_hash',
          'est_context_tokens','idle_gap_sec','true_idle_gap_sec','ttft_ms','wave_batch_ratio',
          'pre_dispatch_wait_ms','governor_wait_ms','gem_static_chars','read_cache_invalidations','read_cache_invalidation_reason',
          'task_total_rounds','error_retry_rounds','tool_help_rounds',
          'turn1_static_chars','turn1_dynamic_chars','same_chat_prefix_immutable',
          'redundant_guide_reinject_count','handoff_count','handoff_reason','post_handoff_reread_count',
          'chat_mode','gem_prefix_used','gem_catalog_version','gem_fallback_reason','dead_weight_ratio'
        ];
        const src=(message.telemetry&&typeof message.telemetry==='object'&&!Array.isArray(message.telemetry))
          ? {...message.telemetry,...message}
          : message;
        for(const f of ALLOWED_TELEMETRY_FIELDS){
          if(src[f]!==undefined)telemetryPayload[f]=src[f];
        }
        if(typeof telemetryPayload.run_id!=='string'&&typeof message.runId==='string')telemetryPayload.run_id=message.runId;
        if(Number.isInteger(sender.tab?.id))telemetryPayload.chat_tab_id=sender.tab.id;
        if(cachedProfileOwner)telemetryPayload.browser_instance=cachedProfileOwner;
        try{
          const res=await nativeOffice(telemetryPayload);
          if (res?.error || res?.ok===false) return {ok:false,degraded:true};
          return res&&typeof res==='object'?res:{ok:true,degraded:true};
        }catch{
          // Silently degrade if host lacks turn_telemetry support.
          return {ok:false,degraded:true};
        }
      }
      if(message.op==='state'){
        const routeHint=source.pathname;
        const isChat=chatPath.test(routeHint);
        const routeKey=effectivePtrKey(routeHint,sender.tab.id);
        return withTabStateLock(routeKey,async()=>{
          let runPointer=await readRunPointer(routeKey);
          const indexedRunId=runPointer?.run_id||(isChat?await readRouteRunId(routeHint):'');
          const runSess=indexedRunId?await readRunSessionMeta(indexedRunId):null;
          const tabSess=(await chrome.storage?.session?.get?.(key).catch(()=>null))?.[key]||tabSessionCache.get(sender.tab.id)||null;
          const rawSess=(runSess&&(!runSess.route||canonicalRoute(runSess.route)===canonicalRoute(routeHint)))
            ? runSess
            : tabSess;
          if(isChat&&isRunActive(runPointer)){
            const lc=await checkLeaseOwnerAlive(runPointer,sender.tab.id);
            if(lc.alive&&!lc.ownedBySelf){
              // Another live tab owns the active lease -> read-only observer mode (no live checkpoint clone).
              const safePointer={...runPointer,checkpoint:null};
              return {
                ok:true,
                state:null,
                runPointer:safePointer,
                lease:{
                  status:'observer',
                  ownerTabId:runPointer.tab_id,
                  selfTabId:sender.tab.id,
                  leaseEpoch:runPointer.lease_epoch||1,
                  runId:runPointer.run_id,
                  token:runPointer.token,
                  route:runPointer.route,
                  phase:runPointer.phase,
                  round:runPointer.round
                }
              };
            }
            const ckpt=runPointer.checkpoint_db
              ?(await routeCheckpoint(runPointer.checkpoint_db_key||routeKey).catch(()=>null))||runPointer.checkpoint
              :(runPointer.checkpoint||null);
            let claimedFromDeadTab=false, rebound=null;
            if(!lc.ownedBySelf){
              claimedFromDeadTab=true;
              const prevOwnerTabId=runPointer.tab_id;
              runPointer={
                ...runPointer,
                tab_id:sender.tab.id,
                lease_epoch:(runPointer.lease_epoch||1)+1,
                lease_updated_at:Date.now(),
                updated_at:Date.now()
              };
              await persistRunPointer(routeKey,runPointer,{isDraft:false,needsCheckpoint:true,runId:runPointer.run_id}).catch(()=>{});
              rebound=await rebindRunResources(runPointer.run_id,runPointer.route,sender.tab.id,{
                oldTabId:prevOwnerTabId,token:runPointer.token,documentId:sender.documentId||''
              });
            }
            const pointerOut={...runPointer,checkpoint:ckpt};
            if(!ckpt&&!runPointer.checkpoint_version&&runPointer.active_watches?.length){
              await hydrateWatchRegistry();
              pointerOut.waits=runPointer.active_watches.map(id=>watchRegistry.get(id)).filter(w=>w?.run_id===runPointer.run_id&&w.call_id);
            }
            let sessionState=await hydrateFullStateFromSession(rawSess,ckpt);
            if(!sessionState&&ckpt&&runPointer.tab_id===sender.tab.id){
              const meta=buildSessionMeta(ckpt,runPointer.checkpoint_db_key||'',sender.tab.id);
              if(rebound?.readCallMeta&&Object.keys(rebound.readCallMeta).length){
                meta.callMeta={...rebound.readCallMeta,...(meta.callMeta||{})};
              }
              await writeRunSessionMeta(meta,{updateTabSlot:true,tabId:sender.tab.id});
            }
            return {
              ok:true,
              state:sessionState,
              runPointer:pointerOut,
              lease:{
                status:'owner',
                ownerTabId:sender.tab.id,
                selfTabId:sender.tab.id,
                leaseEpoch:runPointer.lease_epoch||1,
                claimedFromDeadTab,
                runId:runPointer.run_id,
                token:runPointer.token,
                route:runPointer.route
              }
            };
          }
          if(runPointer?.checkpoint_db){
            runPointer={...runPointer,checkpoint:(await routeCheckpoint(runPointer.checkpoint_db_key||routeKey).catch(()=>null))||runPointer.checkpoint};
          }
          let sessionState=await hydrateFullStateFromSession(rawSess,runPointer?.checkpoint||null);
          if(!sessionState && runPointer && !runPointer.checkpoint_version && !runPointer.completed_notified && !runPointer.stopped){
            const sessions=(await chrome.storage?.session?.get?.(null).catch(()=>null))||{};
            const foundSess=Object.entries(sessions).find(([k,v])=>(k.startsWith(NATIVE_RUN_PREFIX)||k.startsWith('native-turn:'))&&v?.runId===runPointer.run_id&&v?.token===runPointer.token&&v?.route===routeHint)?.[1];
            runPointer.checkpoint=await hydrateFullStateFromSession(foundSess);
            if(!runPointer.checkpoint && runPointer.active_watches?.length){
              await hydrateWatchRegistry();
              runPointer.waits=runPointer.active_watches.map(id=>watchRegistry.get(id)).filter(w=>w?.run_id===runPointer.run_id&&w.call_id);
            }
          }
          return {ok:true,state:sessionState,runPointer,lease:{status:'none',selfTabId:sender.tab.id}};
        });
      }
      if(message.op==='takeover'){
        const requestedRoute=typeof message.route==='string'&&message.route?message.route:source.pathname;
        const verified=await verifiedChatRoute(sender,source,requestedRoute,false);
        const routeKey=ptrKeyFor(verified);
        if((Number.isSafeInteger(message.owner_epoch)||message.force===true)&&message.run_id){
          const saved=await journalRequest({operation:'run_journal',action:'get',run_id:message.run_id,include_checkpoint:true,tail_lines:0});
          if(!saved?.checkpoint||saved.manifest?.closed_at||saved.checkpoint.route!==verified||
             message.token&&saved.checkpoint.token!==message.token)return {ok:false,error:'任务已变化，请重新载入后再接管'};
          const won=await hostRunOwner(
            message.run_id,
            Number.isSafeInteger(message.owner_epoch)?message.owner_epoch:undefined,
            false,
            true,
            message.force===true?{force:true,force_reason:typeof message.force_reason==='string'&&message.force_reason.trim()?message.force_reason.trim():'user_takeover'}:null
          );
          if(!won?.ok)return {...won,error:'任务已经由其他页面接管，请重新载入'};
          if(!won.checkpoint||won.checkpoint.route!==verified)return {ok:false,error:'原任务已移到其他聊天，请重新载入'};
          return {ok:true,state:won.checkpoint};
        }
        const transfer=await withTabStateLock(routeKey,async()=>{
          const ptr=await readRunPointer(routeKey);
          if(!isRunActive(ptr))return {ok:false,error:'当前会话没有可接管的活跃任务'};
          if((message.run_id&&ptr.run_id!==message.run_id)||(message.token&&ptr.token!==message.token)){
            return {ok:false,error:'任务状态已变更，请刷新后重试'};
          }
          const oldTabId=ptr.tab_id;
          const updatedPtr={
            ...ptr,
            tab_id:sender.tab.id,
            lease_epoch:(ptr.lease_epoch||1)+1,
            lease_updated_at:Date.now(),
            updated_at:Date.now()
          };
          await persistRunPointer(routeKey,updatedPtr,{isDraft:false,needsCheckpoint:true,runId:updatedPtr.run_id});
          const ckpt=updatedPtr.checkpoint_db
            ?(await routeCheckpoint(updatedPtr.checkpoint_db_key||routeKey).catch(()=>null))||updatedPtr.checkpoint
            :(updatedPtr.checkpoint||null);
          const rebound=await rebindRunResources(updatedPtr.run_id,updatedPtr.route,sender.tab.id,{
            oldTabId,token:updatedPtr.token,documentId:sender.documentId||''
          });
          return {ok:true,ptr:updatedPtr,ckpt,oldTabId,rebound};
        });
        if(!transfer.ok)return transfer;
        const {ptr,ckpt,oldTabId,rebound}=transfer;
        // Acquire tab locks strictly outside routeKey lock (deadlock-free lock order).
        await withTabStateLock(sender.tab.id,async()=>{
          const meta=buildSessionMeta(ckpt||{
            runId:ptr.run_id,token:ptr.token,route:ptr.route,round:ptr.round,phase:ptr.phase,
            stopped:false,completedNotified:ptr.completed_notified,outcomePhase:ptr.outcome_phase,
            startedAt:ptr.started_at,saveRevision:ptr.checkpoint_revision
          },ptr.checkpoint_db_key||'',sender.tab.id);
          if(rebound?.readCallMeta&&Object.keys(rebound.readCallMeta).length){
            meta.callMeta={...rebound.readCallMeta,...(meta.callMeta||{})};
          }
          await writeRunSessionMeta(meta,{updateTabSlot:true,tabId:sender.tab.id});
          if(meta.phase)setTabRunPhase(sender.tab.id,meta.phase);
          if(WAKE_SUPPRESSED_PHASES.has(meta.phase))pauseTabRunWake(sender.tab.id);
        });
        if(Number.isInteger(oldTabId)&&oldTabId!==sender.tab.id){
          await withTabStateLock(oldTabId,async()=>{
            const oldKey='native-turn:'+oldTabId;
            const oldSess=tabSessionCache.get(oldTabId)||
              (await chrome.storage?.session?.get?.(oldKey).catch(()=>null))?.[oldKey];
            if(!oldSess||oldSess.token===ptr.token||oldSess.runId===ptr.run_id){
              tabSessionCache.delete(oldTabId);
              if(chrome.storage?.session?.remove)await chrome.storage.session.remove(oldKey).catch(()=>{});
            }
            stopTabRunWake(oldTabId);
            deleteTabRunPhase(oldTabId);
          });
          void pushToTab(oldTabId,{
            type:'gemini-office:lease-revoked',
            run_id:ptr.run_id,
            token:ptr.token,
            route:ptr.route,
            new_tab_id:sender.tab.id,
            lease_epoch:ptr.lease_epoch,
            reason:'taken_over'
          }).catch(()=>{});
        }
        return {
          ok:true,
          state:ckpt||null,
          runPointer:{...ptr,checkpoint:ckpt||null},
          lease:{
            status:'owner',
            ownerTabId:sender.tab.id,
            previousTabId:oldTabId,
            selfTabId:sender.tab.id,
            leaseEpoch:ptr.lease_epoch,
            runId:ptr.run_id,
            token:ptr.token,
            route:ptr.route
          }
        };
      }
      if(message.op==='save'){
        if(!message.state || typeof message.state!=='object') throw Error('回合状态无效');
        const restored=await restoreCheckpointCatalog(message.state,message.checkpointCatalogHash);
        if(!restored)return {ok:false,needCheckpointCatalog:true};
        const st=globalThis.GeminiOfficeProtocol?.unpackCheckpoint?.(restored)??restored;
        const catalogStored=saved=>!!(typeof indexedDB!=='undefined' && saved?.dbKey && !saved.skipped && st.catalogSnapshot);
        let onCurrentRoute=true;
        let routeErr=null;
        try{
          const saveDraftProof=draftPath.test(st.route)&&chatPath.test(source.pathname)
            ? await buildDraftHandoffProof(source.pathname,st.route,st)
            : null;
          matchRequestedRoute(source.pathname,st.route,saveDraftProof||true);
        }catch(err){
          onCurrentRoute=false;
          routeErr=err;
        }
        if(!onCurrentRoute){
          // F-03: Allow tail flush for a detached run still owned by this tab's runId lease after SPA switch.
          const validDetachedRoute=typeof st.route==='string'&&geminiSurfacePath.test(st.route)&&accountScope(source.pathname)===accountScope(st.route);
          if(!validDetachedRoute||!st.runId||!st.token)throw routeErr;
          const pKey=effectivePtrKey(st.route,sender.tab.id);
          return withTabStateLock(pKey,async()=>{
            const existingPtr=await readRunPointer(pKey);
            const existingRunMeta=await readRunSessionMeta(st.runId);
            const ptrMatchesRun=!!(existingPtr&&(existingPtr.run_id===st.runId||existingPtr.token===st.token));
            if(ptrMatchesRun&&Number.isInteger(existingPtr.tab_id)&&existingPtr.tab_id!==sender.tab.id){
              const lc=await checkLeaseOwnerAlive(existingPtr,sender.tab.id);
              if(lc.alive)throw new LeaseError('此任务已由另一标签页接管',existingPtr.tab_id);
            }
            const tabOwnsLease=
              (ptrMatchesRun&&existingPtr.tab_id===sender.tab.id)||
              (!!existingRunMeta&&existingRunMeta.runId===st.runId&&existingRunMeta.token===st.token&&existingRunMeta.tabId===sender.tab.id&&(!ptrMatchesRun||existingPtr.tab_id===sender.tab.id));
            if(!tabOwnsLease)throw routeErr;
            const saved=await writeRunPointer(st);
            const meta=buildSessionMeta(st,saved?.skipped?existingRunMeta?.checkpointDbKey:saved?.dbKey,sender.tab.id);
            await writeRunSessionMeta(meta,{updateTabSlot:false,tabId:sender.tab.id});
            return {ok:true,detachedTailFlush:true,...(catalogStored(saved)?{checkpointCatalogStored:true}:{})};
          });
        }
        if(!isOpenRunState(st)){
          deleteTabRunPhase(sender.tab.id);
        }else if(typeof st.phase==='string'&&st.phase){
          setTabRunPhase(sender.tab.id,st.phase);
          if(WAKE_SUPPRESSED_PHASES.has(st.phase))pauseTabRunWake(sender.tab.id);
        }
        const stored=await withTabStateLock(sender.tab.id,async()=>{
          const prevMeta=tabSessionCache.get(sender.tab.id)||
            (await chrome.storage?.session?.get?.(key).catch(()=>null))?.[key]||null;
          const pKey=effectivePtrKey(st.route,sender.tab.id);
          const saved=await withTabStateLock(pKey,()=>writeRunPointer(st));
          if(!saved?.skipped&&prevMeta?.route&&draftPath.test(prevMeta.route)&&chatPath.test(st.route||'')){
            await promoteOwnedWatchRoutes(sender.tab,st.runId,prevMeta.route,st.route);
            const oldDraftKey=draftPtrKeyFor(prevMeta.route,sender.tab.id);
            const oldDraft=await readRunPointer(oldDraftKey).catch(()=>null);
            if(oldDraft?.checkpoint_db&&oldDraft.checkpoint_db_key&&oldDraft.checkpoint_db_key!==saved?.dbKey){
              await routeCheckpoint(oldDraft.checkpoint_db_key,null).catch(()=>{});
            }
            await removeRunPointer(oldDraftKey).catch(()=>{});
          }
          const meta=buildSessionMeta(st,saved?.skipped?prevMeta?.checkpointDbKey:saved?.dbKey,sender.tab.id,sender.documentId);
          await writeRunSessionMeta(meta,{updateTabSlot:true,tabId:sender.tab.id});
          return catalogStored(saved);
        });
        return {ok:true,...(stored?{checkpointCatalogStored:true}:{})};
      }
      if(message.op==='catalog'){
        const route=source.pathname;
        const scope=await toolScope(route,null,requestHandoffOpts());
        const browserInstance=await resolveScopedBrowserInstance();
        const server=typeof message.server==='string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(message.server)?message.server:null;
        const known=typeof message.known_version==='string'&&/^[a-f0-9]{64}$/.test(message.known_version)?message.known_version:null;
        const result=await nativeOffice({operation:'native_catalog',catalog_mode:server?'server':'available',...(server?{server}:{}),...(known?{known_version:known}:{}),
          project_binding:scope.key,binding_ticket:scope.ticket,chat_tab_id:sender.tab.id,
          ...(browserInstance?{browser_instance:browserInstance}:{}),
          chat_session_id:scopedRouteOrTabSessionKey(route,sender.tab.id,browserInstance)});
        if(tabToolScopes.get(sender.tab.id)?.ticket!==scope.ticket)throw Error('目录所属项目已改变');
        return result;
      }
      let runControlScope;
      if(message.op==='soft_stop_run' || (message.op==='run_journal' && ['pause','resume'].includes(message.action))){
        const runId=message.run_id;
        if(typeof runId!=='string'||!/^[a-zA-Z0-9._-]{1,80}$/.test(runId)||runId.endsWith('.'))throw Error('run_id 无效');
        const control=await withTabStateLock(sender.tab.id,async()=>{
          const live=canonicalRoute(await currentChatRoute(sender,source));
          const bound=tabSessionCache.get(sender.tab.id)||(await chrome.storage?.session?.get?.(key))?.[key];
          const ownerMeta=await readRunSessionMeta(runId);
          const route=bound?.route||ownerMeta?.route||canonicalRoute(source.pathname);
          const ptr=await readRunPointer(effectivePtrKey(route,sender.tab.id));
          const binding=bound||ownerMeta||(ptr?await sessionFromPointer(ptr):null);
          const livePtr=await readRunPointer(effectivePtrKey(live,sender.tab.id));
          if(binding?.runId!==runId||(Number.isInteger(ownerMeta?.tabId)&&ownerMeta.tabId!==sender.tab.id)||
             (Number.isInteger(binding.tabId)&&binding.tabId!==sender.tab.id)||
             [ptr,livePtr].some(p=>p&&(p.run_id!==runId||p.tab_id!==sender.tab.id||p.token!==binding.token)))return null;
          return promoteBoundRoute(binding,live,ptr);
        });
        if(!control)return {ok:false,leaseLost:true,error:'当前标签页不拥有该任务'};
        const {bound:binding,liveRoute:route}=control;
        const browserInstance=await resolveScopedBrowserInstance();
        const sessionKey=chatPath.test(route)?'chat:'+route:'draft:'+binding.token;
        const owned=await hostRunOwner(runId);
        if(!owned?.ok)return owned;
        runControlScope={run_id:runId,chat_route:route,chat_tab_id:sender.tab.id,browser_instance:browserInstance,
          chat_session_id:sessionKey,run_owner:owned.run_owner,
          alias_session_keys:[...new Set(['draft:'+binding.token,sessionKey])]};
        if(message.op==='soft_stop_run'){
          if(typeof message.stopped!=='boolean')throw Error('stopped 无效');
          if(message.stopped){
            const reason=Object.assign(Error('RUN_SOFT_STOPPED'),{code:'RUN_SOFT_STOPPED'});
            stopDirectBrowserRun(runId,reason);
            abortPortRpcs(sender.tab.id,runId,reason);
          }
          return nativeOffice({...runControlScope,operation:'soft_stop_run',session_key:sessionKey,stopped:message.stopped,
            reason:typeof message.reason==='string'?message.reason.slice(0,80):'user_soft_stop'});
        }
      }
      if(message.op==='run_journal'){
        if(message.action==='acquire_owner')return hostRunOwner(message.run_id,undefined,true,message.include_checkpoint===true);
        const allowedActions=['upsert','get','append','compact','list_active','close','pause','resume','pin','put_image','get_image','rebind_route','capsule_save','capsule_load','renew_owner'];
        if(!allowedActions.includes(message.action))throw Error('未知任务日志操作');
        const req={operation:'run_journal',action:message.action};
        if(message.action==='close'&&message.notify_success===true)req.notify_success=true;
        if(message.client_stamp && ['upsert','close','pause','resume'].includes(message.action))req.client_stamp=message.client_stamp;
        if(message.action==='get'&&message.include_checkpoint===true)req.include_checkpoint=true;
        if(['upsert','pause','resume'].includes(message.action)&&message.checkpoint?.runId===message.run_id){
          req.checkpoint=await restoreCheckpointCatalog(message.checkpoint,message.checkpointCatalogHash);
          if(!req.checkpoint)return {ok:false,needCheckpointCatalog:true};
        }
        if(Array.isArray(message.pending_user_queue ?? message.pendingUserQueue))req.pending_user_queue=message.pending_user_queue ?? message.pendingUserQueue;
        if(req.checkpoint&&message.image_ids?.length)req.image_ids=message.image_ids;
        if(message.action==='put_image')req.image=message.image;
        if(message.action==='get_image')req.id=message.id;
        for(const f of ['run_id','chat_session_id','revision','expected_revision','account_scope','chat_routes','chat_route','previous_route','new_route','new_tab_id','browser_instance','capsule','capsule_id','token_ledger','active_skills','working_memory','coding_capsule','project_root','intent','phase','round','progress_watermark','plan','pinned_artifacts','pinned_spills','pinned_tickets','active_watches','active_watches_replace','active_pty_sessions','active_pty_sessions_replace','window_anchors','window_anchor','work_tab_ids','issued_mutations','pending_effects','explicit_check_receipts','fault_history','fault','entry','kind','data','artifacts','spills','tickets','watches','pty_sessions','unpin_watch','unpin_pty','artifact','spill_id','summary','status','tail_lines','include_closed','tainted_external','lease_ttl_ms']){
          if(message[f]!==undefined)req[f]=message[f];
        }
        if(req.run_id===undefined&&typeof message.runId==='string')req.run_id=message.runId;
        if(req.previous_route===undefined&&typeof message.previousRoute==='string')req.previous_route=message.previousRoute;
        if(req.new_route===undefined&&typeof message.newRoute==='string')req.new_route=message.newRoute;
        if(req.new_tab_id===undefined&&Number.isInteger(message.newTabId))req.new_tab_id=message.newTabId;
        if(req.browser_instance===undefined&&typeof message.browserInstance==='string')req.browser_instance=message.browserInstance;
        if(req.capsule_id===undefined&&typeof message.capsuleId==='string')req.capsule_id=message.capsuleId;
        if(runControlScope)return journalRequest(Object.assign(req,runControlScope));
        const jChatSessionId=(typeof req.chat_session_id==='string'&&req.chat_session_id.trim()&&req.chat_session_id.length<=200)
          ? req.chat_session_id.trim()
          : (typeof req.chat_route==='string'&&chatPath.test(req.chat_route)
            ? ('chat:'+canonicalRoute(req.chat_route))
            : (chatPath.test(source.pathname)?('chat:'+canonicalRoute(source.pathname)):undefined));
        if(jChatSessionId)req.chat_session_id=jChatSessionId;
        if(Number.isInteger(sender.tab?.id)){
          req.chat_tab_id=sender.tab.id;
          if(req.action==='renew_owner')req.tab_id=sender.tab.id;
        }
        if(message.action==='rebind_route'){
          if(!Number.isInteger(req.new_tab_id)&&Number.isInteger(sender.tab?.id))req.new_tab_id=sender.tab.id;
          if(req.run_id){
            const owned=await hostRunOwner(req.run_id).catch(()=>null);
            if(!owned)return {ok:false,unavailable:true};
            if(!owned.ok)return owned;
            if(owned.run_owner)req.run_owner=owned.run_owner;
          }
          const result=await nativeOffice(req).catch(()=>({ok:false,unavailable:true}));
          if(result?.ok && req.run_id && typeof req.new_route==='string' && req.new_route){
            await hydrateWatchRegistry();
            let reboundWatch=false;
            for(const [wid,w] of watchRegistry.entries()){
              if(w&&w.run_id===req.run_id&&!TERMINAL_WATCH_STATUSES.has(w.status)){
                watchRegistry.set(wid,{...w,chat_route:req.new_route,tab_id:req.new_tab_id??w.tab_id,updated_at:Date.now()});
                reboundWatch=true;
              }
            }
            if(reboundWatch)persistWatchRegistry();
          }
          return result;
        }
        if(message.action==='capsule_save'||message.action==='capsule_load'){
          return nativeOffice(req).catch(()=>({ok:false,unavailable:true}));
        }
        if(req.expected_revision===undefined && Number.isInteger(req.revision) && message.action==='upsert'){
          req.expected_revision=req.revision;
        }
        if(req.run_id&&['upsert','close','append','compact','pin','renew_owner'].includes(req.action)){
          const route=req.chat_route||source.pathname;
          const ptrKey=effectivePtrKey(route,sender.tab.id);
          const ptr=await readRunPointer(ptrKey);
          if(isRunActive(ptr)&&ptr.run_id===req.run_id&&ptr.tab_id!==sender.tab.id){
            // F-08: Verify old lease owner is genuinely alive before returning leaseLost.
            const lc=await checkLeaseOwnerAlive(ptr,sender.tab.id);
            if(lc.alive&&!lc.ownedBySelf){
              return {ok:false,leaseLost:true,ownerTabId:ptr.tab_id,error:'任务已由另一标签页接管'};
            }
            const updatedPtr={
              ...ptr,
              tab_id:sender.tab.id,
              lease_epoch:(ptr.lease_epoch||1)+1,
              lease_updated_at:Date.now(),
              updated_at:Date.now()
            };
            await persistRunPointer(ptrKey,updatedPtr,{isDraft:draftPath.test(route),needsCheckpoint:false,runId:ptr.run_id}).catch(()=>{});
          }
          if(req.action==='close'&&['stopped','cancelled'].includes(req.phase)&&req.client_stamp&&chrome.storage.local.remove)
            return deliverStop(req.run_id,req);
          const owned=await hostRunOwner(req.run_id);
          if(!owned?.ok)return owned;
          if(owned.run_owner)req.run_owner=owned.run_owner;
        }
        return journalRequest(req);
      }
      if(message.op==='workspace_registry'){
        const allowedActions=['get','merge_migrate','upsert_project','delete_project','bind_chat','record_segment','set_prefs','search_capsules','task_threads'];
        if(!allowedActions.includes(message.action))return {ok:false,error:'未知工作区注册表操作'};
        const req={operation:'workspace_registry',action:message.action};
        for(const f of ['snapshot','project','project_id','folder_key','project_root','chat_route','path','chat_binding','account_scope','title','task_id','run_id','segment','capsule_id','capsule_rev','source_route','unbind','status','token_count','preferences','prefs','query','search','offset','limit','rev','updated_at','source_instance','browser_brand']){
          if(message[f]!==undefined)req[f]=message[f];
        }
        return nativeOffice(req).catch(()=>({ok:false,unavailable:true}));
      }
      if(message.op==='code_context_undo'){
        const action=message.action==='undo'?'undo':'checkpoints';
        const projectRoot=typeof message.project_root==='string'?message.project_root.trim():'';
        if(!projectRoot||projectRoot.length>32767)return {ok:false,error:'缺少有效的项目路径'};
        let liveRoute=source.pathname;
        try{liveRoute=await resolveLiveRoute(sender,source);}catch{liveRoute=source.pathname;}
        const scope=await toolScope(liveRoute);
        const args={
          project_root:projectRoot,
          mode:action,
          ...(action==='undo'
            ? {checkpoint_id:typeof message.checkpoint_id==='string'&&message.checkpoint_id.trim()?message.checkpoint_id.trim():'latest',...(message.force===true?{force:true}:{})}
            : {limit:Number.isInteger(message.limit)&&message.limit>0&&message.limit<=30?message.limit:5})
        };
        const browserInstance=await resolveScopedBrowserInstance();
        const chatSessionId=scopedRouteOrTabSessionKey(liveRoute,sender.tab.id,browserInstance);
        const raw=await nativeOffice({
          operation:'native_call',
          name:'office.code_context',
          arguments:args,
          project_binding:scope.key,
          binding_ticket:scope.ticket,
          tabId:sender.tab.id,
          chat_tab_id:sender.tab.id,
          chatSessionId,
          chat_session_id:chatSessionId
        }).catch(err=>({ok:false,unavailable:true,error:err?.message||'本机工具暂不可用'}));
        if(!raw||typeof raw!=='object')return {ok:false,unavailable:true,error:'本机工具暂不可用'};
        const contentText=Array.isArray(raw.result?.content)?raw.result.content.find(c=>typeof c?.text==='string')?.text:(Array.isArray(raw.content)?raw.content.find(c=>typeof c?.text==='string')?.text:'');
        if(contentText){
          try{
            const parsed=JSON.parse(contentText);
            if(parsed&&typeof parsed==='object')return parsed;
          }catch{}
        }
        if(raw.result&&typeof raw.result==='object')return raw.result;
        return raw;
      }
      if(message.op==='native_subscribe'){
        const res=await resubscribeActiveWatches({
          force:true,
          since_seq:Number.isFinite(message.since_seq)?message.since_seq:lastEventSeq,
          run_id:message.run_id,
          chat_route:message.chat_route||source.pathname
        });
        return res||{ok:true,latest_seq:lastEventSeq,active_watches:[...watchRegistry.values()].filter(w=>!TERMINAL_WATCH_STATUSES.has(w.status)),events:[]};
      }
      if(message.op==='watch_status'||message.op==='watch_cancel'||message.op==='watch_list'){
        await hydrateWatchRegistry();
        const req={operation:message.op};
        if(typeof message.watch_id==='string'&&message.watch_id)req.watch_id=message.watch_id;
        if(typeof message.run_id==='string'&&message.run_id)req.run_id=message.run_id;
        if(typeof message.chat_route==='string'&&message.chat_route)req.chat_route=message.chat_route;
        if(message.op==='watch_status'){
          const swRec=req.watch_id?watchRegistry.get(req.watch_id):null;
          const nativeRes=await nativeOffice(req).catch(()=>null);
          const nativeStatus=nativeRes?.status||nativeRes?.phase||'';
          const swTerminal=!!(swRec&&TERMINAL_WATCH_STATUSES.has(swRec.status));
          const nativeTerminal=TERMINAL_WATCH_STATUSES.has(nativeStatus);
          if(swRec&&(swTerminal&&!nativeTerminal||!nativeRes||nativeRes.ok===false)){
            return {
              ...(nativeRes&&typeof nativeRes==='object'?nativeRes:{}),
              ok:true,
              watch_id:swRec.watch_id,
              kind:swRec.kind,
              status:swRec.status,
              phase:swRec.status,
              run_id:swRec.run_id,
              chat_route:swRec.chat_route,
              progress:swRec.progress??nativeRes?.progress??null,
              summary:swRec.summary||swRec.progress?.summary||nativeRes?.summary||'',
              result:swRec.result!==undefined?swRec.result:nativeRes?.result,
              seq:swRec.last_seq||0,
              source:'sw_registry'
            };
          }
          if(nativeRes&&nativeTerminal&&swRec&&!swTerminal){
            const nextRec={
              ...swRec,
              status:nativeStatus,
              progress:nativeRes.progress??swRec.progress??null,
              result:nativeRes.result!==undefined?nativeRes.result:swRec.result,
              delivered:false,
              updated_at:Date.now()
            };
            watchRegistry.set(swRec.watch_id,nextRec);
            persistWatchRegistry();
          }
          return nativeRes||{ok:false,error:'watch_not_found'};
        }
        if(message.op==='watch_list'){
          const nativeRes=await nativeOffice(req).catch(()=>null);
          const byId=new Map();
          const nativeList=Array.isArray(nativeRes?.watches)?nativeRes.watches:Array.isArray(nativeRes?.items)?nativeRes.items:[];
          for(const w of nativeList)if(w?.watch_id)byId.set(w.watch_id,w);
          for(const w of watchRegistry.values()){
            if(!matchesWatchFilter(w,req))continue;
            const prev=byId.get(w.watch_id);
            if(!prev||(TERMINAL_WATCH_STATUSES.has(w.status)&&!TERMINAL_WATCH_STATUSES.has(prev.status||prev.phase))){
              byId.set(w.watch_id,{...(prev||{}),...w});
            }
          }
          return {
            ...(nativeRes&&typeof nativeRes==='object'?nativeRes:{}),
            ok:true,
            watches:[...byId.values()]
          };
        }
        const res=await nativeOffice(req).catch(()=>({ok:true,status:'cancelled'}));
        if(message.op==='watch_cancel'&&req.watch_id){
          const prev=watchRegistry.get(req.watch_id);
          if(prev){
            const next={...prev,status:'cancelled',delivered:true,updated_at:Date.now()};
            delete next.pending_event;
            watchRegistry.set(req.watch_id,next);
            persistWatchRegistry();
            syncRunKeepalive();
          }
          globalThis.geminiOfficeNotify?.dismiss?.('watch:'+req.watch_id);
        }
        return res;
      }
      if(message.op==='watch_register'){
        const w=message.watch;
        if(!w||typeof w.watch_id!=='string'||!w.watch_id)throw Error('等待标识无效');
        await hydrateWatchRegistry();
        const prev=watchRegistry.get(w.watch_id);
        const keepPrevTerminal=Boolean(message.resume&&TERMINAL_WATCH_STATUSES.has(prev?.status));
        const nextRec={
          ...prev,
          watch_id:w.watch_id,
          kind:w.kind||prev?.kind||'unknown',
          status:keepPrevTerminal?prev.status:(w.status||'running'),
          run_id:w.run_id||prev?.run_id||'',
          chat_route:promotedWatchRoute(prev?.chat_route,w.chat_route||source.pathname),
          window_id:sender.tab.windowId??prev?.window_id,
          account_scope:accountScope(w.chat_route||prev?.chat_route||source.pathname),
          tab_id:sender.tab.id,
          call_id:w.call_id||prev?.call_id||'',
          token:w.token||prev?.token||'',
          download_id:Number.isInteger(w.download_id)?w.download_id:prev?.download_id,
          filename_pattern:typeof w.filename_pattern==='string'?w.filename_pattern:prev?.filename_pattern,
          url:typeof w.url==='string'?w.url:prev?.url,
          deadline_at:w.deadline_at||prev?.deadline_at||null,
          progress:keepPrevTerminal?prev.progress:(w.progress??prev?.progress??null),
          result:keepPrevTerminal?prev.result:(w.result!==undefined?w.result:prev?.result),
          last_seq:keepPrevTerminal?(prev.last_seq||0):Math.max(prev?.last_seq||0,Number(w.seq)||0),
          delivered:keepPrevTerminal?prev.delivered:false,
          ...(keepPrevTerminal&&prev.pending_event?{pending_event:prev.pending_event}:{}),
          created_at:prev?.created_at||Date.now(),
          updated_at:Date.now()
        };
        watchRegistry.set(w.watch_id,nextRec);
        if(!TERMINAL_WATCH_STATUSES.has(nextRec.status)){
          setTabRunPhase(sender.tab.id,'waiting_external');
          pauseTabRunWake(sender.tab.id);
        }
        persistWatchRegistry();
        syncRunKeepalive();
        let terminalEvent=null;
        if(TERMINAL_WATCH_STATUSES.has(nextRec.status)&&nextRec.delivered!==true){
          terminalEvent=synthesizeWatchEvent(nextRec);
          void deliverWatchEventToOwner(nextRec,terminalEvent).catch(()=>{});
        }
        return {ok:true,active_watches:activeWatchCount(),...(terminalEvent?{terminalEvent}:{})};
      }
      if(message.op==='schedule_cooldown'){
        await hydrateCooldownTabs();
        const runId=String(message.run_id||sender.tab.id);
        const delayMs=Math.max(1000,Math.min(3600000,Number(message.delay_ms)||120000));
        const until=Date.now()+delayMs;
        cooldownTabs.set(runId,{tabId:sender.tab.id,route:source.pathname,until});
        setTabRunPhase(sender.tab.id,'cooldown');
        pauseTabRunWake(sender.tab.id);
        persistCooldownTabs();
        syncRunKeepalive();
        if(chrome.alarms?.create){
          chrome.alarms.create(COOLDOWN_ALARM_PREFIX+runId,{when:until});
        }else{
          setTimeout(()=>{
            const target=cooldownTabs.get(runId);
            cooldownTabs.delete(runId);
            if(Number.isInteger(target?.tabId)&&tabRunPhase.get(target.tabId)==='cooldown')deleteTabRunPhase(target.tabId);
            persistCooldownTabs();
            syncRunKeepalive();
            if(target?.tabId!=null)void pushToTab(target.tabId,{type:'gemini-office:cooldown-done',run_id:runId});
          },delayMs);
        }
        return {ok:true,until};
      }
      if(message.op==='cancel_cooldown'){
        await hydrateCooldownTabs();
        const runId=String(message.run_id||sender.tab.id);
        cooldownTabs.delete(runId);
        if(tabRunPhase.get(sender.tab.id)==='cooldown')deleteTabRunPhase(sender.tab.id);
        persistCooldownTabs();
        syncRunKeepalive();
        if(chrome.alarms?.clear)await chrome.alarms.clear(COOLDOWN_ALARM_PREFIX+runId).catch(()=>{});
        return {ok:true};
      }
      if(message.op==='cua_hud'){
        await hydrateTabHudSessions();
        const action=String(message.action||'status').trim().toLowerCase();
        if(!['keepalive','release','status'].includes(action))return {ok:false,error:'未知 cua_hud 操作'};
        const browserInstance=await resolveScopedBrowserInstance();
        const sessionKey=(typeof message.session_key==='string'&&message.session_key.trim()&&message.session_key.length<=200)
          ? message.session_key.trim()
          : (tabHudSessions.get(sender.tab.id)||scopedRouteOrTabSessionKey(source.pathname,sender.tab.id,browserInstance));
        if(action==='keepalive')setTabHudSession(sender.tab.id,sessionKey);
        else if(action==='release')deleteTabHudSession(sender.tab.id);
        return nativeOffice({
          operation:'cua_hud',
          action,
          session_key:sessionKey,
          chat_tab_id:sender.tab.id,
          tabId:sender.tab.id,
          ...(browserInstance?{browser_instance:browserInstance}:{}),
          ...(Number.isSafeInteger(message.target_hwnd)?{target_hwnd:message.target_hwnd}:{}),
          ...(typeof message.reason==='string'&&message.reason?{reason:message.reason.slice(0,80)}:{})
        }).catch(()=>({ok:false,visible:false}));
      }
      const {bound,liveRoute}=await withTabStateLock(sender.tab.id,async()=>{
        let cur=null;
        if(typeof message.run_id==='string'&&message.run_id){
          const byRun=await readRunSessionMeta(message.run_id);
          if(byRun&&byRun.token===message.token)cur=byRun;
        }
        if(!cur){
          cur=(await chrome.storage?.session?.get?.(key).catch(()=>null))?.[key]||tabSessionCache.get(sender.tab.id)||null;
        }
        // Auto-recover session binding from route-run index or runPointer + routeCheckpoint when session entry is missing.
        if((!cur||cur.token!==message.token)&&(chrome.storage?.local?.get||chrome.storage?.session?.get)&&typeof message.token==='string'&&message.token){
          const liveHint=await resolveLiveRouteHint();
          const idxRunId=await readRouteRunId(liveHint);
          if(idxRunId){
            const byIdx=await readRunSessionMeta(idxRunId);
            if(byIdx&&byIdx.token===message.token&&!byIdx.stopped)cur=byIdx;
          }
        }
        if((!cur||cur.token!==message.token)&&(chrome.storage?.local?.get||chrome.storage?.session?.get)&&typeof message.token==='string'&&message.token){
          const liveHint=await resolveLiveRouteHint();
          const candidateKeys=[...new Set([
            effectivePtrKey(liveHint,sender.tab.id),
            ptrKeyFor(liveHint),
            draftPtrKeyFor(liveHint,sender.tab.id),
            effectivePtrKey(source.pathname,sender.tab.id),
            ptrKeyFor(source.pathname),
            draftPtrKeyFor(source.pathname,sender.tab.id)
          ])];
          const foundMap=await readRunPointers(candidateKeys);
          let matchedPtr=null;
          for(const k of candidateKeys){
            const p=foundMap?.[k];
            if(p&&p.token===message.token&&!p.stopped){matchedPtr=p;break;}
          }
          if(matchedPtr){
            if(chatPath.test(matchedPtr.route)&&Number.isInteger(matchedPtr.tab_id)&&matchedPtr.tab_id!==sender.tab.id){
              const lc=await checkLeaseOwnerAlive(matchedPtr,sender.tab.id);
              if(lc.alive)throw new LeaseError('此任务已由另一标签页接管',matchedPtr.tab_id);
            }
            cur=await sessionFromPointer(matchedPtr);
            await writeRunSessionMeta(cur,{updateTabSlot:true,tabId:sender.tab.id});
          }
        }
        if(!cur || cur.token!==message.token || cur.stopped)
          throw Error('调用所属会话已经改变');
        return promoteBoundRoute(cur,await currentChatRoute(sender,source));
      });
      if(message.op==='program_status'){
        const validApprovalId=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{8,128}$/.test(v);
        const reqId=validApprovalId(message.id)?message.id
          :(validApprovalId(message.approval_id)?message.approval_id
          :(validApprovalId(message.request_id)?message.request_id:''));
        if(!reqId)throw Error('程序审批编号无效');
        const statusReq={
          operation:'program_approval_status',
          approval_id:reqId,
          request_id:reqId,
          ...(typeof message.run_id==='string'&&message.run_id?{run_id:message.run_id}:{}),
          ...(typeof message.root==='string'&&message.root?{root:message.root}:{})
        };
        const res=await nativeOffice(statusReq).catch(()=>({ok:false,status:'pending',phase:'pending'}));
        if(!globalThis.GeminiOfficeProtocol.matchesProgramApproval(res,reqId,statusReq.run_id))return {ok:true,status:'pending'};
        if(globalThis.GeminiOfficeProtocol.awaitingApprovedResult(res)){
          globalThis.geminiOfficeNotify?.dismiss?.('program:'+reqId);
        }else if(res.phase==='done'||res.resume||['approved','denied','cancelled','expired','not_found'].includes(res.status)){
          pendingProgramApprovals.delete(reqId);
          if(chrome.storage?.session?.remove){
            await chrome.storage.session.remove(PROGRAM_WAIT_PREFIX+reqId+':'+sender.tab.id).catch(()=>{});
          }
          syncRunKeepalive();
        }
        return res;
      }
      if(message.op==='archive_receipt'){
        const batched=Array.isArray(message.archive_ids);
        const items=batched?message.archive_ids:[message];
        if(bound.round!==message.round||!items.length||items.length>4)throw Error('找不到当前回合的已完成回执');
        let calls=bound.calls||{};
        const missing=()=>items.some(item=>typeof item?.call_id==='string'&&!Object.hasOwn(calls,item.call_id));
        const addCheckpoint=ckpt=>{
          if(ckpt?.token===bound.token&&ckpt.runId===bound.runId&&ckpt.round===bound.round){
            calls={...ckpt.calls,...calls};
          }
        };
        if(bound.v===2&&missing()){
          if(bound.checkpointDbKey)addCheckpoint(await routeCheckpoint(bound.checkpointDbKey).catch(()=>null));
          if(missing()){
            const ptr=await readRunPointer(effectivePtrKey(liveRoute,sender.tab.id));
            if(ptr?.checkpoint_db_key&&ptr.checkpoint_db_key!==bound.checkpointDbKey){
              addCheckpoint(await routeCheckpoint(ptr.checkpoint_db_key).catch(()=>null));
            }
            addCheckpoint(ptr?.checkpoint);
          }
        }
        const results=[],requests=[],seen=new Set();
        for(const row of items){
          const {call_id,budget}=row||{};
          const entry=typeof call_id==='string'&&Object.hasOwn(calls||{},call_id)?calls[call_id]:null;
          if(!entry||seen.has(call_id)||entry.phase!=='done'||!Array.isArray(entry.content)||
             !Number.isInteger(budget)||budget<256||budget>28672){
            results.push({call_id,ok:false,error:'找不到当前回合的已完成回执'});continue;
          }
          seen.add(call_id);
          const text=entry.content.filter(line=>typeof line==='string'&&!line.startsWith('[[GEMINI_OFFICE_IMAGE_REF_V1 ')&&
            !line.startsWith('[[GEMINI_OFFICE_IMAGE_V1 ')&&!line.includes('[[GEMINI_OFFICE_MEDIA_V1')&&!line.startsWith('截图须以 Gemini 实际收到的图片附件为准')).join('\n');
          const item={call_id,budget,name:entry.name,text,spill_id:entry.spillId,archive_key:entry.archiveKey};
          if(new TextEncoder().encode(JSON.stringify({id:'0'.repeat(36),payload:JSON.stringify(item)})).length>262144){
            results.push({call_id,ok:false,error:'单项回执超过本机归档传输容量，已保留原始回执'});continue;
          }
          requests.push(item);
        }
        signal?.throwIfAborted();
        if(!batched)return requests.length?nativeOffice({operation:'native_archive_receipt',...requests[0]},signal):results[0];
        if(requests.length){
          const saved=await nativeOffice({operation:'native_archive_receipt',archive_ids:requests},signal);
          if(!Array.isArray(saved?.results))return saved;
          results.push(...saved.results);
        }
        return {ok:true,results};
      }
      if(['review','review_show','review_target','review_cancel'].includes(message.op)){
        const {record:r}=await reviewRecord(message.id);
        const ownerKey=reviewPrefix+'owner:'+message.id,owner=(await chrome.storage.session.get(ownerKey))[ownerKey];
        if(owner?.chatId!==sender.tab.id||owner.token!==bound.token)throw Error('复核属于其他会话');
        if(r.phase==='pending'){
          if(['review_show','review_target'].includes(message.op)&&
             await globalThis.geminiOfficeReviewGuard?.unattended(sender.tab.id,bound)){
            return {ok:false,phase:'needs_verification',error:'旧操作结果未核实。只查询原回执，不要重发。'};
          }
          if(message.op==='review_show')await showDesktopReview(message.id,r);
          if(message.op==='review_target')await openReviewTarget(r);
          if(message.op==='review_cancel'){
            await finishDesktopReview(message.id,'cancel');
            await nativeOffice({operation:'browser_review_close',id:message.id}).catch(()=>{});
          }
        }
        const latest=(await reviewRecord(message.id)).record;
        return {ok:true,phase:latest.phase,summary:latest.summary,result:latest.result};
      }
      if(['window_handoff','window_status','window_resume','window_cancel'].includes(message.op)){
        if(!/^[a-f0-9]{64}$/.test(message.ticket||'')||!/^[\w-]{1,80}$/.test(message.request_id||'')||!Number.isSafeInteger(message.hwnd))
          throw Error('窗口续作回执不完整');
        const opMap={window_handoff:'window_handoff',window_status:'window_wait_status',window_resume:'window_background_resume',window_cancel:'window_wait_cancel'};
        const res=await nativeOffice({
          operation:opMap[message.op],ticket:message.ticket,request_id:message.request_id,hwnd:message.hwnd,
          issued_ms:message.issued,point:message.point,screen_point:message.screenPoint,
          screen_origin:message.screenOrigin,screen_scale:message.scale
        });
        if(res?.request_id!==message.request_id||res?.hwnd!==message.hwnd)throw Error(res?.error||'原窗口回执未能核对');
        if(message.op==='window_cancel'||res.phase!=='waiting_for_foreground'){
          globalThis.geminiOfficeNotify?.dismiss?.('handoff:'+message.ticket);
        }
        return res;
      }
      if(!['call','ready_calls','execute_wave'].includes(message.op))throw Error('未知原生引擎操作');
      signal?.throwIfAborted();
      if(typeof wakeBusiness==='function' && message.name==='office.browser_workflow') {
        void wakeBusiness().catch(()=>{});
      }
      if(bound.explainOnly)throw Error('本轮仅需解释');
      const scope=await toolScope(liveRoute,bound,requestHandoffOpts());
      const chatSessionId=chatPath.test(liveRoute)?'chat:'+canonicalRoute(liveRoute):'draft:'+bound.token;
      if (String(message.name||'').startsWith('windows.') || message.name==='office.open_output') {
        setTabHudSession(sender.tab.id,chatSessionId);
      }
      const callRunId=bound.runId || undefined;
      const owned=callRunId?await hostRunOwner(callRunId):null;
      if(callRunId&&!owned?.ok)return owned;
      if(message.op==='ready_calls'){
        if(!callRunId||message.run_id!==callRunId||message.round!==bound.round)throw Error('调度批次与当前任务不符');
        const browserInstance=await resolveScopedBrowserInstance();
        const result=await nativeOffice({operation:'native_catalog',catalog_mode:'ready_calls',known_version:message.known_version,
          schedule:message.schedule,run_id:callRunId,round:bound.round,run_owner:owned?.run_owner,
          project_binding:scope.key,binding_ticket:scope.ticket,chat_tab_id:sender.tab.id,
          ...(browserInstance?{browser_instance:browserInstance}:{}),
          chat_session_id:chatPath.test(liveRoute)?chatSessionId:scopedTabSessionKey(sender.tab.id,browserInstance)});
        if(tabToolScopes.get(sender.tab.id)?.ticket!==scope.ticket)throw Error('调度期间项目绑定已改变');
        return result;
      }
      if(message.op==='execute_wave'){
        const rawCalls=Array.isArray(message.calls)?message.calls:(Array.isArray(message.schedule?.calls)?message.schedule.calls:null);
        if(!rawCalls||rawCalls.length<1||rawCalls.length>120)throw Error('execute_wave 需要 1–120 个调用');
        if(rawCalls.some(c=>String(c?.name||'').startsWith('windows.')||c?.name==='office.open_output')){
          setTabHudSession(sender.tab.id,chatSessionId);
        }
        if(typeof wakeBusiness==='function' && rawCalls.some(c=>c?.name==='office.browser'||c?.name==='office.browser_workflow')){
          void wakeBusiness().catch(()=>{});
        }
        const defaultWireMs=DEFAULT_HELPER_RPC_WIRE_TIMEOUT_MS;
        const engineToWireMarginMs=25000;
        const rawDeadlineMs=Number(message.deadline_ms);
        const hasDeadline=Number.isFinite(rawDeadlineMs)&&rawDeadlineMs>0;
        const wireTimeoutMs=hasDeadline
          ? Math.max(5000,Math.min(defaultWireMs,Math.round(rawDeadlineMs-Date.now()-engineToWireMarginMs)))
          : defaultWireMs;
        const reqMax=Number(message.max_concurrent ?? message.schedule?.max_concurrent);
        const maxConcurrent=Number.isFinite(reqMax)&&reqMax>=1?Math.max(1,Math.min(16,Math.round(reqMax))):8;
        const rawWaveRoundBudget=Number(message.round_budget_chars);
        const waveRoundBudgetChars=Number.isFinite(rawWaveRoundBudget)&&rawWaveRoundBudget>=512?Math.min(128000,Math.round(rawWaveRoundBudget)):undefined;
        const rawWaveCallBudget=Number(message.call_budget_chars);
        const waveCallBudgetChars=Number.isFinite(rawWaveCallBudget)&&rawWaveCallBudget>=256?Math.min(64000,Math.round(rawWaveCallBudget)):undefined;
        const effectiveRound=Number.isSafeInteger(message.round)?message.round:(Number.isSafeInteger(bound.round)?bound.round:undefined);
        const waveSwarmCtx=sanitizeSwarmCtx(message._swarm_ctx);
        const wavePayload={
          operation:'execute_wave',
          ...(typeof message.req_id==='string'?{req_id:message.req_id.slice(0,96)}:{}),
          ...(typeof message.call_id==='string'?{call_id:message.call_id.slice(0,80)}:{}),
          calls:rawCalls,
          ...(waveSwarmCtx?{_swarm_ctx:waveSwarmCtx}:{}),
          ...(message.schedule&&typeof message.schedule==='object'&&!Array.isArray(message.schedule)?{schedule:message.schedule}:{}),
          ...(message.states&&typeof message.states==='object'&&!Array.isArray(message.states)?{states:message.states}:{}),
          ...(Array.isArray(message.running)?{running:message.running}:{}),
          ...(message.stable!==undefined?{stable:message.stable===true}:{}),
          ...(message.reads_only!==undefined?{reads_only:message.reads_only===true}:{}),
          ...(message.multi_wave===true?{multi_wave:true}:{}),
          ...(Number.isInteger(message.max_waves)?{max_waves:Math.max(1,Math.min(32,message.max_waves))}:{}),
          ...(message.stop_on_error===true?{stop_on_error:true}:{}),
          ...(message.tainted_external===true||message._tainted_external===true||bound?.taintedExternal===true?{tainted_external:true,_tainted_external:true}:{}),
          ...(typeof message.turn_id==='string'&&message.turn_id?{turn_id:message.turn_id.slice(0,64)}:{}),
          ...(waveRoundBudgetChars!==undefined?{round_budget_chars:waveRoundBudgetChars}:{}),
          ...(waveCallBudgetChars!==undefined?{call_budget_chars:waveCallBudgetChars}:{}),
          max_concurrent:maxConcurrent,
          chunk_encoding:'utf8',
          project_binding:scope.key,
          binding_ticket:scope.ticket,
          ...(typeof message.known_version==='string'&&message.known_version?{known_version:message.known_version}:{}),
          read_only_turn:bound.readOnlyTurn===true,
          ...(bound.projectOnly?{project_only:true}:{}),
          tabId:sender.tab.id,
          chat_tab_id:sender.tab.id,
          chat_route:liveRoute,
          chatSessionId,
          chat_session_id:chatSessionId,
          ...(callRunId?{run_id:callRunId}:{}),
          ...(owned?.run_owner?{run_owner:owned.run_owner}:{}),
          ...(effectiveRound!==undefined?{round:effectiveRound}:{}),
          ...(cachedProfileOwner?{browser_instance:cachedProfileOwner}:{}),
          timeout_ms:wireTimeoutMs,
          deadline_ms:Date.now()+wireTimeoutMs
        };
        startSwKeepalive();
        try{
          if(Number(message.deadline_ms)<=Date.now())throw Error('工具调用已超时');
          let waveRes=await nativeOffice(wavePayload,signal);
          waveRes=await decodeChunkedNativeReply(waveRes,signal);
          for(const item of waveRes?.results||[]){
            const body=item.result?.content?.[0];
            if(typeof body!=='string'||!body.trimStart().startsWith('{'))continue;
            let receipt;try{receipt=JSON.parse(body);}catch{continue;}
            const stopped=await noninteractiveReply(item.result,receipt,bound,sender.tab.id);
            if(stopped){item.ok=false;item.result=stopped;}
          }
          return waveRes;
        }finally{
          stopSwKeepalive();
        }
      }
      const isHeavyWriter=isHeavyWriterCall(message.name,message.args);
      const dynamicLongWireMs=isHeavyWriter?0:resolveDynamicLongTimeoutMs(message.name,message.args);
      const defaultWireMs=isHeavyWriter
        ? HEAVY_HELPER_RPC_WIRE_TIMEOUT_MS
        : (dynamicLongWireMs>0 ? dynamicLongWireMs : DEFAULT_HELPER_RPC_WIRE_TIMEOUT_MS);
      const engineToWireMarginMs=(isHeavyWriter||dynamicLongWireMs>0)?30000:25000;
      const rawDeadlineMs=Number(message.deadline_ms);
      const hasDeadline=Number.isFinite(rawDeadlineMs)&&rawDeadlineMs>0;
      const wireTimeoutMs=hasDeadline
        ? Math.max(5000,Math.min(defaultWireMs,Math.round(rawDeadlineMs-Date.now()-engineToWireMarginMs)))
        : defaultWireMs;
      const includeDeadline=hasDeadline||dynamicLongWireMs>0;
      const rawCallRoundBudget=Number(message.round_budget_chars);
      const callRoundBudgetChars=Number.isFinite(rawCallRoundBudget)&&rawCallRoundBudget>=512?Math.min(128000,Math.round(rawCallRoundBudget)):undefined;
      const rawSingleCallBudget=Number(message.call_budget_chars);
      const singleCallBudgetChars=Number.isFinite(rawSingleCallBudget)&&rawSingleCallBudget>=256?Math.min(64000,Math.round(rawSingleCallBudget)):undefined;
      const callSwarmCtx=sanitizeSwarmCtx(message._swarm_ctx||message.args?._swarm_ctx);
      const needsTabRouting=message.name==='office.swarm'||message.name==='office.subagent'||
        (message.name==='office.batch'&&Array.isArray(message.args?.steps)&&
          message.args.steps.some(s=>/^(?:office\.)?(?:swarm|subagent)$/i.test(String(s?.tool||''))));
      const callBrowserInstance=needsTabRouting
        ? await resolveScopedBrowserInstance()
        : (cachedProfileOwner||'');
      let batchExternalVersions;
      if(message.name==='office.batch' && Array.isArray(message.args?.steps)){
        const names=message.args.steps.map(s=>s?.tool).filter(n=>typeof n==='string' && n.startsWith('ext.'));
        if(names.length){
          const checkpoint=bound.checkpointDbKey?await routeCheckpoint(bound.checkpointDbKey):bound;
          if(checkpoint?.runId!==callRunId || checkpoint?.token!==bound.token ||
             names.some(n=>!checkpoint.externalVersions?.[n] || message.batch_external_versions?.[n]!==checkpoint.externalVersions[n] ||
               (checkpoint.allowed?.length && !checkpoint.allowed.includes(n))))throw Error('批次外部工具不属于当前授权目录');
          batchExternalVersions=Object.fromEntries(names.map(n=>[n,checkpoint.externalVersions[n]]));
        }
      }
      const callPayload={
        operation:'native_call',
        ...(message.name==='office.swarm'&&typeof message.preferred_model==='string'?{preferred_model:message.preferred_model.slice(0,80)}:{}),
        name:message.name,
        arguments:message.args,
        ...(batchExternalVersions?{batch_external_versions:batchExternalVersions}:{}),
        ...(callSwarmCtx?{_swarm_ctx:callSwarmCtx}:{}),
        ...(typeof message.call_id==='string'&&message.call_id?{call_id:message.call_id.slice(0,80)}:{}),
        ...(typeof message.req_id==='string'&&message.req_id?{req_id:message.req_id.slice(0,96)}:{}),
        chunk_encoding:'utf8',
        project_binding:scope.key,binding_ticket:scope.ticket,read_only_turn:bound.readOnlyTurn===true,
        ...(bound.projectOnly?{project_only:true}:{}),
        ...(message.tainted_external===true||message._tainted_external===true||bound?.taintedExternal===true?{tainted_external:true,_tainted_external:true}:{}),
        ...(typeof message.turn_id==='string'&&message.turn_id?{turn_id:message.turn_id.slice(0,64)}:{}),
        ...(callRoundBudgetChars!==undefined?{round_budget_chars:callRoundBudgetChars}:{}),
        ...(singleCallBudgetChars!==undefined?{call_budget_chars:singleCallBudgetChars}:{}),
        ...(typeof message.external_version==='string'?{external_version:message.external_version}:{}),
        ...(Array.isArray(message.baseline_paths)&&message.baseline_paths.length
          ? {baseline_paths:message.baseline_paths.filter(p=>typeof p==='string'&&p.length>0&&p.length<=2048).slice(0,64)}
          : {}),
        tabId:sender.tab.id,
        chat_tab_id:sender.tab.id,
        chatSessionId,
        chat_session_id:chatSessionId,
        chat_route:liveRoute,
        ...(needsTabRouting?{window_id:sender.tab.windowId}:{}),
        ...(callBrowserInstance?{browser_instance:callBrowserInstance}:{}),
        ...(callRunId?{run_id:callRunId}:{}),
        ...(owned?.run_owner?{run_owner:owned.run_owner}:{}),
        timeout_ms:wireTimeoutMs,
        ...(includeDeadline?{deadline_ms:Date.now()+wireTimeoutMs}:{})
      };
      if(message.reference_targets!==undefined){
        if(!callRunId||message.run_id!==callRunId||message.round!==bound.round||!Array.isArray(message.reference_targets)||
            !/^[a-f0-9]{64}$/.test(message.known_version||''))throw Error('引用参数与当前任务或目录不符');
        Object.assign(callPayload,{reference_targets:message.reference_targets,known_version:message.known_version,
          round:bound.round,project_only:bound.projectOnly===true});
      }
      if(message.operation_id){
        if(!callRunId||callRunId!==bound.runId||typeof message.operation_id!=='string'||message.operation_id.length>160)
          throw Error('操作编号与当前任务不符');
        Object.assign(callPayload,{operation_id:message.operation_id,...(message.recover_only?{recover_only:true}:{})});
        if(typeof message.project_root==='string'&&message.project_root)callPayload.project_root=message.project_root;
        if(message.legacy_file_receipt===true&&message.name==='office.files'&&message.recover_only)callPayload.legacy_file_receipt=true;
      }
      const readRef=message.read_id || (message.name==='office.read_spill'?message.args?.spill_id:null);
      if(message.read_id){
        const callLookup=bound.callMeta||bound.calls||{};
        const entry=Object.hasOwn(callLookup,message.call_id)?callLookup[message.call_id]:null;
        if(!/^rd_(?:draft_)?[a-f0-9]{32}$/.test(message.read_id) || message.round!==bound.round ||
           entry?.readId!==message.read_id || entry?.phase!=='issued' || entry?.name!==message.name)
          throw Error('读取编号与原会话调用不符');
        callPayload.read_id=message.read_id;
      }
      if(/^rd_(?:draft_)?[a-f0-9]{32}$/.test(readRef)){
        if(!readRef.startsWith('rd_draft_') && !chatPath.test(liveRoute))throw Error('请在原聊天读取该编号');
        callPayload.read_owner=readRef.startsWith('rd_draft_')?bound.token:'chat:'+canonicalRoute(liveRoute);
      }
      let result;
      startSwKeepalive();
      try{
        signal?.throwIfAborted();
        if(Number(message.deadline_ms)<=Date.now())throw Error('工具调用已超时');
        const directDaily=await tryDirectDailyBrowserCall(message,{bound,scope,chatSessionId,callRunId,owned,sender,liveRoute},signal);
        if(directDaily?.handled){
          result=directDaily.result;
        }else{
          if(typeof wakeBusiness==='function' && message.name==='office.browser') {
            void wakeBusiness().catch(()=>{});
          }
          try{
            result=await nativeOffice(callPayload,signal);
          }catch(callErr){
            const portDropped=isPortDisconnect(callErr);
            const reconcile=portDropped?(callPayload.operation_id
              ?{name:message.name,arguments:message.args}:buildReconcileCall(message.name,message.args)):null;
            if(reconcile){
              const recoveryRequest={
                  operation:'native_call',
                  name:reconcile.name,
                  chunk_encoding:'utf8',
                  project_binding:scope.key,binding_ticket:scope.ticket,read_only_turn:bound.readOnlyTurn===true,
                  arguments:reconcile.arguments,
                  ...(callPayload.external_version?{external_version:callPayload.external_version}:{}),
                  ...(callPayload.tainted_external?{tainted_external:true,_tainted_external:true}:{}),
                  ...(callPayload.turn_id?{turn_id:callPayload.turn_id}:{}),
                  tabId:sender.tab.id,
                  chat_tab_id:sender.tab.id,
                  chatSessionId,
                  chat_session_id:chatSessionId,
                  ...(callPayload.operation_id?{operation_id:callPayload.operation_id,recover_only:true}:{}),
                  ...(callPayload.project_root?{project_root:callPayload.project_root}:{}),
                  ...(callPayload.legacy_file_receipt?{legacy_file_receipt:true}:{}),
                  ...(callPayload.run_owner?{run_owner:callPayload.run_owner}:{}),
                  ...(callRunId?{run_id:callRunId}:{})
              };
              for(const delay of (recoveryRequest.recover_only?[400,900,1500]:[450])){
                await waitForRecovery(delay,signal);
                try{
                  const recovered=await nativeOffice(recoveryRequest,signal);
                  if(recovered&&(Array.isArray(recovered.content)||recovered.chunk)){
                    result={...recovered,reconciled:true};
                    if(recoveryRequest.recover_only&&typeof recovered.content?.[0]==='string'){
                      let receipt;
                      try{receipt=JSON.parse(recovered.content[0]);}catch{}
                      if(receipt?.phase==='status_unknown'||receipt?.dispatch_state==='possibly_dispatched')continue;
                    }
                    break;
                  }
                }catch{signal?.throwIfAborted();}
              }
            }
            if(!result){
              if(portDropped && message.args?.request_id){
                throw Error('本机连接中断，已保留原请求编号 '+message.args.request_id+'，请先查状态再决定是否重试');
              }
              throw callErr;
            }
          }
          if(result.chunk){
            result=await decodeChunkedNativeReply(result,signal);
          }
        }
      }finally{
        stopSwKeepalive();
      }
      if(result.content?.length&&typeof result.content[0]==='string'&&result.content[0].trimStart().startsWith('{')){
        let receipt;try{receipt=JSON.parse(result.content[0]);}catch{}
        if(receipt&&typeof receipt==='object'){
          const blocked=await noninteractiveReply(result,receipt,bound,sender.tab.id);
          if(blocked)return blocked;
          if(message.name==='office.swarm'&&['spawn','respawn'].includes(message.args?.action))checkForMissingSpawn(receipt);
          if(receipt.phase==='waiting_external'&&typeof receipt.watch_id==='string'&&receipt.watch_id){
            await hydrateWatchRegistry();
            const prev=watchRegistry.get(receipt.watch_id);
            const keepPrevTerminal=Boolean(prev&&TERMINAL_WATCH_STATUSES.has(prev.status));
            const mergedKind=(typeof receipt.kind==='string'&&receipt.kind&&receipt.kind!=='unknown')
              ?receipt.kind
              :(typeof message.args?.kind==='string'&&message.args.kind?message.args.kind:(prev?.kind||'unknown'));
            const mergedDownloadId=Number.isInteger(receipt.download_id)
              ?receipt.download_id
              :(Number.isInteger(message.args?.download_id)?message.args.download_id:prev?.download_id);
            const mergedPattern=(typeof receipt.filename_pattern==='string'&&receipt.filename_pattern)
              ?receipt.filename_pattern
              :(typeof message.args?.filename_pattern==='string'&&message.args.filename_pattern?message.args.filename_pattern:prev?.filename_pattern);
            const mergedUrl=(typeof receipt.url==='string'&&receipt.url)
              ?receipt.url
              :(typeof message.args?.url==='string'&&message.args.url?message.args.url:prev?.url);
            const mergedSummary=receipt.summary!==undefined&&receipt.summary!==''
              ?String(receipt.summary).slice(0,240)
              :(prev?.summary||'');
            const mergedProgress=receipt.progress!==undefined&&receipt.progress!==null
              ?receipt.progress
              :(prev?.progress||null);
            const mergedSeq=Math.max(Number(prev?.last_seq)||0,Number(receipt.seq)||0);
            const mergedRoute=String(receipt.chat_route||prev?.chat_route||liveRoute);
            const watchRec={
              ...(prev||{}),
              watch_id:receipt.watch_id,
              kind:mergedKind,
              status:keepPrevTerminal?prev.status:'running',
              run_id:String(receipt.run_id||message.args?.run_id||prev?.run_id||bound.runId||''),
              chat_route:mergedRoute,
              account_scope:accountScope(mergedRoute),
              window_id:sender.tab.windowId??prev?.window_id,
              tab_id:sender.tab.id,
              call_id:String(message.call_id||prev?.call_id||''),
              token:bound.token||prev?.token||'',
              ...(mergedDownloadId!==undefined?{download_id:mergedDownloadId}:{}),
              ...(mergedPattern!==undefined?{filename_pattern:mergedPattern}:{}),
              ...(mergedUrl!==undefined?{url:mergedUrl}:{}),
              ...(typeof receipt.swarm_id==='string'&&receipt.swarm_id?{swarm_id:receipt.swarm_id}:(prev?.swarm_id?{swarm_id:prev.swarm_id}:{})),
              ...(typeof (receipt.worker_name||receipt.agent_id)==='string'&&(receipt.worker_name||receipt.agent_id)?{worker_name:String(receipt.worker_name||receipt.agent_id)}:(prev?.worker_name?{worker_name:prev.worker_name}:{})),
              ...(Number.isFinite(Number(receipt.since??receipt.since_seq))?{since_seq:Number(receipt.since??receipt.since_seq)}:(prev?.since_seq!==undefined?{since_seq:prev.since_seq}:{})),
              summary:keepPrevTerminal?(prev.summary||mergedSummary):mergedSummary,
              progress:keepPrevTerminal?(prev.progress??mergedProgress):mergedProgress,
              deadline_at:receipt.deadline_at||prev?.deadline_at||null,
              last_seq:keepPrevTerminal?(prev.last_seq||mergedSeq):mergedSeq,
              delivered:keepPrevTerminal?prev.delivered:false,
              ...(keepPrevTerminal&&prev.pending_event?{pending_event:prev.pending_event}:{}),
              ...(keepPrevTerminal&&prev.result!==undefined?{result:prev.result}:{}),
              created_at:prev?.created_at||Date.now(),
              updated_at:Date.now()
            };
            watchRegistry.set(receipt.watch_id,watchRec);
            if(Number.isFinite(receipt.seq))lastEventSeq=Math.max(lastEventSeq,Number(receipt.seq));
            if(!keepPrevTerminal){
              setTabRunPhase(sender.tab.id,'waiting_external');
              pauseTabRunWake(sender.tab.id);
            }
            persistWatchRegistry();
            result.externalWait={
              watch_id:receipt.watch_id,
              kind:watchRec.kind,
              seq:watchRec.last_seq,
              summary:watchRec.summary,
              progress:watchRec.progress,
              deadline_at:watchRec.deadline_at,
              poll_hint_ms:Number(receipt.poll_hint_ms)||5000
            };
          }
          const reviewReceipt=receipt.review_id?receipt:receipt.snapshot?.review_id?receipt.snapshot:null;
          const control=receipt.phase==='waiting_for_foreground'||receipt.phase==='stopped'||receipt.status==='desktop_stopped';
          if(!control&&(globalThis.geminiOfficeReviewGuard?.settled(receipt) ||
             reviewReceipt&&globalThis.geminiOfficeReviewGuard?.settled(reviewReceipt)))return result;
          if(!control&&reviewReceipt?.review_id&&['office.browser','windows.Window','windows.App','office.code_exec','office.exec_pty','office.write_stdin','office.python_script','office.batch','office.browser_workflow','office.git'].includes(message.name)){
            if(['work','desktop','command'].includes(reviewReceipt.surface)){
              const refused=await registerWorkReview(reviewReceipt,sender.tab.id);
              if(refused?.ok===false)return {...result,ok:false,content:[JSON.stringify(refused)]};
            }
            const {record:r}=await reviewRecord(reviewReceipt.review_id),ownerKey=reviewPrefix+'owner:'+reviewReceipt.review_id;
            const owner=(await chrome.storage.session.get(ownerKey))[ownerKey];
            const cmd=r.surface==='command';
            if((!cmd&&(r.hwnd!==reviewReceipt.hwnd||r.tabId!==reviewReceipt.tab_id))||r.origin!==reviewReceipt.origin||owner&&(owner.chatId!==sender.tab.id||owner.token!==bound.token))
              throw Error('网页复核来源不一致');
            await chrome.storage.session.set({[ownerKey]:{chatId:sender.tab.id,token:bound.token,runId:bound.runId||'',route:liveRoute,until:r.until}});
            globalThis.geminiOfficeNotify?.bindTab?.('review:'+reviewReceipt.review_id,sender.tab.id,sender.tab.windowId);
            result.review={id:reviewReceipt.review_id,kind:r.kind,origin:r.origin,summary:r.summary,surface:r.surface};
          }else if(!control&&typeof receipt.approval_id==='string'&&/^[a-f0-9]{64}$/.test(receipt.approval_id)){
            const waitKey=PROGRAM_WAIT_PREFIX+receipt.approval_id+':'+sender.tab.id;
            if(chrome.storage?.session?.set){
              await chrome.storage.session.set({[waitKey]:{tabId:sender.tab.id,...(sender.documentId?{documentId:sender.documentId}:{}),native:true,token:bound.token,runId:bound.runId||'',route:liveRoute}}).catch(()=>{});
            }
            pendingProgramApprovals.add(receipt.approval_id);
            syncRunKeepalive();
            const riskKind=String(receipt.risk_kind||receipt.kind||'program');
            const summary=String(receipt.reason_summary||receipt.summary||receipt.message||receipt.reason||'需要在扩展页批准运行本机程序').slice(0,220);
            const commandPreview=String(receipt.command_preview||'').slice(0,220);
            result.programApproval={id:receipt.approval_id,run_id:String(receipt.run_id||''),risk_kind:riskKind,summary,command_preview:commandPreview};
            const toastTitle=riskKind==='finance'?'需要确认资金/转账操作':riskKind==='destructive'?'需要确认高危系统操作':'需要批准执行本机程序';
            void globalThis.geminiOfficeNotify?.dispatch?.({
              dedupKey:'program:'+receipt.approval_id,
              attention:'input_required',
              kind:'urgent',
              level:'urgent',
              category:'program_approval',
              title:toastTitle,
              body:commandPreview?(summary+' · '+commandPreview).slice(0,220):summary,
              meta:receipt.run_id?'任务 '+receipt.run_id+' · 点击前往审核页':'点击前往本机程序审核页',
              route:bound.route,
              turnToken:bound.token,
              actionPrimary:{label:'打开审核页',op:'open_approval_page',payload:{approvalId:receipt.approval_id}},
              actionSecondary:{label:'查看对话',op:'focus_tab'}
            },sender.tab);
          }else if(!control&&receipt.status==='needs_confirmation'){
            const summary=String(receipt.message||receipt.reason||receipt.summary||'网页操作或文件上传等待在扩展面板确认').slice(0,200);
            void globalThis.geminiOfficeNotify?.dispatch?.({
              dedupKey:'confirm:'+sender.tab.id+':'+(receipt.request_id||receipt.origin||message.name),
              attention:'input_required',
              kind:'urgent',
              level:'urgent',
              category:'needs_confirmation',
              title:'需要在扩展面板确认操作',
              body:summary,
              meta:'点击打开审核面板确认',
              route:bound.route,
              turnToken:bound.token,
              actionPrimary:{label:'打开确认面板',op:'open_approval_page',payload:{hash:''}},
              actionSecondary:{label:'查看对话',op:'focus_tab'}
            },sender.tab);
          }else if(receipt.phase==='waiting_for_foreground'){
            if(typeof receipt.resume_ticket==='string'&&/^[a-f0-9]{64}$/.test(receipt.resume_ticket)&&
               typeof receipt.request_id==='string'&&/^[\w-]{1,80}$/.test(receipt.request_id)&&Number.isSafeInteger(receipt.hwnd)){
              result.windowWait={
                ticket:receipt.resume_ticket,
                request_id:receipt.request_id,
                hwnd:receipt.hwnd,
                phase:receipt.phase,
                idle_retry:receipt.idle_retry===true,
                background_possible:receipt.background_possible===true,
                next:String(receipt.next||'').slice(0,220)
              };
            }
            if(receipt.idle_retry!==true&&!await globalThis.geminiOfficeReviewGuard?.unattended(sender.tab.id,bound)){
              void globalThis.geminiOfficeNotify?.dispatch?.({
                dedupKey:'handoff:'+(receipt.resume_ticket||(sender.tab.id+':'+(receipt.hwnd??'win'))),
                kind:'urgent',
                level:'urgent',
                category:'window_handoff',
                attention:'input_required',
                title:'桌面操作正在等待您交还窗口',
                body:String(receipt.next||'当前步骤需要前台桌面权限，点击返回对话交还窗口或停止。').slice(0,200),
                meta:'按您的节奏处理，不会主动抢夺键鼠',
                route:bound.route,
                turnToken:bound.token,
                actionPrimary:{label:'返回交还',op:'focus_tab'}
              },sender.tab);
            }
          }else{
            const errText=String(receipt.error||receipt.reason||receipt.message||'');
            if(receipt.status==='origin_unapproved'||receipt.code==='host_permission_missing'||receipt.code==='site_disabled'||/^(?:origin_unapproved|host_permission_missing|site_disabled)\b/.test(errText)){
              const isHostPerm=receipt.code==='host_permission_missing'||/^host_permission_missing\b/.test(errText);
              const isSiteDisabled=receipt.code==='site_disabled'||/^site_disabled\b/.test(errText);
              void globalThis.geminiOfficeNotify?.dispatch?.({
                dedupKey:'site-auth:'+sender.tab.id+':'+(receipt.origin||receipt.site_origin||(isSiteDisabled?'site_disabled':bound.token)),
                attention:'input_required',
                kind:'urgent',
                level:'urgent',
                category:isHostPerm?'host_permission_missing':(isSiteDisabled?'site_disabled':'origin_unapproved'),
                title:isSiteDisabled?'日常标签页访问未开启':'需要授权访问目标网站',
                body:(errText||(isSiteDisabled?'请在办公侧栏开启“日常标签页访问（全站访问）”或改用独立工作标签页':'请在扩展面板启用目标网站权限')).slice(0,200),
                meta:isSiteDisabled?'可在办公侧栏开启全站访问，或点击前往授权面板':'点击前往网站授权面板',
                route:bound.route,
                turnToken:bound.token,
                actionPrimary:{label:'去授权面板',op:'open_approval_page',payload:{hash:''}},
                actionSecondary:{label:'查看对话',op:'focus_tab'}
              },sender.tab);
            }else if(receipt.status==='profile_recovery_required'||/^profile_recovery_required\b/.test(errText)){
              void globalThis.geminiOfficeNotify?.dispatch?.({
                dedupKey:'profile-recovery:'+sender.tab.id+':'+bound.token,
                attention:'input_required',
                kind:'urgent',
                level:'urgent',
                category:'profile_recovery_required',
                title:'工作浏览器配置需要恢复',
                body:(errText||'工作浏览器配置文件被占用，请查看对话说明').slice(0,200),
                meta:'点击返回对话查看',
                route:bound.route,
                turnToken:bound.token,
                actionPrimary:{label:'查看对话',op:'focus_tab'}
              },sender.tab);
            }else if(receipt.status==='desktop_stopped'||(receipt.phase==='stopped'&&(receipt.reason==='desktop_stopped'||/desktop_stopped|组合键停止|急停/.test(errText)))){
              void globalThis.geminiOfficeNotify?.dispatch?.({
                dedupKey:'desktop-stopped:'+sender.tab.id,
                attention:'input_required',
                kind:'urgent',
                level:'urgent',
                category:'desktop_stopped',
                title:'桌面操作已急停，等待恢复',
                body:(errText||'已由组合键停止本机桌面操作，如需继续请在控制面板恢复。').slice(0,200),
                meta:'点击打开控制面板恢复',
                route:bound.route,
                turnToken:bound.token,
                actionPrimary:{label:'打开控制面板',op:'open_approval_page',payload:{hash:''}},
                actionSecondary:{label:'查看对话',op:'focus_tab'}
              },sender.tab);
            }
          }
        }
      }
      return result;
    };
    handle().then(respond,e=>respond({ok:false,error:e.message,
      ...(e instanceof HelperTimeout?{error_code:'rpc_timeout',status:'needs_verification'}:{}),
      ...(e?.leaseLost?{leaseLost:true,ownerTabId:e.ownerTabId}:{})}));return true;
  }
  if (message?.type==='gemini-office:text-checkpoint' && source.origin==='https://gemini.google.com' &&
      chatPath.test(message.route)) {
    const key='go-text-turn:'+sender.tab.id+':'+message.route,store=chrome.storage.session;
    const job=(textUpdates.get(key) || Promise.resolve()).catch(()=>{}).then(async()=>{
      await verifiedChatRoute(sender,source,message.route);
      const old=(await store.get(key))[key];
      if(message.operation==='read') return {record:old};
      const r=message.record;
      if(message.operation!=='save' || !r || !/^[\da-f-]{36}$/i.test(r.token) || !/^[\da-f]{64}$/.test(r.hash) ||
          typeof r.rowId!=='string' || r.rowId.length>200 || !Number.isInteger(r.index) || r.index<0 ||
          !Number.isSafeInteger(r.first) || !Number.isSafeInteger(r.at) || r.at<r.first ||
          !Number.isInteger(r.count) || r.count<1 || r.count>8 || !Array.isArray(r.calls) || !r.calls.length || r.calls.length>64 ||
          !r.calls.every(id=>typeof id==='string' && id.length>0 && id.length<=180) ||
          (r.sourceHash!==undefined && !/^[\da-f]{64}$/.test(r.sourceHash)) ||
          (r.contentHash!==undefined && !/^[\da-f]{64}$/.test(r.contentHash)) ||
          !['clicked','uncertain','received','cancelled'].includes(r.phase)) return {ok:false};
      if(old && (old.first>r.first || old.token===r.token &&
          (old.count>r.count || ['received','cancelled'].includes(old.phase)))) return {ok:true};
      await store.set({[key]:{token:r.token,hash:r.hash,rowId:r.rowId,index:r.index,first:r.first,at:r.at,
        count:r.count,calls:r.calls,phase:r.phase,
        ...(r.sourceHash?{sourceHash:r.sourceHash}:{}),
        ...(r.contentHash?{contentHash:r.contentHash}:{})}});
      return {ok:true};
    });
    textUpdates.set(key,job);
    job.then(respond,()=>respond({ok:false})).finally(()=>{if(textUpdates.get(key)===job) textUpdates.delete(key);});
    return true;
  }
  if (message?.type==='gemini-office:window-wait' && source.origin==='https://gemini.google.com') {
    const prefix='go-window-wait:'+sender.tab.id+':', store=chrome.storage.local;
    (async()=>{
      const route=await verifiedChatRoute(sender,source,message.route);
      const active=async()=>{
        const keys=store.getKeys?(await store.getKeys()).filter(k=>k.startsWith('go-window-wait:')):null;
        const entries=Object.entries(await store.get(keys)).filter(([k])=>k.startsWith('go-window-wait:'));
        const expired=entries.filter(([,v])=>!(v?.expires>Date.now())).map(([k])=>k);
        if(expired.length) await store.remove(expired);
        return Object.fromEntries(entries.filter(([,v])=>v?.expires>Date.now()));
      };
      if (message.operation==='list') {
        return {items:Object.entries(await active()).filter(([key,v])=>key.startsWith(prefix) && v.route===route).map(([,v])=>v)};
      }
      if (!/^[a-f0-9]{64}$/.test(message.ticket)) throw Error('窗口请求编号无效');
      const key=prefix+message.ticket, saved=(await store.get(key))[key];
      if (message.operation==='bind') {
        if (!/^[\w-]{1,80}$/.test(message.callId) || !/^[\w-]{1,80}$/.test(message.requestId) || !Number.isSafeInteger(message.hwnd))
          throw Error('原窗口回执不完整');
        if(windowBindings.has(message.ticket)) throw Error('原请求正在核对');
        windowBindings.add(message.ticket);
        try {
          const known=await active();
          if (Object.keys(known).some(k=>k!==key && k.startsWith('go-window-wait:') && k.endsWith(':'+message.ticket)))
            throw Error('原请求属于其他标签');
          const current=known[key];
          if (current && (current.route!==route || current.requestId!==message.requestId || current.hwnd!==message.hwnd ||
              current.callId!==message.callId && !(message.action==='status' && message.manualOnly===true))) throw Error('原请求属于其他回合');
          const original=await nativeOffice({operation:'window_wait_status',ticket:message.ticket,
            request_id:message.requestId,hwnd:message.hwnd});
          if(original?.request_id!==message.requestId || original.hwnd!==message.hwnd ||
              (original.resume_ticket?original.resume_ticket!==message.ticket:!original.phase))
            throw Error('原生回执与当前工具卡不一致');
          const phase=original.phase;
          const manualOnly=message.action==='status' || message.manualOnly===true && original.idle_retry!==true && phase!=='needs_review';
          const idleRetry=original.idle_retry===true && !manualOnly;
          const backgroundPossible=original.background_possible===true && !manualOnly;
          await store.set({[key]:{ticket:message.ticket,route,callId:message.callId,rowId:String(message.rowId || '').slice(0,240),
            requestId:message.requestId,hwnd:message.hwnd,phase,action:message.action,manualOnly,idleRetry,backgroundPossible,expires:Date.now()+7200000}});
          return {ok:true,phase,manualOnly,idleRetry,backgroundPossible};
        } finally {windowBindings.delete(message.ticket);}
      }
      if (!saved || saved.route!==route || !(saved.expires>Date.now())) throw Error('该窗口请求已过期或属于其他会话');
      if (message.operation==='forget') {await store.remove(key);globalThis.geminiOfficeNotify?.dismiss?.('handoff:'+saved.ticket);return {ok:true};}
      const operations={handoff:'window_handoff',status:'window_wait_status',resume:saved.manualOnly?'window_wait_status':'window_background_resume',cancel:'window_wait_cancel'};
      if (!Object.hasOwn(operations,message.operation)) throw Error('未知窗口续作操作');
      let result=await nativeOffice({operation:operations[message.operation],ticket:saved.ticket,issued_ms:message.issued,point:message.point,
        screen_point:message.screenPoint,screen_origin:message.screenOrigin,screen_scale:message.scale,
        request_id:saved.requestId,hwnd:saved.hwnd});
      if (result?.request_id!==saved.requestId || result.hwnd!==saved.hwnd) throw Error(result?.error || '原窗口回执未能核对');
      if (message.operation==='cancel' || result.phase!=='waiting_for_foreground') {
        globalThis.geminiOfficeNotify?.dismiss?.('handoff:'+saved.ticket);
      }
      if(result.phase==='needs_review' && saved.manualOnly && (saved.action==='status' || !saved.action)) {
        const {resume_ticket,...observed}=result;
        result={...observed,phase:'needs_observation',resumable:false,next:'原操作已派发。请用窗口观察核对效果，再继续原任务。'};
      }
      return result;
    })().then(respond,e=>respond({ok:false,error:e.message}));
    return true;
  }
  if (['gemini-office:program-pending','gemini-office:program-wait-ended'].includes(message?.type) && source.origin==='https://gemini.google.com' &&
      sender.documentId && /^[a-zA-Z0-9_-]{8,128}$/.test(message.id)) {
    const tabId=sender.tab.id;
    const waitKey=PROGRAM_WAIT_PREFIX+message.id+':'+tabId;
    (async()=>{
      const prev=(await chrome.storage?.session?.get?.(waitKey).catch(()=>null))?.[waitKey];
      if(message.type==='gemini-office:program-wait-ended'){
        if(prev && prev.documentId===sender.documentId && prev.token===message.token && prev.runId===message.runId){
          await chrome.storage.session.remove(waitKey);
          await hydratePendingProgramApprovals(true);
          syncRunKeepalive();
        }
        return {ok:true};
      }
      if(await globalThis.geminiOfficeReviewGuard?.unattended(tabId,null,message))return {ok:false,suppressed:'unattended'};
      const base=prev && typeof prev==='object' ? prev : {};
      const merged={
        ...base,
        tabId,
        documentId:sender.documentId,
        ...(typeof message.token==='string' && message.token ? {token:message.token} : {}),
        ...(typeof message.runId==='string' && message.runId ? {runId:message.runId} : {}),
        ...(typeof message.route==='string' && message.route ? {route:message.route} : {})
      };
      await chrome.storage.session.set({[waitKey]:merged});
      pendingProgramApprovals.add(message.id);
      syncRunKeepalive();
      return {ok:true};
    })().then(respond,e=>respond({ok:false,error:e.message}));
    return true;
  }
  if (message?.type==='gemini-office:review-page' && source.origin==='https://gemini.google.com' &&
      /^[a-zA-Z0-9_-]{8,128}$/.test(message.id)) {
    (async()=>{
      if(await globalThis.geminiOfficeReviewGuard?.unattended(sender.tab.id))return {ok:false,suppressed:'unattended'};
      await chrome.tabs.create({url:chrome.runtime.getURL('business-site.html#program-'+message.id),openerTabId:sender.tab.id});
      return {ok:true};
    })().then(respond,e=>respond({ok:false,error:e.message}));
    return true;
  }
  if (message?.type==='gemini-office:mode' && source.origin==='https://gemini.google.com' &&
      ['desktop_status','desktop_autonomous','desktop_supervised','desktop_full','desktop_readonly','desktop_parallel','desktop_resume','set_desktop_mode','repair_policy','set_policy_v2'].includes(message.operation)) {
    const isReadOp=message.operation==='desktop_status';
    if (!isReadOp) {
      globalThis.geminiOfficeInvalidateDesktopStatusCache?.();
      globalThis.geminiOfficeDesktopStatusCache=null;
      descriptions.clear();
    }
    const modePayload={
      operation:message.operation==='desktop_supervised'?'set_desktop_mode':message.operation,
      ...(typeof message.mode==='string'&&message.mode?{mode:message.mode}:(message.operation==='desktop_supervised'?{mode:'supervised'}:{})),
      ...(typeof message.autonomous_acknowledged_at==='string'&&message.autonomous_acknowledged_at?{autonomous_acknowledged_at:message.autonomous_acknowledged_at}:{}),
      ...(typeof message.updated_by==='string'&&message.updated_by?{updated_by:message.updated_by}:(!isReadOp?{updated_by:'workspace_panel'}:{})),
      ...(message.overrides&&typeof message.overrides==='object'&&!Array.isArray(message.overrides)?{overrides:message.overrides}:{})
    };
    const sendMode=async()=>{
      let res=await nativeOffice(modePayload);
      if (res && res.ok===false && /未知|unknown|unsupported/i.test(String(res.error||''))) {
        if (modePayload.operation==='set_desktop_mode') {
          const fbOp=modePayload.mode==='autonomous'?'desktop_autonomous':modePayload.mode==='readonly'?'desktop_readonly':'desktop_full';
          res=await nativeOffice({operation:fbOp});
        } else if (modePayload.operation==='repair_policy') {
          res=await nativeOffice({operation:'desktop_full'});
        }
      }
      return res;
    };
    sendMode().then(async res=>{
      if (res?.ok) {
        const snapshot={at:Date.now(),status:res};
        globalThis.geminiOfficeDesktopStatusCache=snapshot;
        if (chrome.storage?.session?.set) {
          void chrome.storage.session.set({goDesktopModeStatus:snapshot}).catch(()=>{});
        }
        if (!isReadOp) {
          const targets=new Set(tabPorts.keys());
          if (chrome.tabs?.query) {
            const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'}).catch(()=>[]);
            for (const t of tabs || []) {
              if (Number.isInteger(t?.id)) targets.add(t.id);
            }
          }
          for (const tabId of targets) void pushToTab(tabId,{type:'gemini-office:mode-changed',status:res,invalidateCatalog:true});
        }
      }
      respond(res);
    },e=>respond({ok:false,error:e.message}));
    return true;
  }
  if (message?.type==='gemini-office:image-owner') {
    if (source.origin!=='https://gemini.google.com') return;
    imageOwner(sender.tab.id,message.previous).then(owner=>respond({owner}),()=>respond({}));
    return true;
  }
  if (message?.type==='gemini-office:quick-office') {
    if (source.origin!=='https://gemini.google.com' || !['lookup','summary'].includes(message.task?.action)) {
      respond({ok:false,error:'请在 Gemini 对话中发送办公请求。'});return true;
    }
    (async()=>{
      let liveRoute='';
      try{liveRoute=await resolveLiveRoute(sender,source);}catch{liveRoute='';}
      if (!liveRoute || !geminiFolderPath.test(liveRoute) || accountScope(source.pathname)!==accountScope(liveRoute)) {
        return {ok:false,error:'请在 Gemini 对话中发送办公请求。'};
      }
      return nativeOffice({...message.task,operation:'quick_office'});
    })().then(respond,()=>respond({ok:false,unavailable:true,error:'本机未返回回执，当前状态无法确认。'}));
    return true;
  }
  if (message?.type==='gemini-office:project-folder') {
    if (source.origin!=='https://gemini.google.com') {
      respond({ok:false,error:'请在 Gemini 对话中选择项目文件夹。'});return true;
    }
    const {operation,path}=message;
    const runFolder=async()=>{
      let liveRoute='';
      try{liveRoute=await resolveLiveRoute(sender,source);}catch{liveRoute='';}
      if (!liveRoute || !geminiFolderPath.test(liveRoute) || accountScope(source.pathname)!==accountScope(liveRoute)) {
        return {ok:false,error:'请在 Gemini 对话中选择项目文件夹。'};
      }
      if (operation==='global_skills') {
        return nativeOffice({operation:'global_skills',path:''})
          .catch(()=>({ok:false,error:'暂时无法读取全局技能。'}));
      }
      const SKILL_SLUG_RE=/^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._-]{0,63}$/;
      if (operation==='save_skill') {
        const skillPathRe=/^(?:(?:~|global)\/)?\.(?:gemini|agents)\/skills\/(?!\.{1,2}\/)[^/\\]+\/SKILL\.md$/;
        const scope=String(message.scope || 'global').trim().toLowerCase();
        const slug=typeof message.slug==='string'?message.slug.trim():'';
        const document=typeof message.document==='string'?message.document.trim():'';
        const hasValidDoc=!!document && skillPathRe.test(document);
        const rawProj=typeof message.project_root==='string' && message.project_root.trim()
          ? message.project_root.trim()
          : (typeof path==='string' && path.trim() && path!=='global' ? path.trim() : '');
        const skillMd=typeof message.skill_md==='string'?message.skill_md:(typeof message.content==='string'?message.content:null);
        if (!['global','project'].includes(scope) || !SKILL_SLUG_RE.test(slug) || slug==='.' || slug==='..' ||
            (message.document!==undefined && message.document!==null && message.document!=='' && !hasValidDoc) ||
            skillMd===null || skillMd.length>262144 || (scope==='project' && (!rawProj || rawProj.length>32767))) {
          return {ok:false,error:'保存技能请求参数无效。'};
        }
        const validateFileMap=(raw,maxCount=24)=>{
          if (raw===undefined || raw===null) return {ok:true,value:undefined};
          if (typeof raw!=='object' || Array.isArray(raw)) return {ok:false};
          const entries=Object.entries(raw);
          if (entries.length>maxCount) return {ok:false};
          const out={};
          let total=0;
          for (const [k,v] of entries) {
            if (typeof k!=='string' || !k || k.length>256 || k.startsWith('/') || k.startsWith('\\') ||
                /^[a-zA-Z]:/.test(k) || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(k) || typeof v!=='string' || v.length>262144) {
              return {ok:false};
            }
            total+=v.length;
            if (total>524288) return {ok:false};
            out[k]=v;
          }
          return {ok:true,value:out};
        };
        const filesCheck=validateFileMap(message.files);
        const scriptsCheck=validateFileMap(message.scripts);
        const refsCheck=validateFileMap(message.references);
        if (!filesCheck.ok || !scriptsCheck.ok || !refsCheck.ok) {
          return {ok:false,error:'技能附件参数无效。'};
        }
        const payload={
          operation:'save_skill',
          scope,
          slug,
          ...(hasValidDoc?{document}:{}),
          path:scope==='project'?rawProj:'',
          ...(rawProj?{project_root:rawProj}:{}),
          ...(typeof message.skill_md==='string'?{skill_md:message.skill_md}:{}),
          ...(typeof message.content==='string'?{content:message.content}:{}),
          ...(filesCheck.value!==undefined?{files:filesCheck.value}:{}),
          ...(scriptsCheck.value!==undefined?{scripts:scriptsCheck.value}:{}),
          ...(refsCheck.value!==undefined?{references:refsCheck.value}:{})
        };
        return nativeOffice(payload)
          .catch(()=>({ok:false,error:'无法保存技能，请检查文件夹权限后重试。'}));
      }
      if (operation==='delete_skill') {
        const skillPathRe=/^(?:(?:~|global)\/)?\.(?:gemini|agents)\/skills\/(?!\.{1,2}\/)[^/\\]+\/SKILL\.md$/;
        const rawScope=message.scope===undefined || message.scope===null?'':String(message.scope).trim().toLowerCase();
        const slug=typeof message.slug==='string'?message.slug.trim():'';
        const document=typeof message.document==='string'?message.document.trim():'';
        const rawProj=typeof message.project_root==='string' && message.project_root.trim()
          ? message.project_root.trim()
          : (typeof path==='string' && path.trim() && path!=='global' ? path.trim() : '');
        const hasValidDoc=!!document && skillPathRe.test(document);
        const hasValidSlug=!!slug && SKILL_SLUG_RE.test(slug) && slug!=='.' && slug!=='..';
        const scope=rawScope || (hasValidDoc && /^(?:~|global)\//.test(document)?'global':(rawProj?'project':'global'));
        if (!['global','project'].includes(scope) || (!hasValidSlug && !hasValidDoc) ||
            (document && !hasValidDoc) || (slug && !hasValidSlug) ||
            (scope==='project' && (!rawProj || rawProj.length>32767))) {
          return {ok:false,error:'删除技能请求参数无效。'};
        }
        const payload={
          operation:'delete_skill',
          scope,
          path:scope==='project'?rawProj:'',
          ...(rawProj?{project_root:rawProj}:{}),
          ...(hasValidSlug?{slug}:{}),
          ...(hasValidDoc?{document}:{})
        };
        return nativeOffice(payload)
          .catch(()=>({ok:false,error:'无法删除技能，请检查文件夹权限后重试。'}));
      }
      if (operation==='skill_library') {
        const {key,query='',offset=0,document,revision}=message;
        const skillPathRe=/^(?:(?:~|global)\/)?\.(?:gemini|agents)\/skills\/(?!\.{1,2}\/)[^/\\]+\/SKILL\.md$/;
        const globalOnly=(!path || path==='global') && (document===undefined || /^(?:~|global)\//.test(document));
        if ((!globalOnly && (typeof path!=='string' || !path.trim() || path.length>32767)) ||
            (key!==undefined && key!=='' && !/^[a-f0-9]{64}$/.test(key)) ||
            (!globalOnly && !/^[a-f0-9]{64}$/.test(key||'')) ||
            !Number.isInteger(offset) || offset<0 || offset>10000000 || typeof query!=='string' || query.length>256 ||
            (document!==undefined && (typeof document!=='string' || !skillPathRe.test(document)))) {
          return {ok:false,error:'项目技能请求无效。'};
        }
        const page=document===undefined?{query,...(message.include_global===false?{include_global:false}:{})}:{document,revision};
        return nativeOffice({operation,path:globalOnly?'':path,...(key?{key}:{}),offset,...page})
          .catch(()=>({ok:false,error:'无法读取项目技能，请检查文件夹后重试。'}));
      }
      if (operation==='named_inputs') {
        const files=message.files;
        if (typeof path!=='string' || !Array.isArray(files) || !files.length || files.length>12 ||
            !files.every(s=>typeof s==='string' && s.length<=2048)) return {ok:false};
        const outputs=message.outputs || [];
        if (!Array.isArray(outputs) || outputs.length>12 || !outputs.every(s=>files.includes(s))) return {ok:false};
        return nativeOffice({operation,path,named_inputs:files,named_outputs:outputs}).catch(()=>({ok:false}));
      }
      if (operation==='skill_documents') {
        const refs=message.documents;
        const skillPathRe=/^(?:(?:~|global)\/)?\.(?:gemini|agents)\/skills\/(?!\.{1,2}\/)[^/\\]+\/SKILL\.md$/;
        const allGlobal=Array.isArray(refs) && refs.length>0 && refs.every(ref=>typeof ref==='string' && /^(?:~|global)\//.test(ref));
        if ((!allGlobal && (typeof path!=='string' || !path.trim() || path.length>32767)) ||
            !Array.isArray(refs) || !refs.length || refs.length>8 ||
            !refs.every(ref=>typeof ref==='string' && skillPathRe.test(ref))) {
          return {ok:false,error:'项目技能路径无效。'};
        }
        return nativeOffice({operation,path:allGlobal && (!path || path==='global')?'':path,documents:refs})
          .catch(()=>({ok:false,error:'暂时无法读取项目技能。'}));
      }
      if (operation==='remove_link' && (typeof message.linked!=='string' || !message.linked.trim() || message.linked.length>32767)) {
        return {ok:false,error:'请选择要移除的协作文件夹。'};
      }
      if (!['choose','choose_bind'].includes(operation) && !(['describe','bind','choose_link','remove_link'].includes(operation) && typeof path==='string' && path.trim() && path.length<=32767)) {
        return {ok:false,error:'项目文件夹请求无效。'};
      }
      return nativeFolder(operation,path,liveRoute.match(/^\/u\/\d+/)?.[0] || '',message.refresh===true,message.linked)
        .catch(()=>({ok:false,error:'无法连接本机文件夹服务。请检查扩展是否已更新并启用本机通信。'}));
    };
    runFolder().then(respond,()=>respond({ok:false,error:'无法连接本机文件夹服务。请检查扩展是否已更新并启用本机通信。'}));
    return true;
  }
  if (message?.type==='gemini-office:new-project-chat') {
    openProjectChat(source,message.project,sender.tab.windowId).then(respond,()=>respond({ok:false}));
    return true;
  }
  if ((message?.type==='gemini-office:cua-hud' || message?.type==='gemini-office:cua_hud') && source.origin==='https://gemini.google.com') {
    const action=String(message.action||'status').trim().toLowerCase();
    if(!['keepalive','release','status'].includes(action)) {respond({ok:false,error:'未知 cua_hud 操作'});return true;}
    (async()=>{
      await hydrateTabHudSessions();
      let liveRoute=source.pathname;
      if(!(typeof message.session_key==='string'&&message.session_key.trim()&&message.session_key.length<=200)&&!tabHudSessions.has(sender.tab.id)){
        try{liveRoute=await resolveLiveRoute(sender,source);}catch{liveRoute=source.pathname;}
      }
      const browserInstance=await resolveScopedBrowserInstance();
      const sessionKey=(typeof message.session_key==='string'&&message.session_key.trim()&&message.session_key.length<=200)
        ? message.session_key.trim()
        : (tabHudSessions.get(sender.tab.id)||scopedRouteOrTabSessionKey(liveRoute,sender.tab.id,browserInstance));
      if(action==='keepalive')setTabHudSession(sender.tab.id,sessionKey);
      else if(action==='release')deleteTabHudSession(sender.tab.id);
      return nativeOffice({
        operation:'cua_hud',
        action,
        session_key:sessionKey,
        chat_tab_id:sender.tab.id,
        tabId:sender.tab.id,
        ...(browserInstance?{browser_instance:browserInstance}:{}),
        ...(Number.isSafeInteger(message.target_hwnd)?{target_hwnd:message.target_hwnd}:{}),
        ...(typeof message.reason==='string'&&message.reason?{reason:message.reason.slice(0,80)}:{})
      });
    })().then(respond,()=>respond({ok:false,visible:false}));
    return true;
  }
  if (message?.type==='gemini-office:open-control-panel' && source.origin==='https://gemini.google.com') {
    const hash=typeof message.hash==='string'&&/^#[\w-]{1,80}$/.test(message.hash)?message.hash:'';
    chrome.tabs.create({url:chrome.runtime.getURL('business-site.html'+hash),openerTabId:sender.tab.id})
      .then(()=>respond({ok:true}),e=>respond({ok:false,error:e.message}));
    return true;
  }
  if (message?.type==='gemini-office:open-card-studio' && source.origin==='https://gemini.google.com') {
    const params=new URLSearchParams();
    if (typeof message.project_root==='string' && message.project_root.trim() && message.project_root.length<=4096) {
      params.set('project_root',message.project_root.trim());
    }
    if (typeof message.source_dir==='string' && message.source_dir.trim() && message.source_dir.length<=4096) {
      params.set('source_dir',message.source_dir.trim());
    }
    const qs=params.toString();
    const baseUrl=chrome.runtime.getURL('card-studio.html');
    const targetUrl=qs?(baseUrl+'?'+qs):baseUrl;
    (async()=>{
      if (chrome.tabs?.query && chrome.tabs?.update) {
        const tabs=await chrome.tabs.query({url:baseUrl+'*'}).catch(()=>[]);
        const hit=Array.isArray(tabs)?tabs.find(t=>Number.isInteger(t?.id)):null;
        if (hit) {
          await chrome.tabs.update(hit.id,{active:true,...(qs?{url:targetUrl}:{})});
          if (Number.isInteger(hit.windowId) && chrome.windows?.update) {
            await chrome.windows.update(hit.windowId,{focused:true}).catch(()=>{});
          }
          return {ok:true,reused:true,tab_id:hit.id};
        }
      }
      const created=await chrome.tabs.create({url:targetUrl,openerTabId:sender.tab.id});
      return {ok:true,reused:false,tab_id:created?.id??null};
    })().then(respond,e=>respond({ok:false,error:e.message}));
    return true;
  }
  if (message?.type==='gemini-office:inline-approve-program' && source.origin==='https://gemini.google.com' &&
      /^[a-f0-9]{64}$/.test(String(message.id||''))) {
    (async()=>{
      const result=await nativeOffice({
        operation:'approve_program',
        approval_id:message.id,
        remember:message.remember===true,
        trust_project:message.trust_project===true
      });
      if (result?.ok || ['denied','cancelled','expired'].includes(result?.resume?.phase)) {
        const executing=globalThis.GeminiOfficeProtocol.awaitingApprovedResult(result);
        if(!executing)pendingProgramApprovals.delete(message.id);
        globalThis.geminiOfficeNotify?.dismiss?.('program:'+message.id);
        const prefix=PROGRAM_WAIT_PREFIX+message.id+':';
        if (chrome.storage?.session?.get) {
          for (const [key,binding] of Object.entries((await chrome.storage.session.get(null).catch(()=>({})))||{})) {
            if (!key.startsWith(prefix)) continue;
            try {
              if (result.resume || executing) {
                const opts=binding.documentId?{documentId:binding.documentId}:undefined;
                const receipt=executing?{...(result.resume||{}),awaiting_approved_result:true}:result.resume;
                await chrome.tabs.sendMessage(binding.tabId,{type:'gemini-office:program-result',id:message.id,result:receipt},opts);
              }
            } catch {} finally {if(!executing)await chrome.storage.session.remove?.(key)?.catch?.(()=>{});}
          }
        }
        syncRunKeepalive();
      }
      return result;
    })().then(respond,e=>respond({ok:false,error:String(e?.message||e)}));
    return true;
  }
  if (message?.type==='gemini-office:ide-local-call' && source.origin==='https://gemini.google.com') {
    const allowedIdeTools=new Set([
      'office.git','office.code_context','office.files','office.open_output',
      'office.plan','office.project_context','office.exec_pty','office.write_stdin'
    ]);
    const toolName=String(message.name||'').trim();
    if (!allowedIdeTools.has(toolName)) {
      respond({ok:false,error:'快捷调用不支持该工具'});
      return true;
    }
    if (toolName==='office.exec_pty') {
      const ptyAct=String(message.args?.action||'').trim().toLowerCase();
      if (!['list','status','logs','stop'].includes(ptyAct) || message.args?.command) {
        respond({ok:false,error:'终端面板仅允许查看状态、读取输出与终止会话'});
        return true;
      }
    }
    (async () => {
      let liveRoute=source.pathname;
      try { liveRoute=await resolveLiveRoute(sender,source); } catch { liveRoute=source.pathname; }
      let scope={};
      try { scope=await toolScope(liveRoute); } catch { scope={}; }
      let chatSessionId='';
      try {
        const browserInstance=await resolveScopedBrowserInstance();
        chatSessionId=scopedRouteOrTabSessionKey(liveRoute,sender.tab?.id,browserInstance);
      } catch {}
      const raw=await decodeChunkedNativeReply(await nativeOffice({
        operation:'native_call',
        ide_view:true,
        chat_route:liveRoute,
        name:toolName,
        arguments:(message.args && typeof message.args==='object') ? message.args : {},
        ...(scope?.key ? {project_binding:scope.key,binding_ticket:scope.ticket} : {}),
        ...(sender.tab?.id!=null ? {tabId:sender.tab.id,chat_tab_id:sender.tab.id} : {}),
        ...(chatSessionId ? {chatSessionId,chat_session_id:chatSessionId} : {}),
        chunk_encoding:'utf8'
      },signal),signal);
      if (!raw || typeof raw!=='object') return {ok:false,error:'本机工具暂不可用'};
      const isErr=raw.ok===false || raw.isError===true || raw.result?.isError===true;
      const contentText=Array.isArray(raw.result?.content)
        ? raw.result.content.find(c=>typeof c?.text==='string')?.text
        : (Array.isArray(raw.content)
          ? (raw.content.find(c=>typeof c?.text==='string')?.text || (typeof raw.content[0]==='string' ? raw.content[0] : ''))
          : (typeof raw.text==='string' ? raw.text : ''));
      if (contentText) {
        try {
          const parsed=JSON.parse(contentText);
          if (parsed && typeof parsed==='object') {
            return (isErr && parsed.ok!==false) ? {...parsed,ok:false,error:parsed.error || contentText} : parsed;
          }
        } catch {
          return isErr ? {ok:false,error:contentText,text:contentText} : {ok:true,text:contentText};
        }
      }
      if (isErr) return {ok:false,error:String(raw.error || raw.result?.error || '操作被策略拒绝或执行失败')};
      if (raw.result && typeof raw.result==='object') return raw.result;
      return raw;
    })().then(respond,e=>respond({ok:false,error:String(e?.message||e)}));
    return true;
  }
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>handleRelayMessage(message,sender,respond));

async function openProjectChat(source,project,windowId) {
    if (source.origin!=='https://gemini.google.com' || typeof project!=='string') return {ok:false};
    const projectKey='gemini-office:project:'+project;
    if (!(await chrome.storage.local.get(projectKey))[projectKey]) return {ok:false};
    const account=source.pathname.match(/^\/u\/\d+/)?.[0] || '';
    const token=crypto.randomUUID();
    const key='gemini-office:draft:'+token;
    await chrome.storage.local.set({[key]:{project,account,until:Date.now()+3600000}});
    try {
      await chrome.tabs.create({windowId,url:source.origin+account+'/app#local-project='+token});
      return {ok:true};
    } catch (error) {await chrome.storage.local.remove(key);throw error;}
}
