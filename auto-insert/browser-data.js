const workObservers=new Map();
function observeWorkEvent() {}

async function dailyObservationFrame(tab) {
  const [active]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
  if (!active || active.id!==tab.id || active.url!==tab.url || active.incognito) throw Error('active_tab_changed');
  await markedTab(tab.id,{autoAttach:false,wake:false});
  const origin=new URL(tab.url).origin;
  const top=await workDocument(tab.id);
  if (top?.origin!==origin || !top.documentId) throw Error('document_changed');
  const frame={id:0,doc:'dom:'+top.documentId,origin};
  if (globalThis.geminiOfficeIsLoginUrl(tab.url)) return {...frame,login:true};
  const check=await toolPage(tab.id,frame.doc,{action:'observation_check'},frame);
  if (check?.status==='needs_user_login') return {...frame,login:true};
  if (!check?.ok || check.origin!==origin) throw Error('credential_surface_unverified');
  return frame;
}

// No HTTP interception. Only same-origin resource timing & lightweight console error ring buffer leave the main document.
function dailyPageTimings(action,origin) {
  if (location.origin!==origin) return null;
  const ms=n=>Number.isFinite(n)?Math.max(0,Math.min(86400000,Math.round(n))):0;
  if (action==='diagnostics') {
    const nav=performance.getEntriesByType('navigation')[0];
    return {ready_state:document.readyState,dom_ready_ms:ms(nav?.domContentLoadedEventEnd),load_ms:ms(nav?.loadEventEnd)};
  }
  if (action==='console_logs') {
    let installedNow=false;
    if (!window.__goDailyDiagBuf) {
      installedNow=true;
      const buf={console:[],pageerrors:[]};
      const push=(arr,item)=>{ arr.push(item); if (arr.length>60) arr.shift(); };
      const fmt=args=>Array.from(args||[]).map(a=>{
        if (typeof a==='string') return a;
        try { return JSON.stringify(a); } catch { return String(a); }
      }).join(' ').slice(0,400);
      for (const lv of ['error','warn','log']) {
        const orig=console[lv];
        if (typeof orig==='function') {
          console[lv]=function(...args){
            try { push(buf.console,{level:lv,text:fmt(args),ts:Date.now()}); } catch {}
            return orig.apply(this,args);
          };
        }
      }
      window.addEventListener('error',e=>{
        push(buf.pageerrors,{message:String(e?.message||'error').slice(0,300),source:String(e?.filename||'').slice(0,160),line:Number(e?.lineno)||0,ts:Date.now()});
      });
      window.addEventListener('unhandledrejection',e=>{
        push(buf.pageerrors,{message:('UnhandledRejection: '+String(e?.reason?.message||e?.reason||'')).slice(0,300),ts:Date.now()});
      });
      window.__goDailyDiagBuf=buf;
    }
    const cur=window.__goDailyDiagBuf;
    return {
      ready_state:document.readyState,
      buffer_installed:installedNow,
      console:cur.console.slice(-40),
      pageerrors:cur.pageerrors.slice(-20)
    };
  }
  if (action==='network_errors') {
    const failed=[];
    for (const item of performance.getEntriesByType('resource').slice(-256)) {
      let url;
      try {url=new URL(item.name);} catch {continue;}
      if (url.origin!==origin || !['http:','https:'].includes(url.protocol)) continue;
      const st=Number(item.responseStatus)||0;
      if (st>=400 || (st===0 && item.transferSize===0 && item.decodedBodySize===0 && item.duration>0)) {
        const types=['fetch','xmlhttprequest','script','link','img','css'];
        failed.push({
          type:types.includes(item.initiatorType)?item.initiatorType:'other',
          path:(url.pathname+url.search).slice(0,180),
          status:st,
          start_ms:ms(item.startTime),
          duration_ms:ms(item.duration)
        });
      }
    }
    return {failed_requests:failed.slice(-40)};
  }
  const entries=[];
  for (const item of performance.getEntriesByType('resource').slice(-256)) {
    let url;
    try {url=new URL(item.name);} catch {continue;}
    if (url.origin!==origin || !['http:','https:'].includes(url.protocol)) continue;
    const types=['fetch','xmlhttprequest','script','link','img','css'];
    entries.push({type:types.includes(item.initiatorType)?item.initiatorType:'other',start_ms:ms(item.startTime),duration_ms:ms(item.duration)});
  }
  return {entries:entries.slice(-50)};
}

