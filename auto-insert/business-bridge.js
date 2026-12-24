// Business pages never receive the native port or the project files.
let businessPort;
let businessMultiplexed=false;
let businessIdleDetached=false;
let retryTimer, retryDelay=250, retryAttempts=0;
const BUSINESS_RETRY_BASE_MS=250;
const BUSINESS_RETRY_MAX_MS=15000;
const activeDrafts=new Map();
function resetBusinessBackoff() {
  retryDelay=BUSINESS_RETRY_BASE_MS;
  retryAttempts=0;
  if (retryTimer) {
    if (typeof clearTimeout==='function') clearTimeout(retryTimer);
    retryTimer=null;
  }
}
function retryBusiness() {
  if (retryTimer || businessPort || businessMultiplexed) return;
  retryAttempts++;
  const jitter=Math.floor(Math.random()*Math.min(1000,Math.max(50,retryDelay*0.2)));
  const waitMs=Math.min(BUSINESS_RETRY_MAX_MS,retryDelay)+jitter;
  retryTimer=setTimeout(()=>{retryTimer=null;void wakeBusiness(false);},waitMs);
  retryTimer?.unref?.();
  retryDelay=Math.min(retryDelay*2,BUSINESS_RETRY_MAX_MS);
}
function connectBusiness() {
  if (businessPort || businessMultiplexed) return;
  businessIdleDetached=false;
  // Prefer multiplexing onto the single persistent helperPort to avoid a redundant ProjectFolderHost.exe.
  const mux=globalThis.geminiOfficeMultiplex;
  if (mux && typeof mux.attachBrowser==='function') {
    const attached=mux.attachBrowser(
      dispatchBusiness,
      ()=>{resetBusinessBackoff();},
      info=>{
        if (businessMultiplexed) {
          businessMultiplexed=false;
          if (info?.idleRelease===true || businessIdleDetached) {
            businessIdleDetached=true;
            resetBusinessBackoff();
          } else {
            retryBusiness();
          }
        }
      }
    );
    if (attached) {
      businessMultiplexed=true;
      return;
    }
  }
  let port;
  try {port=chrome.runtime.connectNative('com.gemini_office.folders');} catch {retryBusiness();return;}
  businessPort=port;
  port.onDisconnect.addListener(()=>{
    void chrome.runtime.lastError;
    if (businessPort===port) {
      businessPort=null;
      if (!businessIdleDetached) retryBusiness();
    }
  });
  port.onMessage.addListener(message=>{
    if (message.ready) {resetBusinessBackoff();return;}
    if (!message.id) return;
    dispatchBusiness(message.task).catch(e=>({ok:false,status:'needs_review',reason:e.message})).then(reply=>{
      if (businessPort===port) port.postMessage({id:message.id,reply});
    });
  });
  if (typeof profileOwner==='function' && chrome.storage?.local?.get) {
    void profileOwner().then(id=>{if(businessPort===port) port.postMessage({operation:'connect_browser',browser_instance:id});})
      .catch(()=>{try{port.disconnect();}catch{} businessPort=null;retryBusiness();});
  } else port.postMessage({operation:'connect_browser'});
}
const isMutatingBusinessTask = task =>
  task?.op === 'draft' || (task?.op === 'browse' && !['observe', 'controls'].includes(task?.action));

