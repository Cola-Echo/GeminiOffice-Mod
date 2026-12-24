// A named lookup uses one temporary Gemini tab in the requesting window.
// Keep no transcript in the service worker or on disk.
(() => {
  const origin='https://gemini.google.com';
  const chat=/^(?:\/u\/\d+)?(?:\/app\/([\w-]+)|\/gem\/([\w-]+)\/([\w-]+))\/?$/;
  const validRoute=/^(?:\/u\/\d+)?(?:\/app(?:\/[\w-]+)?|\/gem\/[\w-]+(?:\/[\w-]+)?)?\/?$/;
  const accountOf=path=>String(path||'').match(/^\/u\/\d+/)?.[0] || '';
  const chatCore=p=>{
    const m=String(p||'').match(chat);
    if (!m) return '';
    return m[1] ? '/app/'+m[1] : '/gem/'+m[2]+'/'+m[3];
  };
  const chatIdOf=p=>{
    const m=String(p||'').match(chat);
    if (!m) return '';
    return m[1] || (m[2]+'/'+m[3]);
  };
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const TEMP_TABS_KEY='go-history-temp-tabs-v1';
  const SESSION_NONCE_KEY='go-history-session-nonce-v1';
  const activeLookupTabs=new Set();
  let tempTabQueue=Promise.resolve();
  let sessionNoncePromise=null;
  function getSessionNonce() {
    if (sessionNoncePromise) return sessionNoncePromise;
    sessionNoncePromise=(async()=>{
      const sess=chrome.storage?.session;
      if (sess?.get && sess?.set) {
        try {
          const existing=(await sess.get(SESSION_NONCE_KEY))?.[SESSION_NONCE_KEY];
          if (typeof existing==='string' && existing) return existing;
          const fresh=crypto.randomUUID();
          await sess.set({[SESSION_NONCE_KEY]:fresh});
          return fresh;
        } catch {}
      }
      return '';
    })();
    return sessionNoncePromise;
  }
  function withTempTabStore(fn) {
    const store=chrome.storage?.local;
    if (!store?.get || !store?.set) return Promise.resolve();
    const job=tempTabQueue.catch(()=>{}).then(()=>fn(store));
    tempTabQueue=job.catch(()=>{});
    return job;
  }
  function trackTempTab(id,meta={}) {
    if (!Number.isInteger(id)) return Promise.resolve();
    activeLookupTabs.add(id);
    return withTempTabStore(async store=>{
      const sessionNonce=await getSessionNonce();
      const saved=(await store.get(TEMP_TABS_KEY))?.[TEMP_TABS_KEY];
      const map=saved && typeof saved==='object' ? {...saved} : {};
      const prev=map[String(id)] && typeof map[String(id)]==='object' ? map[String(id)] : {};
      map[String(id)]={
        createdAt:prev.createdAt || Date.now(),
        updatedAt:Date.now(),
        ...(Number.isInteger(meta.windowId)?{windowId:meta.windowId}:(Number.isInteger(prev.windowId)?{windowId:prev.windowId}:{})),
        ...(typeof meta.url==='string' && meta.url?{url:meta.url}:(typeof prev.url==='string'?{url:prev.url}:{})),
        ...(sessionNonce?{sessionNonce}:{})
      };
      await store.set({[TEMP_TABS_KEY]:map});
    }).catch(()=>{});
  }
  function untrackTempTab(id) {
    if (Number.isInteger(id)) activeLookupTabs.delete(id);
    if (!Number.isInteger(id)) return Promise.resolve();
    return withTempTabStore(async store=>{
      const saved=(await store.get(TEMP_TABS_KEY))?.[TEMP_TABS_KEY];
      if (!saved || typeof saved!=='object' || !Object.hasOwn(saved,String(id))) return;
      const map={...saved};
      delete map[String(id)];
      if (Object.keys(map).length) await store.set({[TEMP_TABS_KEY]:map});
      else if (store.remove) await store.remove(TEMP_TABS_KEY);
      else await store.set({[TEMP_TABS_KEY]:{}});
    }).catch(()=>{});
  }
  function matchesTrackedTempTab(tab,meta,currentNonce) {
    if (!tab || tab.active) return false;
    if (!meta || typeof meta!=='object') return false;
    // Across browser restarts numeric tabId values are reassigned by Chromium.
    // Require matching browser-session nonce + expected URL + windowId before closing.
    if (!currentNonce || !meta.sessionNonce || meta.sessionNonce!==currentNonce) return false;
    if (Number.isInteger(meta.windowId) && Number.isInteger(tab.windowId) && tab.windowId!==meta.windowId) return false;
    if (typeof tab.url!=='string' || !tab.url.startsWith(origin+'/')) return false;
    if (typeof meta.url!=='string' || !meta.url.startsWith(origin+'/')) return false;
    try {
      const actual=new URL(tab.url), expected=new URL(meta.url);
      if (actual.origin!==origin || expected.origin!==origin) return false;
      const actualPath=actual.pathname.replace(/\/$/,'');
      const expectedPath=expected.pathname.replace(/\/$/,'');
      return actualPath===expectedPath;
    } catch {
      return false;
    }
  }
  function cleanupOrphanedTempTabs() {
    return withTempTabStore(async store=>{
      const currentNonce=await getSessionNonce();
      const saved=(await store.get(TEMP_TABS_KEY))?.[TEMP_TABS_KEY];
      if (!saved || typeof saved!=='object') return;
      const remaining={};
      for (const [key,meta] of Object.entries(saved)) {
        const id=Number(key);
        if (!Number.isInteger(id)) continue;
        if (activeLookupTabs.has(id)) {remaining[key]=meta;continue;}
        try {
          const tab=await chrome.tabs?.get?.(id);
          if (matchesTrackedTempTab(tab,meta,currentNonce)) {
            await chrome.tabs.remove(id).catch(()=>{});
          }
        } catch {}
      }
      if (Object.keys(remaining).length) await store.set({[TEMP_TABS_KEY]:remaining});
      else if (store.remove) await store.remove(TEMP_TABS_KEY);
      else await store.set({[TEMP_TABS_KEY]:{}});
    }).catch(()=>{});
  }
  void cleanupOrphanedTempTabs();
  chrome.runtime?.onStartup?.addListener(()=>void cleanupOrphanedTempTabs());
  chrome.runtime?.onInstalled?.addListener(()=>void cleanupOrphanedTempTabs());
  chrome.tabs?.onRemoved?.addListener(id=>{
    if (!activeLookupTabs.has(id)) void untrackTempTab(id);
  });
  async function deliver(id,message) {
    const until=Date.now()+12000;
    while (Date.now()<until) {
      try {
        const reply=await chrome.tabs.sendMessage(id,message,{frameId:0});
        if (reply && !reply.pending) return reply;
      } catch {
        // A newly opened tab may not have its content script yet, or it may have been closed.
        if (chrome.tabs?.get) {
          try {await chrome.tabs.get(id);} catch {return {error:'历史搜索页已关闭，请重试。'};}
        }
      }
      await pause(200);
    }
    return {error:'Gemini 网页尚未就绪，请稍后再接续。'};
  }
  async function localPaths(account,title,scope) {
    if (!chrome.storage.local.getKeys) return [];
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(title.toLowerCase()));
    const hash=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
    const start='go-history-v1:'+account+':'+hash+':';
    return (await chrome.storage.local.getKeys())
      .filter(key=>key.startsWith(start))
      .map(key=>{
        const tail=key.slice(start.length);
        if (tail.startsWith('/app/') || tail.startsWith('/gem/')) return scope+tail;
        if (tail.startsWith('gem/')) return scope+'/'+tail;
        return scope+'/app/'+tail;
      })
      .filter(path=>chat.test(path));
  }
  async function lookup(m,sender) {
    const source=new URL(sender.url), scope=accountOf(m.route);
    if (source.origin!==origin || !validRoute.test(m.route) ||
        accountOf(source.pathname)!==scope || !/^[0-9a-f]{64}$/.test(m.account)) return {error:'当前网页或账号范围无效。'};
    if (m.path && (!chat.test(m.path) || accountOf(m.path) && accountOf(m.path)!==scope)) return {error:'请选择当前账号中的 Gemini 原会话链接。'};
    if (!m.path && !m.previous && (typeof m.title!=='string' || !m.title.trim() || m.title.length>240)) return {error:'请提供旧会话的准确标题。'};
    const skipId=chatIdOf(m.route);
    let path=m.path?scope+chatCore(m.path):'';
    if (path && chatIdOf(path)===skipId) return {error:'这是当前会话，请指定要接续的旧会话。'};
    let selectedTitle=m.title || '',tabId,taken=false;
    const onActivate=info=>{
      if (info.tabId===tabId) {
        taken=true;
        void untrackTempTab(tabId);
      }
    };
    chrome.tabs.onActivated.addListener(onActivate);
    const available=async()=>!taken && !(await chrome.tabs.get(tabId)).active;
    try {
      let targetWindowId=sender.tab.windowId;
      if (Number.isInteger(targetWindowId) && chrome.windows?.get) {
        const win=await chrome.windows.get(targetWindowId).catch(()=>null);
        if (win && win.type && win.type!=='normal') targetWindowId=undefined;
      }
      const initialUrl=origin+(path || scope+'/search');
      const createOpts={active:false,url:initialUrl,...(Number.isInteger(targetWindowId)?{windowId:targetWindowId}:{})};
      const tab=await chrome.tabs.create(createOpts);
      tabId=tab.id;
      const tabWinId=Number.isInteger(tab.windowId)?tab.windowId:targetWindowId;
      await trackTempTab(tabId,{url:initialUrl,windowId:tabWinId});
      if (!path) {
        const [response,indexed]=await Promise.all([
          deliver(tabId,{type:'go-history:search',account:m.account,title:selectedTitle,skipId}),
          selectedTitle?localPaths(m.account,selectedTitle,scope):[]
        ]);
        if (response.error && !indexed.length) return response;
        const choices=new Map();
        for (const option of [...(response.matches || []),...indexed.map(path=>({path,title:selectedTitle}))]) {
          if (chat.test(option.path) && accountOf(option.path)===scope && chatIdOf(option.path)!==skipId) choices.set(option.path,option);
        }
        if (!choices.size) return {error:'在当前账号没有找到这个旧会话。请核对名称，或贴出 Gemini 原会话链接。'};
        if (choices.size>1) return {error:'有多个同名会话。请让用户指定原会话链接：\n'+[...choices.keys()].slice(0,6).map(p=>origin+p).join('\n')};
        ({path,title:selectedTitle}=choices.values().next().value);
        if (!await available()) return {error:'历史搜索页已被打开，请重试。'};
        const targetUrl=origin+path;
        await trackTempTab(tabId,{url:targetUrl,windowId:tabWinId});
        await chrome.tabs.update(tabId,{url:targetUrl});
      }
      return await deliver(tabId,{type:'go-history:read',account:m.account,path,title:selectedTitle,project:m.project || ''});
    } finally {
      try {if (tabId!=null && await available()) await chrome.tabs.remove(tabId);} catch {}
      finally {
        if (tabId!=null) await untrackTempTab(tabId);
        chrome.tabs.onActivated.removeListener(onActivate);
      }
    }
  }
  chrome.runtime.onMessage.addListener((m,sender,reply)=>{
    if (m?.type!=='go-history:lookup' || sender.id!==chrome.runtime.id || sender.frameId!==0 || !sender.tab || !sender.url) return;
    lookup(m,sender).then(reply,()=>reply({error:'暂时无法打开 Gemini 历史，请稍后重试。'}));
    return true;
  });
})();