async function observeWorkData(tab,task) {
  const frame=await dailyObservationFrame(tab);
  if (frame.login) return beginDailyReview('login',tab,task,{doc:frame.doc});
  const documentId=frame.doc.slice(4);
  let result;
  if (task.action==='downloads') {
    const ids=await dailyOwnedDownloadIds(tab.id,documentId);
    const rows=await Promise.all(ids.map(id=>readDailyDownload(id)));
    result={downloads:rows.filter(Boolean),scope:'tracked_downloads_in_this_document'};
  } else {
    const [reply]=await chrome.scripting.executeScript({target:{tabId:tab.id,documentIds:[documentId]},
      world:'MAIN',func:dailyPageTimings,args:[task.action,frame.origin]});
    if (reply?.documentId!==documentId || !reply.result) throw Error('document_changed');
    const ms=n=>Number.isSafeInteger(n) && n>=0 && n<=86400000?n:0;
    const data=reply.result;
    if (task.action==='diagnostics') {
      result={ready_state:['loading','interactive','complete'].includes(data.ready_state)?data.ready_state:'unknown',
        dom_ready_ms:ms(data.dom_ready_ms),load_ms:ms(data.load_ms)};
    } else if (task.action==='console_logs') {
      const consoleEv=(Array.isArray(data.console)?data.console:[]).slice(-40).map(e=>({
        level:['error','warn','log'].includes(e?.level)?e.level:'log',
        text:String(e?.text||'').slice(0,400),
        ts:Number(e?.ts)||0
      }));
      const pageErrEv=(Array.isArray(data.pageerrors)?data.pageerrors:[]).slice(-20).map(e=>({
        message:String(e?.message||'').slice(0,300),
        ...(e?.source?{source:String(e.source).slice(0,160)}:{}),
        ...(Number.isFinite(e?.line)?{line:e.line}:{}),
        ts:Number(e?.ts)||0
      }));
      result={
        ready_state:['loading','interactive','complete'].includes(data.ready_state)?data.ready_state:'unknown',
        ...(data.buffer_installed?{buffer_installed:true,note:'已挂载实时控制台捕获，后续新产生的 console/错误将自动记录'}:{}),
        console:consoleEv,
        pageerrors:pageErrEv,
        counts:{console:consoleEv.length,pageerrors:pageErrEv.length}
      };
    } else if (task.action==='network_errors') {
      const failed=(Array.isArray(data.failed_requests)?data.failed_requests:[]).slice(-40).map(r=>({
        type:['fetch','xmlhttprequest','script','link','img','css'].includes(r?.type)?r.type:'other',
        path:String(r?.path||'').slice(0,180),
        status:Number(r?.status)||0,
        start_ms:ms(r?.start_ms),
        duration_ms:ms(r?.duration_ms)
      }));
      result={failed_requests:failed,counts:{failed_requests:failed.length}};
    } else {
      result={entries:(Array.isArray(data.entries)?data.entries:[]).slice(0,50).map(r=>({
        type:['fetch','xmlhttprequest','script','link','img','css'].includes(r?.type)?r.type:'other',
        start_ms:ms(r?.start_ms),duration_ms:ms(r?.duration_ms)}))};
    }
  }
  const after=await dailyObservationFrame(tab);
  if (after.login) return beginDailyReview('login',tab,task,{doc:after.doc});
  if (after.doc!==frame.doc) throw Error('document_changed');
  return {ok:true,surface:'daily',tab_id:tab.id,...result};
}

const downloadKey=tabId=>'office-daily-downloads:'+tabId;
async function dailyOwnedDownloadIds(tabId,documentId) {
  const key=downloadKey(tabId);
  const saved=(await chrome.storage.session.get(key))[key];
  return saved?.documentId===documentId?saved.ids:[];
}

async function readDailyDownload(id) {
  const [item]=await chrome.downloads.search({id});
  if (!item || item.id!==id || item.incognito || (item.byExtensionId && item.byExtensionId!==chrome.runtime.id)) return null;
  return {id,state:item.state,filename:(item.filename || '').split(/[\\/]/).pop(),bytes:item.bytesReceived};
}