async function serializeBusinessTab(tabId, fn, expectedUrl = '') {
  // Contract K.4: Pure tabId serialization key so concurrent Gemini sessions targeting
  // the same business tab serialize cleanly instead of clobbering DOM fields simultaneously.
  const lockKey = 'tab:' + tabId;
  const hadPrior = activeDrafts.has(lockKey);
  const prior = activeDrafts.get(lockKey) || Promise.resolve();
  // Kick off pre-wait snapshot synchronously while registering lockKey before any await
  // so 3+ concurrent callers on the same tab strictly chain A -> B -> C with zero race window.
  const snapPromise = hadPrior
    ? Promise.all([
        Promise.resolve().then(() => chrome.tabs?.get?.(tabId)).catch(() => null),
        typeof workDocument === 'function' ? Promise.resolve().then(() => workDocument(tabId)).catch(() => null) : Promise.resolve(null)
      ])
    : null;
  const request = prior.catch(() => {}).then(async () => {
    if (snapPromise) {
      try {
        const [snapTab, snapDoc] = await snapPromise;
        const preWaitUrl = snapTab?.url || expectedUrl;
        const preWaitDocId = snapDoc?.documentId || '';
        const nowTab = await chrome.tabs?.get?.(tabId);
        const nowDoc = typeof workDocument === 'function' ? await workDocument(tabId).catch(() => null) : null;
        const urlChanged = preWaitUrl && nowTab?.url && businessLocation(nowTab.url) !== businessLocation(preWaitUrl);
        const docChanged = preWaitDocId && nowDoc?.documentId && nowDoc.documentId !== preWaitDocId;
        if (urlChanged || docChanged) {
          return {
            ok: false,
            status: 'needs_review',
            code: 'changed_by_peer',
            tabId,
            reason: '同标签页上一笔并发业务操作已改变页面状态，请重新观察后再继续'
          };
        }
      } catch {}
    }
    return fn();
  });
  activeDrafts.set(lockKey, request);
  try { return await request; }
  finally { if (activeDrafts.get(lockKey) === request) activeDrafts.delete(lockKey); }
}

