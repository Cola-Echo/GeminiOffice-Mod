// Only this extension's packaged page can initiate its own version reload.
(async()=>{
  const state=document.getElementById('state');
  const runtime=chrome.runtime, current=runtime.getManifest();
  if (location.href.split(/[?#]/,1)[0]!==runtime.getURL('apply-update.html')) throw Error('更新页不属于当前扩展');
  const disk=await (await fetch(runtime.getURL('manifest.json'),{cache:'no-store'})).json();
  // Allow strict permission downgrades/subsets (e.g. moving debugger from required
  // permissions to optional_permissions) while blocking any privilege escalation.
  const set=list=>new Set(list||[]);
  const subset=(next,allowed)=>[...set(next)].every(item=>allowed.has(item));
  const scriptsAllowed=(cur,nxt)=>{
    const allowedMatches=set((cur.content_scripts||[]).flatMap(s=>s.matches||[]));
    const allowedWorlds=new Set(['ISOLATED','MAIN']);
    return (nxt.content_scripts||[]).every(s=>
      (s.matches||[]).every(m=>allowedMatches.has(m)) &&
      (!s.world || allowedWorlds.has(s.world)));
  };
  function permissionsCompatible(cur,nxt,allowRestore){
    const curReq=set(cur.permissions), curOpt=set(cur.optional_permissions);
    // Allow promoting already-declared optional permissions (e.g. downloads) into
    // required permissions while still rejecting any brand-new undeclared permission.
    const allowedReq=new Set([...curReq,...curOpt]);
    const allowedOpt=new Set([...curReq,...curOpt,'downloads','debugger']);
    if(!subset(nxt.permissions,allowedReq)) return false;
    if(!subset(nxt.optional_permissions,allowedOpt)) return false;
    const curHosts=set(cur.host_permissions), curOptHosts=set(cur.optional_host_permissions);
    // Allow promoting already-declared optional_host_permissions (e.g. http://*/*, https://*/*)
    // into required host_permissions while rejecting any undeclared host scope.
    const allowedHosts=new Set([...curHosts,...curOptHosts]);
    if(!subset(nxt.host_permissions,allowedHosts)) return false;
    if(!subset(nxt.optional_host_permissions,allowedHosts)) return false;
    if(!scriptsAllowed(cur,nxt)) return false;
    return true;
  }
  function versionNumber(text){
    if(typeof text!=='string' || !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){0,3}$/.test(text)) return null;
    const parts=text.split('.').map(Number);
    if(parts.some(n=>n>65535) || parts.every(n=>n===0)) return null;
    while(parts.length<4) parts.push(0);
    return parts.reduce((value,n)=>value*65536n+BigInt(n),0n);
  }
  const loadedVersion=versionNumber(current.version), diskVersion=versionNumber(disk.version);
  if (diskVersion===null || loadedVersion===null) {
    state.textContent='扩展权限范围已变化，请在浏览器的扩展页面查看。';return;
  }
  let restoring=false;
  if (diskVersion<loadedVersion) {
    try {
      const receipt=await (await fetch(runtime.getURL('release-switch.json'),{cache:'no-store'})).json();
      const left=Number(receipt.expires_ms)-Date.now();
      restoring=receipt.from===current.version && receipt.to===disk.version && left>0 && left<=120000;
    } catch {}
  }
  if (!permissionsCompatible(current,disk,restoring)) {
    state.textContent='扩展权限范围已变化，请在浏览器的扩展页面查看。';return;
  }
  const params=new URLSearchParams(location.search);
  const isSilent=params.getAll('silent').includes('1');
  const isWork=!isSilent && params.getAll('work').length===1 && params.get('work')==='1';
  const requestId=params.get('ack');
  const challenged=params.getAll('ack').length===1 && /^[a-f0-9]{32}$/.test(requestId||'');
  const resuming=params.has('resume');
  const tab=await chrome.tabs.getCurrent();
  const build=disk.version_name||'';
  if (resuming) {
    const {goOfficeUpdateChallenge:ch}=await chrome.storage.local.get('goOfficeUpdateChallenge');
    // A replacement updater can only finish the handoff that opened it.
    if (!isWork || !challenged || ch?.id!==requestId || ch.work!==true || ch.silent!==false ||
        ch.extensionId!==runtime.id || ch.windowId!==tab?.windowId || ch.version!==disk.version ||
        ch.build!==build || current.version!==disk.version || (current.version_name||'')!==build ||
        !Number.isSafeInteger(ch.at) || String(ch.at)!==params.get('resume') ||
        ch.at>Date.now() || Date.now()-ch.at>=60000) throw Error('更新请求已失效，请重新打开办公快捷方式');
  }
  function challenge(){
    return {id:requestId,extensionId:runtime.id,version:disk.version,build,pageTabId:tab?.id,
      windowId:tab?.windowId,work:isWork,silent:isSilent,at:Date.now()};
  }
  async function prepareReload(){
    const payload={};
    if (Number.isInteger(tab?.id)) payload.goOfficeUpdateTab=tab.id;
    if (challenged) payload.goOfficeUpdateChallenge=challenge();
    if (isWork && challenged) {
      if (!Number.isInteger(tab?.id) || tab.id<0 || !Number.isInteger(tab.windowId) || tab.windowId<0)
        throw Error('无法确认更新页所在的窗口');
      const peers=await chrome.tabs.query({windowId:tab.windowId});
      payload.goOfficeUpdateChallenge.onlyTab=peers.length===1 && peers[0].id===tab.id;
      // Local storage survives runtime.reload(), even if Chrome closes this tab.
      payload.goOfficeUpdateWork=requestId;
    } else await chrome.storage.local.remove('goOfficeUpdateWork');
    if (isWork) await chrome.storage?.session?.remove?.('goOfficePageReady')?.catch?.(()=>{});
    if (Object.keys(payload).length) await chrome.storage.local.set(payload);
  }
  const workUrl='https://gemini.google.com/app?hl=zh-CN';
  // A rebuilt unpacked trial can keep its version while changing the build on disk.
  const buildChanged=isWork && diskVersion===loadedVersion && current.version_name!==disk.version_name;
  if ((diskVersion>=loadedVersion && current.version!==disk.version) || restoring || buildChanged) {
    const targetBuild=disk.version_name||disk.version;
    if (sessionStorage.updateAttempt===targetBuild) {state.textContent='下次启动浏览器时将使用已安装版本。';return;}
    await prepareReload();
    sessionStorage.updateAttempt=targetBuild;
    state.textContent='正在加载 '+disk.version;
    runtime.reload();return;
  }
  if (current.version!==disk.version) {state.textContent='当前浏览器版本比磁盘版本新。';return;}
  if (challenged) await chrome.storage.local.set({goOfficeUpdateChallenge:challenge()});
  if(isWork)state.textContent='正在连接本机办公服务…';
  let failure;
  try {
    const receipt=await runtime.sendMessage({type:'go-office:ack-update',version:current.version,silent:isSilent});
    if (!receipt?.ok) throw Error(receipt?.error || '本机版本回执未收到');
  } catch(error) {failure=error;}
  if(failure){
    // A running profile can have the new manifest and the preceding worker until its next reload.
    if(!resuming && challenged && Number.isInteger(tab?.id) && sessionStorage.workerRefresh!==requestId){
      await prepareReload();
      sessionStorage.workerRefresh=requestId;
      state.textContent='正在重新连接扩展后台';
      runtime.reload();
      return;
    }
    throw failure;
  }
  const pending=await chrome.storage.local.get('goOfficeUpdateTab');
  if (Number.isInteger(tab?.id) && pending.goOfficeUpdateTab===tab.id)
    await chrome.storage.local.remove(['goOfficeUpdateTab','goOfficeUpdateWork']);
  if (isWork && await chrome.action?.getBadgeText?.({})==='重试') {
    await chrome.action.setBadgeText({text:''});
    await chrome.action.setTitle({title:current.action?.default_title||current.name});
  }
  state.textContent='已加载 '+current.version;
  if (isSilent && !isWork) {
    const self=await chrome.tabs?.getCurrent?.().catch(()=>null);
    if (Number.isInteger(self?.id) && chrome.tabs?.remove) {
      await chrome.tabs.remove(self.id).catch(()=>{});
      return;
    }
  }
  if (isWork) {
    await chrome.storage?.session?.remove?.('goOfficePageReady')?.catch?.(()=>{});
    location.replace(workUrl);
  }
})().catch(error=>{
  const message=String(error?.message||'未收到本机回执').slice(0,180);
  const state=document.getElementById('state');
  state.textContent='本机连接未完成。'+message+'。';
  const retry=document.createElement('button');
  retry.textContent='重新连接';
  retry.onclick=()=>{
    const url=new URL(location.href);
    if (!url.searchParams.has('resume')) return location.reload();
    url.searchParams.delete('resume');
    location.replace(url.href);
  };
  state.after(retry);
});