async function rememberDailyDownload(tabId,doc,id) {
  const documentId=doc.slice(4);
  const ids=await dailyOwnedDownloadIds(tabId,documentId);
  if (!ids.includes(id)) await chrome.storage.session.set({[downloadKey(tabId)]:{documentId,ids:[...ids.slice(-31),id]}});
}

async function correlateDailyDownload(tab,doc,startedAt,timeoutMs) {
  const source=tab.url.split('#')[0];
  const until=startedAt+timeoutMs;
  const matches=item=>{
    const time=Date.parse(item.startTime);
    if (!Number.isInteger(item.id) || item.incognito || item.byExtensionId ||
        !/^https?:\/\//i.test(item.url || '') || !(time>=startedAt && time<=until)) return false;
    if (Number.isInteger(item.tabId) && item.tabId>=0) return item.tabId===tab.id;
    return (item.referrer || item.tabUrl || '').split('#')[0]===source;
  };
  // Listen before searching so a download started during the click survives an event/receipt race.
  const candidates=new Map();
  let wake;
  const created=item=>{if (matches(item)) {candidates.set(item.id,item);wake?.();}};
  let timer;
  try {
    const eventOrTimeout=new Promise(resolve=>{
      wake=resolve;
      timer=setTimeout(resolve,Math.max(0,until-Date.now()));
    });
    chrome.downloads.onCreated.addListener(created);
    const recent=await chrome.downloads.search({startedAfter:new Date(startedAt-1).toISOString(),
      startedBefore:new Date(until+1).toISOString(),limit:100,orderBy:['-startTime']});
    for (const item of recent) created(item);
    if (!candidates.size) await eventOrTimeout;
    if (candidates.size!==1) return null;
    const [item]=candidates.values();
    // Chromium usually provides the referrer and omits a tab ID. A duplicate open page makes it ambiguous.
    if (!Number.isInteger(item.tabId) || item.tabId<0) {
      const samePage=(await chrome.tabs.query({})).filter(t=>!t.incognito && t.url?.split('#')[0]===source);
      if (samePage.length!==1 || samePage[0].id!==tab.id) return null;
    }
    const frame=await dailyObservationFrame(tab);
    if (frame.login || frame.doc!==doc) return null;
    await rememberDailyDownload(tab.id,doc,item.id);
    return item.id;
  } finally {
    clearTimeout(timer);
    chrome.downloads.onCreated.removeListener(created);
  }
}

async function startDailyBlobDownload(tab,doc,descriptor) {
  const frame=await dailyObservationFrame(tab);
  if (frame.doc!==doc || frame.login) throw Error('document_changed');
  const url=new URL(descriptor.url);
  if (url.protocol!=='blob:' || url.origin!==frame.origin) throw Error('download_origin_mismatch');
  const filename=descriptor.filename;
  const options={url:url.href};
  if (filename && /^[^<>:"/\\|?*\x00-\x1f]{1,160}$/u.test(filename) && !/^\.+$/.test(filename)) options.filename=filename;
  const id=await chrome.downloads.download(options);
  if (!Number.isInteger(id)) throw Error('download_id_unavailable');
  await rememberDailyDownload(tab.id,doc,id);
  return id;
}

async function waitDailyDownload(tab,doc,id,timeoutMs) {
  const frame=await dailyObservationFrame(tab);
  if (frame.login || frame.doc!==doc || !(await dailyOwnedDownloadIds(tab.id,doc.slice(4))).includes(id)) throw Error('download_source_unverified');
  let notify,changed=false,timer;
  const signal=delta=>{if(delta.id===id){changed=true;notify?.();}};
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('download_wait_timeout')),timeoutMs);});
  try {
    chrome.downloads.onCreated.addListener(signal);
    chrome.downloads.onChanged.addListener(signal);
    for (;;) {
      changed=false;
      const row=await Promise.race([readDailyDownload(id),timeout]);
      if (!row || row.state==='interrupted') throw Error('download_interrupted');
      if (row.state==='complete') {
        const after=await Promise.race([dailyObservationFrame(tab),timeout]);
        if (after.login || after.doc!==doc) throw Error('document_changed');
        return row;
      }
      if (!changed) await Promise.race([new Promise(resolve=>{notify=resolve;}),timeout]);
    }
  } finally {
    clearTimeout(timer);
    chrome.downloads.onChanged.removeListener(signal);
    chrome.downloads.onCreated.removeListener(signal);
  }
}