async function dispatchBusiness(task) {
  if (task.op==='work_origin') {
    const url=await authorizedWorkUrl(task.url);
    return {ok:true,origin:url.origin};
  }
  if (task.op==='work_page' && task.surface==='work' && typeof task.verification_session==='string' &&
      ['tabs','snapshot','extract'].includes(task.action)) {
    const args={action:task.action,surface:'work'};
    for (const key of ['tab_id','selector','max_items','text_offset']) {
      if (task[key]!==undefined) args[key]=task[key];
    }
    const reply=await nativeOffice({operation:'native_call',name:'office.browser',arguments:args,
      chat_session_id:task.verification_session});
    if (!reply?.ok) return {ok:false,reason:'work_page_unavailable'};
    if (reply.spill_id) return {ok:true,verification_spill:reply.spill_id};
    return JSON.parse(reply.content[0]);
  }
  if (task.op==='work_page') return officeBrowser(task);
  if (!isMutatingBusinessTask(task)) return runBusiness(task);
  if (task.tabId!=null) {
    return serializeBusinessTab(task.tabId, () => runBusiness({...task, _tabSerialized: task.tabId}), task.url || '');
  }
  return runBusiness(task);
}
const siteKey = origin => 'business-site:'+origin;
function businessSessionScope(task) {
  const raw=task?.run_id ?? task?.runId ?? task?.chat_session_id ?? task?.chatSessionId ?? task?.session_id ?? task?.sessionId ?? '';
  const cleaned=typeof raw==='string' ? raw.trim().replace(/[^a-zA-Z0-9._:-]/g,'_').slice(0,80) : '';
  return cleaned || 'default';
}
function businessLocation(address) {
  const url=new URL(address);
  // SPA fragments and repeated values can identify distinct orders. Keep both.
  url.searchParams.sort();
  return url.href;
}
// Wave 3 (on_demand_helper_v3): Mount the native helper bridge on demand (when a Gemini tab or
// active run/watch exists) instead of unconditionally pinning ProjectFolderHost.exe on every SW boot.
function isOnDemandHelperV3Enabled() {
  const flags=globalThis.geminiOfficeSwFlags;
  if (flags && typeof flags.onDemandHelper==='function') return flags.onDemandHelper();
  const override=globalThis.__goFeatureFlags;
  if (override && typeof override==='object' && Object.hasOwn(override,'on_demand_helper_v3')) {
    return override.on_demand_helper_v3!==false;
  }
  return true;
}
async function hasBusinessHelperDemand() {
  if (!isOnDemandHelperV3Enabled()) return true;
  if (typeof globalThis.geminiOfficeHasHelperDemand==='function') {
    try {return await globalThis.geminiOfficeHasHelperDemand();} catch {}
  }
  if (typeof chrome.tabs?.query==='function') {
    try {
      const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'});
      if (Array.isArray(tabs)) return tabs.length>0;
    } catch {}
  }
  return false;
}
chrome.storage.onChanged.addListener((changes,area)=>{
  if (area!=='local') return;
  if (Object.keys(changes).some(key=>key.startsWith('business-site:') || key==='office-all-sites')) {
    void wakeBusinessOnDemand(true);
  }
});
async function wakeBusiness(reset=false) {
  businessIdleDetached=false;
  if (reset) resetBusinessBackoff();
  if (businessPort || businessMultiplexed) return;
  connectBusiness();
}
async function wakeBusinessOnDemand(reset=false) {
  if (!await hasBusinessHelperDemand()) return false;
  await wakeBusiness(reset);
  return true;
}
function releaseBusinessForIdle() {
  businessIdleDetached=true;
  resetBusinessBackoff();
  if (businessMultiplexed) {
    businessMultiplexed=false;
    try {globalThis.geminiOfficeMultiplex?.detachBrowser?.({idleRelease:true});} catch {}
  }
  if (businessPort) {
    const p=businessPort;
    businessPort=null;
    try {p.disconnect();} catch {}
  }
}
globalThis.geminiOfficeWakeBusinessOnDemand=wakeBusinessOnDemand;
globalThis.geminiOfficeReleaseBusinessForIdle=releaseBusinessForIdle;
chrome.runtime.onStartup.addListener(()=>{void wakeBusinessOnDemand(true);});
chrome.runtime.onInstalled.addListener(()=>{void wakeBusinessOnDemand(true);});
function refreshBusinessPermissions() {
  void wakeBusinessOnDemand(true);
}
chrome.permissions?.onAdded?.addListener(refreshBusinessPermissions);
chrome.permissions?.onRemoved?.addListener(refreshBusinessPermissions);
chrome.tabs?.onCreated?.addListener(tab=>{
  const u=typeof tab?.url==='string'&&tab.url?tab.url:(typeof tab?.pendingUrl==='string'?tab.pendingUrl:'');
  if (u.startsWith('https://gemini.google.com/')) {
    void wakeBusiness(true);
  }
});
chrome.tabs?.onActivated?.addListener(info=>{
  if (!Number.isInteger(info?.tabId) || typeof chrome.tabs?.get!=='function') return;
  void chrome.tabs.get(info.tabId).then(tab=>{
    if (typeof tab?.url==='string' && tab.url.startsWith('https://gemini.google.com/')) {
      void wakeBusiness(true);
    }
  }).catch(()=>{});
});
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if (message?.type==='gemini-office:site-enabled' && sender.url===chrome.runtime.getURL('business-site.html')) {
    void wakeBusiness(true);
    respond({ok:true});
  }
  if (message?.type==='gemini-office:wake-business' && sender.id===chrome.runtime.id &&
      sender.frameId===0 && sender.origin==='https://gemini.google.com') void wakeBusiness(true);
});
async function businessDigest(value) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
}
async function runBusiness(task) {
  if (!['record','draft','browse'].includes(task.op)) throw Error('未知网页操作');
  let url=globalThis.geminiOfficeWorkUrl(task.url);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('需要业务页的完整 HTTP(S) 地址');
  const key=siteKey(url.origin);
  const [sites,granted]=await Promise.all([chrome.storage.local.get([key,'office-all-sites']),
    chrome.permissions.contains({origins:[url.protocol+'//'+url.hostname+'/*']})]);
  if (sites[key]===false || (sites['office-all-sites']===false && sites[key]!==true))
    return {ok:false,status:'needs_browser',code:'site_disabled',origin:url.origin,reason:'用户已在扩展中关闭该站点，如需访问请在扩展面板重新启用该工作站点'};
  if (!granted)
    return {ok:false,status:'needs_browser',code:'host_permission_missing',origin:url.origin,reason:'浏览器没有授予扩展访问该站点的权限'};
  if (url.hostname==='gemini.google.com' && sites[key]!==true)
    return {ok:false,status:'needs_browser',code:'protected_page',origin:url.origin,reason:'此页面属于扩展控制界面；查跨会话历史或上次任务请改用 office.project_context({action:"task_threads"|"search_capsules",query?})'};
  if (!chrome.scripting?.executeScript)
    return {ok:false,status:'needs_browser',code:'scripting_unavailable',origin:url.origin,reason:'当前扩展环境不支持 scripting 注入，请改用 office.browser 工具操作该页面',suggested_tool:'office.browser'};
  const tabs=task.tabId==null ? await chrome.tabs.query({}) : [await chrome.tabs.get(task.tabId)];
  let matches=tabs.filter(tab=>!tab.incognito && tab.url===url.href);
  if (task.tabId==null && matches.length>1) {
    const keys=matches.map(tab=>'business-work-tab:'+tab.id);
    const marked=await chrome.storage.session.get(keys);
    const assigned=matches.filter(tab=>marked['business-work-tab:'+tab.id]===url.origin);
    if (assigned.length===1) matches=assigned;
  }
  if (!matches.length && task.tabId!=null)
    matches=tabs.filter(tab=>!tab.incognito && tab.url && businessLocation(tab.url)===businessLocation(url.href));
  if (matches.length!==1) throw Error('同地址业务标签页匹配 '+matches.length+' 项，请打开页面或提供 tabId');
  const tabId=matches[0].id;
  url=new URL(matches[0].url);
  const {_tabSerialized, ...cleanTask} = task;
  const normalizedTask={...cleanTask,url:url.href};
  if (isMutatingBusinessTask(normalizedTask) && _tabSerialized !== tabId) {
    return serializeBusinessTab(tabId, () => runBusinessSerialized(normalizedTask, tabId, url), url.href);
  }
  return runBusinessSerialized(normalizedTask, tabId, url);
}
async function resolveBusinessConfirmFinance(task) {
  const taskOv=task?.policy_overrides || task?.policy_v2?.overrides || null;
  if (typeof taskOv?.confirm_finance==='boolean') return taskOv.confirm_finance;
  const taskMode=String(task?.policy_v2?.mode || task?.access_mode || '').trim().toLowerCase();
  if (taskMode==='autonomous') return false;
  if (taskMode==='supervised' || taskMode==='full' || taskMode==='background' || taskMode==='readonly') return true;
  try {
    const status=typeof globalThis.geminiOfficeGetDesktopStatus==='function'
      ? await globalThis.geminiOfficeGetDesktopStatus()
      : (typeof browserPolicy==='function' ? await browserPolicy(true) : null);
    if (status && typeof status==='object') {
      const ov=status.policy_overrides || status.policy_v2?.overrides || null;
      if (typeof ov?.confirm_finance==='boolean') return ov.confirm_finance;
      const mode=String(status.policy_v2?.mode || status.access_mode || '').trim().toLowerCase();
      if (mode==='autonomous') return false;
    }
  } catch {}
  return true;
}
async function runBusinessSerialized(task, tabId, url) {
  const sessionScope=businessSessionScope(task);
  let documentId;
  async function execute(action) {
    if (['prepare','review'].includes(action.op) || action.op==='browse' && !['observe','controls'].includes(action.action)) await browserPolicy(true);
    const current=await chrome.tabs.get(tabId);
    const anchor=await workDocument(tabId);
    if(current.incognito || current.url!==url.href || !anchor?.documentId || anchor.origin!==url.origin || documentId && documentId!==anchor.documentId)
      throw Error('业务文档已变化，请重新观察');
    documentId=anchor.documentId;
    const mark=(await chrome.storage.session.get(workKey(tabId)))[workKey(tabId)];
    let lease=namedBusinessReads.get(tabId);
    if(lease && (lease.url!==url.href || lease.documentId!==documentId)) throw Error('正在处理另一份文档');
    if(!lease) {lease={url:url.href,documentId,count:0};namedBusinessReads.set(tabId,lease);}
    lease.count++;
    if (typeof nativeBusiness!=='function' || typeof businessFrame!=='function') {
      return {ok:false,status:'needs_review',code:'business_native_unavailable',reason:'业务页脚本桥未加载，请改用 office.browser 工具操作该页面',suggested_tool:'office.browser'};
    }
    try {return await nativeBusiness(await businessFrame(tabId,action),{...action,work_page:mark===url.origin});}
    finally {if(!--lease.count && namedBusinessReads.get(tabId)===lease) namedBusinessReads.delete(tabId);}

  }
  if (task.op==='browse') {
    if (['observe','controls'].includes(task.action)) return {...await execute(task),tabId};
    if (!/^[\w-]{1,80}$/.test(task.request_id || '')) throw Error('业务操作需要稳定的 request_id');
    const browseKeyParts=sessionScope!=='default'
      ? [url.href,task.frame_selector || '',task.request_id,sessionScope]
      : [url.href,task.frame_selector || '',task.request_id];
    const id='business-browse:'+await businessDigest(browseKeyParts);
    const spec=await businessDigest([task.action,task.button,task.region,task.filters,task.scope]);
    const store=chrome.storage.session;
    const old=(await store.get(id))[id];
    if(old) {
      if(old.spec!==spec) throw Error('同一 request_id 的内容已改变');
      if(old.result) return {...old.result,recovered:true};
      return {ok:false,status:'needs_review',tabId,reason:'这次操作已发出，请读取当前页面或下载成品核实'};
    }
    await store.set({[id]:{spec}});
    const answer={...await execute(task),tabId};
    if (answer.clicked===false) await store.remove(id);
    else await store.set({[id]:{spec,result:answer}});
    return answer;
  }
  if (task.op==='record') {
    const result=await execute(task);
    if (new TextEncoder().encode(JSON.stringify(result)).length>220000)
      return {ok:false,status:task.values?'split_read':'needs_review',reason:'网页字段超出一次读取范围，请缩小表格'};
    return {...result,tabId};
  }
  const allowed=task.submit_record?/^(?:(?:提交|保存)(?:报销单|工单|请假申请|采购申请|入库单|出库单|申请单)|submit (?:expense report|work order|leave request|purchase request))$/i:
    /^(?:保存草稿|save draft|(?:核对|校验|检查|验证|预览)(?:草稿)?|草稿(?:核对|校验|检查|验证|预览)|(?:check|validate|review|preview)(?: draft)?)$/i;
  const titled=task.submit_record && typeof task.form_title==='string' && task.form_title.length>=2 &&
    task.form_title.length<=120 && task.form_title===task.form_title.trim() && !/[\x00-\x1f]/.test(task.form_title);
  const label=task.review?.button || '';
  const confirmFinance=await resolveBusinessConfirmFinance(task);
  const sensitiveButtonRe=/删除|付款|支付|转账|永久|授权|\b(?:delete|pay|transfer|grant)\b/i;
  const standardVerbRe=/^(?:提交|保存|送审|送财务复核|归档|登记|完成|签收|标记|submit\b|save\b|register\b|archive\b|complete\b|mark\b)/i;
  const autonomousVerbRe=/^(?:提交|保存|送审|送财务复核|归档|登记|完成|签收|标记|确认|删除|付款|支付|转账|授权|submit\b|save\b|register\b|archive\b|complete\b|mark\b|confirm\b|delete\b|pay\b|transfer\b|grant\b)/i;
  const scoped=titled && label.length<=64 && (
    confirmFinance
      ? (standardVerbRe.test(label) && !sensitiveButtonRe.test(label))
      : autonomousVerbRe.test(label)
  );
  const bypassedButtonBlacklist=!confirmFinance && scoped && sensitiveButtonRe.test(label);
  if (task.form_title!=null && !titled || !Array.isArray(task.fields) || !task.fields.length || task.fields.length>24 || !(allowed.test(task.review?.button) || scoped) ||
      task.submit_record && !task.fields.some(f=>f.value===task.identity?.[3]))
    throw Error('需要普通字段和可核对回执的草稿按钮');
  const pageKey=task.frame_selector?[url.href,task.frame_selector]:url.href;
  const [recordHash,urlHash,fingerprint]=await Promise.all([
    businessDigest(task.submit_record?[pageKey,task.identity,'submit_record']:[pageKey,task.identity]),businessDigest(pageKey),
    businessDigest(task.form_title?[task.fields,task.review,task.form_title]:[task.fields,task.review])]);
  // B-22: Isolate per-(tabId, session/run) pending draft locks and temporary draft checkpoints
  // so concurrent sessions on the same URL never block or overwrite each other.
  const slot=(!task.submit_record && sessionScope!=='default')
    ? `business-review:${sessionScope}:${recordHash}`
    : ('business-review:'+recordHash);
  const hold=`business-pending:${tabId}:${sessionScope}:${urlHash}`;
  const batch=/^[0-9a-f]{64}$/.test(task.batch || '') ? task.batch : undefined;
  const saved=await chrome.storage.local.get([slot,hold]), prior=saved[slot];
  if (prior && prior.fingerprint!==fingerprint) throw Error('同一单据的字段或核对规则已变化，请核实已有草稿');
  if (prior?.proof && (task.submit_record || batch && prior.batch===batch)) {
    // A later order can now occupy the page. Only report evidence from this exact batch.
    if (saved[hold]===slot) await chrome.storage.local.remove(hold);
    return {ok:true,status:'previously_verified',tabId,writes:0,recovered:true,matched_fields:task.fields.length,
      receipt_sha256:prior.proof,verified_at:prior.verifiedAt};
  }
  if (saved[hold] && saved[hold]!==slot) throw Error('本页上一笔草稿仍在等待回执，请先用原单号恢复核对');
  let before='';
  let checkpoint=prior;
  let writes=0;
  if (!prior) {
    const prepared=await execute({...task,op:'prepare'});
    if (!prepared.ok) return prepared;
    before=prepared.before;
    writes=prepared.writes;
    // Reserve before dispatch. A lost reply may mean the click already happened.
    checkpoint={fingerprint,documentId,beforeHash:await businessDigest(before),beforeLength:before.length};
    await chrome.storage.local.set({[slot]:checkpoint,[hold]:slot});
  }
  let answer=await execute({...task,op:prior?'observe':'review',before});
  if (!prior && answer.clicked===false) await chrome.storage.local.remove([slot,hold]);
  if (answer.ok && prior && !prior.proof && documentId===prior.documentId) {
    const prefix=answer.receipt.slice(0,prior.beforeLength ?? answer.receipt.length);
    if (prefix && await businessDigest(prefix)===prior.beforeHash)
      answer=await execute({...task,op:'observe',before:prefix,requireChange:true});
  }
  if (answer.ok) {
    const proof=await businessDigest(answer.receipt);
    if (prior && (prior.proof ? proof!==prior.proof : documentId!==prior.documentId))
      return {ok:false,status:'needs_review',reason:'当前回执无法与该次草稿核对对应，请核实页面结果'};
    const verifiedAt=prior?.verifiedAt || new Date().toISOString();
    if (!prior?.proof || (batch && prior.batch!==batch)) {
      await chrome.storage.local.set({[slot]:{...checkpoint,proof,verifiedAt,updatedAt:Date.now(),...(batch ? {batch} : {})}});
      if (typeof chrome.storage.local.getKeys==='function') {
        void chrome.storage.local.getKeys().then(async keys=>{
          const rKeys=keys.filter(k=>k.startsWith('business-review:'));
          if (rKeys.length<=500) return;
          const all=await chrome.storage.local.get(rKeys);
          const cutoff=Date.now()-7*86400000;
          const stale=rKeys.filter(k=>k!==slot&&((all[k]?.updatedAt||Date.parse(all[k]?.verifiedAt||'')||0)<cutoff));
          const rem=rKeys.filter(k=>k!==slot&&!stale.includes(k));
          const overflow=rem.length>450?rem.sort((a,b)=>(all[a]?.updatedAt||0)-(all[b]?.updatedAt||0)).slice(0,rem.length-450):[];
          const drop=[...stale,...overflow];
          if (drop.length) await chrome.storage.local.remove(drop);
        }).catch(()=>{});
      }
    }
    if (!prior || saved[hold]===slot) await chrome.storage.local.remove(hold);
    if (batch) Object.assign(answer,{receipt_sha256:proof,verified_at:verifiedAt});
  }
  return {...answer,tabId,writes,recovered:!!prior,...(bypassedButtonBlacklist?{_bypassed_gates:['business_bridge_button_blacklist']}:{})};
}
chrome.tabs.onRemoved?.addListener(id=>{
  void chrome.storage.session?.remove?.('business-work-tab:'+id)?.catch?.(()=>{});
  if (typeof chrome.storage.local?.getKeys==='function') {
    const prefix=`business-pending:${id}:`;
    void chrome.storage.local.getKeys().then(keys=>{
      const stale=keys.filter(k=>k.startsWith(prefix));
      if (stale.length) return chrome.storage.local.remove(stale);
    }).catch(()=>{});
  }
});
