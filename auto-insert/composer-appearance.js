// Presentation for SuperAssistant's composer controls. Its staged instructions
// and attachments remain in the adapter's own DOM and submission pipeline.
(() => {
  'use strict';
  const ws=globalThis.GeminiOfficeWorkspace;
  const DOM=globalThis.GeminiOfficeDOM || ws?.dom || {};
  const composerSelector=DOM.composer || 'input-area-v2,.input-area';
  const key='go-office-composer-details';
  const compact='data-go-compact-composer',guideOnly='data-go-instructions-only';
  const guide='[aria-label="Remove MCP Instructions"]';
  let detailed=false,changedSinceRead=false,host,tree,style;
  const storage=chrome.storage?.local;

  function classifyChips() {
    if (!tree || detailed) return;
    if (!style.isConnected) tree.append(style);
    const items=tree.querySelector('.bar')?.children;
    const onlyInstructions=items?.length>0 && [...items].every(item=>item.matches('.chip') && item.querySelector(guide));
    host.toggleAttribute(guideOnly,Boolean(onlyInstructions));
  }
  const chipsObserver=new MutationObserver(classifyChips);
  function connect() {
    const next=document.getElementById('mcp-input-chips-host');
    if (next===host && next?.shadowRoot===tree) return;
    chipsObserver.disconnect();
    host?.removeAttribute(compact);
    host?.removeAttribute(guideOnly);
    host=next;tree=next?.shadowRoot;
    if (!tree) return;
    style=tree.querySelector('style[data-go-guide-style]') || document.createElement('style');
    style.dataset.goGuideStyle='';
    style.textContent=':host(['+compact+']) .chip:has('+guide+') {display:none !important}';
    host.toggleAttribute(compact,!detailed);
    classifyChips();
    chipsObserver.observe(tree,{subtree:true,childList:true,attributes:true,attributeFilter:['aria-label','class']});
  }
  function apply(value) {
    detailed=value===true;
    document.documentElement?.toggleAttribute(compact,!detailed);
    connect();
    if (host) {
      host.toggleAttribute(compact,!detailed);
      if (detailed) host.removeAttribute(guideOnly);
      else classifyChips();
    }
    document.dispatchEvent(new Event('gemini-office:composer-appearance'));
  }
  ws.composerAppearance={
    get detailed(){return detailed;},
    async setDetailed(value) {
      if (storage) await storage.set({[key]:value});
      apply(value);
    }
  };
  let watchingDoc=false, watchedRoot=null;
  function nativeOwnsPage() {
    const native=globalThis.GeminiOfficeNative;
    if (!native) return false;
    if (typeof native.ownsPage==='function') return !!native.ownsPage();
    return !!native.active?.();
  }
  function hasSuperAssistantControls() {
    return !!document.getElementById('mcp-input-chips-host') || !!document.querySelector('button[aria-label^="MCP Settings"]');
  }
  function desiredObserveTarget() {
    const settings=document.querySelector('button[aria-label^="MCP Settings"]');
    const area=settings?.closest?.(composerSelector)||(DOM.composer?document.querySelector(DOM.composer):document.querySelector('input-area-v2,.input-area'));
    if (area) return {root:area,opts:{childList:true,subtree:true}};
    const hostParent=document.getElementById('mcp-input-chips-host')?.parentElement;
    if (hostParent) return {root:hostParent,opts:{childList:true,subtree:true}};
    const fallback=document.body||document.documentElement||document;
    return {root:fallback,opts:{childList:true,subtree:false}};
  }
  const docObserver=new MutationObserver(()=>{
    if (nativeOwnsPage() && !hasSuperAssistantControls()) {
      stopDocObserver();
      return;
    }
    document.documentElement?.toggleAttribute(compact,!detailed);
    if (!host?.isConnected || !tree) connect();
  });
  function stopDocObserver() {
    if (watchingDoc) {docObserver.disconnect();watchingDoc=false;watchedRoot=null;}
    if (!document.getElementById('mcp-input-chips-host')) {
      chipsObserver.disconnect();
      host=null;tree=null;
    }
  }
  function syncDocObserver() {
    if (nativeOwnsPage() && !hasSuperAssistantControls()) {
      stopDocObserver();
      return;
    }
    const {root,opts}=desiredObserveTarget();
    if (!watchingDoc || watchedRoot!==root) {
      docObserver.disconnect();
      docObserver.observe(root,opts);
      watchingDoc=true;
      watchedRoot=root;
    }
    document.documentElement?.toggleAttribute(compact,!detailed);
    if (!host?.isConnected || !tree) connect();
  }
  chrome.storage?.onChanged?.addListener((changes,area)=>{
    if (area!=='local') return;
    if (changes[key]) {changedSinceRead=true;apply(changes[key].newValue);}
    if (changes.goOfficeEngine || changes.goNativeTools) queueMicrotask(syncDocObserver);
  });
  const nativeStateObserver=new MutationObserver(syncDocObserver);
  const watchNativeState=()=>{
    if (document.documentElement) nativeStateObserver.observe(document.documentElement,{attributes:true,attributeFilter:['data-go-native-state']});
  };
  if (document.documentElement) watchNativeState();
  else document.addEventListener('DOMContentLoaded',watchNativeState,{once:true});
  window.addEventListener('gemini-office:native-state',syncDocObserver);
  window.addEventListener('gemini-office:native-ready',syncDocObserver);
  window.addEventListener('pagehide',stopDocObserver);
  window.addEventListener('pageshow',syncDocObserver);
  apply(false);
  if (storage) void storage.get(key).then(data=>{if (!changedSinceRead && data[key]===true) apply(true);}).catch(()=>{});
  const nativeReady=globalThis.GeminiOfficeNative?.ready;
  if (nativeReady && typeof nativeReady.then==='function' && !document.getElementById('mcp-input-chips-host')) {
    void nativeReady.then(syncDocObserver,syncDocObserver);
  } else {
    syncDocObserver();
  }
})();
