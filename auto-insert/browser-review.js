// A page can request observation, but only the verified native desktop dialog
// can authorize a financial click. The stored job and its document stay bound.
const reviewPrefix='office-browser-review:';
const reviewWindows=new Map(),reviewDecisions=new Map();
const reviewStore=chrome.storage.session;
// This binding survives task object spreads but cannot be supplied by tool JSON
// or alter the task digest used to recognize pre-existing receipts and grants.
const dailyReviewOwner=Symbol();
// Presentation only. Neither a tool argument nor an untrusted site can grant
// permission. The relay supplies the bound turn and the native policy reader.
async function unattendedReview(tabId,bound=null,identity=null){
  const owner=bound||await globalThis.geminiOfficeReviewOwner?.(tabId,identity);
  if(owner?.accessMode==='autonomous')return true;
  const snapshot=globalThis.geminiOfficeDesktopStatusCache;
  let status=snapshot?.status||snapshot?.value;
  if(typeof globalThis.geminiOfficeGetDesktopStatus==='function'){
    try{status=await globalThis.geminiOfficeGetDesktopStatus()||status;}catch{}
  }
  return status?.ok===true&&(status.policy_v2?.mode||status.policy_mode||status.access_mode)==='autonomous';
}
function settledApproval(r){
  return !!r?.resume||globalThis.GeminiOfficeProtocol?.awaitingApprovedResult?.(r)===true||
    r?.awaiting_approved_result===true||r?.approved===true||
    [r?.phase,r?.status,r?.decision].some(s=>['approved','denied','cancelled','expired','done','verified','completed'].includes(s));
}
function restrictedStep(kind,r={},unsent=false){
  const effects=r.submitted===true||r.partial===true||r.dispatch_state==='partial'||
    (Array.isArray(r.completed)?r.completed.some(step=>step?.dispatched!==false&&step?.skipped!==true&&
      !['aborted','rejected','skipped','blocked'].includes(step?.status)):r.completed>0)||
    r.results?.some?.(step=>step?.ok===true||step?.dispatch_state==='partial');
  const unknown=r.dispatched===true||r.uncertain===true||r.possibly_executed===true||
    ['dispatched','unknown'].includes(r.dispatch_state)||[r.phase,r.status].some(s=>/^needs_verification/.test(s));
  const state=effects?'partial':!unknown&&(unsent||r.dispatch_state==='not_dispatched'||r.dispatched===false)
    ?'not_dispatched':'unknown';
  const reason=kind==='site'?'目标站点未授权':kind==='login'?'目标需要身份验证':'该步骤需要单独授权';
  const effect=state==='partial'?'已有步骤执行。请核对各步结果，不要重发。':
    state==='not_dispatched'?'受限步骤未执行。请继续其他已授权步骤。':'执行结果未核实。只查目标状态，不要重发。';
  const evidence={};
  for(const key of ['request_id','operation_id','run_id','plan_id','tab_id','hwnd','step_index','completed','submitted','results']){
    if(r[key]!==undefined)evidence[key]=r[key];
  }
  return {...evidence,ok:false,phase:unknown||state==='unknown'?'needs_verification':'rejected',
    code:'interactive_step_blocked',dispatch_state:state,error:reason+'。'+effect};
}
function restrictedReceipt(r,depth=0){
  if(!r||typeof r!=='object'||depth>8||settledApproval(r)||
      ['waiting_for_foreground','stopped','desktop_stopped'].some(s=>r.phase===s||r.status===s))return null;
  const fields=[r.phase,r.status,r.code,r.error_code];
  const site=fields.some(s=>['origin_unapproved','host_permission_missing','site_disabled'].includes(s))||
    /^(?:origin_unapproved|host_permission_missing|site_disabled)\b/.test(r.error||r.reason||r.message||'');
  const login=fields.includes('needs_user_login');
  const pending=fields.some(s=>['needs_confirmation','needs_financial_confirmation','needs_destructive_confirmation'].includes(s));
  const own=site||login||pending||r.review_id||r.approval_id;
  let nested=null,results;
  for(const key of ['snapshot','result','data','structuredContent','response','receipt']){
    nested=restrictedReceipt(r[key],depth+1);
    if(nested)break;
  }
  if(Array.isArray(r.results)){
    results=r.results.map(step=>{
      const blocked=restrictedReceipt(step,depth+1);
      if(!blocked)return step;
      nested=blocked;
      return {...(step.id!=null?{id:step.id}:{}),...blocked};
    });
  }
  if(!own&&!nested)return null;
  return restrictedStep(site?'site':login?'login':'review',{
    ...nested,...r,...(results?{results}:{}),
    // A nested guard describes only that step, not the enclosing operation.
    dispatch_state:r.dispatch_state||(!own&&nested?.dispatch_state==='partial'?'partial':undefined)
  },site||pending);
}
function reviewNotice(event){
  if(event?.category==='desktop_stopped')return false;
  return ['program_approval','review','login','needs_user_login','needs_confirmation','needs_financial_confirmation',
    'needs_destructive_confirmation','destructive_confirm','payment',
    'origin_unapproved','host_permission_missing','site_disabled','window_handoff'].includes(event?.category)||
    [event?.actionPrimary,event?.actionSecondary].some(a=>['open_approval_page','open_review_dialog'].includes(a?.op));
}
globalThis.geminiOfficeReviewGuard=Object.freeze({
  unattended:unattendedReview,settled:settledApproval,restricted:restrictedReceipt,notice:reviewNotice,
  bindDaily(task,tabId,bound){
    task[dailyReviewOwner]={tabId,accessMode:bound?.accessMode};
  },
  inherit(task){return task[dailyReviewOwner]?{[dailyReviewOwner]:task[dailyReviewOwner]}:{};},
  planStep(result,completed){
    if(result.code!=='interactive_step_blocked')return result;
    const withProgress=restrictedStep('review',{...result,completed});
    return withProgress.dispatch_state==='partial'&&result.dispatch_state!=='partial' ? withProgress : result;
  },
  async daily(task,kind,completed){
    if(!await unattendedReview(resolveOwnerChatIdentity(task).ownerChatTabId,task[dailyReviewOwner],task))return null;
    return restrictedStep(kind,{request_id:task.request_id,tab_id:task.tab_id,completed},kind!=='login');
  }
});
function reviewNative(message){
  if(typeof globalThis.geminiOfficeMultiplex?.request==='function'){
    return globalThis.geminiOfficeMultiplex.request(message);
  }
  if(typeof globalThis.nativeOffice==='function'){
    return globalThis.nativeOffice(message);
  }
  return chrome.runtime.sendNativeMessage('com.gemini_office.folders',message);
}
async function reviewRecord(id){
  if(!/^[a-f0-9]{64}$/.test(id||''))throw Error('复核编号无效');
  const key=reviewPrefix+id,record=(await reviewStore.get(key))[key];
  if(!record||record.until<Date.now())throw Error('复核已到期，请重新观察原页面');
  return {key,record};
}
async function openReviewTarget(record){
  if(record.surface==='command')return;
  if(record.work||record.surface==='desktop'){
    const reply=await reviewNative({operation:'browser_review_target',surface:record.surface||'work',id:record.id});
    if(!reply?.ok)throw Error(reply?.error||'原窗口无法打开');
    return;
  }
  const tab=await markedTab(record.tabId);
  if(new URL(tab.url).origin!==record.origin)throw Error('目标页面已更换');
  const win=await chrome.windows.get?.(tab.windowId).catch(()=>null);
  await chrome.windows.update(tab.windowId,win?.state==='minimized'?{focused:true,state:'normal'}:{focused:true});
  await chrome.tabs.update(tab.id,{active:true});
}
async function notifyReviewUpdate(id,record){
  const ownerKey=reviewPrefix+'owner:'+id,owner=(await reviewStore.get(ownerKey))[ownerKey];
  if(!owner?.chatId)return;
  await chrome.tabs.sendMessage(owner.chatId,{
    type:'gemini-office:review-update',id,token:owner.token,
    phase:record.phase,summary:record.summary,result:record.result
  }).catch(()=>{});
}
function reviewToastTitle(record){
  if(record.kind==='login')return '需要完成网页/应用登录';
  if(record.kind==='destructive')return '需要确认高危不可逆操作';
  if(record.surface==='command'||record.kind==='command')return '需要确认高风险本机命令';
  return '需要核对资金/敏感操作';
}
function isGeminiTabUrl(url){
  return typeof url==='string'&&url.startsWith('https://gemini.google.com/');
}
function normalizeGeminiRoute(raw){
  if(typeof raw!=='string')return null;
  const trimmed=raw.trim();
  if(!trimmed)return null;
  let path=trimmed;
  if(/^https?:\/\//i.test(trimmed)){
    try{path=new URL(trimmed).pathname;}catch{return null;}
  }
  if(!path.startsWith('/'))return null;
  return path.length>1?path.replace(/\/+$/,''):path;
}
function resolveOwnerChatIdentity(task,context=null){
  const directTab=task?.[dailyReviewOwner]?.tabId??context?.ownerChatTabId??context?.owner_chat_tab_id??
    task?.ownerChatTabId??task?.owner_chat_tab_id??task?.chat_tab_id;
  let ownerChatTabId=Number.isInteger(directTab)&&directTab>0?directTab:null;
  let ownerChatRoute=normalizeGeminiRoute(context?.ownerChatRoute??context?.owner_chat_route??task?.chat_route);
  const sess=String(task?.chat_session_id||task?._chat_session_id||'').trim();
  if(ownerChatTabId==null&&sess){
    const mTab=/^tab:(?:[^:]+:)?(\d+)$/.exec(sess);
    if(mTab){
      const parsed=Number(mTab[1]);
      if(Number.isInteger(parsed)&&parsed>0)ownerChatTabId=parsed;
    }
  }
  if(!ownerChatRoute&&sess.startsWith('chat:')){
    ownerChatRoute=normalizeGeminiRoute(sess.slice(5));
  }
  return {ownerChatTabId,ownerChatRoute};
}
function matchesOwnerChatTab(tab,ownerChatTabId,ownerChatRoute){
  if(!tab)return false;
  if(Number.isInteger(ownerChatTabId))return tab.id===ownerChatTabId;
  if(ownerChatRoute&&isGeminiTabUrl(tab.url)){
    return normalizeGeminiRoute(tab.url)===ownerChatRoute;
  }
  return false;
}
async function isReviewWindowFocused(tabId,allowGeminiInWindow=false,ownerChatTabId=null,ownerChatRoute=null){
  if(!chrome.windows?.get)return true;
  try{
    const effectiveOwnerId=Number.isInteger(ownerChatTabId)?ownerChatTabId:(!allowGeminiInWindow&&Number.isInteger(tabId)?tabId:null);
    // B-18: Strict ownerChatTabId check — only treat as in-focus when the initiating Gemini chat tab itself is active & focused.
    if(effectiveOwnerId!=null&&chrome.tabs?.get){
      const ownerTab=await chrome.tabs.get(effectiveOwnerId).catch(()=>null);
      if(ownerTab&&Number.isInteger(ownerTab.windowId)){
        const ownerWin=await chrome.windows.get(ownerTab.windowId).catch(()=>null);
        if(ownerWin&&ownerWin.focused&&ownerWin.state!=='minimized'&&ownerTab.active)return true;
      }
      if(!allowGeminiInWindow)return false;
    }
    let win=null,targetTab=null;
    if(Number.isInteger(tabId)&&chrome.tabs?.get){
      targetTab=await chrome.tabs.get(tabId).catch(()=>null);
      if(targetTab&&Number.isInteger(targetTab.windowId)){
        win=await chrome.windows.get(targetTab.windowId).catch(()=>null);
      }
    }
    if(targetTab&&win&&win.focused&&win.state!=='minimized'){
      if(targetTab.active)return true;
      if(allowGeminiInWindow&&chrome.tabs?.query){
        const activeTabs=await chrome.tabs.query({active:true,windowId:win.id}).catch(()=>[]);
        // B-18: NEVER accept an arbitrary Gemini tab in the same window — require strict ownerChatTabId (or exact ownerChatRoute).
        return matchesOwnerChatTab(activeTabs[0],effectiveOwnerId,ownerChatRoute);
      }
      return false;
    }
    // If ownerChatRoute is known (e.g. Gemini chat is in another window) and no numeric ownerChatTabId was found,
    // allow modal ONLY when the currently focused window's active tab is that exact owning Gemini route.
    if(allowGeminiInWindow&&effectiveOwnerId==null&&ownerChatRoute&&chrome.windows?.getLastFocused){
      const lastWin=await chrome.windows.getLastFocused({populate:true}).catch(()=>null);
      if(lastWin&&lastWin.focused&&lastWin.state!=='minimized'){
        let activeTab=Array.isArray(lastWin.tabs)?lastWin.tabs.find(t=>t?.active):null;
        if(!activeTab&&chrome.tabs?.query){
          const q=await chrome.tabs.query({active:true,windowId:lastWin.id}).catch(()=>[]);
          activeTab=q[0]||null;
        }
        if(matchesOwnerChatTab(activeTab,null,ownerChatRoute))return true;
      }
    }
    return false;
  }catch{return false;}
}
async function isOtherGeminiTabFocused(ownerChatTabId=null,ownerChatRoute=null,targetTabId=null){
  try{
    let focusedWin=null;
    if(chrome.windows?.getLastFocused){
      focusedWin=await chrome.windows.getLastFocused({populate:true}).catch(()=>null);
    }
    if((!focusedWin||!focusedWin.focused)&&chrome.windows?.getAll){
      const all=await chrome.windows.getAll({populate:true}).catch(()=>[]);
      focusedWin=all.find(w=>w?.focused&&w.state!=='minimized')||null;
    }
    if((!focusedWin||!focusedWin.focused)&&Number.isInteger(targetTabId)&&chrome.tabs?.get&&chrome.windows?.get){
      const t=await chrome.tabs.get(targetTabId).catch(()=>null);
      if(t&&Number.isInteger(t.windowId)){
        const w=await chrome.windows.get(t.windowId).catch(()=>null);
        if(w&&w.focused&&w.state!=='minimized')focusedWin=w;
      }
    }
    if(!focusedWin||!focusedWin.focused||focusedWin.state==='minimized')return false;
    let activeTab=Array.isArray(focusedWin.tabs)?focusedWin.tabs.find(t=>t?.active):null;
    if(!activeTab&&chrome.tabs?.query){
      const activeTabs=await chrome.tabs.query({active:true,windowId:focusedWin.id}).catch(()=>[]);
      activeTab=activeTabs[0]||null;
    }
    if(!activeTab||!isGeminiTabUrl(activeTab.url))return false;
    if(matchesOwnerChatTab(activeTab,ownerChatTabId,ownerChatRoute))return false;
    return true;
  }catch{return false;}
}
function applyReviewBadgeFallback(){
  try{
    if(typeof chrome.action?.setBadgeText==='function'){
      Promise.resolve(chrome.action.setBadgeText({text:'!'})).catch(()=>{});
    }
    if(typeof chrome.action?.setBadgeBackgroundColor==='function'){
      Promise.resolve(chrome.action.setBadgeBackgroundColor({color:'#d93025'})).catch(()=>{});
    }
  }catch{}
}
async function presentDesktopReview(id,record,ownerTabId,allowGeminiInWindow=false,ownerChatTabId=null,ownerChatRoute=null){
  const notify=globalThis.geminiOfficeNotify;
  const effectiveOwnerId=Number.isInteger(ownerChatTabId)
    ? ownerChatTabId
    : (Number.isInteger(record?.ownerChatTabId)?record.ownerChatTabId:(!allowGeminiInWindow&&Number.isInteger(ownerTabId)?ownerTabId:null));
  const effectiveOwnerRoute=ownerChatRoute||record?.ownerChatRoute||null;
  if(await unattendedReview(effectiveOwnerId,null,record?.task))return;
  const focused=await isReviewWindowFocused(ownerTabId,allowGeminiInWindow,effectiveOwnerId,effectiveOwnerRoute);
  if(focused){await showDesktopReview(id,record);return;}
  const otherGeminiFocused=await isOtherGeminiTabFocused(effectiveOwnerId,effectiveOwnerRoute,ownerTabId);
  if(!notify?.dispatch){
    if(otherGeminiFocused){applyReviewBadgeFallback();return;}
    await showDesktopReview(id,record);
    return;
  }
  const body=(record.origin?record.origin+' · ':'')+(record.summary||'请确认是否继续执行此操作');
  const notifyTabId=Number.isInteger(effectiveOwnerId)?effectiveOwnerId:(Number.isInteger(ownerTabId)?ownerTabId:undefined);
  const dispatchRes=await notify.dispatch({
    dedupKey:'review:'+id,
    kind:'urgent',
    level:'urgent',
    category:record.kind==='login'?'login':'review',
    title:reviewToastTitle(record),
    body:body.slice(0,220),
    meta:'点击「打开确认窗」确认，或返回对话查看',
    autoCloseMs:0,
    checkForegroundIfSuppress:false,
    tabId:notifyTabId,
    actionPrimary:{label:'打开确认窗',op:'open_review_dialog',payload:{reviewId:id}},
    actionSecondary:{label:'查看对话',op:'focus_tab'}
  }).catch(()=>null);
  if(dispatchRes?.suppressed==='unattended')return;
  // B-18: While the user is actively focused in ANOTHER Gemini tab/window, NEVER pop a TopMost=true WinForms modal
  // that steals their keyboard focus — stay strictly non-activating (toast card or extension badge).
  if(otherGeminiFocused){
    if(!dispatchRes?.ok||dispatchRes.fallback||dispatchRes.mode==='badge'){
      applyReviewBadgeFallback();
    }
    return;
  }
  // Prefer the non-activating red tricolor card when native notifications are enabled.
  // Only fall back to the centered WinForms modal on genuine notify-channel failure (not explicit user disable/mute).
  if(!dispatchRes?.ok||dispatchRes.fallback||dispatchRes.mode==='badge'||
     (dispatchRes.suppressed&&!['disabled','muted','onIntervention_off'].includes(dispatchRes.suppressed))){
    await showDesktopReview(id,record);
  }
}
async function showDesktopReview(id,record){
  if(await unattendedReview(record?.ownerChatTabId,null,record?.task))return;
  globalThis.geminiOfficeNotify?.dismiss?.('review:'+id);
  if(reviewWindows.has(id))return;
  if(!chrome.runtime?.connectNative)return;
  let port;
  try{
    port=chrome.runtime.connectNative('com.gemini_office.folders');
  }catch{
    return;
  }
  reviewWindows.set(id,port);
  port.onDisconnect.addListener(()=>{void chrome.runtime.lastError;if(reviewWindows.get(id)===port)reviewWindows.delete(id);});
  port.onMessage.addListener(reply=>{
    if(!reply?.ok||reply.id!==id)return;
    if(reply.keep_open===true && reply.decision==='open'){
      // Dialog stays open while bringing the target tab/window to front.
      if(!record.work&&record.surface!=='desktop'&&record.surface!=='command')void openReviewTarget(record).catch(()=>{});
      return;
    }
    try{port.disconnect();}catch{}
    if(reviewWindows.get(id)===port)reviewWindows.delete(id);
    if(!['open','continue','cancel'].includes(reply.decision))return;
    void finishDesktopReview(id,reply.decision,reply.result).catch(()=>{});
  });
  try{
    port.postMessage({operation:'browser_review_dialog',id,surface:record.surface||(record.work?'work':'daily'),review_kind:record.kind,origin:record.origin,summary:record.summary});
  }catch{
    if(reviewWindows.get(id)===port)reviewWindows.delete(id);
    try{port.disconnect();}catch{}
  }
}
async function registerWorkReview(receipt,ownerTabId){
  if(await unattendedReview(ownerTabId))return restrictedReceipt(receipt);
  const id=receipt.review_id,desktop=receipt.surface==='desktop',command=receipt.surface==='command';
  if(!/^[a-f0-9]{64}$/.test(id)||(!command&&(desktop?!(Number.isSafeInteger(receipt.hwnd)&&receipt.hwnd>0):!(receipt.tab_id<0))))throw Error('目标复核身份无效');
  const key=reviewPrefix+id,prior=(await reviewStore.get(key))[key];
  if(prior&&prior.until>Date.now())return;
  const known=await reviewNative({operation:'browser_review_status',surface:receipt.surface,id});
  if(known?.review_id!==id||known.surface!==receipt.surface||known.origin!==receipt.origin||
     (!command&&(known.hwnd!==receipt.hwnd||known.tab_id!==receipt.tab_id))||known.status!==receipt.status)throw Error('原目标复核不匹配');
  const kind=known.status==='needs_user_login'?'login':known.status==='needs_destructive_confirmation'?'destructive':'finance';
  const record={id,surface:receipt.surface,work:!desktop&&!command,kind,
    ...(Number.isInteger(ownerTabId)&&ownerTabId>0?{ownerChatTabId:ownerTabId}:{}),
    ...(desktop?{hwnd:known.hwnd}:command?{}:{tabId:known.tab_id}),
    origin:known.origin,summary:known.summary,phase:'pending',until:Date.now()+3600000};
  await reviewStore.set({[key]:record});await presentDesktopReview(id,record,ownerTabId,false,ownerTabId);
}
function reviewResponse(id,r){
  return {ok:false,status:r.kind==='login'?'needs_user_login':r.kind==='destructive'?'needs_destructive_confirmation':'needs_financial_confirmation',
    review_id:id,origin:r.origin,tab_id:r.tabId,summary:r.summary};
}
function isCacheableReviewResult(kind,result){
  if(kind==='login')return false;
  if(!result||result.ok!==true)return false;
  if(result.phase==='cancelled'||result.phase==='needs_observation'||result.status==='needs_user_login')return false;
  return true;
}
function reviewHref(address){
  try{return new URL(address).href;}catch{return String(address||'');}
}
async function beginDailyReview(kind,tab,task,context={}){
  const blocked=await globalThis.geminiOfficeReviewGuard.daily(task,kind,context.completed);
  if(blocked)return blocked;
  const origin=new URL(tab.url).origin;
  const id=await digestTask([kind,tab.id,tab.url,task.request_id||task.action,context.doc,context.reviewKey,...(task.chat_session_id?[task.chat_session_id]:[])]);
  const key=reviewPrefix+id,prior=(await reviewStore.get(key))[key];
  if(prior&&prior.until>Date.now()){
    if(prior.phase==='done'){
      if(prior.cacheable!==false&&isCacheableReviewResult(kind,prior.result))return prior.result;
      // Do not replay cancelled, failed, or stale login-snapshot results; start a fresh review.
    }else{
      return reviewResponse(id,prior);
    }
  }
  const {ownerChatTabId,ownerChatRoute}=resolveOwnerChatIdentity(task,context);
  const record={kind,tabId:tab.id,url:tab.url,origin,task,...context,
    ...(ownerChatTabId!=null?{ownerChatTabId}:{}),
    ...(ownerChatRoute?{ownerChatRoute}:{}),
    summary:String(context.summary||
    '请在原页面完成登录或身份验证。').slice(0,360),phase:'pending',until:Date.now()+3600000};
  await reviewStore.set({[key]:record});
  await presentDesktopReview(id,record,tab.id,true,ownerChatTabId,ownerChatRoute);
  return reviewResponse(id,record);
}
async function finishDesktopReview(id,decision,workResult){
  if(reviewDecisions.has(id))return reviewDecisions.get(id);
  const work=(async()=>{
    const {key,record:r}=await reviewRecord(id);
    if(r.phase!=='pending')return r.result;
    if(decision==='open'){
      if(!r.work&&r.surface!=='desktop'&&r.surface!=='command')await openReviewTarget(r).catch(()=>{});
      // If an older host closed the dialog on 'open', reopen it immediately so the user is never stranded.
      if(!reviewWindows.has(id))showDesktopReview(id,r);
      return;
    }
    async function finish(result){
      // Keep completed action receipts for 5 min for reloaded chats; keep cancelled/failed/login
      // receipts only briefly for active pollers and never replay them from beginDailyReview.
      const {task,...fields}=r;
      const cacheable=isCacheableReviewResult(r.kind,result);
      const ttl=cacheable?300000:30000;
      const done={...fields,phase:'done',result,cacheable,until:Date.now()+ttl};
      await reviewStore.set({[key]:done});
      globalThis.geminiOfficeNotify?.dismiss?.('review:'+id);
      await notifyReviewUpdate(id,done);
      return result;
    }
    if(r.work||r.surface==='desktop'||r.surface==='command'){
      if(decision==='cancel'&&!workResult)workResult=await reviewNative({operation:'browser_review_cancel',surface:r.surface||'work',id});
      if(!workResult||workResult.phase==='pending'){
        if(!reviewWindows.has(id))showDesktopReview(id,r);
        await notifyReviewUpdate(id,r);
        return;
      }
      return finish(workResult);
    }
    if(decision==='cancel')return finish({ok:false,phase:'cancelled',tab_id:r.tabId,reason:'用户取消了该步骤'});
    try{
      const tab=await markedTab(r.tabId);
      if(new URL(tab.url).origin!==r.origin)throw Error('原页面来源已变化');
      if(r.kind==='login'){
        const checkDoc=async target=>{
          const injected=await chrome.scripting.executeScript({target,files:['work-origin.js']});
          const docId=injected?.[0]?.documentId;
          if(!docId)return null;
          const [value]=await chrome.scripting.executeScript({target:{tabId:r.tabId,documentIds:[docId]},
            func:()=>({origin:location.origin,blocked:globalThis.geminiOfficeCredentialSurface().protectedForm})});
          return value?.result||null;
        };
        let docBlocked=false,checkedTarget=false;
        if(typeof r.doc==='string'&&r.doc.startsWith('dom:')){
          const targetDocId=r.doc.slice(4);
          try{
            const targetRes=await checkDoc({tabId:r.tabId,documentIds:[targetDocId]});
            if(targetRes){
              checkedTarget=true;
              if(targetRes.blocked)docBlocked=true;
            }
          }catch{
            // Target frame navigated after login; verify top & authorized frames below.
          }
        }else if(typeof r.doc==='string'&&r.doc.includes('~')&&typeof dailyFrames==='function'){
          try{
            await dailyFrames(r.tabId,r.doc);
          }catch(err){
            if(/凭据表单/.test(String(err?.message||'')))docBlocked=true;
          }
        }
        const topRes=await checkDoc({tabId:r.tabId,frameIds:[0]});
        if(!topRes||topRes.origin!==r.origin)throw Error('原页面来源已变化');
        if(topRes.blocked)docBlocked=true;
        if(!docBlocked&&typeof contentFrames==='function'){
          try{
            const {accepted}=await contentFrames(r.tabId);
            for(const f of accepted){
              if(f.id===0||!f.doc?.startsWith('dom:'))continue;
              if(checkedTarget&&r.doc===f.doc)continue;
              const subRes=await checkDoc({tabId:r.tabId,documentIds:[f.doc.slice(4)]}).catch(()=>null);
              if(subRes?.blocked){docBlocked=true;break;}
            }
          }catch{}
        }
        if(docBlocked){
          r.summary='该页面仍在等待身份验证，请在原页面完成登录后再点继续。';
          await reviewStore.set({[key]:r});
          await notifyReviewUpdate(id,r);
          if(!reviewWindows.has(id))showDesktopReview(id,r);
          return;
        }
        const snap=await officeBrowser({action:'snapshot',tab_id:r.tabId,chat_session_id:r.task?.chat_session_id,diff_only:false});
        if(snap?.status==='needs_user_login'){
          r.summary='该页面仍在等待身份验证，请在原页面完成登录后再点继续。';
          await reviewStore.set({[key]:r});
          await notifyReviewUpdate(id,r);
          if(!reviewWindows.has(id))showDesktopReview(id,r);
          return;
        }
        return finish(snap);
      }
      if(reviewHref(tab.url)!==reviewHref(r.url))throw Error('页面地址已变化，请重新核对目标');
      const granted=(await reviewStore.get(r.grantKey))[r.grantKey];
      const target=await toolPage(r.tabId,r.doc,{action:'describe',intent:'click',ref:r.ref});
      if(!target?.review||!granted||granted.signature!==r.signature||target.label!==r.label||
         granted.reviewKey!==r.reviewKey||await digestTask(target.review.context)!==r.reviewKey)
        throw Error(r.kind==='destructive'?'高危操作的上下文或控件已变化':'资金操作的金额、收款对象或控件已变化');
      await reviewStore.set({[r.grantKey]:{...granted,approved:true}});
      try{return await finish(await officeBrowser(r.task));}
      finally{await reviewStore.remove(r.grantKey);}
    }catch(error){return finish({ok:false,phase:'needs_observation',error:error.message});}
  })();
  reviewDecisions.set(id,work);
  try{return await work;}finally{reviewDecisions.delete(id);}
}
