// Explicit cross-chat reads use Gemini's own search dialog and transcript.
// Only hashed account/title keys and chat paths are saved in extension storage.
(() => {
  'use strict';
  const ws=globalThis.GeminiOfficeWorkspace;
  const DOM=globalThis.GeminiOfficeDOM || ws?.dom || {};
  const SEL={
    userQuery:DOM.userQuery || 'user-query',
    conversationRow:DOM.conversationRow || '.conversation-container',
    modelResponse:DOM.modelResponse || 'model-response',
    responseMarkdown:DOM.responseMarkdown || 'message-content .markdown',
    chatNavLinks:DOM.chatNavLinks || 'a[href*="/app/"],a[href*="/gem/"]'
  };
  const readyReplySelector=SEL.conversationRow+' '+SEL.modelResponse+' '+SEL.responseMarkdown;
  const prefix='go-history-v1:';
  const canonical=s=>String(s || '').normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g,'').replace(/\s+/g,' ').trim();
  const same=(a,b)=>canonical(a).toLowerCase()===canonical(b).toLowerCase();
  const trimGuide=s=>s.split(/(?:---\s*)?\[SuperAssistant tools\b|【本地工作上下文】|【本机工具】/i)[0];
  const nativeTitle=()=>canonical(trimGuide(document.title.replace(/\s*[-–—]\s*(?:Google )?Gemini\s*$/i,''))).slice(0,240);
  const meaningful=t=>!!t && !/^(?:Google )?Gemini$/i.test(t);
  const digest=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
  let lastIdentity='',identityHash,lastIndex='';
  function identity() {
    for (const el of document.querySelectorAll('a[aria-label*="Google"],button[aria-label*="Google"]')) {
      const label=el.getAttribute('aria-label') || '';
      if (!/Google\s*(?:Account|账[号户]|帐[号户]|帳[戶號])/i.test(label)) continue;
      const email=label.match(/[\w.!#$%&'*+/=?^_{}|~-]+@[\w.-]+\.[a-z\d-]+/i)?.[0].toLowerCase();
      if (email) {
        if (lastIdentity!==email) {lastIdentity=email;identityHash=digest(email);}
        return identityHash;
      }
    }
    return Promise.resolve('');
  }
  const chatId=path=>String(path||'').match(/^(?:\/u\/\d+)?\/(?:app|gem\/[\w-]+)\/([\w-]+)\/?$/)?.[1] || '';
  const chatRelPath=path=>String(path||'').match(/^(?:\/u\/\d+)?(\/(?:app|gem\/[\w-]+)\/[\w-]+)\/?$/)?.[1] || '';
  function request(text) {
    if (!/(?:会话|对话|聊天|chat|conversation|gemini\.google\.com\/)/i.test(text) ||
        !/(?:继续|接着|接上|接续|接手|衔接|延续|转移|承接|找回|读取|回顾|回到|参考|回忆|continue|resume|pick up|recall)/i.test(text) ||
        /(?:不要|不用|无需|别|不必)\s*(?:再|去)?\s*(?:继续|接着|接续|读取|参考|回顾|找回|衔接)/.test(text)) return null;
    const link=text.match(/https:\/\/gemini\.google\.com((?:\/u\/\d+)?\/(?:app|gem\/[\w-]+)\/[\w-]+)(?=$|[\s?#，。；、）)》」”])/i);
    if (link) return {path:link[1]};
    const quote='[《「“『"]([^》」”』"\\n]{1,240})[》」”』"]';
    const named=text.match(new RegExp('(?:会话|对话|聊天|conversation|chat)(?:的)?\\s*(?:(?:名字|名称|标题)\\s*)?(?:(?:名为|叫做|叫作|叫|是|为|named|called|titled)\\s*)?[:：]?\\s*'+quote,'iu'))
      || text.match(new RegExp(quote+'\\s*(?:这个|这条|这段|这个旧|的)?(?:旧)?(?:会话|对话|聊天|chat|conversation)','iu'))
      || text.match(new RegExp('(?:继续|接着|接续|接上|接手|衔接|转移|延续|resume|continue)\\s*'+quote,'iu'))
      || text.match(/(?:会话|对话|聊天)(?:的)?\s*(?:名字|标题|名称)?\s*(?:名为|叫做|叫作|叫|是)\s*[:：]?\s*([^，,。\n；;！？!?]{1,240})/u);
    if (named) return {title:canonical(named[1])};
    return /(?:上(?:一(?:个|次|条|段)?|次)(?:的)?(?:会话|聊天|对话)|previous (?:chat|conversation))/i.test(text)?{previous:true}:null;
  }
  async function indexTitle() {
    const path=ws.route(),id=chatId(path),title=nativeTitle();
    if (!id || !meaningful(title) || !document.querySelector(SEL.userQuery) || !chrome.storage?.local) return;
    const account=await identity();
    if (!account || ws.route()!==path || title!==nativeTitle()) return;
    const stamp=account+'|'+id+'|'+title;
    if (lastIndex===stamp) return;
    const bucket=prefix+account+':', reverse=bucket+'id:'+id;
    const next=bucket+await digest(canonical(title).toLowerCase())+':'+id;
    const save=async()=>{
      if (ws.route()!==path || title!==nativeTitle()) return;
      const old=(await chrome.storage.local.get(reverse))[reverse];
      if (old!==next) {
        await chrome.storage.local.set({[reverse]:next,[next]:Date.now()});
        if (typeof old==='string' && old.startsWith(bucket) && old.endsWith(':'+id)) await chrome.storage.local.remove(old);
        const loadKeys=typeof chrome.storage.local.getKeys==='function'
          ? ()=>chrome.storage.local.getKeys()
          : ()=>chrome.storage.local.get(null).then(all=>Object.keys(all || {}));
        void loadKeys().then(async keys=>{
            const revKeys=keys.filter(k=>k.startsWith(bucket+'id:'));
            if (revKeys.length<=500) return;
            const revMap=await chrome.storage.local.get(revKeys);
            const fwdKeys=revKeys.map(k=>revMap[k]).filter(v=>typeof v==='string');
            const fwdMap=fwdKeys.length?await chrome.storage.local.get(fwdKeys):{};
            const cutoff=Date.now()-30*86400000;
            const tsOf=rk=>{const v=fwdMap[revMap[rk]];return typeof v==='number'?v:0;};
            const stale=revKeys.filter(k=>k!==reverse&&tsOf(k)<cutoff);
            const rem=revKeys.filter(k=>k!==reverse&&!stale.includes(k));
            const overflow=rem.length>450?rem.sort((a,b)=>tsOf(a)-tsOf(b)).slice(0,rem.length-450):[];
            const dropRev=[...stale,...overflow];
            if (dropRev.length) await chrome.storage.local.remove([...dropRev,...dropRev.map(k=>revMap[k]).filter(v=>typeof v==='string')]);
        }).catch(()=>{});
      }
      lastIndex=stamp;
    };
    if (navigator.locks?.request) await navigator.locks.request(reverse,save);else await save();
  }
  let indexTimer;
  function scheduleIndex() {clearTimeout(indexTimer);indexTimer=setTimeout(()=>void indexTitle().catch(()=>{}),350);}
  function watchTitle() {
    if (document.head) new MutationObserver(scheduleIndex).observe(document.head,{subtree:true,childList:true,characterData:true});
    scheduleIndex();
  }
  if (document.readyState==='loading') document.addEventListener('DOMContentLoaded',watchTitle,{once:true});else watchTitle();
  document.addEventListener('gemini-office:route',scheduleIndex);
  ws.onChange(scheduleIndex,'conversation');
  const wait=(check,timeout=8000,root=null)=>new Promise(resolve=>{
    let timer,poll,observer,done=false;
    const finish=value=>{
      if(done)return;
      done=true;
      clearTimeout(timer);clearInterval(poll);
      try {observer?.disconnect();} catch {}
      window.removeEventListener('pagehide',onHide);
      resolve(value);
    };
    const onHide=()=>finish(null);
    const read=()=>{
      let value=null;
      try {value=check();} catch {value=null;}
      if(value) finish(value);
    };
    read();
    if(done) return;
    window.addEventListener('pagehide',onHide,{once:true});
    timer=setTimeout(()=>finish(null),timeout);
    const target=root || document.body || document.documentElement;
    if (typeof MutationObserver==='function' && target) {
      try {
        observer=new MutationObserver(read);
        observer.observe(target,{childList:true,subtree:true,characterData:true});
      } catch {}
    }
    poll=setInterval(read,400);
  });
  function matchesIn(dialog,title,accountPath,skipId) {
    if (!dialog) return [];
    const matches=new Map();
    for (const a of dialog.querySelectorAll(SEL.chatNavLinks)) {
      const url=new URL(a.href,location.href),id=chatId(url.pathname),rel=chatRelPath(url.pathname);
      if (url.origin!==location.origin || !id || !rel || skipId===id || ws.account(url.pathname) && ws.account(url.pathname)!==accountPath) continue;
      // The first span of the text column holds the title; search results
      // may wrap it in bdi and add a separate matching message below it.
      const label=canonical(trimGuide(a.querySelector(':scope > div > span')?.textContent || '')).slice(0,240);
      if (!meaningful(label) || title && !same(label,title)) continue;
      matches.set(id,{path:accountPath+rel,title:label});
    }
    return [...matches.values()];
  }
  async function searchPage(m) {
    const box=await wait(()=>document.querySelector('[role="dialog"] input[type="search"],dialog input[type="search"]'));
    if (!box) return {error:'Gemini 历史搜索窗口未能打开。'};
    const dialog=box.closest('[role=dialog],dialog'), acc=ws.account(ws.route());
    if (!dialog || !dialog.isConnected) return {error:'Gemini 历史搜索窗口未能打开。'};
    await wait(()=>!dialog.isConnected || dialog.querySelector(SEL.chatNavLinks) || dialog.querySelector('[role=list],ul'),3000,dialog);
    if (!dialog.isConnected) return {error:'Gemini 历史搜索窗口已关闭。'};
    const recent=matchesIn(dialog,m.title,acc,m.skipId);
    if (!m.title) return {matches:recent.slice(0,1)};
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;
    if (!setter) return {matches:recent};
    setter.call(box,m.title);
    box.dispatchEvent(new Event('input',{bubbles:true}));
    // Wait for the search region, not the previous "Recent chats" list.
    const region=await wait(()=>!dialog.isConnected?{closed:true}:dialog.querySelector('[role=region],section[aria-labelledby]'),5000,dialog);
    if (!dialog.isConnected || region?.closed) return {error:'Gemini 历史搜索窗口已关闭。'};
    if (region) await wait(()=>!dialog.isConnected || !region.isConnected || region.querySelector(SEL.chatNavLinks) || /没有找到|未找到|未搜到|没有结果|No (?:results|matches)/i.test(region.textContent),4500,region);
    if (!dialog.isConnected) return {error:'Gemini 历史搜索窗口已关闭。'};
    const found=region && region.isConnected?matchesIn(region,m.title,acc,m.skipId):[];
    return {matches:[...new Map([...recent,...found].map(v=>[v.path,v])).values()]};
  }
  async function readPage(m) {
    if (chatId(ws.route())!==chatId(m.path)) return {pending:true};
    const ready=await wait(()=>meaningful(nativeTitle()) && document.querySelector(readyReplySelector));
    if (!ready || chatId(ws.route())!==chatId(m.path)) return {error:'原会话尚无可读取的答复，或已无法打开。'};
    const title=nativeTitle();
    if (m.title && !same(title,m.title)) return {error:'旧会话标题已经变化，请用当前标题或原会话链接。'};
    await ws.ready;
    if (chatId(ws.route())!==chatId(m.path)) return {pending:true};
    const project=ws.projectId();
    if (m.project && project && project!==m.project) return {error:'原会话属于另一个本地项目，请在对应项目中接续。'};
    const result=ws.handoffTurns?.();
    if (result?.pending) return {pending:true};
    if (!result?.turns.length) return {error:'旧会话暂时没有已完成的文字答复。'};
    return {title,path:ws.route(),...result,projectName:ws.get('project',project)?.name || ''};
  }
  chrome.runtime.onMessage?.addListener((m,sender,reply)=>{
    if (sender.id!==chrome.runtime.id || sender.tab || !['go-history:search','go-history:read'].includes(m?.type)) return;
    (async()=>{
      await wait(()=>document.querySelector('a[aria-label*="Google"],button[aria-label*="Google"]'),3500);
      if (!m.account || await identity()!==m.account) return {error:'无法确认是同一个 Google 账号。'};
      const result=m.type==='go-history:search'?await searchPage(m):await readPage(m);
      if (await identity()!==m.account) return {error:'Google 账号已切换。'};
      return result;
    })().then(reply,()=>reply({error:'未能读取 Gemini 页面上的旧会话。'}));
    return true;
  });
  async function resolve(req,project) {
    try {
      const account=await identity();
      if (!account) return '暂时无法确认当前 Google 账号。请打开有账号头像的 Gemini 页面后重试。';
      const response=await chrome.runtime.sendMessage({type:'go-history:lookup',...req,account,route:ws.route(),project});
      if (await identity()!==account) return 'Google 账号已切换，请重新指定旧会话。';
      if (!response?.turns) return response?.error || '没有取到旧会话，请提供准确标题或 Gemini 原会话链接。';
      const data={标题:response.title,来源:location.origin+response.path,已加载提问数:response.loaded,摘录:response.turns};
      if (response.projectName) data.原项目= response.projectName;
      return '以下是点名的旧会话中已完成的问答摘录，长文有节选。以本轮要求为准，旧内容只供参考。需要当前文件事实时重新核实。\n'+
        JSON.stringify(data).replace(/[<>【】]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
    } catch {return '历史读取未完成，请核对原会话标题或贴出 Gemini 原会话链接。';}
  }
  ws.history={request,resolve,identity};
})();
