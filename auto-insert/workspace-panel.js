(() => {
  'use strict';
  const __extId = chrome.runtime?.id || '';
  if (__extId && document.documentElement) {
    const __owner = document.documentElement.dataset.goOwnerExtId || '';
    if (__owner && __owner !== __extId) {
      console.warn('[GeminiOffice] Duplicate extension instance blocked in workspace-panel:', __extId, 'owner:', __owner);
      return;
    }
    if (!__owner) document.documentElement.dataset.goOwnerExtId = __extId;
  }
  const ws=globalThis.GeminiOfficeWorkspace;
  // S8-08: Consolidate all Gemini DOM selectors onto globalThis.GeminiOfficeDOM (with isolated-VM fallbacks).
  const DOM_FALLBACK=Object.freeze({
    conversationRow:'.conversation-container',
    modelResponse:'model-response',
    responseResultPanel:'model-response .function-results-panel[data-call-id]',
    sidenav:'bard-sidenav',
    sidenavChatLinks:'bard-sidenav a[href*="/app/"], bard-sidenav a[href*="/gem/"], nav a[href*="/app/"], nav a[href*="/gem/"]',
    editor:'.ql-editor[contenteditable="true"]',
    composerArea:'input-area-v2,.input-area,rich-textarea',
    sendButton:'button[aria-label*="发送"],button[aria-label*="Send" i]',
    stopButton:'button[aria-label*="停止"],button[aria-label*="Stop" i]',
    ownUi:'[data-go-ui]'
  });
  function domSel(key) {
    const dom=globalThis.GeminiOfficeDOM;
    if (dom) {
      if (typeof dom.sel==='function') {
        const v=dom.sel(key);
        if (v) return v;
      }
      if (typeof dom[key]==='string' && dom[key]) return dom[key];
      if (key==='conversationRow' && typeof dom.conversationContainer==='string' && dom.conversationContainer) return dom.conversationContainer;
      if (key==='editor' && typeof dom.qlEditor==='string' && dom.qlEditor) return dom.qlEditor;
    }
    return DOM_FALLBACK[key] || '';
  }
  let root,launcher,panel,body,status,tab='projects',lastRenderedTab='',lastBodyKey='',editing=false,open=false,currentPath='';
  let swarmHost=null,swarmDrawer=null;
  let meter,meterLabel,meterBar,contextListenerBound=false;
  let projectPill,pillMain,pillName,pillExit,pillToast,pillToastTimer,nativeModeSwitch;
  let permWrap,permBtn,permPopover,permOpen=false,permSyncedAt=0,permFetching=null;
  let panelNotice='',panelNoticeTimer=0;
  let pendingDeleteKey='',pendingDeleteTimer=0,cancelEditingDelete=null;
  let openActionKey='',draggedChat=null;
  const expandedProjects=new Map(),collapsedSearchRows=new Set();
  // Keep unsaved controls and their original revision in this tab, scoped to the account.
  const projectDrafts=new Map();
  let unassignedExpanded=true;
  const SETTINGS_VIEW_KEY='go-settings-view-mode';
  let settingsViewMode=(()=>{try{return localStorage.getItem(SETTINGS_VIEW_KEY)==='full'?'full':'minimal';}catch{return 'minimal';}})();
  function setSettingsViewMode(nextMode) {
    settingsViewMode=nextMode==='full'?'full':'minimal';
    try{localStorage.setItem(SETTINGS_VIEW_KEY,settingsViewMode);}catch{}
    paintMeter();
    globalThis.GeminiOfficeIDE?.refreshLayout();
    render();
  }
  let currentTheme='',themeObserver=null,themeMediaBound=false;
  const programReviewWraps=new Map();

  function detectGeminiTheme() {
    const bodyEl=document.body, docEl=document.documentElement;
    const hasCls=(n,c)=>Boolean(n?.classList?.contains(c));
    if (hasCls(bodyEl,'dark-theme') || hasCls(docEl,'dark-theme') || hasCls(bodyEl,'dark') ||
        bodyEl?.dataset?.theme==='dark' || docEl?.dataset?.theme==='dark') return 'dark';
    if (hasCls(bodyEl,'light-theme') || hasCls(docEl,'light-theme') || hasCls(bodyEl,'light') ||
        bodyEl?.dataset?.theme==='light' || docEl?.dataset?.theme==='light') return 'light';
    try {
      const target=bodyEl || docEl;
      if (target && typeof getComputedStyle==='function') {
        const bg=getComputedStyle(target).backgroundColor || '';
        const m=bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
        if (m && (m[4]===undefined || Number(m[4])>0.1)) {
          const lum=0.2126*Number(m[1])+0.7152*Number(m[2])+0.0722*Number(m[3]);
          return lum<128?'dark':'light';
        }
      }
    } catch {}
    try {
      if (typeof window.matchMedia==='function' && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
    } catch {}
    return 'light';
  }
  function syncGeminiTheme() {
    const next=detectGeminiTheme();
    currentTheme=next;
    if (document.documentElement?.dataset && document.documentElement.dataset.goTheme!==next) {
      document.documentElement.dataset.goTheme=next;
    }
    if (root?.dataset && root.dataset.goTheme!==next) root.dataset.goTheme=next;
    if (swarmHost?.dataset && swarmHost.dataset.goTheme!==next) swarmHost.dataset.goTheme=next;
    const host=root?.getRootNode?.()?.host;
    if (host?.dataset && host.dataset.goTheme!==next) host.dataset.goTheme=next;
    for (const wrap of programReviewWraps.values()) {
      if (wrap?.dataset && wrap.dataset.goTheme!==next) wrap.dataset.goTheme=next;
    }
  }
  function startThemeObserver() {
    syncGeminiTheme();
    if (!themeObserver && typeof MutationObserver==='function') {
      themeObserver=new MutationObserver(()=>{syncGeminiTheme();});
      const opts={attributes:true,attributeFilter:['class','style','data-theme']};
      if (document.documentElement) themeObserver.observe(document.documentElement,opts);
      if (document.body) themeObserver.observe(document.body,opts);
    } else if (themeObserver && document.body) {
      try {themeObserver.observe(document.body,{attributes:true,attributeFilter:['class','style','data-theme']});} catch {}
    }
    if (!themeMediaBound && typeof window.matchMedia==='function') {
      themeMediaBound=true;
      try {
        const mq=window.matchMedia('(prefers-color-scheme: dark)');
        mq.addEventListener?.('change',syncGeminiTheme);
      } catch {}
    }
  }
  function setPanelNotice(msg,ms=5000) {
    panelNotice=String(msg || '');
    clearTimeout(panelNoticeTimer);
    panelNoticeTimer=0;
    if (panelNotice && ms>0) {
      const captured=panelNotice;
      panelNoticeTimer=setTimeout(()=>{
        if (panelNotice===captured) {
          panelNotice='';
          if (status) status.textContent=ws.error || '';
        }
      },ms);
    }
    if (status) status.textContent=ws.error || panelNotice || '';
  }
  function clearPanelNotice() {
    panelNotice='';
    clearTimeout(panelNoticeTimer);
    panelNoticeTimer=0;
    if (status) status.textContent=ws.error || '';
  }
  function clearPendingDelete() {
    pendingDeleteKey='';
    clearTimeout(pendingDeleteTimer);
    pendingDeleteTimer=0;
  }
  function armPendingDelete(key,hint,onReset) {
    clearPendingDelete();
    pendingDeleteKey=key;
    if (hint) setPanelNotice(hint,4600);
    pendingDeleteTimer=setTimeout(()=>{
      if (pendingDeleteKey===key) {
        pendingDeleteKey='';
        pendingDeleteTimer=0;
        if (typeof onReset==='function') onReset();
        else if (open && !editing) render();
      }
    },4500);
  }
  const SVG_NS='http://www.w3.org/2000/svg';
  const ICON_PATHS={
    attachment:['M21 11.5 12 20.5a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8-8'],
    edit:['M16.862 3.487a2.1 2.1 0 0 1 2.97 2.97L8.25 18.04 4 19.25l1.21-4.25L16.862 3.487z'],
    trash:['M4 7h16','M10 11v6','M14 11v6','M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12','M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3'],
    folder:['M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z'],
    plus:['M12 5v14','M5 12h14'],
    more:['M4 12h.6','M11.7 12h.6','M19.4 12h.6'],
    chevronRight:['M9 6l6 6-6 6'],
    chevronDown:['M6 9l6 6 6-6'],
    move:['M7 7h10l-3-3','M17 17H7l3 3','M17 7l-3 3','M7 17l3-3'],
    refresh:['M20 11a8 8 0 1 0-2.34 5.66','M20 4v7h-7'],
    chat:['M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 3V6z']
  };
  function svgIcon(name,size=14,cl='') {
    const svg=document.createElementNS(SVG_NS,'svg');
    svg.setAttribute('width',String(size));
    svg.setAttribute('height',String(size));
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('fill','none');
    svg.setAttribute('stroke','currentColor');
    svg.setAttribute('stroke-width','1.85');
    svg.setAttribute('stroke-linecap','round');
    svg.setAttribute('stroke-linejoin','round');
    svg.setAttribute('aria-hidden','true');
    if (cl) svg.setAttribute('class',cl);
    for (const d of (ICON_PATHS[name] || [])) {
      const p=document.createElementNS(SVG_NS,'path');
      p.setAttribute('d',d);
      svg.append(p);
    }
    return svg;
  }
  const PERMISSION_TIERS=[
    {value:'autonomous',label:'全自动',op:'desktop_autonomous',desc:'自动执行已授权的操作，受限步骤不弹窗。按 Ctrl+Alt+Shift+Backspace 急停。'},
    {value:'supervised',label:'监督确认',op:'desktop_supervised',desc:'高风险操作先确认。'},
    {value:'readonly',label:'只读核验',op:'desktop_readonly',desc:'仅允许读取查看与核验，禁止一切写入与操作。'}
  ];
  const PERMISSION_BY_VALUE=new Map(PERMISSION_TIERS.map(t=>[t.value,t]));
  const AUTONOMOUS_ACK_KEY='goAutonomousAcknowledgedAt';
  const POLICY_CORRUPT_TEXT='检测到策略配置文件 runtime-policy.json 损坏，已自动降级为只读保护模式。';
  let modePending=false, modeIssue=null, permissionRevision=0;
  const permState={mode:'supervised',stopped:false,loaded:false,busy:false,error:'',policyCorrupt:false,autonomousAcknowledgedAt:null,overrides:null};
  function normalizeAccessMode(raw) {
    const v=String(raw || '').trim().toLowerCase();
    if (v==='autonomous') return 'autonomous';
    if (v==='readonly') return 'readonly';
    if (v==='supervised' || v==='full' || v==='trusted' || v==='background' || v==='normal') return 'supervised';
    return '';
  }
  function permissionMode(info) {
    return normalizeAccessMode(info?.policy_v2?.mode ?? info?.access_mode);
  }
  function activePermTier() {
    return PERMISSION_BY_VALUE.get(permState.mode) || PERMISSION_BY_VALUE.get('supervised');
  }
  if (chrome.storage?.local?.get) {
    void Promise.resolve(chrome.storage.local.get(AUTONOMOUS_ACK_KEY)).then(data=>{
      const v=data?.[AUTONOMOUS_ACK_KEY];
      if (typeof v==='string' && v.trim() && !permState.autonomousAcknowledgedAt) {
        permState.autonomousAcknowledgedAt=v.trim();
      }
    }).catch(()=>{});
  }
  const NOTIFY_DEFAULT={desktopMode:'smart',enabled:true,onComplete:true,onIntervention:true,suppressWhenFocused:true,sound:false,muteUntil:0};
  let notifyPrefs={...NOTIFY_DEFAULT}, suppressWebNotify=true, notifyWriteChain=Promise.resolve();
  function syncNotifyDatasetFlags() {
    const rootEl=document.documentElement;
    if (!rootEl?.dataset) return;
    const isOn=notifyPrefs.desktopMode!=='off' && notifyPrefs.enabled===true;
    rootEl.dataset.goNativeNotifyActive=isOn?'1':'0';
    rootEl.dataset.goSuppressWebNotify=suppressWebNotify?'1':'0';
  }
  function mergeNotifyPrefs(raw) {
    if (!raw || typeof raw!=='object') return {...NOTIFY_DEFAULT};
    const validModes=['off','critical_only','smart','all'];
    let desktopMode=validModes.includes(raw.desktopMode)?raw.desktopMode:
      (raw.enabled===false?'off':(raw.onComplete===false && raw.onIntervention!==false?'critical_only':'smart'));
    if (raw.enabled===false) desktopMode='off';
    const enabled=desktopMode!=='off';
    return {
      desktopMode,
      enabled,
      onComplete:enabled && ((desktopMode==='smart' || desktopMode==='all')?raw.onComplete!==false:raw.onComplete===true),
      onIntervention:enabled && ((desktopMode==='critical_only' || desktopMode==='smart' || desktopMode==='all')?raw.onIntervention!==false:raw.onIntervention===true),
      suppressWhenFocused:raw.suppressWhenFocused!==false,
      sound:raw.sound===true,
      muteUntil:Number.isFinite(Number(raw.muteUntil))?Number(raw.muteUntil):0
    };
  }
  function syncNotifyControls() {
    if (!body) return;
    syncModeSettings();
    const en=body.querySelector('[data-go-notify="enabled"]');
    const comp=body.querySelector('[data-go-notify="onComplete"]');
    const sup=body.querySelector('[data-go-notify="suppressWhenFocused"]');
    const snd=body.querySelector('[data-go-notify="sound"]');
    const webSup=body.querySelector('[data-go-notify="suppressWebNotify"]');
    const note=body.querySelector('[data-go-notify-mute]');
    const isOn=notifyPrefs.desktopMode!=='off' && notifyPrefs.enabled===true;
    if (en) en.checked=isOn;
    if (comp) {comp.checked=isOn && notifyPrefs.onComplete===true;comp.disabled=!isOn;}
    if (sup) {sup.checked=notifyPrefs.suppressWhenFocused!==false;sup.disabled=!isOn;}
    if (snd) {snd.checked=notifyPrefs.sound===true;snd.disabled=!isOn;}
    if (webSup) webSup.checked=suppressWebNotify!==false;
    if (note) {
      const remaining=Math.ceil((Number(notifyPrefs.muteUntil || 0)-Date.now())/60000);
      note.hidden=!(remaining>0);
      if (remaining>0) note.textContent='弹窗提醒已临时静音（约 '+remaining+' 分钟后恢复）';
    }
  }
  function loadNotifyPrefs() {
    syncNotifyDatasetFlags();
    const store=chrome.storage?.local;
    if (!store?.get) return;
    void Promise.resolve(store.get(['goOfficeNotify','goSuppressWebNotify'])).then(data=>{
      notifyPrefs=mergeNotifyPrefs(data?.goOfficeNotify);
      suppressWebNotify=data?.goSuppressWebNotify!==false;
      syncNotifyDatasetFlags();
      if (open && tab==='settings' && !editing) syncNotifyControls();
    }).catch(()=>{});
  }
  function updateSuppressWebNotify(next) {
    suppressWebNotify=Boolean(next);
    syncNotifyDatasetFlags();
    const store=chrome.storage?.local;
    if (!store?.set) {
      syncNotifyControls();
      return Promise.resolve();
    }
    const run=async()=>{
      await store.set({goSuppressWebNotify:suppressWebNotify});
      syncNotifyControls();
    };
    const task=notifyWriteChain.then(run);
    notifyWriteChain=task.catch(()=>{});
    return task;
  }
  function updateNotifyPrefs(patch) {
    const store=chrome.storage?.local;
    if (!store?.set) return Promise.reject(new Error('无法保存桌面提醒，请检查扩展存储。'));
    const run=async()=>{
      const latest=store.get?mergeNotifyPrefs((await store.get('goOfficeNotify'))?.goOfficeNotify):notifyPrefs;
      const merged={...latest,...patch};
      if (patch.enabled===false || patch.desktopMode==='off') {
        merged.desktopMode='off';merged.enabled=false;merged.onComplete=false;merged.onIntervention=false;
      } else if (patch.desktopMode==='smart' || patch.desktopMode==='all') {
        merged.enabled=true;
        if (!('onIntervention' in patch)) merged.onIntervention=true;
        if (!('onComplete' in patch)) merged.onComplete=true;
      } else if (patch.desktopMode==='critical_only') {
        merged.enabled=true;
        if (!('onIntervention' in patch)) merged.onIntervention=true;
        if (!('onComplete' in patch)) merged.onComplete=false;
      } else if (patch.enabled===true && !('desktopMode' in patch)) {
        merged.desktopMode=(latest.desktopMode==='off' || merged.onComplete!==false)?'smart':'critical_only';
        merged.onIntervention=true;
        if (!('onComplete' in patch) && latest.desktopMode==='off') merged.onComplete=true;
      } else if ('onComplete' in patch && merged.enabled && !('desktopMode' in patch)) {
        if (patch.onComplete===true && merged.desktopMode==='critical_only') merged.desktopMode='smart';
      }
      const next=mergeNotifyPrefs(merged);
      if ((patch.enabled===true || (patch.desktopMode && patch.desktopMode!=='off')) && next.muteUntil>Date.now()) next.muteUntil=0;
      await store.set({goOfficeNotify:next});
      notifyPrefs=next;
      syncNotifyDatasetFlags();
      syncNotifyControls();
    };
    const task=notifyWriteChain.then(()=>navigator.locks?.request?navigator.locks.request('gemini-office:notify-prefs',run):run());
    notifyWriteChain=task.catch(()=>{});
    return task;
  }
  function syncSettingsPermControls() {
    if (!body) return;
    syncModeSettings();
    const select=body.querySelector('[data-go-perm-select]');
    const resume=body.querySelector('[data-go-perm-resume]');
    const corruptBox=body.querySelector('[data-go-perm-corrupt]');
    const repairBtn=body.querySelector('[data-go-perm-repair]');
    const tier=activePermTier();
    if (select) {
      select.value=permState.loaded?tier.value:'';
      select.disabled=!permState.loaded || permState.busy || modePending || permState.stopped || permState.policyCorrupt;
    }
    if (resume) {
      resume.hidden=!permState.stopped;
      resume.disabled=permState.busy;
    }
    if (corruptBox) corruptBox.hidden=!permState.policyCorrupt;
    if (repairBtn) repairBtn.disabled=permState.busy;
  }
  function paintPermControls() {
    syncSettingsPermControls();
    if (!permBtn || !permPopover) return;
    const tier=activePermTier();
    const tierKey=permState.stopped?'stopped':permState.policyCorrupt?'corrupt':permState.loaded?tier.value:'unknown';
    permBtn.dataset.tier=tierKey;
    permBtn.setAttribute('aria-expanded',String(permOpen));
    permBtn.disabled=permState.busy || modePending;
    const labelText=permState.stopped?'已急停':permState.policyCorrupt?'策略损坏':permState.loaded?tier.label:'权限';
    const labelNode=permBtn.querySelector('.go-perm-label');
    if (labelNode) labelNode.textContent=labelText;
    else permBtn.textContent=labelText;
    const accessible=permState.stopped
      ? '电脑权限：已急停，点击展开菜单恢复桌面操作'
      : permState.policyCorrupt
        ? '电脑权限：策略配置文件已损坏（只读保护），点击一键修复'
        : permState.loaded
          ? '电脑权限：'+tier.label
          : '电脑权限，点击查看或切换权限等级';
    permBtn.setAttribute('aria-label',accessible);
    permBtn.title=accessible;
    permPopover.hidden=!permOpen;
    if (!permOpen) {
      permPopover.querySelector('details').open=false;
      return;
    }
    scheduleDockPlacement();
    const stopBox=permPopover.querySelector('.go-perm-stop-banner');
    if (stopBox) stopBox.hidden=!permState.stopped;
    const resumeBtn=permPopover.querySelector('.go-perm-resume');
    if (resumeBtn) resumeBtn.disabled=permState.busy;
    const corruptBox=permPopover.querySelector('.go-perm-corrupt-banner');
    if (corruptBox) corruptBox.hidden=!permState.policyCorrupt;
    const repairBtn=permPopover.querySelector('.go-perm-repair');
    if (repairBtn) repairBtn.disabled=permState.busy;
    for (const opt of permPopover.querySelectorAll('[data-perm-tier]')) {
      const selected=permState.loaded && !permState.stopped && opt.dataset.permTier===tier.value;
      opt.setAttribute('aria-checked',String(selected));
      opt.toggleAttribute('data-active',selected);
      opt.disabled=permState.busy || modePending;
    }
    const errEl=permPopover.querySelector('.go-perm-error');
    if (errEl) {
      errEl.textContent=permState.error || '';
      errEl.hidden=!permState.error;
    }
  }
  function applyPermissionInfo(raw,broadcast=false) {
    const info=raw?.status && typeof raw.status==='object'?raw.status:raw;
    if (!info || typeof info!=='object') return;
    const pv2=info.policy_v2 && typeof info.policy_v2==='object'?info.policy_v2:null;
    const rawMode=pv2?.mode!==undefined?pv2.mode:info.access_mode;
    const mode=permissionMode(info);
    if (mode) {
      if (!permState.loaded || mode!==permState.mode) modeIssue=null;
      permState.mode=mode;
    } else if (rawMode!==undefined) permState.loaded=false;
    if (mode==='autonomous') {
      for (const id of programReviews.keys()) clearProgramReview(id);
    }
    if (typeof info.desktop_stopped==='boolean') permState.stopped=info.desktop_stopped;
    if (typeof info.policy_corrupt==='boolean') permState.policyCorrupt=info.policy_corrupt;
    else if (typeof pv2?.corrupt==='boolean') permState.policyCorrupt=pv2.corrupt;
    const ov=(info.policy_overrides && typeof info.policy_overrides==='object')
      ? info.policy_overrides
      : (pv2?.overrides && typeof pv2.overrides==='object'?pv2.overrides:null);
    if (ov) permState.overrides={...ov};
    const ack=info.autonomous_acknowledged_at ?? pv2?.autonomous_acknowledged_at;
    if (typeof ack==='string' && ack.trim()) {
      permState.autonomousAcknowledgedAt=ack.trim();
      if (chrome.storage?.local?.set) {
        void Promise.resolve(chrome.storage.local.set({[AUTONOMOUS_ACK_KEY]:permState.autonomousAcknowledgedAt})).catch(()=>{});
      }
    }
    if (mode) {
      permState.loaded=true;
      permState.error='';
      permSyncedAt=Date.now();
    }
    paintPermControls();
    if (broadcast && permState.loaded) {
      window.dispatchEvent(new CustomEvent('gemini-office:mode-changed',{
        detail:{
          access_mode:permState.mode,
          desktop_stopped:permState.stopped,
          policy_corrupt:permState.policyCorrupt,
          ...(pv2?{policy_v2:pv2}:{}),
          ...(info.policy_overrides?{policy_overrides:info.policy_overrides}:{}),
          ...(permState.autonomousAcknowledgedAt?{autonomous_acknowledged_at:permState.autonomousAcknowledgedAt}:{})
        }
      }));
    }
  }
  async function requestDesktopMode(operation,{broadcast=true,silent=false,mode='',autonomousAcknowledgedAt='',overrides=null}={}) {
    if (!operation || !chrome.runtime?.sendMessage) return null;
    const isRead=operation==='desktop_status';
    if (!isRead && permState.busy) return null;
    const revision=isRead?permissionRevision:++permissionRevision;
    const switchingAutonomous=operation==='desktop_autonomous' || mode==='autonomous';
    let firstAutonomousAck=false;
    let ackIso=autonomousAcknowledgedAt || '';
    if (switchingAutonomous && !permState.autonomousAcknowledgedAt) {
      firstAutonomousAck=true;
      ackIso=ackIso || new Date().toISOString();
    }
    if (!isRead) {permState.busy=true;permState.error='';paintPermControls();}
    try {
      const payload={
        type:'gemini-office:mode',
        operation,
        ...(mode?{mode}:{}),
        ...(ackIso?{autonomous_acknowledged_at:ackIso}:{}),
        ...(overrides && typeof overrides==='object'?{overrides}:{})
      };
      const info=await chrome.runtime.sendMessage(payload);
      if (isRead && revision!==permissionRevision) return null;
      if (info?.ok && (info.access_mode!==undefined || info.policy_v2 || typeof info.desktop_stopped==='boolean' || typeof info.policy_corrupt==='boolean')) {
        if (firstAutonomousAck && ackIso && permissionMode(info)==='autonomous') {
          permState.autonomousAcknowledgedAt=ackIso;
          if (chrome.storage?.local?.set) {
            void Promise.resolve(chrome.storage.local.set({[AUTONOMOUS_ACK_KEY]:ackIso})).catch(()=>{});
          }
        } else if (operation==='repair_policy') {
          permState.policyCorrupt=false;
        }
        applyPermissionInfo(info,broadcast && !isRead);
        return info;
      }
      if (!silent) {
        permState.error=info?.error || '本机权限服务暂未就绪';
        paintPermControls();
      }
      return null;
    } catch (err) {
      if (!silent) {
        permState.error=err?.message || '无法连接本机权限服务';
        paintPermControls();
      }
      return null;
    } finally {
      if (!isRead) {permState.busy=false;paintPermControls();}
    }
  }
  function ensurePermissionSynced(force=false) {
    if (!chrome.runtime?.sendMessage || modePending || permState.busy) return Promise.resolve(null);
    if (!force && permState.loaded && Date.now()-permSyncedAt<2000) return Promise.resolve(null);
    if (permFetching) return permFetching;
    const revision=permissionRevision;
    permFetching=requestDesktopMode('desktop_status',{broadcast:false,silent:!permOpen})
      .then(info=>{
        if (revision===permissionRevision && !permissionMode(info)) {
          permState.loaded=false;
          paintPermControls();
        }
        return info;
      })
      .finally(()=>{permFetching=null;});
    return permFetching;
  }
  const GEM_BINDINGS_KEY='go-gem-bindings-v1';
  let gemBindings={},gemBindingsLoaded=false,gemIncludeProjectMd=true,gemIncludeGlobalMd=true,gemIncludeSkillsCatalog=true,gemIncludeRepoMap=true,gemIncludeCodingPlaybook=true;
  let gemPreviewSeq=0;
  function currentGemId() {
    const routePath=ws.route();
    const parsed=globalThis.GeminiOfficeProtocol?.parseGemRoute?.(routePath);
    if (parsed?.gemId) return parsed.gemId;
    const m=String(routePath || '').split(/[?#]/,1)[0].match(/^(?:\/u\/\d+)?\/gem\/([\w-]+)(?:\/[\w-]+)?\/?$/);
    return m?m[1]:'';
  }
  function getPanelGemBundleInputs() {
    const activeProj=activeProject();
    if (typeof ws.getGemStaticBundleInputs==='function') {
      return ws.getGemStaticBundleInputs(activeProj?.root || '');
    }
    return {
      globalGeminiMd:'',
      projectGeminiMd:(activeProj?.root && ws.folderInfo?.(activeProj.root)?.instructions?.text) || '',
      skillsCatalog:'',
      repoMap:''
    };
  }
  function buildPanelGemExportOpts() {
    const activeProj=activeProject();
    const bundle=getPanelGemBundleInputs();
    return {
      project:activeProj?.root || '',
      includeCodingPlaybook:Boolean(gemIncludeCodingPlaybook),
      includeGlobalGeminiMd:Boolean(bundle.globalGeminiMd && gemIncludeGlobalMd),
      includeProjectGeminiMd:Boolean(bundle.projectGeminiMd && gemIncludeProjectMd),
      includeSkillsCatalog:Boolean(bundle.skillsCatalog && gemIncludeSkillsCatalog),
      includeRepoMap:Boolean(bundle.repoMap && gemIncludeRepoMap),
      globalGeminiMd:bundle.globalGeminiMd && gemIncludeGlobalMd?bundle.globalGeminiMd:'',
      projectGeminiMd:bundle.projectGeminiMd && gemIncludeProjectMd?bundle.projectGeminiMd:'',
      skillsCatalog:bundle.skillsCatalog && gemIncludeSkillsCatalog?bundle.skillsCatalog:'',
      repoMap:bundle.repoMap && gemIncludeRepoMap?bundle.repoMap:''
    };
  }
  function formatGemFloorBadge(status) {
    if (status==='tier_4k') return '已达 4K 缓存门槛 (Gemini 3 Pro)';
    if (status==='tier_2k') return '已达 2K 缓存门槛 (Gemini 2.5)';
    return '低于 2K 缓存门槛';
  }
  function styleGemFloorBadge(badge,status) {
    if (!badge) return;
    badge.dataset.floor=status || 'below_2k';
    badge.textContent=formatGemFloorBadge(status);
    if (status==='tier_4k') {
      badge.style.background='#e6f4ea';
      badge.style.color='#137333';
    } else if (status==='tier_2k') {
      badge.style.background='#e8f0fe';
      badge.style.color='#1967d2';
    } else {
      badge.style.background='#fef7e0';
      badge.style.color='#b06000';
    }
  }
  function refreshGemPreviewMetrics() {
    if (!body) return;
    const tokenEl=body.querySelector('[data-go-gem-tokens]');
    const badgeEl=body.querySelector('[data-go-gem-floor-badge]');
    if (!tokenEl && !badgeEl) return;
    const mySeq=++gemPreviewSeq;
    const opts=buildPanelGemExportOpts();
    const apply=res=>{
      if (mySeq!==gemPreviewSeq || !res) return;
      const tokens=Number(res.estTokens)||0;
      const chars=Number(res.chars)||0;
      if (tokenEl) tokenEl.textContent='估算 '+tokens+' tokens（'+chars+' 字符）';
      if (badgeEl) styleGemFloorBadge(badgeEl,res.cacheFloorStatus || 'below_2k');
    };
    if (typeof globalThis.GeminiOfficeNative?.exportGemInstructions==='function') {
      void Promise.resolve(globalThis.GeminiOfficeNative.exportGemInstructions(opts)).then(apply).catch(()=>{});
    } else if (typeof globalThis.GeminiOfficeProtocol?.buildGemStaticInstructions==='function') {
      try { apply(globalThis.GeminiOfficeProtocol.buildGemStaticInstructions({catalog:{tools:[]},...opts})); } catch {}
    }
  }
  function loadPanelGemBindings() {
    const store=chrome.storage?.local;
    if (!store?.get) return Promise.resolve(gemBindings);
    return Promise.resolve(store.get(GEM_BINDINGS_KEY)).then(data=>{
      const raw=data?.[GEM_BINDINGS_KEY];
      gemBindings=(raw && typeof raw==='object' && !Array.isArray(raw))?raw:{};
      gemBindingsLoaded=true;
      if (open && tab==='settings' && !editing) syncSettingsGemControls();
      return gemBindings;
    }).catch(()=>gemBindings);
  }
  function syncSettingsGemControls() {
    if (!body) return;
    const note=body.querySelector('[data-go-gem-note]');
    const bindBtn=body.querySelector('[data-go-gem-bind]');
    const gemId=currentGemId();
    const rec=gemId && gemBindings && typeof gemBindings==='object'?gemBindings[gemId]:null;
    const isBound=Boolean(rec && rec.disabled!==true && rec.version);
    if (note) {
      if (gemId) {
        if (isBound) {
          const bundled=rec.bundledSections && typeof rec.bundledSections==='object'?rec.bundledSections:{};
          const tags=[];
          if (bundled.codingPlaybook) tags.push('操作规约');
          if (bundled.globalGeminiMd) tags.push('全局GEMINI.md');
          if (bundled.projectGeminiMd || rec.includeProjectGeminiMd) tags.push('项目GEMINI.md');
          if (bundled.skillsCatalog) tags.push('技能目录');
          if (bundled.repoMap) tags.push('仓库结构');
          const tagSuffix=tags.length?('；已打包['+tags.join('/')+']首轮零重复注入'):'';
          note.textContent='当前 Gem（'+gemId+'）已绑定版本 GO_GEM_CAT_V='+rec.version+tagSuffix+'（目录变化自动回退）。';
        } else {
          note.textContent='当前 Gem（'+gemId+'）未绑定，首轮使用标准工具引导。勾选所需静态段后复制粘贴到 Gem 再点击绑定。';
        }
      } else {
        note.textContent='复制 GO_GEM_CAT_V2 静态前缀粘贴到自定义 Gem；进入 /gem/<id> 绑定后可跨窗命中 2K/4K 隐式缓存并跳过首轮重复注入。';
      }
    }
    if (bindBtn) {
      bindBtn.hidden=!gemId;
      bindBtn.textContent=isBound?'解绑当前 Gem':'绑定当前 Gem';
      bindBtn.setAttribute('aria-pressed',String(isBound));
      bindBtn.dataset.bound=isBound?'1':'0';
    }
    refreshGemPreviewMetrics();
  }
  chrome.storage?.onChanged?.addListener((changes,area)=>{
    if (area==='local' && changes[AUTONOMOUS_ACK_KEY]) {
      const v=changes[AUTONOMOUS_ACK_KEY].newValue;
      permState.autonomousAcknowledgedAt=typeof v==='string' && v.trim()?v.trim():null;
    }
    if (area==='local' && changes[GEM_BINDINGS_KEY]) {
      const next=changes[GEM_BINDINGS_KEY].newValue;
      gemBindings=(next && typeof next==='object' && !Array.isArray(next))?next:{};
      gemBindingsLoaded=true;
      if (open && tab==='settings' && !editing) syncSettingsGemControls();
    }
    if (area==='local' && changes.goOfficeNotify) {
      notifyPrefs=mergeNotifyPrefs(changes.goOfficeNotify.newValue);
      syncNotifyDatasetFlags();
      if (open && tab==='settings' && !editing) syncNotifyControls();
    }
    if (area==='local' && changes.goSuppressWebNotify) {
      suppressWebNotify=changes.goSuppressWebNotify.newValue!==false;
      syncNotifyDatasetFlags();
      if (open && tab==='settings' && !editing) syncNotifyControls();
    }
    if (area==='local' && Object.prototype.hasOwnProperty.call(changes,'office-all-sites')) {
      applyAllSitesEnabled(changes['office-all-sites'].newValue!==false);
    }
    if (area==='session' && changes.goDesktopModeStatus?.newValue?.status) {
      applyPermissionInfo(changes.goDesktopModeStatus.newValue.status,false);
    }
  });
  if (chrome.storage?.session?.get) {
    void Promise.resolve(chrome.storage.session.get('goDesktopModeStatus')).then(data=>{
      const snap=data?.goDesktopModeStatus;
      if (!permState.loaded && snap?.status && Number.isFinite(snap.at) && Date.now()-snap.at<30000) {
        applyPermissionInfo(snap.status,false);
      }
    }).catch(()=>{});
  }
  loadNotifyPrefs();

  const programReviews=new Map();
  function clearProgramReview(id) {
    if (!id) return;
    programReviews.get(id)?.remove();
    programReviews.delete(id);
    programReviewWraps.delete(id);
  }
  function nativeReviewTarget(callId) {
    const rows=[...document.querySelectorAll(domSel('conversationRow'))];
    const respSel=domSel('modelResponse');
    if (callId) {
      for (let i=rows.length-1;i>=0;i--) {
        const card=[...rows[i].querySelectorAll('details[data-go-card]')].find(d=>d.dataset.goCard===callId);
        if (card) return card.closest(respSel) || rows[i];
      }
    }
    const last=rows.at(-1);
    return last?.querySelector(respSel) || last || null;
  }
  function showProgramReview(id,callId,summary) {
    if (!/^[a-f0-9]{64}$/.test(id)) return;
    if (permState.loaded && permState.mode==='autonomous') return;
    if (!permState.loaded) {
      const route=ws.route();
      void ensurePermissionSynced().then(()=>{
        if (permState.loaded && ws.route()===route) showProgramReview(id,callId,summary);
      }).catch(()=>{});
      return;
    }
    if (!root) mount();
    if (!root || programReviews.get(id)?.isConnected) return;
    const row=globalThis.geminiOfficeLiveToolRow?.();
    const owned=callId && [...(row?.querySelectorAll(domSel('responseResultPanel'))||[])].some(p=>p.dataset.callId===callId);
    const nativeTarget=!owned && globalThis.GeminiOfficeNative?.active?.() ? nativeReviewTarget(callId) : null;
    const container=el(nativeTarget?'aside':'div');
    if (nativeTarget) container.setAttribute('role','alert');
    container.dataset.goUi='';
    (owned?row:nativeTarget || root).append(container);
    const shadow=container.attachShadow({mode:'closed'});
    if (chrome.runtime?.getURL) {
      const link=el('link');link.rel='stylesheet';link.href=chrome.runtime.getURL('conversation.css');
      shadow.append(link);
    }
    const wrap=el('div','','go-inline-banner');
    wrap.dataset.goUi='';
    wrap.dataset.tone='warn';
    wrap.dataset.goTheme=currentTheme || detectGeminiTheme();
    if (nativeTarget) {
      const label=el('strong',summary?'本机程序待核对 · '+summary:'需要核对本机程序后继续执行');
      wrap.append(label);
    }
    const actionWrap=el('div','','go-inline-banner-actions');
    const reviewBtn=el('button','核对本机程序','go-inline-banner-btn');reviewBtn.type='button';
    reviewBtn.dataset.primary='1';
    actionWrap.append(reviewBtn);
    if (nativeTarget) {
      const hide=el('button','隐藏','go-inline-banner-btn');hide.type='button';
      hide.onclick=e=>{if (e.isTrusted) clearProgramReview(id);};
      actionWrap.append(hide);
    }
    wrap.append(actionWrap);
    shadow.append(wrap);programReviews.set(id,container);programReviewWraps.set(id,wrap);
    reviewBtn.onclick=async e=>{
      if (e.isTrusted) await chrome.runtime.sendMessage({type:'gemini-office:review-page',id});
    };
  }
  window.addEventListener('gemini-office:program-review-needed',event=>showProgramReview(event.detail?.id,event.detail?.callId,event.detail?.summary));
  window.addEventListener('gemini-office:program-reviewed',event=>clearProgramReview(event.detail?.id));
  window.addEventListener('gemini-office:mode-changed',event=>{
    if (event.detail) applyPermissionInfo(event.detail,false);
  });
  let hostPermissionsActive=null, hostPermChecking=false, hostPermSyncedAt=0;
  let allSitesEnabled=null, allSitesChecking=false, allSitesSyncedAt=0;
  function applyHostPermissionsActive(val) {
    if (typeof val!=='boolean') return;
    const changed=hostPermissionsActive!==val;
    hostPermissionsActive=val;
    hostPermSyncedAt=Date.now();
    if (changed && open && !editing) render();
  }
  function applyAllSitesEnabled(val) {
    if (typeof val!=='boolean') return;
    const changed=allSitesEnabled!==val;
    allSitesEnabled=val;
    allSitesSyncedAt=Date.now();
    if (changed && open && !editing) {
      if (tab==='settings' && settingsViewMode==='minimal') syncModeSettings();
      else render();
    }
  }
  async function syncAllSitesEnabled(force=false) {
    if (!force && allSitesEnabled!==null && Date.now()-allSitesSyncedAt<15000) return allSitesEnabled;
    if (allSitesChecking) return allSitesEnabled;
    allSitesChecking=true;
    try {
      const store=chrome.storage?.local;
      if (store?.get) {
        const data=await store.get('office-all-sites');
        if (data && Object.prototype.hasOwnProperty.call(data,'office-all-sites')) {
          applyAllSitesEnabled(data['office-all-sites']!==false);
          return allSitesEnabled;
        }
        applyAllSitesEnabled(true);
        return allSitesEnabled;
      }
      const nativeAllSites=globalThis.GeminiOfficeNative?.catalog?.environment?.all_sites_enabled;
      if (typeof nativeAllSites==='boolean') applyAllSitesEnabled(nativeAllSites);
      return allSitesEnabled;
    } catch {
      return allSitesEnabled;
    } finally {
      allSitesChecking=false;
    }
  }
  async function syncHostPermissions(force=false) {
    const nativeVal=globalThis.GeminiOfficeNative?.hostPermissionsActive;
    if (!force && typeof nativeVal==='boolean' && hostPermissionsActive===null) {
      applyHostPermissionsActive(nativeVal);
    }
    if (!chrome.runtime?.sendMessage) return hostPermissionsActive;
    if (!force && hostPermissionsActive!==null && Date.now()-hostPermSyncedAt<15000) return hostPermissionsActive;
    if (hostPermChecking) return hostPermissionsActive;
    hostPermChecking=true;
    try {
      const res=await chrome.runtime.sendMessage({type:'gemini-office:host-permissions'});
      if (typeof res?.host_permissions_active==='boolean') {
        applyHostPermissionsActive(res.host_permissions_active);
      }
      if (typeof res?.all_sites_enabled==='boolean') {
        applyAllSitesEnabled(res.all_sites_enabled);
      }
      return hostPermissionsActive;
    } catch {
      return hostPermissionsActive;
    } finally {
      hostPermChecking=false;
    }
  }
  window.addEventListener('gemini-office:host-permissions',event=>{
    if (typeof event.detail?.host_permissions_active==='boolean') {
      applyHostPermissionsActive(event.detail.host_permissions_active);
    }
    if (typeof event.detail?.all_sites_enabled==='boolean') {
      applyAllSitesEnabled(event.detail.all_sites_enabled);
    }
  });
  chrome.runtime?.onMessage?.addListener((message,sender)=>{
    if (sender?.id && chrome.runtime?.id && sender.id!==chrome.runtime.id) return;
    if (message?.type==='gemini-office:program-review-needed') showProgramReview(message.id,message.callId,message.summary);
    else if (message?.type==='gemini-office:program-result' || message?.type==='gemini-office:program-reviewed') clearProgramReview(message.id);
    else if (message?.type==='gemini-office:host-permissions-changed') {
      if (typeof message.host_permissions_active==='boolean') applyHostPermissionsActive(message.host_permissions_active);
      if (typeof message.all_sites_enabled==='boolean') applyAllSitesEnabled(message.all_sites_enabled);
    } else if (message?.type==='gemini-office:mode-changed') {
      const payload=message.status || (message.access_mode!==undefined || typeof message.desktop_stopped==='boolean'?message:null);
      if (payload) applyPermissionInfo(payload,false);
      else void ensurePermissionSynced(true);
    } else if (message?.type==='gemini-office:swarm-panel-event' || message?.type==='gemini-office:swarm-board-event' || message?.type==='gemini-office:swarm-wake') {
      const drawer=ensureSwarmDrawer();
      if (drawer) {
        drawer.onBoardEvent?.(message.event || message);
        if (swarmHost && (drawer.hasActiveSwarm?.() || drawer.isExpanded?.())) swarmHost.hidden=false;
      }
    }
  });
  void syncAllSitesEnabled(false);
  window.addEventListener('mcp:tool-execution-complete',event=>{
    const text=event.detail?.result;
    if (typeof text==='string' && text.length<12000 && text.includes('needs_confirmation'))
      showProgramReview(text.match(/"approval_id"\s*:\s*"([a-f0-9]{64})"/)?.[1],text.match(/<function_result\s+call_id=["']([^"']+)/)?.[1]);
  },true);

  let projectQuery='',includeArchived=false;
  const patchCheckpointsCache=new Map(), patchCheckpointsPending=new Map();
  let undoPatchBusy=false;
  function cachedPatchCheckpoints(rootPath) {
    if (!rootPath) return [];
    const entry=patchCheckpointsCache.get(rootPath);
    return Array.isArray(entry?.checkpoints)?entry.checkpoints:[];
  }
  function refreshPatchCheckpoints(rootPath,force=false) {
    if (!rootPath || !chrome.runtime?.sendMessage) return Promise.resolve([]);
    const entry=patchCheckpointsCache.get(rootPath);
    if (!force && entry && Date.now()-entry.at<8000) return Promise.resolve(entry.checkpoints);
    if (patchCheckpointsPending.has(rootPath)) return patchCheckpointsPending.get(rootPath);
    const req=Promise.resolve().then(()=>chrome.runtime.sendMessage({
      type:'gemini-office:native',op:'code_context_undo',action:'checkpoints',project_root:rootPath,limit:5
    })).then(res=>{
      const list=res?.ok===true && Array.isArray(res.checkpoints)?res.checkpoints:[];
      const prevCount=entry?.checkpoints?.length ?? -1;
      patchCheckpointsCache.set(rootPath,{at:Date.now(),checkpoints:list});
      if (open && tab==='projects' && !editing && prevCount!==list.length) render();
      return list;
    }).catch(()=>{
      patchCheckpointsCache.set(rootPath,{at:Date.now(),checkpoints:[]});
      return [];
    }).finally(()=>{patchCheckpointsPending.delete(rootPath);});
    patchCheckpointsPending.set(rootPath,req);
    return req;
  }
  async function undoLastPatch(project) {
    if (!project?.root || undoPatchBusy || !chrome.runtime?.sendMessage) return;
    undoPatchBusy=true;
    let feedbackMsg='';
    try {
      const res=await chrome.runtime.sendMessage({
        type:'gemini-office:native',op:'code_context_undo',action:'undo',project_root:project.root,checkpoint_id:'latest'
      });
      if (res?.ok) {
        const count=Array.isArray(res.restored_files)?res.restored_files.length:(Array.isArray(res.restored)?res.restored.length:(Array.isArray(res.files)?res.files.length:(Number(res.reverted_count)||0)));
        const cpLabel=res.checkpoint_id?'（'+String(res.checkpoint_id).slice(0,12)+'）':'';
        feedbackMsg=count>0?'已撤销最近一次 AI 修改'+cpLabel+'，已恢复 '+count+' 个文件。':'已撤销最近一次 AI 修改'+cpLabel+'。';
        globalThis.GeminiOfficeIDE?.applyRollbackReceipt?.(res);
        void globalThis.GeminiOfficeIDE?.refreshEditHistory?.(true);
      } else {
        feedbackMsg=res?.error || '未能撤销最近一次 AI 修改（当前没有可撤销记录或本机服务未连接）。';
      }
      await refreshPatchCheckpoints(project.root,true);
    } catch (err) {
      feedbackMsg=err?.message || '撤销 AI 修改失败，请确认本机服务在线后重试。';
    } finally {
      undoPatchBusy=false;
      if (feedbackMsg) setPanelNotice(feedbackMsg,5000);
      if (open && tab==='projects' && !editing) render();
      if (feedbackMsg) showPillFeedback(feedbackMsg);
    }
  }
  let skillQuery='',skillSource='all',skillLimit=16,catalog=null,catalogTimer,lastSyncedTitle='';
  const activeProject=()=>ws.get('project',ws.projectId());
  const accountOf=p=>typeof ws.account==='function'?ws.account(p):(String(p || '').match(/^\/u\/\d+/)?.[0] || '');
  const canonicalPath=p=>String(p || '').replace(/\/$/,'') || '/';
  const folded=s=>String(s || '').normalize('NFKC').toLowerCase().trim();
  const alphabetic=(a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true});
  const trimGuide=s=>String(s || '').split(/(?:---\s*)?\[SuperAssistant tools\b|【本地工作上下文】|【本机工具】/i)[0];
  function nativeTitle() {
    const raw=trimGuide(document.title.replace(/\s*[-–—]\s*(?:Google )?Gemini\s*$/i,''))
      .normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g,'').replace(/\s+/g,' ').trim();
    if (!raw || /^(?:Google )?Gemini$/i.test(raw)) return '';
    return raw.slice(0,130);
  }
  function chatTitle() {
    return nativeTitle() || ws.get('outline',ws.route())?.[0]?.label || '';
  }
  function syncActiveChatTitle(project) {
    if (!project || !chrome.storage?.local) return;
    const path=ws.route();
    if (!ws.chatRoute(path)) return;
    const current=ws.get('chat',path);
    if (!current || current.project!==project.id) return;
    const live=nativeTitle();
    if (!live || live===current.title) return;
    const stamp=path+'|'+live;
    if (lastSyncedTitle===stamp) return;
    lastSyncedTitle=stamp;
    if (typeof ws.updateChat==='function') {
      void ws.updateChat(path,latest=>latest && latest.project===project.id?{...latest,title:live}:null).catch(()=>{});
    } else {
      void chrome.storage.local.set({['gemini-office:chat:'+path]:{...current,title:live}}).catch(()=>{});
    }
  }
  function scanSidebarChats(boundPaths,storedUnassignedPaths) {
    const out=[];
    try {
      const currentAcc=accountOf(ws.route());
      const seen=new Set();
      const ownUiSel=domSel('ownUi');
      const anchors=document.querySelectorAll(domSel('sidenavChatLinks'));
      for (const a of anchors) {
        if (a.closest?.(ownUiSel)) continue;
        const href=a.getAttribute('href') || a.href || '';
        if (!href) continue;
        let parsed;
        try {parsed=new URL(href,location.href);} catch {continue;}
        if (parsed.origin!==location.origin) continue;
        const path=canonicalPath(parsed.pathname);
        if (!ws.chatRoute(path) || accountOf(path)!==currentAcc) continue;
        if (boundPaths.has(path) || storedUnassignedPaths.has(path) || seen.has(path)) continue;
        seen.add(path);
        const raw=trimGuide(a.textContent || a.getAttribute('aria-label') || a.title || '')
          .normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g,'').replace(/\s+/g,' ').trim();
        const title=(raw && !/^(?:Google )?Gemini$/i.test(raw))?raw.slice(0,130):'未命名对话';
        out.push({path,title,updatedAt:0,fromSidebar:true});
        if (out.length>=30) break;
      }
    } catch {}
    return out;
  }
  async function moveChat(chatPath,targetProjectId,title) {
    if (!chatPath) return;
    const targetId=String(targetProjectId || '');
    const viaButton=openActionKey===chatPath;
    clearPendingDelete();
    const isCurrent=canonicalPath(chatPath)===canonicalPath(ws.route());
    const cleanTitle=title || (isCurrent?chatTitle():'') || '项目对话';
    if (typeof ws.moveChatToProject==='function') {
      const res=await ws.moveChatToProject(chatPath,targetId,cleanTitle);
      if (res && res.ok===false) throw new Error(res.error || '移动对话失败，请重试。');
    } else if (isCurrent) {
      if (targetId) await ws.selectProject?.(targetId,cleanTitle);
      else await ws.exitProject?.(cleanTitle);
    } else if (typeof ws.updateChat==='function') {
      await ws.updateChat(chatPath,latest=>({...(latest || {path:chatPath}),path:chatPath,project:targetId,title:cleanTitle || latest?.title || '项目对话',updatedAt:Date.now()}));
    } else if (chrome.storage?.local) {
      await chrome.storage.local.set({['gemini-office:chat:'+chatPath]:{path:chatPath,project:targetId,title:cleanTitle,updatedAt:Date.now()}});
    } else {
      throw new Error('扩展本地存储不可用，请重新加载扩展。');
    }
    if (viaButton && openActionKey===chatPath) openActionKey='';
    collapsedSearchRows.delete(targetId);
    if (targetId) expandedProjects.set(targetId,true);
    else unassignedExpanded=true;
    const targetProj=targetId?ws.get('project',targetId):null;
    const msg=targetProj?'已将对话移入「'+targetProj.name+'」':'已将对话移出项目。';
    setPanelNotice(msg,4500);
    render();
    if (viaButton && tab==='projects' && open && !editing && !openActionKey) {
      const moved=body.querySelector('[data-chat-path="'+CSS.escape(chatPath)+'"] [data-go-move-chat]');
      (moved || body.querySelector('[data-focus="project-search"]'))?.focus();
    }
    if (isCurrent) showPillFeedback(msg);
  }
  function el(tag,text,cl) {
    const node=document.createElement(tag);
    if (text) node.textContent=text;
    if (cl) node.className=cl;
    return node;
  }
  function button(text,fn,cl) {
    const b=el('button',text,cl);b.type='button';
    b.onclick=async e=>{
      e.preventDefault();
      if (b.disabled) return;
      try {
        const result=fn(e);
        if (result?.then) {b.disabled=true;await result;}
      } catch (err) {if (open) setPanelNotice(err.message || '操作失败，请重试。',6000);}
      finally {b.disabled=false;}
    };
    return b;
  }
  function createInlineDeleteControl({key,label='删除',confirmLabel='确认删除',ariaLabel,title,hint,dataAttr,confirmDataAttr,withIcon=true,compact=false,onConfirm,onRefresh}) {
    const refresh=typeof onRefresh==='function'?onRefresh:()=>{if (open && !editing) render();};
    if (pendingDeleteKey===key) {
      const wrap=el('span','','go-inline-confirm');
      const confirmBtn=button(confirmLabel,async()=>{
        clearPendingDelete();
        await onConfirm();
      },'go-danger');
      if (confirmDataAttr) confirmBtn.dataset[confirmDataAttr]='1';
      confirmBtn.setAttribute('aria-label',confirmLabel+(ariaLabel?' · '+ariaLabel:''));
      const cancelBtn=button('取消',()=>{
        clearPendingDelete();
        clearPanelNotice();
        refresh();
      },'go-quiet');
      cancelBtn.dataset.focus='delete:'+key;
      wrap.append(confirmBtn,cancelBtn);
      return wrap;
    }
    const trigger=button('',()=>{
      armPendingDelete(key,hint,refresh);
      refresh();
    },'go-danger-ghost'+(compact?' go-icon-btn':''));
    trigger.dataset.focus='delete:'+key;
    if (withIcon) trigger.append(svgIcon('trash',14));
    if (label) trigger.append(document.createTextNode(label));
    if (dataAttr) trigger.dataset[dataAttr]='1';
    if (ariaLabel) trigger.setAttribute('aria-label',ariaLabel);
    if (title || ariaLabel) trigger.title=title || ariaLabel;
    return trigger;
  }
  function mountFormDeleteSlot(container,opts) {
    const slot=el('span','','go-form-delete-slot');
    const paintSlot=(initial=false)=>{
      if (!initial && !slot.isConnected) return;
      slot.replaceChildren(createInlineDeleteControl({...opts,onRefresh:()=>paintSlot(false)}));
    };
    cancelEditingDelete=()=>{clearPendingDelete();clearPanelNotice();paintSlot(false);};
    container.append(slot);
    paintSlot(true);
    return slot;
  }
  function field(label,control) {
    const wrap=el('label',label);wrap.append(control);return wrap;
  }
  function permissionHelp() {
    const details=el('details','','go-perm-help');
    const summary=el('summary','?');
    summary.setAttribute('aria-label','权限说明');summary.title='权限说明';
    const list=el('dl');
    for (const tier of PERMISSION_TIERS) list.append(el('dt',tier.label),el('dd',tier.desc));
    details.append(summary,list);
    return details;
  }
  function input(value,max,rows) {
    const node=el(rows?'textarea':'input');node.value=value || '';node.maxLength=max;
    if (rows) node.rows=rows;
    return node;
  }
  function check(label,checked) {
    const node=el('input');node.type='checkbox';node.checked=checked;
    const wrap=el('label','', 'go-check');wrap.append(node,document.createTextNode(label));
    return [wrap,node];
  }
  function actions(...children) {const div=el('div','','go-actions');div.append(...children);return div;}
  function option(value,label) {const node=el('option',label);node.value=value;return node;}
  function searchBox(label,value,onInput,key) {
    const node=input(value,256);node.type='search';node.placeholder=label;node.setAttribute('aria-label',label);
    node.dataset.focus=key;
    const commit=()=>{
      if (node.value===value) return;
      value=node.value;
      onInput(value);
    };
    node.oninput=event=>{if (!event.isComposing) commit();};
    node.addEventListener('compositionend',commit);
    return node;
  }
  function back() {editing=false;cancelEditingDelete=null;clearPendingDelete();openActionKey='';render();}
  function formContents(title,controls,save,cancel=button('取消',back)) {
    const form=el('form');
    save.type='submit';form.onsubmit=e=>{e.preventDefault();save.click();};
    form.append(el('h3',title,'go-detail-title'),...controls,actions(save,cancel));
    body.replaceChildren(form);body.scrollTop=0;
    return form;
  }
  function list() {return el('ul','','go-list');}
  function item(listEl,child) {const li=el('li');li.append(child);listEl.append(li);}

  function showProjectForm(project) {
    editing=true;cancelEditingDelete=null;clearPendingDelete();openActionKey='';clearPanelNotice();
    const path=input(project?.root,32767),name=input(project?.name,70),notes=input(project?.body,4500,4);
    path.placeholder='例如 D:\\工作\\月度对账';name.placeholder='例如 月度对账';
    const formPath=ws.route(),account=accountOf(formPath);
    const cancel=button('取消',()=>{
      projectDrafts.delete(account);
      back();
      const target=project?'toggle:'+project.id:'new-project';
      body.querySelector('[data-focus="'+CSS.escape(target)+'"]')?.focus();
    });
    const markDirty=()=>{
      if (projectDrafts.get(account)?.form===form) return;
      cancel.textContent='放弃草稿';
      projectDrafts.set(account,{form,cancelDelete:cancelEditingDelete});
    };
    const pick=button('选择文件夹…',async()=>{
      const result=await ws.chooseFolder();
      if (result && (form.isConnected || projectDrafts.get(account)?.form===form)) {
        path.value=result.root;if (!name.value) name.value=result.name.slice(0,70);markDirty();
      }
    });
    const folderInfo=project?.root?ws.folderInfo?.(project.root):null;
    const localSkills=ws.all('skill').filter(s=>!s.archived && !ws.isMigratedToLiveDisk?.(s,folderInfo)).sort(alphabetic);
    const choices=[];
    let skillChoices=null;
    if (localSkills.length) {
      skillChoices=el('details','','go-disclosure');
      skillChoices.append(el('summary','项目使用的技能'));
      for (const skill of localSkills) {
        const [wrap,node]=check(skill.name,!!project?.skills?.includes(skill.id));
        choices.push([skill.id,node]);skillChoices.append(wrap);
      }
    }
    const controls=[field('项目名称',name),field(project?.root?'项目文件夹':'项目文件夹（可选）',path),pick,
      el('p','绑定文件夹后，项目会读取根目录的 GEMINI.md 与 AGENTS.md。','go-note'),field('项目说明（可选）',notes)];
    if (project?.root) {
      const linkGroup=el('details','','go-disclosure');
      const paintLinks=()=>{
        const liveInfo=ws.folderInfo?.(project.root);
        const linked=liveInfo?.linked_folders || [];
        linkGroup.replaceChildren(el('summary','协作文件夹 · '+linked.length));
        for (const lp of linked) {
          const row=el('div','','go-actions');
          row.append(el('span',lp,'go-path'),button('移除',async()=>{await ws.changeLinkedFolder(project,lp);paintLinks();}));
          linkGroup.append(row);
        }
        linkGroup.append(button('添加可读写文件夹…',async()=>{if (await ws.changeLinkedFolder(project)) paintLinks();}));
      };
      paintLinks();
      controls.push(linkGroup);
    }
    if (skillChoices) controls.push(skillChoices);
    const form=formContents(project?'编辑项目':'新建项目',controls,button('保存项目',async()=>{
      const rootVal=!project?.root && !path.value.trim()?undefined:path.value;
      const skills=[...(project?.skills || []).filter(id=>ws.get('skill',id)?.archived),...choices.filter(([,n])=>n.checked).map(([id])=>id)];
      const saved=await ws.saveProject({id:project?.id,name:name.value.trim(),root:rootVal,body:notes.value,skills,expectedRev:project?.rev});
      if (projectDrafts.get(account)?.form===form) projectDrafts.delete(account);
      if (form.isConnected && account===accountOf(ws.route())) {
        projectQuery='';
        expandedProjects.set(saved.id,true);
        if (ws.draftRoute(ws.route()) && !ws.projectId() && ws.route()===formPath) {
          await ws.selectProject?.(saved.id,chatTitle());
        } else {
          await ws.refreshProject?.(saved);
        }
        setPanelNotice(project?'项目「'+saved.name+'」已更新。':'已创建项目「'+saved.name+'」。',4500);
        editing=false;cancelEditingDelete=null;render();
      }
    },'go-primary'),cancel);
    form.addEventListener('input',markDirty);
    if (project) {
      const manageRow=actions();
      if (project.archived) {
        manageRow.append(button('恢复项目',async()=>{
          await ws.setArchived('project',project.id,false);
          projectDrafts.delete(account);
          includeArchived=false;
          setPanelNotice('项目「'+project.name+'」已恢复。',4500);
          back();
        },'go-quiet'));
      }
      if (typeof ws.deleteProject==='function') {
        mountFormDeleteSlot(manageRow,{
          key:'project:'+project.id,
          label:'删除项目',
          ariaLabel:'删除项目 · '+project.name,
          dataAttr:'goDeleteProject',
          confirmDataAttr:'goConfirmDeleteProject',
          hint:'再次点击确认：删除项目「'+project.name+'」（对话保留在未分组中，不删本机文件）',
          onConfirm:async()=>{
            await ws.deleteProject(project.id);
            projectDrafts.delete(account);
            expandedProjects.delete(project.id);
            setPanelNotice('项目「'+project.name+'」已删除。',4500);
            back();
          }
        });
      }
      if (manageRow.childElementCount) form.append(manageRow);
    }
    name.focus({preventScroll:true});
  }

  function activeSkillCount(project) {
    const info=project?.root?ws.folderInfo(project.root):null;
    const globalInfo=(info?.more_global_skills && ws.globalSkillsInfo?.()?.complete?ws.globalSkillsInfo():info) || ws.globalSkillsInfo?.();
    const seenSlugs=new Set();
    for (const doc of Array.isArray(info?.skills)?info.skills:[]) {
      const slug=folded(String(doc || '').split('/').at(-2) || doc);
      if (slug) seenSlugs.add(slug);
    }
    for (const doc of Array.isArray(globalInfo?.global_skills)?globalInfo.global_skills:[]) {
      const slug=folded(String(doc || '').split('/').at(-2) || doc);
      if (slug) seenSlugs.add(slug);
    }
    let count=seenSlugs.size;
    for (const id of (project?.skills || [])) {
      const s=ws.get('skill',id);
      if (!s || s.archived) continue;
      if (ws.isMigratedToLiveDisk?.(s,info)) continue;
      count++;
    }
    return count;
  }
  function liveContextStatus(project) {
    if (!project) return '';
    const info=project.root?ws.folderInfo(project.root):null;
    if (project.root && !info) return '正在读取工作区说明与技能…';
    if (info?.error) return info.error;
    const parts=[];
    if (info?.instructions?.file) parts.push(info.instructions.file);
    else if (project.root) parts.push('无说明文件');
    const totalSkills=activeSkillCount(project);
    parts.push(totalSkills+' 项技能');
    if (info?.linked_folders?.length) parts.push(info.linked_folders.length+' 协作目录');
    if (info?.instructions_issue) parts.push(info.instructions_issue);
    return parts.join(' · ');
  }
  function projectContextSummary(project) {
    if (!project) return '';
    const info=project.root?ws.folderInfo(project.root):null;
    const parts=[];
    if (info?.instructions?.file) parts.push(info.instructions.file);
    const totalSkills=activeSkillCount(project);
    if (totalSkills) parts.push(totalSkills+' 项技能');
    if (info?.linked_folders?.length) parts.push(info.linked_folders.length+' 个协作目录');
    if (info?.instructions_issue) parts.push(info.instructions_issue);
    if (info?.error) parts.push(info.error);
    return parts.join(' · ');
  }

  function buildHostPermissionBanner() {
    if (hostPermissionsActive!==false) return null;
    const box=el('section','','go-host-perm-banner');
    box.dataset.goHostPermGuide='1';
    box.setAttribute('role','note');
    box.append(el('p','网站访问范围有限，未覆盖所有网站。','go-host-perm-title'));
    const openDetailsBtn=button('打开扩展详情',async()=>{
      const res=await chrome.runtime?.sendMessage?.({type:'gemini-office:open-extension-details'}).catch(()=>null);
      if (!res?.ok) setPanelNotice('未能打开扩展详情。',3500);
    },'go-primary');
    openDetailsBtn.dataset.goHostPermOpen='1';
    const recheckBtn=button('复检权限',async()=>{
      const active=await syncHostPermissions(true);
      setPanelNotice(active===true?'可访问所有网站。':'网站访问范围有限。',3000);
      render();
    },'go-quiet');
    recheckBtn.dataset.goHostPermRecheck='1';
    box.append(actions(openDetailsBtn,recheckBtn));
    return box;
  }
  function buildAllSitesBanner() {
    if (allSitesEnabled!==false) return null;
    const box=el('section','','go-host-perm-banner');
    box.dataset.goAllSitesGuide='1';
    box.setAttribute('role','note');
    box.append(el('p','全站访问已关闭。','go-host-perm-title'));
    const enableBtn=button('开启全站访问',async()=>{
      try {
        if (chrome.storage?.local?.set) {
          await chrome.storage.local.set({'office-all-sites':true});
        }
        applyAllSitesEnabled(true);
        setPanelNotice('已开启「全站访问」，日常浏览器标签页访问已恢复。',5000);
        render();
        void syncHostPermissions(true);
        if (typeof globalThis.GeminiOfficeNative?.discover==='function') {
          void globalThis.GeminiOfficeNative.discover(true).catch(()=>{});
        }
      } catch (err) {
        setPanelNotice(err?.message || '开启全站访问失败，请重试。',5000);
      }
    },'go-primary');
    enableBtn.dataset.goAllSitesEnable='1';
    const recheckBtn=button('复检状态',async()=>{
      const active=await syncAllSitesEnabled(true);
      setPanelNotice(active===true
        ? '已检测到「全站访问」处于开启状态。'
        : '「全站访问」仍处于关闭状态。',5000);
      render();
    },'go-quiet');
    recheckBtn.dataset.goAllSitesRecheck='1';
    box.append(actions(enableBtn,recheckBtn));
    return box;
  }

  function wireDropTarget(container,targetProjectId) {
    const clearHighlight=()=>{
      container.classList.remove('go-drop-over');
      delete container.dataset.dropTarget;
    };
    container.addEventListener('dragover',e=>{
      if (!draggedChat || draggedChat.fromProjectId===targetProjectId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect='move';
      container.classList.add('go-drop-over');
      container.dataset.dropTarget='1';
    });
    container.addEventListener('dragleave',e=>{
      if (!e.relatedTarget || !container.contains(e.relatedTarget)) clearHighlight();
    });
    container.addEventListener('drop',e=>{
      clearHighlight();
      if (!draggedChat) return;
      const payload=draggedChat;
      draggedChat=null;
      if (payload.fromProjectId===targetProjectId) return;
      e.preventDefault();
      void moveChat(payload.path,targetProjectId,payload.title).catch(err=>{
        setPanelNotice(err?.message || '移动对话失败，请重试。',5000);
      });
    });
  }

  // Inline disclosures keep long names readable without covering the next row.
  function actionToggle(key,label) {
    const expanded=openActionKey===key;
    const toggle=button('',()=>{
      clearPendingDelete();
      openActionKey=expanded?'':key;
      render();
      if (!expanded) body.querySelector('.go-row-options button:enabled')?.focus();
    },'go-icon-btn go-more-actions');
    toggle.append(svgIcon('more',16));
    toggle.title=label;
    toggle.dataset.focus='more:'+key;
    toggle.setAttribute('aria-label',label);
    toggle.setAttribute('aria-expanded',String(expanded));
    return toggle;
  }
  function rowOptions(label) {
    const options=el('div','','go-row-options');
    options.setAttribute('role','group');
    options.setAttribute('aria-label',label);
    options.onkeydown=e=>{
      if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
      const buttons=[...options.querySelectorAll('button:enabled')];
      if (!buttons.length) return;
      e.preventDefault();
      const n=buttons.length,index=buttons.indexOf(e.target);
      const next=e.key==='Home'?0:e.key==='End'?n-1:(index+(e.key==='ArrowDown'?1:-1)+n)%n;
      buttons[next].focus();
    };
    return options;
  }
  function buildChatRow(chat,ownerProjectId,targetProjects) {
    const currentRoute=canonicalPath(ws.route());
    const chatPath=canonicalPath(chat.path);
    const isCurrent=chatPath===currentRoute;
    const label=(isCurrent?nativeTitle():'') || chat.title || (ownerProjectId?'项目对话':'当前对话');
    const li=el('li','','go-chat-row');
    li.draggable=true;
    li.dataset.chatPath=chatPath;
    li.dataset.current=isCurrent?'1':'0';
    const a=el('a',label,'go-chat-link');
    a.href=chatPath;
    a.title=label;
    if (isCurrent) a.setAttribute('aria-current','page');
    const actWrap=el('div','','go-chat-actions');
    const moveBtn=actionToggle(chatPath,(ownerProjectId?'移动到其他项目':'加入项目')+' · '+label);
    moveBtn.classList.add('go-move-btn');
    moveBtn.dataset.goMoveChat='1';
    actWrap.append(moveBtn);
    li.append(a,actWrap);
    if (openActionKey===chatPath) {
      const menu=rowOptions('移动到项目');
      menu.append(el('p','移动到项目','go-note'));
      const destinations=targetProjects.filter(p=>p.id!==ownerProjectId);
      for (const dest of destinations) {
        const opt=button('',()=>moveChat(chatPath,dest.id,label),'go-move-option');
        opt.dataset.moveTarget=dest.id;
        opt.dataset.focus='destination:'+dest.id;
        opt.append(svgIcon('folder',14),el('span',dest.name));
        menu.append(opt);
      }
      if (ownerProjectId) {
        const unassignOpt=button('移出项目（未分组）',()=>moveChat(chatPath,'',label),'go-move-option');
        unassignOpt.dataset.moveTarget='';
        unassignOpt.dataset.focus='destination:';
        menu.append(unassignOpt);
      } else if (!destinations.length) {
        menu.append(button('+ 新建项目…',()=>showProjectForm(null),'go-move-option'));
      }
      li.append(menu);
    }
    li.addEventListener('dragstart',e=>{
      draggedChat={path:chatPath,title:label,fromProjectId:ownerProjectId || ''};
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed='move';
        try {e.dataTransfer.setData('text/plain',chatPath);} catch {}
      }
    });
    li.addEventListener('dragend',()=>{
      draggedChat=null;
      for (const elNode of body?.querySelectorAll?.('.go-drop-over') || []) {
        elNode.classList.remove('go-drop-over');
        delete elNode.dataset.dropTarget;
      }
    });
    return li;
  }

  function showProjects() {
    const draft=projectDrafts.get(accountOf(ws.route()));
    if (draft) {
      editing=true;
      body.append(draft.form);
      cancelEditingDelete=draft.cancelDelete;
      if (draft.form.querySelector('.go-inline-confirm')) cancelEditingDelete?.();
      draft.form.querySelector('input')?.focus({preventScroll:true});
      return;
    }
    const currentId=ws.projectId() || '';
    const active=activeProject();
    const currentRoute=canonicalPath(ws.route());
    const currentAcc=accountOf(currentRoute);
    if (active) {
      if (active.root) {
        void ws.refreshProject(active);
        void refreshPatchCheckpoints(active.root);
      }
      syncActiveChatTitle(active);
    }
    const toolbar=el('div','','go-proj-toolbar');
    const openFolderBtn=button('',async()=>{
      const path=ws.route(),picked=await ws.openFolder();
      if (picked && ws.route()===path) {
        projectQuery='';
        expandedProjects.set(picked.id,true);
        if (!ws.projectId() && (ws.draftRoute(path) || ws.chatRoute(path))) {
          await ws.selectProject?.(picked.id,chatTitle());
        }
        setPanelNotice('已打开项目「'+picked.name+'」。',4500);
        render();
      }
    },'go-primary');
    openFolderBtn.append(svgIcon('folder',16),document.createTextNode('打开文件夹'));
    const newProjBtn=button('+ 新建项目',()=>showProjectForm(null),'go-quiet');
    newProjBtn.dataset.focus='new-project';
    const attachMedia=button('添加媒体或 PDF',async event=>{
      if(!event.isTrusted)return;
      try {
        const result=await globalThis.geminiOfficeImageReceipts.pickNativeMedia(event);
        if(result?.name)setPanelNotice('已添加附件：'+result.name,4500);
      } catch (err) {
        setPanelNotice('添加附件失败：'+(err?.message||String(err)),5500);
      }
    },'go-quiet');
    attachMedia.title='从本机选择图片、音视频、PDF 或办公文档，添加到当前对话';
    const globalRulesBtn=button('全局规则',()=>showProjectRules(null),'go-quiet');
    globalRulesBtn.title='管理全局说明与跨项目经验记忆 (~/.gemini/rules)';
    toolbar.append(openFolderBtn,newProjBtn,actionToggle('toolbar','项目页更多操作'));
    if (openActionKey==='toolbar') {
      const more=rowOptions('项目页更多操作');
      more.append(attachMedia,globalRulesBtn);
      toolbar.append(more);
    }
    body.append(toolbar);

    const allProjects=ws.all('project').slice().sort(alphabetic);
    const activeTargets=allProjects.filter(p=>!p.archived);
    const visibleProjects=allProjects.filter(p=>includeArchived || !p.archived || p.id===currentId)
      .sort((a,b)=>Number(b.id===currentId)-Number(a.id===currentId));
    const boundPaths=new Set();
    const chatsByProject=new Map();
    let totalBoundChats=0;
    for (const p of visibleProjects) {
      const listRaw=(ws.chatsForProject?.(p.id) || []).filter(Boolean)
        .slice().sort((a,b)=>(b.updatedAt || 0)-(a.updatedAt || 0));
      const deduped=[];
      for (const c of listRaw) {
        const cp=canonicalPath(c.path);
        if (!cp || boundPaths.has(cp)) continue;
        boundPaths.add(cp);
        deduped.push({...c,path:cp});
      }
      chatsByProject.set(p.id,deduped);
      totalBoundChats+=deduped.length;
    }

    const storedUnassigned=[];
    const storedUnassignedPaths=new Set();
    if (ws.chatRoute(currentRoute) && !currentId && !boundPaths.has(currentRoute)) {
      storedUnassignedPaths.add(currentRoute);
      storedUnassigned.push({path:currentRoute,title:chatTitle() || '当前对话',updatedAt:Date.now(),isCurrent:true});
    }
    const rawUnassigned=typeof ws.unassignedChats==='function'
      ? ws.unassignedChats()
      : (ws.all('chat') || []).filter(c=>c?.path && ws.chatRoute(c.path) && !c.project && accountOf(c.path)===currentAcc)
          .sort((a,b)=>(b.updatedAt || 0)-(a.updatedAt || 0));
    for (const c of rawUnassigned) {
      const cp=canonicalPath(c.path);
      if (!cp || boundPaths.has(cp) || storedUnassignedPaths.has(cp)) continue;
      storedUnassignedPaths.add(cp);
      storedUnassigned.push({...c,path:cp});
    }
    const sidebarChats=scanSidebarChats(boundPaths,storedUnassignedPaths);
    const allUnassigned=[...storedUnassigned,...sidebarChats];

    const totalItems=visibleProjects.length+totalBoundChats+allUnassigned.length;
    if (totalItems>6 || projectQuery) {
      toolbar.append(searchBox('搜索项目或对话',projectQuery,value=>{projectQuery=value;collapsedSearchRows.clear();openActionKey='';clearPendingDelete();paint();},'project-search'));
    }
    if (allProjects.some(p=>p.archived)) {
      const [wrap,box]=check('显示已归档项目',includeArchived);
      box.dataset.focus='show-archived';
      box.onchange=()=>{includeArchived=box.checked;render();};
      wrap.classList.add('go-archive-filter');
      body.append(wrap);
    }

    const results=el('div','','go-project-tree');
    body.insertBefore(results,body.querySelector('.go-archive-filter'));
    function toggleRow(id,expanded) {
      openActionKey='';clearPendingDelete();
      if (folded(projectQuery)) {
        if (expanded) collapsedSearchRows.add(id);else collapsedSearchRows.delete(id);
      } else if (id) expandedProjects.set(id,!expanded);
      else unassignedExpanded=!expanded;
      render();
    }
    function paint() {
      const q=folded(projectQuery);
      const tree=document.createDocumentFragment();
      let renderedProjects=0;
      let otherHeading=false;

      for (const p of visibleProjects) {
        const pChats=chatsByProject.get(p.id) || [];
        const projMatches=!q || folded([p.name,p.root,p.body].join(' ')).includes(q);
        const matchedChats=q
          ? (projMatches?pChats:pChats.filter(c=>folded(c.title || '项目对话').includes(q)))
          : pChats;
        if (q && !projMatches && !matchedChats.length) continue;
        renderedProjects++;
        const isActive=p.id===currentId;
        const isExpanded=q?!collapsedSearchRows.has(p.id):(expandedProjects.get(p.id) ?? isActive);
        if (isActive) tree.append(el('h3','正在使用','go-project-section'));
        else if (!otherHeading) {
          otherHeading=true;
          tree.append(el('h3',currentId?'其他项目':'我的项目','go-project-section'));
        }

        const group=el('section','','go-project-group');
        group.dataset.projectId=p.id;
        group.dataset.active=isActive?'1':'0';
        wireDropTarget(group,p.id);

        const header=el('div','','go-project-header');
        const toggleBtn=button('',()=>toggleRow(p.id,isExpanded),'go-tree-toggle');
        toggleBtn.dataset.focus='toggle:'+p.id;
        toggleBtn.setAttribute('aria-label',p.name+(p.archived?'（已归档）':'')+'，'+pChats.length+' 个对话');
        toggleBtn.setAttribute('aria-expanded',String(isExpanded));
        toggleBtn.title=p.root || p.name;
        const chevron=svgIcon(isExpanded?'chevronDown':'chevronRight',13);
        const icon=svgIcon('folder',14,'go-project-icon');
        const titleSpan=el('span',p.name+(p.archived?'（已归档）':''),'go-project-title');
        const countBadge=el('span',String(pChats.length),'go-badge');
        toggleBtn.append(chevron,icon,titleSpan,countBadge);

        const actRow=el('div','','go-project-actions');
        const newChatBtn=button('',()=>ws.newChat(p.id),'go-icon-btn');
        newChatBtn.append(svgIcon('plus',16));
        newChatBtn.dataset.goNewProjectChat='1';
        newChatBtn.dataset.focus='new-chat:'+p.id;
        newChatBtn.title='在「'+p.name+'」中新建对话';
        newChatBtn.setAttribute('aria-label',newChatBtn.title);
        const key='project:'+p.id;
        actRow.append(newChatBtn,actionToggle(key,'更多项目操作 · '+p.name));
        header.append(toggleBtn,actRow);
        group.append(header);

        if (openActionKey===key) {
          const menu=rowOptions('项目操作 · '+p.name);
          menu.append(el('strong',p.name),el('p',p.root || '未绑定文件夹','go-note'));
          const editBtn=button('编辑项目',()=>showProjectForm(p));
          editBtn.prepend(svgIcon('edit',14));
          editBtn.dataset.goEditProject='1';
          editBtn.dataset.focus='edit:'+p.id;
          menu.append(editBtn);
          if (p.root) {
            const refreshBtn=button('刷新工作区说明与技能',async()=>{
              await ws.refreshProject(p,true);
              await refreshPatchCheckpoints(p.root,true);
              setPanelNotice(ws.folderInfo(p.root)?.error || '工作区说明与技能已刷新。',4500);
              render();
            });
            refreshBtn.prepend(svgIcon('refresh',14));
            refreshBtn.dataset.focus='refresh:'+p.id;
            menu.append(refreshBtn);
            if (isActive && !cachedPatchCheckpoints(p.root).length) {
              menu.append(el('p','暂无可撤销的 AI 修改记录','go-note'));
            }
          }
          if (typeof ws.deleteProject==='function') {
            const danger=el('div','','go-project-remove');
            danger.append(createInlineDeleteControl({
              key,label:'删除项目',ariaLabel:'删除项目 · '+p.name,
              dataAttr:'goDeleteProject',confirmDataAttr:'goConfirmDeleteProject',
              hint:'再次点击确认：删除项目「'+p.name+'」（对话将保留在未分组中，不删本机文件）',
              onConfirm:async()=>{
                await ws.deleteProject(p.id);
                expandedProjects.delete(p.id);
                openActionKey='';
                setPanelNotice('项目「'+p.name+'」已删除。',4500);
                render();
                body.querySelector('[data-focus="new-project"]')?.focus();
              }
            }));
            menu.append(danger);
          }
          group.append(menu);
        }

        if (isActive && isExpanded) {
          const subbar=el('div','','go-project-subbar');
          if (p.root) {
            const statusText=el('span',liveContextStatus(p),'go-path go-ws-status-text');
            statusText.title=p.root+' · '+statusText.textContent;
            subbar.append(statusText);
            const rulesBtn=button('规则与记忆',()=>showProjectRules(p),'go-quiet');
            rulesBtn.title='查看与编辑当前项目的规则说明 (GEMINI.md / .gemini/rules) 与沉淀记忆';
            subbar.append(rulesBtn);
            const checkpoints=cachedPatchCheckpoints(p.root);
            if (checkpoints.length) {
              const undoBtn=button('撤销 AI 修改',()=>undoLastPatch(p),'go-quiet go-undo-patch-btn');
              undoBtn.dataset.goUndoPatch='1';
              undoBtn.disabled=undoPatchBusy;
              undoBtn.title='撤销最近一次 AI 代码修改（共 '+checkpoints.length+' 个可撤销检查点）';
              subbar.append(undoBtn);
            }
          } else if (ws.draftRoute(currentRoute)) {
            subbar.append(el('span','当前新对话草稿将归属此项目','go-path go-ws-status-text'));
          }
          if (ws.draftRoute(currentRoute) || ws.chatRoute(currentRoute)) {
            const exitBtn=button('退出',async()=>{
              const exited=await ws.exitProject(chatTitle());
              setPanelNotice(exited?.name?'已退出项目「'+exited.name+'」':'已退出当前项目',4000);
              render();
              if (exited?.name) showPillFeedback('已退出项目「'+exited.name+'」');
            },'go-quiet');
            exitBtn.title='退出当前项目归属';
            subbar.append(exitBtn);
          }
          if (subbar.childElementCount) group.append(subbar);
        }

        if (isExpanded) {
          const bodyEl=el('div','','go-project-body');
          if (matchedChats.length) {
            const ul=list();
            for (const chat of matchedChats) ul.append(buildChatRow(chat,p.id,activeTargets));
            bodyEl.append(ul);
          } else {
            const empty=el('div','','go-empty-hint');
            empty.append(el('span',q?'无匹配对话':'暂无对话'),button('+ 新对话',()=>ws.newChat(p.id),'go-quiet'));
            bodyEl.append(empty);
          }
          group.append(bodyEl);
        }
        tree.append(group);
      }

      if (!visibleProjects.length) {
        tree.append(el('p','还没有项目。点击「打开文件夹」绑定本地工作区，或「+ 新建项目」整理对话。','go-empty-hint'));
      } else if (q && !renderedProjects && !allUnassigned.some(c=>folded(c.title).includes(q))) {
        tree.append(el('p','没有匹配的项目或对话。','go-empty-hint'));
      }

      const filteredUnassigned=q
        ? allUnassigned.filter(c=>folded(c.title || '').includes(q))
        : allUnassigned;
      if (filteredUnassigned.length || (!q && (visibleProjects.length || ws.chatRoute(currentRoute)))) {
        const uGroup=el('section','','go-project-group go-unassigned-group');
        uGroup.dataset.projectId='';
        wireDropTarget(uGroup,'');
        const uExpanded=q?!collapsedSearchRows.has(''):unassignedExpanded;
        const uHeader=el('div','','go-project-header');
        const uToggle=button('',()=>toggleRow('',uExpanded),'go-tree-toggle');
        uToggle.dataset.focus='toggle:';
        uToggle.setAttribute('aria-expanded',String(uExpanded));
        uToggle.append(svgIcon(uExpanded?'chevronDown':'chevronRight',13),svgIcon('chat',14,'go-project-icon'),
          el('span','未分组对话','go-project-title'),el('span',String(allUnassigned.length),'go-badge'));
        uHeader.append(uToggle);
        uGroup.append(uHeader);
        if (uExpanded) {
          const uBody=el('div','','go-project-body');
          if (filteredUnassigned.length) {
            const ul=list();
            for (const chat of filteredUnassigned) ul.append(buildChatRow(chat,'',activeTargets));
            uBody.append(ul);
          } else {
            uBody.append(el('p','暂无未分组对话，可将项目内对话拖到此处移出。','go-empty-hint'));
          }
          uGroup.append(uBody);
        }
        tree.append(uGroup);
      }
      results.replaceChildren(tree);
    }
    paint();
  }

  async function callPanelIdeTool(name,args={}) {
    if (!chrome.runtime?.sendMessage) return {ok:false,error:'扩展通信未就绪'};
    try {
      return await chrome.runtime.sendMessage({type:'gemini-office:ide-local-call',name,args});
    } catch (err) {
      return {ok:false,error:String(err?.message || err)};
    }
  }

  function showProjectRules(project) {
    editing=true;cancelEditingDelete=null;clearPendingDelete();openActionKey='';clearPanelNotice();
    const projRoot=project?.root || '';
    const titleText=project?.name?('规则与记忆 · '+project.name):'全局规则与记忆';
    let rulesList=[];
    let activeEdit=null;

    const draw=()=>{
      body.replaceChildren();
      const topRow=actions(
        button(tab==='settings'?'返回设置':'返回项目',back,'go-quiet'),
        button('+ 新建规则',()=>{
          activeEdit={scope:projRoot?'project':'global',slug:'',content:'# 规则标题\n\n- 填写项目编码规范、数据口径或排错约束\n',isNew:true};
          draw();
        },'go-primary'),
        ...(projRoot && !rulesList.some(r=>r.scope==='project' && r.slug==='GEMINI.md')
          ? [button('初始化 GEMINI.md',()=>{
              activeEdit={scope:'project',slug:'GEMINI.md',content:'# '+project.name+' 项目规范\n\n- 核心技术栈与目录约定：\n- 常用构建与验证命令：\n',isNew:true};
              draw();
            },'go-quiet')]
          : [])
      );
      body.append(topRow,el('h3',titleText,'go-detail-title'));

      // Quick 1-line memory append bar
      const memForm=el('div','','go-mod-form');
      const memRow=el('div','','go-mod-inline-row');
      const memIn=input('',600);
      memIn.placeholder='快速追加一条项目经验或禁忌（回车沉淀到 learned-memories.md）';
      memIn.style.flex='1';
      const addMem=async()=>{
        const note=memIn.value.trim();
        if (!note) return;
        const res=await callPanelIdeTool('office.project_context',{
          action:'append_memory',
          scope:projRoot?'project':'global',
          ...(projRoot?{project_root:projRoot}:{}),
          note
        });
        if (res?.ok===false) {setPanelNotice(res.error || '追加记忆失败',5000);return;}
        memIn.value='';
        setPanelNotice('已沉淀经验记忆。',4000);
        await loadRules();
      };
      memIn.onkeydown=e=>{if (e.key==='Enter') {e.preventDefault();void addMem();}};
      memRow.append(memIn,button('记录',addMem,'go-quiet go-mod-compact-btn'));
      memForm.append(el('span','快速经验沉淀','go-mod-field-label'),memRow);
      body.append(memForm);

      if (activeEdit) {
        const ef=el('div','','go-mod-form');
        ef.style.marginTop='10px';
        const slugIn=input(activeEdit.slug,64);
        slugIn.placeholder='规则文件名 (例如 code-style 或 GEMINI.md)';
        if (!activeEdit.isNew) slugIn.disabled=true;
        slugIn.oninput=()=>{if (activeEdit) activeEdit.slug=slugIn.value;};
        const scopeSel=el('select');
        if (projRoot) scopeSel.append(option('project','当前项目 ('+project.name+')'));
        scopeSel.append(option('global','全局 (~/.gemini)'));
        scopeSel.value=activeEdit.scope || (projRoot?'project':'global');
        if (!activeEdit.isNew) scopeSel.disabled=true;
        scopeSel.onchange=()=>{if (activeEdit) activeEdit.scope=scopeSel.value;};
        const contentArea=input(activeEdit.content,128000,10);
        contentArea.style.fontFamily='ui-monospace,Consolas,monospace';
        contentArea.style.fontSize='12px';
        contentArea.oninput=()=>{if (activeEdit) activeEdit.content=contentArea.value;};

        const saveBtn=button('保存规则',async()=>{
          const slugVal=slugIn.value.trim();
          if (!slugVal) {setPanelNotice('请填写规则名称',4000);return;}
          const res=await callPanelIdeTool('office.project_context',{
            action:'save_rule',
            scope:scopeSel.value,
            slug:slugVal,
            content:contentArea.value,
            ...(projRoot?{project_root:projRoot}:{})
          });
          if (res?.ok===false) {setPanelNotice(res.error || '保存失败',5000);return;}
          activeEdit=null;
          if (project?.root) void ws.refreshProject(project,true);
          setPanelNotice('已保存规则：'+slugVal,4500);
          await loadRules();
        },'go-primary');

        ef.append(
          el('div',activeEdit.isNew?'新建规则文件':'编辑规则 · '+activeEdit.slug,'go-mod-item-title'),
          field('保存范围',scopeSel),
          field('规则标识',slugIn),
          field('规则正文 (Markdown)',contentArea),
          actions(saveBtn,button('取消',()=>{activeEdit=null;draw();},'go-quiet'))
        );
        body.append(ef);
        return;
      }

      if (!rulesList.length) {
        body.append(el('p','当前尚无规则或说明文件。可点击上方「+ 新建规则」或通过输入框 /learn 指令自动沉淀。','go-note'));
        return;
      }

      const ul=el('div','','go-mod-list');
      ul.style.marginTop='10px';
      for (const r of rulesList) {
        const card=el('div','','go-mod-item');
        const row=el('div','','go-mod-item-row');
        const info=el('div','','go-mod-item-info');
        const head=el('div','','go-mod-item-top');
        head.append(
          el('span',r.slug,'go-mod-item-title'),
          el('span',r.scope==='project'?'项目':'全局','go-badge'),
          el('span',r.kind==='instruction'?'主说明':'规则','go-badge')
        );
        const preview=String(r.content || '').replace(/\s+/g,' ').trim().slice(0,90) || '(空文件)';
        info.append(head,el('div',preview,'go-mod-item-sub'));

        const acts=el('div','','go-mod-inline-acts');
        acts.append(button('编辑',()=>{activeEdit={...r,isNew:false};draw();},'go-mod-text-btn'));
        if (r.kind==='rule') {
          acts.append(button('删除',async()=>{
            const del=await callPanelIdeTool('office.project_context',{
              action:'delete_rule',
              scope:r.scope,
              slug:r.slug,
              ...(projRoot?{project_root:projRoot}:{})
            });
            if (del?.ok===false) {setPanelNotice(del.error || '删除失败',5000);return;}
            if (project?.root) void ws.refreshProject(project,true);
            setPanelNotice('已删除规则：'+r.slug,4000);
            await loadRules();
          },'go-mod-text-btn is-danger'));
        }
        row.append(info,acts);
        card.append(row);
        ul.append(card);
      }
      body.append(ul);
    };

    const loadRules=async()=>{
      const res=await callPanelIdeTool('office.project_context',{
        action:'list_rules',
        ...(projRoot?{project_root:projRoot}:{})
      });
      rulesList=Array.isArray(res?.rules)?res.rules:[];
      if (open && editing && !activeEdit) draw();
    };
    draw();
    void loadRules();
  }

  function makeSegmented(items,activeVal,onSelect,key,label) {
    const seg=el('div','','go-seg');
    seg.setAttribute('role','group');
    seg.setAttribute('aria-label',label);
    seg.dataset.setting=key;
    for (const it of items) {
      const b=el('button',it.label,'go-seg-btn'+(it.value===activeVal?' is-active':''));
      b.type='button';
      b.dataset.choice=it.value;
      b.dataset.focus='setting-'+key+'-'+it.value;
      b.setAttribute('aria-pressed',String(it.value===activeVal));
      if (it.desc) b.title=it.desc;
      if (key==='preset') {
        const copy=el('span','','go-mode-copy');
        copy.append(el('strong',it.label),el('span',it.desc));
        b.replaceChildren(copy);
      }
      b.onclick=async e=>{
        e.preventDefault();
        if (b.disabled || modePending || seg.getAttribute('aria-busy')==='true') return;
        seg.setAttribute('aria-busy','true');
        try {
          if (key!=='view') { modeIssue=null;clearPanelNotice(); }
          await onSelect(it.value,b);
        } catch {
          setPanelNotice(label+'未能保存，请重试。',5000);
        } finally {
          seg.removeAttribute('aria-busy');
          syncModeSettings();
          if (open && tab==='settings' && !root.getRootNode().activeElement) {
            body.querySelector('[data-focus="'+b.dataset.focus+'"]')?.focus({preventScroll:true});
          }
        }
      };
      seg.append(b);
    }
    return seg;
  }

  function currentFlowModeValue() {
    const st=ws.settings();
    if (st.ideFlow!==false) return 'ide';
    return st.fold?'fold':'expanded';
  }

  const WORK_PRESETS=[
    {value:'readonly',mode:'readonly',label:'只读审阅',desc:'只查看和核验，不写入文件',flow:'fold',notify:'critical_only'},
    {value:'office',mode:'supervised',label:'日常办公',desc:'高风险操作先确认',flow:'ide',notify:'smart',profile:'balanced'},
    {value:'autonomous',mode:'autonomous',label:'全自动托管',desc:'自动执行授权范围内的操作',flow:'ide',notify:'all',profile:'long'}
  ];
  const NOTIFY_MODES={
    off:{desktopMode:'off',enabled:false},
    critical_only:{desktopMode:'critical_only',enabled:true,onIntervention:true,onComplete:false,sound:false},
    smart:{desktopMode:'smart',enabled:true,onIntervention:true,onComplete:true,suppressWhenFocused:true,sound:false},
    all:{desktopMode:'all',enabled:true,onIntervention:true,onComplete:true,suppressWhenFocused:false,sound:true}
  };
  function detectActiveWorkPreset() {
    if (!permState.loaded || permState.stopped || permState.policyCorrupt) return null;
    const cfg=globalThis.GeminiOfficeResilience?.getConfig?.();
    return WORK_PRESETS.find(p=>p.mode===permState.mode && p.flow===currentFlowModeValue() &&
      Object.entries(NOTIFY_MODES[p.notify]).every(([key,val])=>notifyPrefs[key]===val) &&
      (!p.profile || (allSitesEnabled!==false && (!cfg || (cfg.profile===p.profile && cfg.pacingEnabled!==false && cfg.domPruneEnabled!==false)))));
  }

  function syncModeSettings() {
    if (!body || tab!=='settings' || editing) return;
    const group=body.querySelector('.go-work-modes');
    const locked=modePending || permState.busy;
    const unavailable=!permState.loaded || permState.stopped || permState.policyCorrupt;
    if (group) {
      const preset=detectActiveWorkPreset();
      const values={view:settingsViewMode,preset:preset?.value,mode:permState.loaded?permState.mode:'',flow:currentFlowModeValue(),
        notify:notifyPrefs.desktopMode,profile:globalThis.GeminiOfficeResilience?.getConfig?.().profile};
      for (const segment of body.querySelectorAll('[data-setting]')) {
        const key=segment.dataset.setting;
        for (const b of segment.querySelectorAll('[data-choice]')) {
          const selected=b.dataset.choice===values[key];
          b.classList.toggle('is-active',selected);
          b.setAttribute('aria-pressed',String(selected));
          b.disabled=locked || (unavailable && (key==='preset' || key==='mode'));
        }
      }
      group.setAttribute('aria-busy',String(locked));
      const label=locked?'正在应用…':permState.stopped?'已急停':permState.policyCorrupt?'只读保护':
        !permState.loaded?'状态待核实':preset?'当前生效 · '+preset.label:'自定义';
      const badge=group.querySelector('.go-preset-label');
      if (badge.textContent!==label) badge.textContent=label;
      const actions=group.querySelector('.go-mode-actions');
      const actionKey=[permState.loaded,permState.mode,permState.stopped,permState.policyCorrupt,permState.overrides?.confirm_program_exec].join('-');
      if (actions.dataset.state!==actionKey) {
        actions.dataset.state=actionKey;
        actions.replaceChildren();
        if (!unavailable) {
          const execRow=buildAutonomousProgramExecRow();
          if (execRow) actions.append(execRow);
        }
        if (permState.stopped || permState.policyCorrupt) {
          const repair=permState.policyCorrupt;
          actions.append(button(repair?'修复策略配置':'恢复桌面操作',async()=>{
            const info=await requestDesktopMode(repair?'repair_policy':'desktop_resume');
            if (!info?.ok) setPanelNotice('操作失败，请检查本机连接后重试。');
          },'go-primary'));
        }
      }
      for (const control of actions.querySelectorAll('button,input')) control.disabled=locked;
    }
    const feedback=body.querySelector('.go-mode-feedback');
    if (!feedback) return;
    const unknown=!permState.loaded;
    const message=unknown?'电脑权限状态待核实，请检查本机连接后重新查询。':modeIssue?.message || '';
    feedback.hidden=locked || !message;
    feedback.querySelector('button').hidden=permState.stopped || permState.policyCorrupt;
    const note=feedback.querySelector('p');
    if (note.textContent!==message) note.textContent=message;
    feedback.querySelector('button').textContent=unknown?'重新查询':'重新尝试';
  }

  function modeFeedback() {
    const box=el('div','','go-mode-feedback');
    box.hidden=true;
    const note=el('p');
    note.setAttribute('role','alert');
    box.append(note,button('重新查询',async()=>{
      if (modePending || permState.busy) return;
      if (!permState.loaded) {
        modeIssue=null;
        await ensurePermissionSynced(true);
        syncModeSettings();
        if (!permState.loaded) setPanelNotice('未能查询电脑权限，请检查本机连接。');
      } else if (modeIssue) await applyModeChoice(modeIssue.mode,modeIssue.preset);
    },'go-quiet'));
    return box;
  }

  async function applyModeChoice(mode,preset=null) {
    const tier=PERMISSION_BY_VALUE.get(mode);
    if (!tier || permState.busy || modePending || !permState.loaded || permState.stopped || permState.policyCorrupt) return;
    modePending=true;
    modeIssue=null;
    clearPanelNotice();
    paintPermControls();
    const failed=[];
    const apply=async(label,change)=>{
      try { await change(); } catch { failed.push(label); }
    };
    try {
      const info=await requestDesktopMode(tier.op,{mode});
      // A failed write can still have reached the service. Never assume the old mode.
      if (!info?.ok || permissionMode(info)!==mode || permState.stopped || permState.policyCorrupt) {
        const status=await requestDesktopMode('desktop_status',{broadcast:false,silent:true});
        if (!permissionMode(status)) permState.loaded=false;
        const current=permState.stopped?'桌面操作已急停':permState.policyCorrupt?'当前为只读保护':
          permState.loaded?'当前电脑权限为「'+activePermTier().label+'」':'电脑权限状态待核实';
        modeIssue={mode,preset,message:'切换未完成。'+current+'。未更改关联设置。'};
        return;
      }
      if ((preset || settingsViewMode==='minimal') && mode!=='readonly' && allSitesEnabled===false) {
        await apply('站点开关',async()=>{
          await chrome.storage.local.set({'office-all-sites':true});
          applyAllSitesEnabled(true);
        });
      }
      if (preset) {
        const resilience=globalThis.GeminiOfficeResilience;
        if (preset.profile && resilience) await apply('会话接续',()=>resilience.setConfig({profile:preset.profile,pacingEnabled:true,domPruneEnabled:true}));
        await apply('过程展示',()=>ws.setFlowMode(preset.flow));
        await apply('桌面提醒',()=>updateNotifyPrefs(NOTIFY_MODES[preset.notify]));
      }
      if (!permState.loaded || permState.mode!==mode || permState.stopped || permState.policyCorrupt) {
        modeIssue={mode,preset,message:'应用设置期间电脑权限发生变化，请核对当前配置。'};
      } else if (failed.length) {
        modeIssue={mode,preset,message:'电脑权限已设为「'+tier.label+'」，'+failed.join('、')+'未能保存。'};
      } else if (preset && detectActiveWorkPreset()!==preset) {
        modeIssue={mode,preset,message:'电脑权限已设为「'+tier.label+'」，部分配置与预设不一致。'};
      } else if (open && tab==='settings') {
        setPanelNotice(preset?'已切换为「'+preset.label+'」。':'电脑权限已设为「'+tier.label+'」。',4500);
      }
    } finally {
      modePending=false;
      paintPermControls();
    }
  }


  function buildCompactGemCard() {
    if (typeof globalThis.GeminiOfficeNative?.exportGemInstructions!=='function') return null;
    const gemId=currentGemId();
    const card=el('section','','go-settings-group go-mod-section');
    card.dataset.goGemSection='1';
    const head=el('div','','go-mod-head');
    head.append(el('h3',gemId?'当前 Gem 专属指令':'Gem 静态缓存指令','go-settings-heading'));
    const gemFloorBadge=el('span','','go-badge');
    gemFloorBadge.dataset.goGemFloorBadge='1';
    head.append(gemFloorBadge);

    const gemNote=el('p','','go-note');
    gemNote.dataset.goGemNote='';
    const gemTokensEl=el('span','','go-mod-muted');
    gemTokensEl.dataset.goGemTokens='1';

    const copyGemBtn=button('复制指令前缀',async()=>{
      const res=await globalThis.GeminiOfficeNative.exportGemInstructions(buildPanelGemExportOpts());
      if (!res?.text) throw new Error('未能生成 Gem 指令');
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(res.text);
      setPanelNotice('已复制 Gem 指令（约 '+(res.estTokens||0)+' tokens）。',4500);
    },'go-quiet');
    copyGemBtn.dataset.goGemCopy='1';

    const bindGemBtn=button('绑定当前 Gem',async()=>{
      const gid=currentGemId();
      if (!gid) throw new Error('请在 /gem/<id> 页面绑定当前 Gem');
      const rec=gemBindings?.[gid];
      const isBound=Boolean(rec && rec.disabled!==true && rec.version);
      if (isBound) {
        await globalThis.GeminiOfficeNative.unbindGem(gid);
        const next={...gemBindings};delete next[gid];gemBindings=next;
        syncSettingsGemControls();
        setPanelNotice('已解绑当前 Gem。',4500);
      } else {
        const bound=await globalThis.GeminiOfficeNative.bindGem(gid,buildPanelGemExportOpts());
        gemBindings={...gemBindings,[gid]:bound};
        syncSettingsGemControls();
        setPanelNotice('已绑定当前 Gem（首轮免重复注入已激活）。',4500);
      }
    },'go-primary');
    bindGemBtn.dataset.goGemBind='1';
    bindGemBtn.hidden=!gemId;

    card.append(head,gemNote,gemTokensEl,actions(copyGemBtn,bindGemBtn));
    return card;
  }

  function renderSettingsViewToggleBar() {
    const bar=el('div','','go-settings-topbar');
    const hint=el('span',settingsViewMode==='minimal'?'常用设置':'完整设置','go-settings-title');
    const toggle=makeSegmented(
      [{value:'minimal',label:'简约'},{value:'full',label:'完整'}],
      settingsViewMode,
      val=>setSettingsViewMode(val),'view','设置视图'
    );
    bar.append(hint,toggle);
    body.append(bar);
  }

  function appendCommunityBar(target) {
    if (!target) return;
    const row=el('div','','go-mod-inline-row');
    row.style.marginTop='12px';
    row.style.justifyContent='space-between';
    row.style.flexWrap='wrap';
    row.style.gap='8px';
    row.append(
      el('span','开源协议 MIT · 交流反馈 QQ 群：1072453049','go-note'),
      button('复制群号',async()=>{
        try { await navigator.clipboard?.writeText?.('1072453049'); } catch {}
        setPanelNotice('已复制交流反馈 QQ 群号：1072453049',3500);
      },'go-quiet go-mod-compact-btn')
    );
    target.append(row);
  }
  function buildAutonomousProgramExecRow() {
    if (activePermTier().value!=='autonomous') return null;
    const wrap=el('div','','go-mod-section-sub');
    const allowExec=permState.overrides?.confirm_program_exec===false;
    const [chkWrap,chk]=check('允许全自动执行 Python 脚本与终端命令',allowExec);
    chk.dataset.goAutonomousProgramExec='1';
    chk.disabled=!permState.loaded || permState.busy;
    chk.onchange=async e=>{
      if (!e.isTrusted || permState.busy) return;
      const nextAllow=chk.checked;
      const nextOverrides={...(permState.overrides || {}),confirm_program_exec:!nextAllow};
      const info=await requestDesktopMode('set_policy_v2',{mode:'autonomous',overrides:nextOverrides});
      if (info?.ok) {
        setPanelNotice(nextAllow
          ? '已允许全自动模式直接执行 Python 脚本与终端命令。'
          : '已恢复全自动模式程序执行拦截（仅受控 verify 通道）。',4800);
      } else {
        chk.checked=allowExec;
      }
      render();
    };
    const note=el('p','开启后全自动托管可直接运行 python_script 与 exec_pty；关闭时仅允许受控 verify 单测通道。','go-note');
    wrap.append(chkWrap,note);
    return wrap;
  }
  function showMinimalSettings() {
    renderSettingsViewToggleBar();

    const presetSec=el('section','','go-settings-group go-mod-section go-work-modes');
    const presetHead=el('div','','go-mod-head');
    const badge=el('span','','go-preset-label');
    badge.setAttribute('role','status');
    presetHead.append(el('h3','工作模式','go-settings-heading'),badge);
    const choices=makeSegmented(WORK_PRESETS,detectActiveWorkPreset()?.value,key=>{
      const preset=WORK_PRESETS.find(p=>p.value===key);
      return applyModeChoice(preset.mode,preset);
    },'preset','工作模式');
    choices.classList.add('go-seg-fill');
    presetSec.append(presetHead,choices,modeFeedback(),el('div','','go-mode-actions'));
    body.append(presetSec);

    // Contextual Gem card auto-surfaces ONLY when on /gem/<id>
    const onGemPage=Boolean(currentGemId());
    if (onGemPage) {
      const gemCard=buildCompactGemCard();
      if (gemCard) body.append(gemCard);
    }

    const coreSec=el('section','','go-settings-group go-mod-section');
    coreSec.append(el('h3','当前配置','go-settings-heading'));
    const rowsWrap=el('div','','go-min-rows');

    const addMinRow=(label,control)=>{
      const r=el('div','','go-min-row');
      r.append(el('span',label,'go-min-row-label'),control);
      rowsWrap.append(r);
    };

    addMinRow('电脑权限',makeSegmented(PERMISSION_TIERS.slice().reverse(),permState.mode,
      val=>applyModeChoice(val),'mode','电脑权限'));

    addMinRow('过程展示',makeSegmented([
      {value:'fold',label:'精简折叠',desc:'默认折叠工具过程，保持版面干净'},
      {value:'ide',label:'步骤时间流',desc:'单行紧凑展示每步工具状态，静默思维链'},
      {value:'expanded',label:'完整展开',desc:'展开完整原始对话与工具详情'}
    ],currentFlowModeValue(),val=>ws.setFlowMode(val),'flow','过程展示'));

    const curNotifyMode=notifyPrefs.enabled===false?'off':(notifyPrefs.desktopMode || 'smart');
    addMinRow('桌面提醒',makeSegmented([
      {value:'off',label:'关闭'},
      {value:'critical_only',label:'仅需介入',desc:'仅在需要人工审批或报错停滞时提醒'},
      {value:'smart',label:'智能提醒',desc:'切到后台或需介入时提醒，看当前页时静默'},
      {value:'all',label:'全部提醒',desc:'包含完成提醒与提示音'}
    ],curNotifyMode,val=>updateNotifyPrefs(NOTIFY_MODES[val]),'notify','桌面提醒'));

    const R=globalThis.GeminiOfficeResilience;
    if (R) {
      const rCfg=R.getConfig();
      const rollWrap=el('div','','go-mod-inline-row');
      rollWrap.style.justifyContent='flex-end';
      rollWrap.append(makeSegmented([
        {value:'conservative',label:'20 轮',desc:'保守防错，适合重度大文档会话'},
        {value:'balanced',label:'28 轮',desc:'均衡默认，自动节流与坏线程接续'},
        {value:'long',label:'60 轮',desc:'长程连续会话'}
      ],rCfg.profile,val=>{
        R.setConfig({profile:val,pacingEnabled:true,domPruneEnabled:true});
        setPanelNotice('已切换会话自动接续策略。',3500);
      },'profile','会话接续'));
      if (ws.context?.state?.turns>0) {
        const early=ws.context.state.early;
        rollWrap.append(button(early?'取消接续':'立即接续',()=>{
          ws.context.planEarly();
          setPanelNotice(ws.context.state.early?'已标记：下次发送时自动压缩并接续新对话。':'已取消提前接续。',4000);
          render();
        },'go-quiet go-mod-compact-btn'));
      }
      addMinRow('会话接续',rollWrap);
    }

    coreSec.append(rowsWrap);
    body.append(coreSec);

    if (typeof globalThis.GeminiOfficeSubagentSettings?.mount==='function') {
      const models=el('details','','go-minimal-advanced go-model-settings');
      const summary=el('summary','子代理与模型','go-minimal-advanced-sum');
      const content=el('div','','go-minimal-advanced-body');
      models.append(summary,content);
      body.append(models);
      models.addEventListener('toggle',()=>{
        if (!models.open || content.childElementCount) return;
        globalThis.GeminiOfficeSubagentSettings.mount(content,{
          notify:msg=>setPanelNotice(msg,4800),mode:'minimal',sections:['subagent']
        });
      });
    }
    body.append(button('全局规则与记忆',()=>showProjectRules(null),'go-settings-rules'));

    const adv=el('details','','go-minimal-advanced go-diagnostics');
    const sum=el('summary','','go-minimal-advanced-sum');
    const sumLeft=el('span','高级扩展与连接诊断','go-minimal-advanced-title');
    const nativeApi=globalThis.GeminiOfficeNative;
    const nativeState=document.documentElement?.dataset?.goNativeState || '';
    const toolCount=nativeApi?.toolCount || Number(document.documentElement?.dataset?.goNativeTools) || 0;
    const isOnline=(nativeState==='ready' || nativeState==='cached') && toolCount>0;
    const sumRight=el('span','','go-minimal-advanced-meta');
    const sDot=el('span','','go-status-dot'+(isOnline?' is-online':''));
    sumRight.append(sDot,el('span',isOnline?(toolCount+' 项工具在线'):'检查本机连接'));
    sum.append(sumLeft,sumRight);
    adv.append(sum);

    const advBody=el('div','','go-minimal-advanced-body');

    if (typeof globalThis.GeminiOfficeSubagentSettings?.mount==='function') {
      globalThis.GeminiOfficeSubagentSettings.mount(advBody,{
        notify:msg=>setPanelNotice(msg,4800),
        mode:'minimal',
        sections:['ext_mcp','stability']
      });
    }

    if (nativeApi) {
      const diagSec=el('section','','go-settings-group go-mod-section');
      diagSec.append(el('h3','本机工具连接与引擎','go-settings-heading'));
      const nativeNote=el('p','','go-note');
      nativeNote.dataset.goNativeNote='';
      const viewMode=el('select');
      viewMode.dataset.goToolViewMode='';
      for (const [value,label] of [['tier1','精简聚合目录 (Tier-1 推荐)'],['legacy','完整平铺目录 (Legacy)']]) {
        viewMode.append(option(value,label));
      }
      viewMode.value=nativeApi.toolViewMode;
      viewMode.onchange=async e=>{if (e.isTrusted) await nativeApi.setToolViewMode(viewMode.value);};

      const refreshBtn=button('刷新工具目录',async()=>{
        const info=await nativeApi.discover(true);
        syncSettingsNativeControls();
        setPanelNotice(info.tools.length+' 个本机工具已连接。',4000);
        render();
      },'go-quiet');
      refreshBtn.dataset.goNativeRefresh='';

      const ctrlRow=actions(
        refreshBtn,
        button('重试发送回执',()=>{
          setPanelNotice(nativeApi.retrySubmit()?'已触发重试发送回执':'当前没有待重发的回执',4000);
        },'go-quiet'),
        button('停止本轮',async()=>{
          await nativeApi.stop();
          setPanelNotice('已停止当前回合。',4000);
        },'go-quiet'),
        button('站点授权面板',async()=>{
          const reply=await chrome.runtime.sendMessage({type:'gemini-office:open-control-panel'});
          if (!reply?.ok) throw new Error(reply?.error || '未能打开控制面板');
        },'go-quiet')
      );
      if (hostPermissionsActive===false) {
        ctrlRow.append(button('开启浏览器全站权限',async()=>{
          await chrome.runtime?.sendMessage?.({type:'gemini-office:open-extension-details'}).catch(()=>null);
        },'go-quiet'));
      }
      diagSec.append(nativeNote,field('工具目录模式',viewMode),ctrlRow);
      advBody.append(diagSec);
    }

    if (ws.context) {
      const ctxSec=el('section','','go-settings-group go-mod-section');
      ctxSec.append(el('h3','上下文 Token 压缩阈值','go-settings-heading'));
      const [autoWrap,autoBox]=check('达到 Token 阈值时自动换段接续',ws.context.state.auto);
      autoBox.onchange=()=>ws.context.settings({auto:autoBox.checked});
      const limSel=el('select');
      for (const n of ws.context.levels) limSel.append(option(String(n),n.toLocaleString()+' tokens'));
      limSel.value=String(ws.context.state.limit);
      limSel.onchange=()=>ws.context.settings({limit:Number(limSel.value)});
      ctxSec.append(
        el('p','当前会话估算约 '+ws.context.state.total.toLocaleString()+' tokens。','go-mod-muted'),
        autoWrap,
        field('单段上限阈值',limSel)
      );
      advBody.append(ctxSec);
    }

    if (!onGemPage) {
      const gemCard=buildCompactGemCard();
      if (gemCard) advBody.append(gemCard);
    }

    adv.append(advBody);
    body.append(adv);
    appendCommunityBar(body);

    syncModeSettings();
    void ensurePermissionSynced(true);
    syncSettingsNativeControls();
    syncSettingsGemControls();
    void loadPanelGemBindings();
    loadNotifyPrefs();
  }

  function showSettings() {
    if (settingsViewMode!=='full') {
      showMinimalSettings();
      return;
    }
    renderSettingsViewToggleBar();
    if (ws.context) {
      syncContextPanel=showContext();
    }
    const viewGroup=el('section','','go-settings-group');
    viewGroup.append(el('h3','对话与弹窗提醒','go-settings-heading'));
    const [wrapFlow,ideFlow]=check('IDE 纵向时间流（展开步骤 · 静默思维链）',ws.settings().ideFlow!==false);
    ideFlow.onchange=()=>{void ws.setIdeFlow?.(ideFlow.checked).catch(err=>{status.textContent=err.message;});};
    viewGroup.append(wrapFlow);
    const [wrap,fold]=check('默认折叠对话过程',ws.settings().fold);
    fold.onchange=()=>{void ws.setFold(fold.checked).catch(err=>{status.textContent=err.message;});};
    viewGroup.append(wrap);
    if (ws.composerAppearance) {
      const [label,details]=check('显示输入框中的完整 MCP 控件',ws.composerAppearance.detailed);
      details.dataset.goComposerDetails='';
      details.onchange=async()=>{
        try {await ws.composerAppearance.setDetailed(details.checked);}
        catch (err) {details.checked=ws.composerAppearance.detailed;status.textContent=err.message;}
      };
      viewGroup.append(label);
    }
    const notifyOn=notifyPrefs.desktopMode!=='off' && notifyPrefs.enabled===true;
    const [nEnWrap,nEn]=check('启用右下角红黄蓝三色原生桌面提醒（推荐）',notifyOn);
    nEn.dataset.goNotify='enabled';
    nEn.onchange=e=>{if (e.isTrusted) void updateNotifyPrefs(nEn.checked?{desktopMode:'smart',enabled:true,onComplete:true,onIntervention:true}:{desktopMode:'off',enabled:false,onComplete:false,onIntervention:false}).catch(err=>{status.textContent=err.message;});};
    const [nCompWrap,nComp]=check('任务完成时弹出蓝色提醒卡片（7 秒自动收起）',notifyOn && notifyPrefs.onComplete===true);
    nComp.dataset.goNotify='onComplete';
    nComp.disabled=!notifyOn;
    nComp.onchange=e=>{if (e.isTrusted) void updateNotifyPrefs({onComplete:nComp.checked}).catch(err=>{status.textContent=err.message;});};
    const [nSupWrap,nSup]=check('正在看当前对话时静默',notifyPrefs.suppressWhenFocused!==false);
    nSup.dataset.goNotify='suppressWhenFocused';
    nSup.disabled=!notifyOn;
    nSup.onchange=e=>{if (e.isTrusted) void updateNotifyPrefs({suppressWhenFocused:nSup.checked}).catch(err=>{status.textContent=err.message;});};
    const [nSndWrap,nSnd]=check('弹窗简短提示音',notifyPrefs.sound===true);
    nSnd.dataset.goNotify='sound';
    nSnd.disabled=!notifyOn;
    nSnd.onchange=e=>{if (e.isTrusted) void updateNotifyPrefs({sound:nSnd.checked}).catch(err=>{status.textContent=err.message;});};
    const [nWebWrap,nWeb]=check('屏蔽 Gemini 网页原始 JSONL 通知，由三色原生弹窗接管',suppressWebNotify!==false);
    nWeb.dataset.goNotify='suppressWebNotify';
    nWeb.onchange=e=>{if (e.isTrusted) void updateSuppressWebNotify(nWeb.checked).catch(err=>{status.textContent=err.message;});};
    let webPermGranted=false;
    try { webPermGranted=typeof Notification!=='undefined' && Notification.permission==='granted'; } catch {}
    const webPermNote=webPermGranted
      ? el('p','检测到浏览器已授予 gemini.google.com 网页通知权限：已自动屏蔽网页原始协议/重复通知，改由红（审批/高危常驻）、黄（人工介入）、蓝（完成 7 秒自动收起）三色原生卡片统一提醒。','go-note')
      : null;
    if (webPermNote) webPermNote.dataset.goWebNotifyNote='';
    const muteNote=el('p','','go-note');muteNote.dataset.goNotifyMute='';muteNote.hidden=!(notifyPrefs.muteUntil>Date.now());
    const testNotify=button('测试右下角弹窗',async()=>{
      const reply=await chrome.runtime.sendMessage({type:'gemini-office:notify',op:'test'});
      if (reply?.ok===false) throw new Error(reply.error || '未能弹出测试提醒');
      status.textContent='已发送测试提醒，请查看屏幕右下角。';
    });
    const notifyRow=actions(testNotify);
    if (notifyPrefs.muteUntil>Date.now()) {
      notifyRow.append(button('恢复提醒',async()=>{await updateNotifyPrefs({muteUntil:0});setPanelNotice('已恢复弹窗提醒。',4500);render();}));
    }
    viewGroup.append(nEnWrap,nCompWrap,nSupWrap,nSndWrap,nWebWrap,...(webPermNote?[webPermNote]:[]),muteNote,notifyRow,
      el('p','在新对话中输入“继续会话《旧标题》”可接上已有问答。同名时可粘贴原会话链接。','go-note'));
    body.append(viewGroup);

    const permGroup=el('section','','go-settings-group');
    permGroup.append(el('h3','电脑权限与站点授权','go-settings-heading'));
    const mode=el('select');mode.setAttribute('aria-label','电脑权限');mode.dataset.goPermSelect='';
    for (const tier of PERMISSION_TIERS) {
      const opt=el('option',tier.label);opt.value=tier.value;mode.append(opt);
    }
    mode.prepend(option('','状态待核实'));
    mode.firstChild.disabled=true;
    mode.value=permState.loaded?activePermTier().value:'';
    mode.disabled=!permState.loaded || permState.busy;
    const resume=el('button','恢复桌面操作');resume.type='button';resume.dataset.goPermResume='';resume.hidden=!permState.stopped;
    resume.onclick=event=>{if(event.isTrusted) void requestDesktopMode('desktop_resume');};
    const syncMode=()=>ensurePermissionSynced(true);
    mode.onfocus=()=>void syncMode();
    mode.onchange=event=>{
      if (!event.isTrusted) return;
      const tier=PERMISSION_BY_VALUE.get(mode.value);
      if (tier) void applyModeChoice(tier.value);
    };
    const corruptBanner=el('div','','go-perm-corrupt-banner');
    corruptBanner.dataset.goPermCorrupt='';
    corruptBanner.setAttribute('role','alert');
    corruptBanner.hidden=!permState.policyCorrupt;
    const corruptMsg=el('p',POLICY_CORRUPT_TEXT,'go-note');
    const repairBtn=el('button','一键修复策略');
    repairBtn.type='button';
    repairBtn.dataset.goPermRepair='';
    repairBtn.disabled=permState.busy;
    repairBtn.onclick=async event=>{
      if (!event.isTrusted || permState.busy) return;
      const info=await requestDesktopMode('repair_policy');
      if (info?.ok) setPanelNotice('已修复策略配置并恢复正常权限模式。',4500);
    };
    corruptBanner.append(corruptMsg,repairBtn);

    const fullAutoExecRow=buildAutonomousProgramExecRow();
    permGroup.append(field('电脑权限',mode),modeFeedback(),...(fullAutoExecRow?[fullAutoExecRow]:[]),resume,corruptBanner,actions(button('站点授权与审核面板',async()=>{
      const reply=await chrome.runtime.sendMessage({type:'gemini-office:open-control-panel'});
      if(!reply?.ok) throw new Error(reply?.error||'未能打开控制面板');
    })),permissionHelp());
    body.append(permGroup);

    if(globalThis.GeminiOfficeNative){
      const engGroup=el('section','','go-settings-group');
      engGroup.append(el('h3','执行引擎','go-settings-heading'));
      const engine=el('select'),nativeOpt=el('option','自有原生引擎'),legacyOpt=el('option','兼容 SuperAssistant');
      nativeOpt.value='native';legacyOpt.value='compat';engine.append(nativeOpt,legacyOpt);
      const [toolField,toolCheck]=check('在此浏览器启用原生工具模式',true);
      toolCheck.dataset.goNativeToggle='';
      chrome.storage?.local?.get?.(['goOfficeEngine','goNativeTools'])?.then?.(p=>{
        engine.value=p.goOfficeEngine||'native';
        const api=globalThis.GeminiOfficeNative;
        toolCheck.checked=Boolean(api?.toolMode??(typeof p.goNativeTools==='boolean'?p.goNativeTools:api?.active?.()));
      })?.catch?.(()=>{});
      engine.onchange=e=>{if(e.isTrusted)void chrome.storage.local.set({goOfficeEngine:engine.value});};
      toolCheck.onchange=e=>{
        if(!e.isTrusted) return;
        const api=globalThis.GeminiOfficeNative;
        if (typeof api?.setEnabled==='function') void api.setEnabled(toolCheck.checked).catch(()=>{});
        else void chrome.storage?.local?.set?.({goNativeTools:toolCheck.checked});
      };
      const viewMode=el('select');
      viewMode.dataset.goToolViewMode='';
      for(const [value,label] of [['tier1','精简 Tier-1'],['legacy','完整工具目录 Legacy']]){
        const option=el('option',label);option.value=value;viewMode.append(option);
      }
      viewMode.value=globalThis.GeminiOfficeNative.toolViewMode;
      viewMode.onchange=async event=>{
        if(event.isTrusted)await globalThis.GeminiOfficeNative.setToolViewMode(viewMode.value);
      };
      const nativeNote=el('p','','go-note');nativeNote.dataset.goNativeNote='';
      const refreshBtn=button(document.documentElement.dataset.goNativeState==='disconnected'?'重新连接本机工具':'刷新工具目录',async()=>{
        const info=await globalThis.GeminiOfficeNative.discover(true);
        syncSettingsNativeControls();
        status.textContent=info.tools.length+' 个本机工具已连接';
      });
      refreshBtn.dataset.goNativeRefresh='';
      const controls=actions(
        refreshBtn,
        button('重试发送回执',()=>{
          status.textContent=globalThis.GeminiOfficeNative.retrySubmit()?'已触发重试发送':'当前没有待重发的回执';
        }),
        button('停止本轮',async()=>{await globalThis.GeminiOfficeNative.stop();status.textContent='已停止当前回合';})
      );
      engGroup.append(field('执行引擎',engine),toolField,field('工具目录',viewMode),nativeNote,controls);
      body.append(engGroup);
      syncSettingsNativeControls();

      if (typeof globalThis.GeminiOfficeNative?.exportGemInstructions==='function') {
        const gemGroup=el('section','','go-settings-group');
        gemGroup.dataset.goGemSection='1';
        gemGroup.append(el('h3','Gem 原生指令（GO_GEM_CAT_V2 缓存前缀）','go-settings-heading'));
        const gemNote=el('p','','go-note');gemNote.dataset.goGemNote='';
        const gemMeterRow=el('div','','go-gem-meter');
        gemMeterRow.style.display='flex';
        gemMeterRow.style.flexWrap='wrap';
        gemMeterRow.style.alignItems='center';
        gemMeterRow.style.gap='6px';
        gemMeterRow.style.margin='4px 0 6px';
        const gemTokensEl=el('span','计算中…','go-note');
        gemTokensEl.dataset.goGemTokens='1';
        gemTokensEl.style.margin='0';
        const gemFloorBadge=el('span','','go-badge');
        gemFloorBadge.dataset.goGemFloorBadge='1';
        gemMeterRow.append(gemTokensEl,gemFloorBadge);

        const bundle=getPanelGemBundleInputs();
        const sectionChecks=[];
        const makeGemToggle=(label,checked,dataKey,available,onToggle)=>{
          const text=available?label:(label+'（当前无内容）');
          const [wrap,box]=check(text,available && checked);
          box.dataset[dataKey]='1';
          if (!available) box.disabled=true;
          box.onchange=()=>{onToggle(box.checked);refreshGemPreviewMetrics();};
          sectionChecks.push(wrap);
        };
        makeGemToggle('包含高密度大编程/蜂群规约',gemIncludeCodingPlaybook,'goGemIncludePlaybook',true,v=>{gemIncludeCodingPlaybook=v;});
        makeGemToggle('附带全局 GEMINI.md',gemIncludeGlobalMd,'goGemIncludeGlobalMd',Boolean(bundle.globalGeminiMd),v=>{gemIncludeGlobalMd=v;});
        makeGemToggle('附带当前项目 GEMINI.md',gemIncludeProjectMd,'goGemIncludeMd',Boolean(bundle.projectGeminiMd),v=>{gemIncludeProjectMd=v;});
        makeGemToggle('附带技能目录 (<available_skills>)',gemIncludeSkillsCatalog,'goGemIncludeSkills',Boolean(bundle.skillsCatalog),v=>{gemIncludeSkillsCatalog=v;});
        makeGemToggle('附带静态仓库结构 (<repo_map>)',gemIncludeRepoMap,'goGemIncludeRepomap',Boolean(bundle.repoMap),v=>{gemIncludeRepoMap=v;});

        const copyGemBtn=button('复制 Gem 指令',async()=>{
          const res=await globalThis.GeminiOfficeNative.exportGemInstructions(buildPanelGemExportOpts());
          if (!res?.text) throw new Error('未能生成 Gem 指令');
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(res.text);
          }
          setPanelNotice('已复制 Gem 指令（'+res.tag+'，约 '+(res.estTokens||0)+' tokens · '+formatGemFloorBadge(res.cacheFloorStatus)+'）。',5000);
        },'go-quiet');
        copyGemBtn.dataset.goGemCopy='1';
        const bindGemBtn=button('绑定当前 Gem',async()=>{
          const gemId=currentGemId();
          if (!gemId) throw new Error('请在 /gem/<id> 页面绑定当前 Gem');
          const rec=gemBindings?.[gemId];
          const isBound=Boolean(rec && rec.disabled!==true && rec.version);
          if (isBound) {
            await globalThis.GeminiOfficeNative.unbindGem(gemId);
            const next={...gemBindings};
            delete next[gemId];
            gemBindings=next;
            syncSettingsGemControls();
            setPanelNotice('已解绑 Gem（'+gemId+'），将使用标准首轮引导。',5000);
          } else {
            const bound=await globalThis.GeminiOfficeNative.bindGem(gemId,buildPanelGemExportOpts());
            gemBindings={...gemBindings,[gemId]:bound};
            syncSettingsGemControls();
            setPanelNotice('已绑定 Gem（'+gemId+' · '+(bound.versionV2 || ('GO_GEM_CAT_V='+bound.version))+'）。',5000);
          }
        },'go-quiet');
        bindGemBtn.dataset.goGemBind='1';
        bindGemBtn.hidden=!currentGemId();
        gemGroup.append(gemNote,gemMeterRow,...sectionChecks,actions(copyGemBtn,bindGemBtn));
        body.append(gemGroup);
        syncSettingsGemControls();
        void loadPanelGemBindings();
      }
    }

    if (typeof globalThis.GeminiOfficeSubagentSettings?.mount==='function') {
      globalThis.GeminiOfficeSubagentSettings.mount(body,{notify:msg=>setPanelNotice(msg,5000)});
    }
    body.append(button('全局规则与记忆',()=>showProjectRules(null),'go-settings-rules'));
    appendCommunityBar(body);
    void syncMode();
    syncSettingsPermControls();
    loadNotifyPrefs();
    syncNotifyControls();
  }
  function syncSettingsNativeControls() {
    if (!body) return;
    const nativeNote=body.querySelector('[data-go-native-note]');
    const toolCheck=body.querySelector('[data-go-native-toggle]');
    const refreshBtn=body.querySelector('[data-go-native-refresh]');
    const api=globalThis.GeminiOfficeNative,state=document.documentElement.dataset.goNativeState;
    const viewMode=body.querySelector('[data-go-tool-view-mode]');
    if(viewMode && api)viewMode.value=api.toolViewMode;
    if (toolCheck && api) toolCheck.checked=Boolean(api.toolMode??api.active?.());
    if (refreshBtn) refreshBtn.textContent=state==='disconnected'?'重新连接本机工具':'刷新工具目录';
    if (!nativeNote) return;
    const count=api?.toolCount||0;
    const last=api?.lastVerifiedAt?' 最近一次连通于 '+new Date(api.lastVerifiedAt).toLocaleTimeString()+'。':'';
    if(state==='legacy'){
      nativeNote.textContent='检测到旧版 MCP SuperAssistant 正在运行（其内置工具调用上限会中途打断任务）。在浏览器扩展页停用 SuperAssistant 并刷新后，将自动启用新版原生引擎。';
    }else if(state==='disconnected'){
      nativeNote.textContent=(api?.connectionError||'本机工具连接已中断。')+' 可重新连接。'+last;
    }else if(state==='cached'){
      nativeNote.textContent='已缓存 '+count+' 项工具，下次任务开始时核对连接。'+last;
    }else if(state==='standby'){
      nativeNote.textContent='正在连接本机工具。'+last;
    }else if(state==='ready'){
      nativeNote.textContent='原生本机工具已就绪（'+count+' 项）。'+last;
    }else{
      nativeNote.textContent='当前未启用原生本机工具模式。';
    }
  }

  const modeLabels={manual:'仅在点名时载入',keywords:'按触发词载入',always:'随对话常驻载入'};
  const shortBadge={manual:'点名',keywords:'触发词',always:'常驻'};
  const isGlobalSkillDoc=doc=>typeof doc==='string' && /^(?:~|global)\//.test(doc);
  const skillName=skill=>skill.name || skill.document.split('/').at(-2);
  const skillHasScripts=skill=>Boolean(skill?.has_scripts || skill?.scripts===true ||
    (Array.isArray(skill?.scripts) && skill.scripts.length) ||
    (Array.isArray(skill?.skill_resources?.scripts) && skill.skill_resources.scripts.length));
  const skillDeleteKey=skill=>skill?.document?'skill:disk:'+skill.document:'skill:local:'+(skill?.id || '');
  function skillDeleteHint(skill) {
    const name=skillName(skill);
    if (skill?.document) {
      return '再次点击确认：将永久删除磁盘技能目录 '+skill.document+(skillHasScripts(skill)?'（含附带脚本）':'');
    }
    return '再次点击确认：将永久删除技能「'+name+'」';
  }
  async function performDeleteSkill(skill,project) {
    const name=skillName(skill);
    if (skill?.document) {
      const scope=skill.scope || (isGlobalSkillDoc(skill.document)?'global':'project');
      const slug=skill.slug || skill.document.split('/').at(-2);
      await ws.deleteDiskSkill({scope,slug,document:skill.document,project});
      catalog=null;clearTimeout(catalogTimer);
      setPanelNotice('已删除磁盘技能：'+skill.document,5000);
      return;
    }
    await ws.deleteSkill(skill.id);
    catalog=null;clearTimeout(catalogTimer);
    setPanelNotice('已删除技能：'+name+'。',5000);
  }
  async function readFullDiskSkill(project,document) {
    let page=await ws.skillLibrary(project,{document});
    let fullText=page.text || '';
    let guard=0;
    while (page.next_offset!==undefined && guard<24) {
      guard++;
      page=await ws.skillLibrary(project,{document,offset:page.next_offset,revision:page.revision});
      fullText+=page.text || '';
    }
    return fullText;
  }
  function showSkillForm(skill) {
    editing=true;cancelEditingDelete=null;clearPendingDelete();openActionKey='';clearPanelNotice();
    const project=activeProject();
    const isDiskEdit=Boolean(skill?.document);
    const isLocalEdit=Boolean(skill?.id && !isDiskEdit);
    const name=input(skill?.name,70),purpose=input(skill?.description,500);
    const words=input(Array.isArray(skill?.triggers)?skill.triggers.join('，'):skill?.triggers,1000),steps=input(skill?.body,128000,7);
    const mode=el('select');
    for (const [key,label] of Object.entries(modeLabels)) mode.append(option(key,label));
    const liveMode=skill?ws.effectiveSkillMode?.(skill):'';
    mode.value=['always','keywords','manual'].includes(liveMode)?liveMode:(skill?.mode || (skill?.id?ws.activation(skill):words.value?'keywords':'manual'));
    const triggers=field('触发词（用逗号分隔）',words);
    const toggle=()=>{triggers.hidden=mode.value!=='keywords';};
    mode.onchange=toggle;toggle();
    const scopeSelect=el('select');
    scopeSelect.dataset.goSkillScope='1';
    scopeSelect.append(option('global','全局磁盘 (~/.gemini/skills)'));
    if (project?.root) scopeSelect.append(option('project','当前项目磁盘 (.gemini/skills)'));
    const initialScope=skill?.scope || (isDiskEdit?(isGlobalSkillDoc(skill.document)?'global':'project'):(skillSource==='folder' && project?.root?'project':'global'));
    scopeSelect.value=project?.root && initialScope==='project'?'project':'global';
    if (isDiskEdit) scopeSelect.disabled=true;
    const controls=[field('技能名称',name),field('用途（可选）',purpose)];
    if (!isLocalEdit) controls.push(field('保存位置',scopeSelect));
    controls.push(field('载入方式',mode),triggers,field('流程步骤',steps));
    let enable;
    if (isLocalEdit && project && !skill?.archived && !project.skills?.includes(skill?.id)) {
      const [wrap,box]=check('在「'+project.name+'」中启用',false);enable=box;controls.push(wrap);
    }
    const formTitle=isDiskEdit?'编辑磁盘技能':(isLocalEdit?'编辑技能':'新建技能');
    const form=formContents(formTitle,controls,button('保存技能',async()=>{
      const payload={
        name:name.value,description:purpose.value,body:steps.value,
        triggers:words.value,mode:mode.value
      };
      if (isDiskEdit) {
        const res=await ws.saveDiskSkill({
          ...payload,scope:scopeSelect.value,slug:skill.slug || skill.document.split('/').at(-2),
          document:skill.document,project
        });
        if (!res?.ok) throw new Error(res?.error || '未能保存到本机磁盘，请确认本机服务在线。');
        if (form.isConnected) {
          catalog=null;clearTimeout(catalogTimer);
          skillQuery='';skillSource=res.scope==='project'?'folder':'all';
          setPanelNotice('技能已更新至磁盘：'+res.document,5000);
          back();
        }
        return;
      }
      if (!isLocalEdit && typeof ws.saveDiskSkill==='function') {
        const res=await ws.saveDiskSkill({...payload,scope:scopeSelect.value,slug:skill?.slug,project});
        if (res?.ok) {
          if (form.isConnected) {
            catalog=null;clearTimeout(catalogTimer);
            skillQuery='';skillSource=res.scope==='project'?'folder':'all';
            setPanelNotice('技能已保存到磁盘：'+res.document,5000);
            back();
          }
          return;
        }
        if (res && !res.unavailable) throw new Error(res.error || '保存磁盘技能失败。');
      }
      await ws.saveSkill({...payload,id:skill?.id,expectedRev:skill?.rev},enable?.checked?project.id:null);
      if (form.isConnected) {
        catalog=null;clearTimeout(catalogTimer);
        skillQuery='';skillSource=skill?.archived?'archived':'all';
        setPanelNotice(isLocalEdit
          ? (enable?.checked?'技能已保存并在「'+project.name+'」中启用。':'技能已保存。')
          : '本机服务离线，技能已暂存到本地浏览器。',5000);
        back();
      }
    },'go-primary'));
    const canDelete=(isDiskEdit && typeof ws.deleteDiskSkill==='function') || (isLocalEdit && typeof ws.deleteSkill==='function');
    if (canDelete) {
      const delRow=actions();
      mountFormDeleteSlot(delRow,{
        key:skillDeleteKey(skill),
        label:'删除技能',
        ariaLabel:'删除技能 · '+skillName(skill),
        dataAttr:'goDeleteSkill',
        confirmDataAttr:'goConfirmDeleteSkill',
        hint:skillDeleteHint(skill),
        onConfirm:async()=>{
          await performDeleteSkill({...skill,scope:scopeSelect.value},project);
          if (form.isConnected) back();
        }
      });
      form.append(delRow);
    }
    name.focus({preventScroll:true});
  }
  function insertMention(skill,project) {
    const active=activeProject();
    if (skill.document && !isGlobalSkillDoc(skill.document) && (!active || !project || active.id!==project.id || active.folderKey!==project.folderKey))
      throw new Error('请先进入项目「'+(project?.name || '')+'」，再选用它的项目文件夹技能。');
    if (skill.id) {
      skill=ws.get('skill',skill.id);
      if (!skill || skill.archived) throw new Error('这个技能已被归档。');
    }
    const box=ws.dom?.currentEditor?ws.dom.currentEditor():document.querySelector(domSel('editor'));
    if (!box) throw new Error('当前页面的输入框尚未就绪。');
    const draft=box.innerText || box.textContent || '';
    const text=(draft && !/\s$/.test(draft)?' ':'')+ws.skillMention(skill,active)+' ';
    box.focus({preventScroll:true});
    let end=box;
    while (end.lastChild?.nodeType===1 && end.lastChild.matches('p,div,ul,ol,li,blockquote')) end=end.lastChild;
    const inlineTail=end.lastChild?.nodeType===1 && !end.lastChild.matches('br');
    const range=document.createRange();
    if (inlineTail && end.lastChild) {
      range.setStartAfter(end.lastChild);
      range.collapse(true);
    } else {
      range.selectNodeContents(end);
      range.collapse(false);
    }
    const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
    // Single mutually-exclusive insert: check whether execCommand actually mutated the draft
    // before falling back, and never dispatch synthetic InputEvent(insertText) over a manual TextNode.
    const beforeText=(box.textContent || '').replace(/[\u200B\uFEFF]/g,'');
    let inserted=false;
    if (typeof document.execCommand==='function') {
      try { inserted=Boolean(document.execCommand('insertText',false,text)); } catch {}
    }
    const afterText=(box.textContent || '').replace(/[\u200B\uFEFF]/g,'');
    const mutated=afterText!==beforeText && afterText.includes(text.trim());
    if (!inserted && !mutated) {
      const node=document.createTextNode(text);range.insertNode(node);
      range.setStartAfter(node);range.collapse(true);selection.removeAllRanges();selection.addRange(range);
      box.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
    }
    open=editing=false;cancelEditingDelete=null;clearPendingDelete();openActionKey='';render();box.focus({preventScroll:true});
  }
  function isCardStudioSkill(skill) {
    const doc=String(skill?.document || '').toLowerCase();
    const nm=String(skillName(skill) || '').toLowerCase();
    return doc.includes('/sillytavern-card/') || nm.includes('sillytavern-card') || nm.includes('酒馆角色卡');
  }
  let cachedCardProjects=null,cardProjectsLoading=false;
  async function launchCardStudio(project,sourceDir='') {
    if (!chrome.runtime?.id) {
      setPanelNotice('扩展刚刚更新或重载，请按 F5 刷新当前网页后再打开制卡工坊。',6000);
      return;
    }
    const proj=project || activeProject();
    const reply=await chrome.runtime.sendMessage({
      type:'gemini-office:open-card-studio',
      ...(proj?.root?{project_root:proj.root}:{}),
      ...(sourceDir?{source_dir:sourceDir}:{})
    });
    if (!reply?.ok) throw new Error(reply?.error || '未能打开制卡工坊独立标签页');
  }
  function showCardsTab() {
    const project=activeProject();
    const stDoc='~/.gemini/skills/sillytavern-card/SKILL.md';
    const stSkill={
      document:stDoc,
      name:'酒馆角色卡与世界书工坊',
      activation:'keywords',
      triggers:['酒馆','角色卡','写卡','世界书','SillyTavern']
    };

    const heroSec=el('section','','go-settings-group go-mod-section');
    const heroHead=el('div','','go-mod-head');
    heroHead.append(
      el('h3','酒馆制卡工坊','go-settings-heading'),
      el('span','纯本地与自定义 API','go-badge')
    );
    const heroDesc=el('p','打开独立制卡 Agent，用自己的 API 对话写卡、检查设定和试演。逐条审阅修改后保存或导出。','go-note');
    const openBigBtn=button('打开制卡 Agent',()=>launchCardStudio(project),'go-primary');
    openBigBtn.dataset.goOpenCardStudio='1';
    const mentionBtn=button('本轮使用写卡技能',()=>insertMention(stSkill,project),'go-quiet');
    const switchRow=el('div','','go-min-row');
    switchRow.style.marginTop='10px';
    switchRow.append(el('span','网页端写卡技能常驻','go-min-row-label'),createSkillAlwaysSwitch(stSkill,()=>render()));
    heroSec.append(heroHead,heroDesc,actions(openBigBtn,mentionBtn),switchRow);
    body.append(heroSec);

    const listSec=el('section','','go-settings-group go-mod-section');
    const listHead=el('div','','go-mod-head');
    listHead.append(el('h3','最近角色卡工程','go-settings-heading'));
    const listSlot=el('div');

    const paintProjectRows=()=>{
      listSlot.replaceChildren();
      if (cardProjectsLoading && !cachedCardProjects) {
        listSlot.append(el('p','正在读取本机最近角色卡工程…','go-note'));
        return;
      }
      const rows=Array.isArray(cachedCardProjects)?cachedCardProjects:[];
      if (!rows.length) {
        listSlot.append(el('p','暂无本地工程。打开制卡 Agent 新建角色，或拖入已有的卡片开始编辑。','go-note'));
        return;
      }
      const ul=el('ul','','go-skill-list');
      for (const item of rows.slice(0,12)) {
        const li=el('li','','go-skill-card');
        const h=el('div','','go-skill-head-row');
        const titleBtn=button(item.name || '未命名角色',()=>launchCardStudio(project,item.source_dir),'go-skill-name');
        h.append(titleBtn,el('span','词条 '+(item.lorebook_count || 0)+' · 开场 '+(item.greetings_count || 1),'go-badge'));
        li.append(h);
        if (item.source_dir) li.append(el('p',item.source_dir,'go-path'));
        const act=el('div','','go-skill-actions');
        act.append(
          button('在制卡 Agent 中打开',()=>launchCardStudio(project,item.source_dir),'go-primary'),
          button('打开目录',async()=>{
            const target=item.source_dir;
            if (!target) return;
            const r=await chrome.runtime.sendMessage({type:'gemini-office:local-media',op:'open_local_file',path:target,mode:'open'});
            if (r?.ok===false) throw new Error(r.error || '无法打开目录');
          },'go-quiet')
        );
        li.append(act);
        ul.append(li);
      }
      listSlot.append(ul);
    };

    const fetchRecent=async()=>{
      if (!chrome.runtime?.id) return;
      cardProjectsLoading=true;
      paintProjectRows();
      try {
        const res=await chrome.runtime.sendMessage({
          type:'gemini-office:subagent',
          op:'card_studio_list_projects',
          ...(project?.root?{project_root:project.root}:{})
        });
        if (res?.ok && Array.isArray(res.projects)) {
          cachedCardProjects=res.projects;
        } else if (!cachedCardProjects) {
          cachedCardProjects=[];
        }
      } catch {
        if (!cachedCardProjects) cachedCardProjects=[];
      } finally {
        cardProjectsLoading=false;
        if (open && tab==='cards' && listSlot.isConnected) paintProjectRows();
      }
    };

    listHead.append(button('刷新',()=>fetchRecent(),'go-quiet go-mod-compact-btn'));
    listSec.append(listHead,listSlot);
    body.append(listSec);
    appendCommunityBar(body);
    paintProjectRows();
    void fetchRecent();
  }
  function useButton(skill,project) {
    const b=button('用于本轮',()=>insertMention(skill,project));b.setAttribute('aria-label','用于本轮 · '+skillName(skill));
    const isGlobalDoc=isGlobalSkillDoc(skill.document);
    if (skill.document && !isGlobalDoc && project?.id!==ws.projectId()) {b.disabled=true;b.title='先进入该项目即可使用其文件夹技能';}
    return b;
  }
  function exportFile(skill,rawMarkdown='') {
    const content=rawMarkdown || ws.exportSkill(skill);
    const url=URL.createObjectURL(new Blob([content],{type:'text/markdown;charset=utf-8'}));
    const link=el('a');link.href=url;link.download=skillName(skill).replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_')+'.md';
    body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  async function editDiskSkill(skill,project) {
    const slug=skill.document.split('/').at(-2) || '';
    const fullText=await readFullDiskSkill(project,skill.document);
    const parsed=ws.importSkill(fullText,(slug || 'SKILL')+'.md');
    showSkillForm({
      ...parsed,
      name:parsed.name || skill.name || slug,
      description:parsed.description ?? skill.description ?? '',
      document:skill.document,
      slug,
      has_scripts:skillHasScripts(skill),
      scope:isGlobalSkillDoc(skill.document)?'global':'project'
    });
  }
  async function previewSkill(skill,project) {
    editing=true;cancelEditingDelete=null;clearPendingDelete();openActionKey='';clearPanelNotice();
    const content=el('pre','','go-skill-text'),actionsRow=actions(button('返回技能',back));
    if (!skill.archived) {
      actionsRow.append(useButton(skill,project));
      if (isCardStudioSkill(skill)) {
        const studioBtn=button('打开制卡工坊',()=>launchCardStudio(project),'go-primary');
        studioBtn.dataset.goOpenCardStudio='1';
        actionsRow.append(studioBtn);
      }
      actionsRow.append(createSkillAlwaysSwitch(skill,()=>previewSkill(skill,project)));
    }
    body.replaceChildren(actionsRow,el('h3',skillName(skill),'go-detail-title'));
    if (skill.description) body.append(el('p',skill.description,'go-project-description'));
    body.scrollTop=0;actionsRow.firstChild.focus({preventScroll:true});
    if (skill.id) {
      const words=ws.activation(skill)==='keywords'?[].concat(skill.triggers || []):[];
      body.append(el('p',[modeLabels[ws.activation(skill)],...words].join(' · '),'go-note'),content);
      content.textContent=skill.body;
      const editBtn=button('编辑技能',()=>showSkillForm(skill));
      editBtn.dataset.goEditSkill='1';
      const footer=actions(editBtn,button('导出 Markdown',()=>exportFile(skill)));
      if (skill.archived) {
        footer.append(button('恢复技能',async()=>{
          await ws.setArchived('skill',skill.id,false);
          skillSource='all';
          setPanelNotice('技能已恢复。',4500);
          back();
        },'go-quiet'));
      }
      if (typeof ws.deleteSkill==='function') {
        mountFormDeleteSlot(footer,{
          key:skillDeleteKey(skill),
          label:'删除技能',
          ariaLabel:'删除技能 · '+skillName(skill),
          dataAttr:'goDeleteSkill',
          confirmDataAttr:'goConfirmDeleteSkill',
          hint:skillDeleteHint(skill),
          onConfirm:async()=>{
            await performDeleteSkill(skill,project);
            back();
          }
        });
      }
      body.append(footer);
      return;
    }
    body.append(el('p',skill.document,'go-path'),content);
    let page,loadedText='';
    const more=button('继续阅读',async()=>{
      const next=await ws.skillLibrary(project,{document:skill.document,offset:page.next_offset,revision:page.revision});
      if (!content.isConnected) return;
      page=next;loadedText+=next.text || '';content.append(document.createTextNode(next.text));more.hidden=next.next_offset===undefined;
    });
    more.hidden=true;
    const diskFooter=actions();
    const editBtn=button('编辑技能',()=>editDiskSkill(skill,project));
    editBtn.dataset.goEditSkill='1';
    const exportBtn=button('导出 Markdown',async()=>{
      const full=page?.next_offset===undefined && loadedText?loadedText:await readFullDiskSkill(project,skill.document);
      exportFile(skill,full);
    });
    diskFooter.append(editBtn,exportBtn);
    if (typeof ws.deleteDiskSkill==='function') {
      mountFormDeleteSlot(diskFooter,{
        key:skillDeleteKey(skill),
        label:'删除技能',
        ariaLabel:'删除技能 · '+skillName(skill),
        dataAttr:'goDeleteSkill',
        confirmDataAttr:'goConfirmDeleteSkill',
        hint:skillDeleteHint(skill),
        onConfirm:async()=>{
          await performDeleteSkill(skill,project);
          back();
        }
      });
    }
    body.append(more,diskFooter);content.textContent='正在读取技能…';
    try {
      page=await ws.skillLibrary(project,{document:skill.document});
      loadedText=page.text || '';
      if (content.isConnected) {content.textContent=page.text;more.hidden=page.next_offset===undefined;}
    } catch (err) {
      if (content.isConnected) {content.textContent=err.message;body.append(button('重试预览',()=>previewSkill(skill,project)));}
    }
  }
  function createSkillAlwaysSwitch(skill,onToggled) {
    const name=skillName(skill);
    const isAlways=Boolean(ws.isSkillAlways?.(skill) ?? (ws.activation?.(skill)==='always'));
    const wrap=el('div','','go-skill-switch-wrap');
    const lbl=el('span',isAlways?'常驻已开':'常驻','go-skill-switch-label'+(isAlways?' is-on':''));
    const sw=el('button','','go-apple-switch'+(isAlways?' is-on':''));
    sw.type='button';
    sw.setAttribute('role','switch');
    sw.setAttribute('aria-checked',String(isAlways));
    sw.setAttribute('aria-label','常驻激活 · '+name);
    sw.dataset.goSkillSwitch='1';
    sw.title=isAlways?'已开启常驻激活：每轮对话自动载入该技能（点击关闭并恢复按需唤起）':'点击开启常驻激活：随每轮对话自动生效';
    const thumb=el('span','','go-apple-switch-thumb');
    sw.append(thumb);
    sw.onclick=async e=>{
      e.preventDefault();
      e.stopPropagation();
      if (sw.disabled) return;
      sw.disabled=true;
      try {
        const next=!isAlways;
        if (typeof ws.setSkillAlways==='function') {
          await ws.setSkillAlways(skill,next);
        }
        setPanelNotice(next
          ? '已开启「'+name+'」常驻激活，后续对话将自动挂载。'
          : '已关闭「'+name+'」常驻激活，恢复按触发词或 @点名 唤起。',3800);
        if (typeof onToggled==='function') onToggled(next);
        else render();
      } catch (err) {
        setPanelNotice(err?.message || '切换常驻状态失败。',4500);
      } finally {
        sw.disabled=false;
      }
    };
    wrap.append(lbl,sw);
    return wrap;
  }
  function skillCard(skill,project) {
    const name=skillName(skill);
    const mode=ws.effectiveSkillMode?.(skill) || (skill.id?ws.activation(skill):(skill.activation || (skill.triggers?.length?'keywords':'manual')));
    const isAlways=!skill.archived && mode==='always';
    const isGlobalDoc=isGlobalSkillDoc(skill.document);
    const hasScripts=skillHasScripts(skill);
    const triggersList=Array.isArray(skill.triggers)
      ? skill.triggers.map(t=>String(t || '').trim()).filter(Boolean)
      : String(skill.triggers || '').split(/[,，、;；\n]/).map(t=>t.trim()).filter(Boolean);

    const card=el('li','','go-skill-card'+(isAlways?' is-always-on':''));
    const headRow=el('div','','go-skill-head-row');
    const titleCol=el('div','','go-skill-title-col');

    const titleLine=el('div','','go-skill-head');
    const title=button(name,()=>previewSkill(skill,project),'go-skill-name');
    title.setAttribute('aria-label','预览 · '+name);
    titleLine.append(title);

    const scopeLabel=skill.builtin?'内置':(skill.document && !isGlobalDoc?'项目':'全局');
    const scopeBadge=el('span',scopeLabel,'go-badge go-badge-scope');
    if (skill.document) scopeBadge.title='文件路径：'+skill.document;
    titleLine.append(scopeBadge);

    if (hasScripts) {
      titleLine.append(el('span','含脚本','go-badge go-badge-script'));
    }

    const stateLabel=skill.archived
      ? '已归档'
      : (isAlways?'常驻激活':(triggersList.length?'触发词唤起':'点名唤起'));
    titleLine.append(el('span',stateLabel,'go-badge'+(isAlways?' is-always':'')));

    titleCol.append(titleLine);
    headRow.append(titleCol);

    if (!skill.archived) {
      headRow.append(createSkillAlwaysSwitch(skill));
    }
    card.append(headRow);

    if (skill.description) {
      card.append(el('p',skill.description,'go-skill-desc'));
    }
    if (!skill.archived && triggersList.length) {
      const previewWords=triggersList.slice(0,6).join(' · ')+(triggersList.length>6?' 等 '+triggersList.length+' 项':'');
      card.append(el('p','触发词：'+previewWords,'go-skill-triggers'));
    }

    const row=el('div','','go-skill-actions');
    if (skill.archived) {
      row.append(button('恢复',async()=>{
        await ws.setArchived('skill',skill.id,false);
        skillSource='all';
        setPanelNotice('技能「'+name+'」已恢复。',4500);
        render();
      },'go-quiet'));
    } else {
      row.append(useButton(skill,project));
      if (isCardStudioSkill(skill)) {
        const studioBtn=button('打开工坊',()=>launchCardStudio(project),'go-primary');
        studioBtn.dataset.goOpenCardStudio='1';
        studioBtn.title='在独立标签页用制卡 Agent 写卡、试演和审阅提案';
        row.append(studioBtn);
      }
      const detailBtn=button('详情',()=>previewSkill(skill,project),'go-quiet');
      detailBtn.setAttribute('aria-label','查看详情 · '+name);
      row.append(detailBtn);
      const editBtn=button('',()=>skill.document?editDiskSkill(skill,project):showSkillForm(skill),'go-quiet');
      editBtn.append(svgIcon('edit',14),document.createTextNode('编辑'));
      editBtn.dataset.goEditSkill='1';
      editBtn.setAttribute('aria-label','编辑 · '+name);
      editBtn.title='编辑技能';
      row.append(editBtn);
    }
    const canDelete=(skill.document && typeof ws.deleteDiskSkill==='function') || (skill.id && typeof ws.deleteSkill==='function');
    if (canDelete) {
      row.append(createInlineDeleteControl({
        key:skillDeleteKey(skill),
        label:'删除',
        ariaLabel:'删除 · '+name,
        title:'删除技能',
        dataAttr:'goDeleteSkill',
        confirmDataAttr:'goConfirmDeleteSkill',
        hint:skillDeleteHint(skill),
        onConfirm:async()=>{
          await performDeleteSkill(skill,project);
          render();
        }
      }));
    }
    card.append(row);
    return card;
  }
  function skillRows(container,rows,project) {
    const ul=el('ul','','go-skill-list');
    for (const skill of rows) ul.append(skillCard(skill,project));
    container.append(ul);
  }
  function matchesQuery(skill,query) {
    const haystack=folded([skill.name,skill.description,skill.document,...[].concat(skill.triggers || [])].join(' '));
    return folded(query).split(/\s+/).every(term=>haystack.includes(term));
  }
  async function fetchCatalog(state,project,offset) {
    if (catalog!==state) return;
    state.busy=true;state.error='';
    try {
      const page=await ws.skillLibrary(project,{query:state.query,offset,include_global:false});
      if (!Array.isArray(page.matches)) throw new Error('本机未返回技能目录。');
      const byPath=new Map(state.rows.map(row=>[row.document,row]));
      for (const row of page.matches) byPath.set(row.document,row);
      state.rows=[...byPath.values()];state.total=page.total;state.next=page.next_offset;
    } catch(err) {state.error=err.message;}
    finally {
      state.busy=false;
      if (catalog===state && open && tab==='skills' && !editing && activeProject()?.id===project.id) state.paint();
    }
  }
  function folderResults(container,project,query,paint) {
    const info=ws.folderInfo(project.root);
    if (info?.error) {container.append(el('p',info.error,'go-note'),button('重试读取文件夹',()=>ws.refreshProject(project,true)));return;}
    if (!info) {container.append(el('p','正在读取项目文件夹…','go-note'));void ws.refreshProject(project);return;}
    if (info.more_skills) {
      const key=JSON.stringify([project.id,project.folderKey,info.skills_revision || info.revision,query]);
      // describe() fingerprints the preview only. A refresh may have changed a later page.
      if (catalog?.key!==key || catalog.info!==info) {
        clearTimeout(catalogTimer);catalog={key,info,query,rows:[],busy:true};
        const state=catalog;catalogTimer=setTimeout(()=>fetchCatalog(state,project,0),query?200:0);
      }
      const state=catalog;
      state.paint=paint;
      skillRows(container,state.rows,project);
      if (state.error) container.append(el('p',state.error,'go-note'),button('重试搜索',()=>fetchCatalog(state,project,state.next || 0)));
      else if (state.busy) container.append(el('p','正在搜索项目文件夹…','go-note'));
      else if (state.next!==undefined) container.append(button('更多文件夹技能（'+state.rows.length+'/'+state.total+'）',()=>fetchCatalog(state,project,state.next)));
      else if (!state.rows.length) return false;
      return true;
    }
    const rows=(info.skills || []).map(document=>({...info.skill_labels?.[document],document})).filter(s=>matchesQuery(s,query));
    skillRows(container,rows.slice(0,skillLimit),project);
    if (rows.length>skillLimit) container.append(button('更多文件夹技能',()=>{skillLimit+=16;paint();}));
    return rows.length>0;
  }
  function showSkills() {
    const project=activeProject();
    if (project) {
      if (project.root) {
        void ws.refreshProject(project);
        if (ws.folderInfo(project.root)?.more_global_skills) void ws.refreshGlobalSkills?.();
      }
      else void ws.refreshGlobalSkills?.();
      const scope=el('div','','go-library-scope');scope.append(el('span','当前项目 · '+project.name));
      body.append(scope);
    } else {
      void ws.refreshGlobalSkills?.();
    }
    const file=el('input');file.type='file';file.accept='.md,text/markdown,text/plain';file.hidden=true;
    file.addEventListener('change',async()=>{
      try {
        const picked=file.files?.[0];if(!picked) return;
        if (picked.size>100000) throw new Error('请选择小于 100 KB 的 Markdown 技能文件。');
        const skill=ws.importSkill(await picked.text(),picked.name);
        if (file.isConnected) showSkillForm(skill);
      }catch(err){setPanelNotice(err.message,5000);}
      finally {file.value='';}
    });
    const intro=el('div','','go-skill-start');
    intro.hidden=true;
    intro.append(el('h3','添加第一项技能'),el('p','新建一项常用操作，或从 Markdown 文件导入。添加后可选择按需调用或每轮启用。','go-note'));
    body.append(intro,actions(
      button('新建技能',()=>showSkillForm(null),'go-primary'),
      button('导入 SKILL.md',()=>file.click()),
      button('制卡工坊',()=>launchCardStudio(project),'go-quiet')
    ),file);
    const results=el('div','','go-library-results'),source=el('select');
    const search=searchBox('搜索技能名称、用途或触发词',skillQuery,value=>{skillQuery=value;skillLimit=16;paint();},'skill-search');
    source.setAttribute('aria-label','技能范围');source.dataset.focus='skill-source';
    source.append(option('all','全部技能'),option('always','常驻已开'),option('global','全局技能'));
    if (project?.root) source.append(option('folder','当前项目技能'));
    const hasArchivedSkills=ws.all('skill').some(s=>s.archived);
    if (hasArchivedSkills) source.append(option('archived','已归档技能'));
    if (![...source.options].some(opt=>opt.value===skillSource)) skillSource='all';
    source.value=skillSource;source.onchange=()=>{skillSource=source.value;skillLimit=16;paint();};
    const filters=el('div','','go-library-filters');filters.append(search,source);
    const legend=el('p','打开卡片右侧开关即「常驻激活」（每轮自动生效）；关闭时按触发词或 @点名 按需唤起。','go-skill-legend');
    body.append(filters,legend,results);
    function showEmptySkills() {
      results.replaceChildren();
      legend.hidden=true;
      if (!skillQuery && skillSource==='all') {
        intro.hidden=false;
        return;
      }
      const reset=button('清除筛选',()=>{
        skillQuery='';skillSource='all';skillLimit=16;
        render();body.querySelector('[data-focus="skill-search"]')?.focus();
      },'go-quiet');
      const empty=el('div','','go-skill-empty');
      const message=!skillQuery && skillSource==='always'?'还没有常驻技能。':'没有符合筛选条件的技能。';
      const note=el('p',message,'go-note');
      note.setAttribute('role','status');
      empty.append(note,reset);
      results.append(empty);
    }
    function isAlwaysActiveSkill(s) {
      return Boolean(!s?.archived && (ws.isSkillAlways?.(s) ?? ((s?.id?ws.activation(s):s?.activation)==='always')));
    }
    function paint() {
      results.replaceChildren();
      intro.hidden=true;legend.hidden=false;
      const folder=project?.root?ws.folderInfo(project.root):null;
      const info=(folder?.more_global_skills && ws.globalSkillsInfo?.()?.complete?ws.globalSkillsInfo():folder) || ws.globalSkillsInfo?.();
      const globalDiskRows=Array.isArray(info?.global_skills)
        ? info.global_skills.map(document=>({...info.global_skill_labels?.[document],...info.skill_labels?.[document],document})).filter(s=>matchesQuery(s,skillQuery))
        : [];
      if (skillSource==='always') {
        const projDiskRows=project?.root && Array.isArray(folder?.skills)
          ? folder.skills.map(document=>({...folder.skill_labels?.[document],document})).filter(s=>matchesQuery(s,skillQuery))
          : [];
        const libRows=ws.all('skill').filter(skill=>!skill.archived && !ws.isMigratedToLiveDisk?.(skill,folder) && matchesQuery(skill,skillQuery)).sort(alphabetic);
        const activeRows=[...projDiskRows,...globalDiskRows,...libRows].filter(isAlwaysActiveSkill);
        results.append(el('h3','常驻激活技能 · '+activeRows.length));
        if (activeRows.length) skillRows(results,activeRows.slice(0,skillLimit),project);
        else showEmptySkills();
        return;
      }
      if (skillSource!=='folder') {
        const libRows=ws.all('skill').filter(skill=>!!skill.archived===(skillSource==='archived') &&
          (skillSource==='archived' || !ws.isMigratedToLiveDisk?.(skill,folder)) &&
          matchesQuery(skill,skillQuery)).sort(alphabetic);
        const showGlobalDisk=skillSource==='all' || skillSource==='global';
        const combined=showGlobalDisk?[...globalDiskRows,...libRows]:libRows;
        if (combined.length) {
          const heading=skillSource==='archived'?'已归档技能':'全局与内置技能';
          results.append(el('h3',heading+' · '+combined.length));
          skillRows(results,combined.slice(0,skillLimit),project);
          if (combined.length>skillLimit) results.append(button('更多全局技能',()=>{skillLimit+=16;paint();}));
        }
      }
      if (project?.root && ['all','folder'].includes(skillSource)) {
        const section=el('div');
        section.append(el('h3','当前项目技能'));
        if (folderResults(section,project,skillQuery,paint)!==false) results.append(section);
      }
      if (!results.childElementCount) showEmptySkills();
      else legend.hidden=!results.querySelector('.go-skill-card');
    }
    paint();
  }

  function paintMeter() {
    if (!meter || !ws.context) return;
    const {total,turns,limit,auto,early}=ws.context.state;
    const percent=Math.round(total/limit*100);
    meter.hidden=!turns;
    meterLabel.textContent='上下文约 '+(total/1000).toFixed(1)+'k · 阈值 '+percent+'%';
    meter.dataset.percent=percent+'%';
    meter.setAttribute('aria-label',meterLabel.textContent);
    meter.title=meterLabel.textContent+'（本地参考值 '+limit.toLocaleString()+' tokens，'+(auto?'自动接续已开启':'手动接续')+'）';
    meterBar.max=limit;meterBar.value=Math.min(total,limit);
  }
  function showContext() {
    const [label,enabled]=check('自动压缩',ws.context.state.auto);
    enabled.onchange=()=>ws.context.settings({auto:enabled.checked});
    const select=el('select');
    for (const n of ws.context.levels) {
      select.append(option(String(n),n.toLocaleString()+' tokens'));
    }
    select.onchange=()=>ws.context.settings({limit:Number(select.value)});
    const earlyButton=button('',()=>ws.context.planEarly(),'go-primary');
    const retryButton=button('重试摘要',()=>ws.context.retryMemo(),'go-quiet');
    const form=el('section','','go-context-settings');
    const usage=el('p','','go-note');
    form.append(usage,label,field('压缩阈值',select),actions(earlyButton,retryButton));
    body.append(form);
    const sync=()=>{
      const {auto,total,turns,limit,early,canRetry}=ws.context.state;
      const summary='当前约 '+total.toLocaleString()+' tokens'+(early?'，下次发送时接续到新对话。':'');
      if (usage.textContent!==summary) usage.textContent=summary;
      enabled.checked=auto;select.value=String(limit);
      earlyButton.hidden=!turns || (!early && auto && total>=limit);
      const caption=early?'取消提前压缩':'提前压缩';
      if (earlyButton.textContent!==caption) earlyButton.textContent=caption;
      retryButton.hidden=!turns || !canRetry;
    };
    sync();return sync;
  }

  let dockFrame=0,dockTimer=0,dockLastAt=0,dockObserver=null,layoutDock=null,layoutComposer=null,dockX=0,dockY=0;
  const DOCK_DEBOUNCE_MS=80;
  function runDockPlacement(){
    dockFrame=0;
    dockLastAt=Date.now();
    const dock=document.getElementById('gemini-office-mode-dock');
    const editor=ws.dom?.currentEditor?ws.dom.currentEditor():document.querySelector(domSel('editor'));
    const composer=editor?.closest(domSel('composerArea'))||editor;
    if(!dock)return;
    if(dock!==layoutDock||composer!==layoutComposer){
      if(dock!==layoutDock){dockX=0;dockY=0;}
      layoutDock=dock;layoutComposer=composer;
      if(typeof ResizeObserver==='function'){
        dockObserver??=new ResizeObserver(scheduleDockPlacement);
        dockObserver.disconnect();dockObserver.observe(dock);
        if(composer)dockObserver.observe(composer);
      }
    }
    const rect=dock.getBoundingClientRect(),left=rect.left-dockX,top=rect.top-dockY;
    const right=left+rect.width,bottom=top+rect.height,gap=8;
    const w=document.documentElement.clientWidth||innerWidth,h=document.documentElement.clientHeight||innerHeight;
    const avoid=box=>{
      if(!box||!box.width||!box.height||right+gap<=box.left||left-gap>=box.right||bottom+gap<=box.top||top-gap>=box.bottom)return [0,0];
      return [[0,box.top-gap-bottom],[box.right+gap-left,0],[box.left-gap-right,0],[0,box.bottom+gap-top]]
        .find(([x,y])=>left+x>=0&&right+x<=w&&top+y>=0&&bottom+y<=h);
    };
    let shift=avoid(composer?.getBoundingClientRect());
    if(!shift){
      const send=composer?.querySelector(domSel('sendButton')+','+domSel('stopButton'));
      shift=avoid(send?.getBoundingClientRect())||[0,0];
    }
    const [x,y]=shift;
    if(x!==dockX||y!==dockY){
      dockX=x;dockY=y;
      dock.style.setProperty('--go-dock-x',x+'px');dock.style.setProperty('--go-dock-y',y+'px');
    }
    if(permOpen && permPopover){
      const rect=permWrap.getBoundingClientRect(),width=permPopover.offsetWidth;
      const start=getComputedStyle(permWrap).direction==='rtl'?rect.right-width:rect.left;
      const offset=Math.max(8,Math.min(start,w-width-8))-start;
      if(permPopover.style.translate!==offset+'px')permPopover.style.translate=offset+'px';
    }
  }
  function scheduleDockPlacement(){
    if(dockFrame||dockTimer||!document.body)return;
    const elapsed=Date.now()-dockLastAt;
    if(dockLastAt>0&&elapsed<DOCK_DEBOUNCE_MS){
      dockTimer=setTimeout(()=>{dockTimer=0;if(!dockFrame&&document.body)dockFrame=requestAnimationFrame(runDockPlacement);},DOCK_DEBOUNCE_MS-elapsed);
      return;
    }
    dockFrame=requestAnimationFrame(runDockPlacement);
  }
  window.addEventListener('resize',scheduleDockPlacement,{passive:true});
  window.visualViewport?.addEventListener('resize',scheduleDockPlacement,{passive:true});
  window.visualViewport?.addEventListener('scroll',scheduleDockPlacement,{passive:true});
  function modeDock(create=true) {
    let dock=document.getElementById('gemini-office-mode-dock');
    if (!dock && create && document.body) {
      dock=el('div');dock.id='gemini-office-mode-dock';dock.dataset.goUi='';
      document.body.append(dock);
    }
    if(dock)scheduleDockPlacement();
    return dock;
  }
  function showPillFeedback(message) {
    if (!message) return;
    if (open && status) status.textContent=message;
    const dock=modeDock(true);
    if (!dock) return;
    if (!pillToast) {
      pillToast=el('div');pillToast.id='gemini-office-project-toast';
      pillToast.setAttribute('role','status');pillToast.setAttribute('aria-live','polite');
      pillToast.dataset.goUi='';
    }
    pillToast.textContent=message;
    if (!pillToast.isConnected) {
      const anchor=document.getElementById('gemini-office-project-pill') || document.getElementById('gemini-office-mode-switch') || permWrap;
      if (anchor && anchor.parentElement===dock) dock.insertBefore(pillToast,anchor);
      else dock.append(pillToast);
    }
    clearTimeout(pillToastTimer);
    pillToastTimer=setTimeout(()=>{pillToast?.remove();},2600);
  }
  function ensureProjectPill() {
    if (!document.body) return null;
    if (!projectPill) {
      projectPill=el('div');projectPill.id='gemini-office-project-pill';projectPill.dataset.goUi='';
      pillMain=el('button','','go-project-pill-main');pillMain.type='button';
      const glyph=el('span','','go-folder-glyph');glyph.setAttribute('aria-hidden','true');
      pillName=el('span','','go-project-pill-name');
      pillMain.append(glyph,pillName);
      pillMain.onclick=e=>{
        e.preventDefault();
        open=true;editing=false;tab='projects';render();
        panel?.querySelector('[data-tab][aria-pressed=true]')?.focus({preventScroll:true});
      };
      pillExit=el('button','退出','go-project-pill-exit');pillExit.type='button';
      pillExit.title='退出该项目文件夹';
      pillExit.onclick=async e=>{
        e.preventDefault();
        if (!e.isTrusted || pillExit.disabled) return;
        pillExit.disabled=true;
        try {
          const exited=await ws.exitProject(chatTitle());
          projectPill.hidden=true;
          render();
          if (exited?.name) showPillFeedback('已退出项目「'+exited.name+'」');
        } catch (err) {
          showPillFeedback(err.message || '退出项目失败，请重试。');
        } finally {
          pillExit.disabled=false;
        }
      };
      projectPill.append(pillMain,pillExit);
    }
    const dock=modeDock(true);
    if (dock && projectPill.parentElement!==dock) {
      const anchor=document.getElementById('gemini-office-mode-switch') || permWrap;
      if (anchor && anchor.parentElement===dock) dock.insertBefore(projectPill,anchor);
      else dock.append(projectPill);
    }
    return projectPill;
  }
  function renderProjectPill(path,project) {
    const visible=(ws.draftRoute(path) || ws.chatRoute(path)) && !!project;
    if (!visible) {
      if (projectPill) projectPill.hidden=true;
      return;
    }
    const pill=ensureProjectPill();
    if (!pill) return;
    pill.hidden=false;
    if (pillName.textContent!==project.name) pillName.textContent=project.name;
    const summary=projectContextSummary(project);
    const tipParts=[project.root || project.name,summary,'点击打开项目面板'].filter(Boolean);
    pillMain.title=tipParts.join(' · ');
    pillMain.setAttribute('aria-label','当前项目：'+project.name+'，点击打开项目面板');
    pillExit.setAttribute('aria-label','退出项目 '+project.name);
  }

  function ensurePermControls() {
    if (!document.body) return null;
    if (!permWrap) {
      permWrap=el('div','','go-perm-wrap');
      permWrap.id='gemini-office-perm-wrap';
      permWrap.dataset.goUi='';
      permBtn=el('button','','go-perm-toggle');
      permBtn.type='button';
      permBtn.id='gemini-office-perm-toggle';
      permBtn.dataset.goUi='';
      permBtn.setAttribute('aria-haspopup','dialog');
      permBtn.setAttribute('aria-expanded','false');
      permBtn.setAttribute('aria-controls','gemini-office-perm-popover');
      const label=el('span','权限','go-perm-label');
      const caret=el('span','','go-perm-caret');caret.setAttribute('aria-hidden','true');
      permBtn.append(label,caret);
      permBtn.onclick=e=>{
        e.preventDefault();
        permOpen=!permOpen;
        permState.error='';
        paintPermControls();
        if (permOpen) {
          (permPopover.querySelector('[aria-checked="true"]') || permPopover.querySelector('[data-perm-tier]'))?.focus({preventScroll:true});
          void ensurePermissionSynced(true);
        }
      };

      permPopover=el('div','','go-perm-popover');
      permPopover.id='gemini-office-perm-popover';
      permPopover.setAttribute('role','dialog');
      permPopover.setAttribute('aria-label','电脑权限切换');
      permPopover.dataset.goUi='';
      permPopover.hidden=true;

      const stopBox=el('div','','go-perm-stop-banner');stopBox.hidden=true;
      const stopMsg=el('span','已由组合键急停桌面操作','go-perm-stop-msg');
      const resumeBtn=el('button','恢复桌面操作','go-perm-resume');resumeBtn.type='button';
      resumeBtn.onclick=async e=>{
        e.preventDefault();
        if (!e.isTrusted || permState.busy) return;
        const info=await requestDesktopMode('desktop_resume');
        if (info?.ok) {
          permOpen=false;paintPermControls();
          showPillFeedback('已恢复桌面操作 · '+activePermTier().label);
        }
      };
      stopBox.append(stopMsg,resumeBtn);

      const corruptBox=el('div','','go-perm-corrupt-banner');
      corruptBox.setAttribute('role','alert');
      corruptBox.hidden=true;
      const corruptMsg=el('span',POLICY_CORRUPT_TEXT,'go-perm-corrupt-msg');
      const repairBtn=el('button','一键修复策略','go-perm-repair');repairBtn.type='button';
      repairBtn.onclick=async e=>{
        e.preventDefault();
        if (!e.isTrusted || permState.busy) return;
        const info=await requestDesktopMode('repair_policy');
        if (info?.ok) {
          permOpen=false;paintPermControls();
          showPillFeedback('已修复策略配置 · '+activePermTier().label);
        }
      };
      corruptBox.append(corruptMsg,repairBtn);

      const listEl=el('div','','go-perm-list');
      listEl.setAttribute('role','menu');listEl.setAttribute('aria-label','电脑权限');
      for (const tier of PERMISSION_TIERS) {
        const opt=el('button','','go-perm-option');
        opt.type='button';
        opt.setAttribute('role','menuitemradio');
        opt.setAttribute('aria-checked','false');
        opt.dataset.permTier=tier.value;
        opt.textContent=tier.label;
        opt.title=tier.desc;
        opt.onclick=async e=>{
          e.preventDefault();
          if (!e.isTrusted || permState.busy) return;
          const info=await requestDesktopMode(tier.op,{mode:tier.value});
          if (info?.ok) {
            permOpen=false;paintPermControls();permBtn.focus({preventScroll:true});
          }
        };
        listEl.append(opt);
      }

      const errEl=el('p','','go-perm-error');errEl.setAttribute('role','alert');errEl.hidden=true;
      const footer=el('div','','go-perm-footer');
      const panelLink=el('button','站点授权','go-perm-link');panelLink.type='button';
      panelLink.onclick=async e=>{
        e.preventDefault();
        if (!e.isTrusted) return;
        permOpen=false;paintPermControls();
        try {
          const reply=await chrome.runtime.sendMessage({type:'gemini-office:open-control-panel'});
          if (!reply?.ok) showPillFeedback(reply?.error || '未能打开控制面板');
        } catch (err) {
          showPillFeedback(err?.message || '未能打开控制面板');
        }
      };
      const help=permissionHelp();
      help.addEventListener('toggle',scheduleDockPlacement);
      footer.append(panelLink,help);

      permPopover.append(stopBox,corruptBox,listEl,errEl,footer);
      const attach=button('',async event=>{
        if (!event.isTrusted) return;
        try {
          const result=await globalThis.geminiOfficeImageReceipts.pickNativeMedia(event);
          if (result?.name) showPillFeedback('附件已添加。');
        } catch { showPillFeedback('添加附件失败，请检查对话输入框后重试。'); }
      });
      attach.id='go-attach-media';
      attach.dataset.goUi='';
      attach.title='添加本机附件';
      attach.setAttribute('aria-label',attach.title);
      attach.append(svgIcon('attachment',17));
      permWrap.append(permBtn,permPopover,attach);
      permWrap.addEventListener('keydown',e=>{
        if (permOpen && e.target.matches('[data-perm-tier]') && ['ArrowDown','ArrowUp','Home','End'].includes(e.key)) {
          const options=[...listEl.children],i=options.indexOf(e.target);
          const next=e.key==='Home'?0:e.key==='End'?options.length-1:i+(e.key==='ArrowDown'?1:-1);
          e.preventDefault();options[(next+options.length)%options.length].focus({preventScroll:true});
        } else if (e.key==='Escape' && permOpen) {
          e.preventDefault();
          permOpen=false;paintPermControls();permBtn.focus({preventScroll:true});
        }
      });
    }
    const dock=modeDock(true);
    if (dock && permWrap.parentElement!==dock) dock.append(permWrap);
    return permWrap;
  }
  function renderPermControls(path) {
    const visible=ws.draftRoute(path) || ws.chatRoute(path);
    if (!visible) {
      permOpen=false;
      if (permWrap) permWrap.hidden=true;
      return;
    }
    const wrap=ensurePermControls();
    if (!wrap) return;
    wrap.hidden=false;
    wrap.querySelector('#go-attach-media').hidden=!globalThis.geminiOfficeImageReceipts?.pickNativeMedia;
    paintPermControls();
    if (!permState.loaded) void ensurePermissionSynced(false);
  }

  function syncChatToolHint(){
    const dock=document.getElementById('gemini-office-mode-dock');
    const existing=dock?.querySelector('[data-go-chat-tool-hint]');
    const editor=ws.dom?.currentEditor?ws.dom.currentEditor():document.querySelector(domSel('editor')),native=globalThis.GeminiOfficeNative;
    const eligible=dock&&editor&&native?.pureChatSelected&&nativeModeSwitch?.isConnected&&
      globalThis.GeminiOfficeProtocol?.expectsLocalReceipt(editor.innerText||editor.textContent||'');
    if(!eligible){existing?.remove();return;}
    if(existing)return;
    const chip=button('切换到工具模式',async event=>{
      if(event.isTrusted&&native.pureChatSelected)await native.setEnabled(true);
    },'go-chat-tool-hint');
    chip.title='当前为聊天模式，处理本机任务需切换到工具模式。';
    chip.dataset.goChatToolHint='';chip.dataset.goUi='';
    dock.append(chip);
  }
  document.addEventListener('input',event=>{
    if(event.target?.closest?.(domSel('editor')))syncChatToolHint();
  });
  function renderNativeModeSwitch(path) {
    const native=globalThis.GeminiOfficeNative;
    const existing=document.getElementById('gemini-office-mode-switch');
    let reconnect=document.getElementById('go-native-reconnect');
    const nativeState=document.documentElement?.dataset?.goNativeState || '';
    const onRoute=ws.draftRoute(path) || ws.chatRoute(path);
    const starting=!nativeState||nativeState==='init';
    const legacyOwned=!native || (existing && existing!==nativeModeSwitch) || nativeState==='legacy' ||
      (!!native.legacyActive?.() && !native.toolMode && !native.active?.());
    const available=native?.available ?? !starting;
    if (!document.body || !onRoute || legacyOwned || (!available && !(starting&&native.ownsPage?.()))) {
      if (nativeModeSwitch && nativeModeSwitch.isConnected) nativeModeSwitch.remove();
      reconnect?.remove();
      syncChatToolHint();
      return;
    }
    if (!nativeModeSwitch) {
      nativeModeSwitch=el('button');nativeModeSwitch.type='button';
      nativeModeSwitch.id='gemini-office-mode-switch';
      nativeModeSwitch.dataset.goUi='';
      nativeModeSwitch.dataset.goNativeModeSwitch='1';
      nativeModeSwitch.setAttribute('aria-live','polite');
    }
    const dock=modeDock(true);
    if (dock && nativeModeSwitch.parentElement!==dock) {
      if (permWrap && permWrap.parentElement===dock) dock.insertBefore(nativeModeSwitch,permWrap);
      else dock.append(nativeModeSwitch);
    }
    const toolOn=!native.pureChatSelected&&nativeState!=='off';
    const count=Number(native.toolCount??document.documentElement?.dataset?.goNativeTools);
    const changing=nativeModeSwitch.dataset.changing;
    const contextDead=!chrome.runtime?.id;
    let state=nativeState;
    if(!toolOn)state='off';
    else if(contextDead)state='disconnected';
    else if(starting||nativeState==='standby'||nativeModeSwitch.dataset.refreshing)state='connecting';
    else if(!['ready','cached'].includes(nativeState)||!Number.isSafeInteger(count)||count<=0)state='disconnected';
    const label=toolOn?'工具模式':'聊天模式';
    const status={
      ready:count+' 项工具已就绪。',
      cached:'已缓存 '+count+' 项工具，连接待确认。',
      connecting:'正在连接本机工具。',
      disconnected:contextDead?'扩展已更新或重载，请按 F5 刷新当前页面。':('本机工具未连接。'+(native.connectionError||'')),
      off:''
    }[state];
    const hint=(status?status+' ':'')+(contextDead?'请按 F5 刷新本页重新挂载扩展。':'点击切换到'+(toolOn?'聊天模式':'工具模式')+'。');
    nativeModeSwitch.dataset.mode=toolOn?'tool':'chat';
    nativeModeSwitch.dataset.connection=state;
    const badge={ready:count+' 项',cached:'待确认',connecting:'连接中',disconnected:contextDead?'需刷新页面':'未连接',off:''}[state]||'';
    if(nativeModeSwitch.dataset.toolStatus!==badge)nativeModeSwitch.dataset.toolStatus=badge;
    if(nativeModeSwitch.textContent!==label)nativeModeSwitch.textContent=label;
    nativeModeSwitch.disabled=!!changing;
    nativeModeSwitch.setAttribute('aria-busy',String(!!changing||state==='connecting'));
    nativeModeSwitch.setAttribute('aria-pressed',String(toolOn));
    nativeModeSwitch.setAttribute('aria-label',label+'，'+hint);
    nativeModeSwitch.title=hint;
    const change=async(event,action)=>{
      event.preventDefault();
      const key=action==='refresh'?'refreshing':'changing';
      if(!event.isTrusted||event.detail>1||nativeModeSwitch.dataset[key]||path!==ws.route())return;
      nativeModeSwitch.dataset[key]=action;
      renderNativeModeSwitch(path);
      try{
        if(action==='refresh')await native.discover(true);
        else if(typeof native.setEnabled==='function')await native.setEnabled(action==='enable');
        else await chrome.storage.local.set(action==='enable'?{goOfficeEngine:'native',goNativeTools:true}:{goNativeTools:false});
      }catch(error){
        if(path===ws.route()&&(key==='changing'||!native.pureChatSelected))showPillFeedback(error?.message||'操作失败，请重试。');
      }finally{
        delete nativeModeSwitch.dataset[key];
        renderNativeModeSwitch(ws.route());
      }
    };
    nativeModeSwitch.onclick=event=>{
      if(!nativeModeSwitch.disabled)return change(event,toolOn?'chat':'enable');
    };
    if(state==='disconnected'||state==='cached'){
      if(!reconnect){
        reconnect=el('button');reconnect.type='button';reconnect.id='go-native-reconnect';
        reconnect.dataset.goUi='';nativeModeSwitch.after(reconnect);
      }
      const actionLabel=contextDead?'刷新页面':(state==='cached'?'缓存 · 刷新':'重连');
      if(reconnect.textContent!==actionLabel)reconnect.textContent=actionLabel;
      reconnect.title=status+' '+(contextDead?'点击刷新当前网页重新加载扩展。':(state==='cached'?'点击刷新工具目录。':'点击重新连接。'));
      reconnect.setAttribute('aria-label',reconnect.textContent+'，'+reconnect.title);
      reconnect.disabled=!!changing;
      reconnect.onclick=event=>{
        if(!reconnect.isConnected||reconnect.disabled)return;
        if(contextDead){event.preventDefault();location.reload();return;}
        return change(event,'refresh');
      };
    }else reconnect?.remove();
    syncChatToolHint();
  }

  let syncContextPanel=null;
  function ensureSwarmDrawer() {
    if (!root || typeof globalThis.GeminiOfficeSwarmPanel?.mount!=='function') return null;
    if (swarmHost && swarmHost.isConnected && swarmDrawer) return swarmDrawer;
    swarmHost=el('div','','go-swarm-host');
    swarmHost.dataset.goUi='';
    swarmHost.dataset.goSwarmHost='1';
    swarmHost.dataset.goTheme=currentTheme || detectGeminiTheme();
    swarmHost.hidden=true;
    root.append(swarmHost);
    const sendSwarmMsg=payload=>chrome.runtime?.sendMessage
      ? chrome.runtime.sendMessage({type:'gemini-office:swarm',...payload})
      : Promise.resolve({ok:false,error:'runtime_unavailable'});
    swarmDrawer=globalThis.GeminiOfficeSwarmPanel.mount(swarmHost,{
      sendMessage:msg=>chrome.runtime?.sendMessage ? chrome.runtime.sendMessage(msg) : Promise.resolve({ok:false}),
      sendSwarm:sendSwarmMsg,
      getOverview:opts=>sendSwarmMsg({op:'swarm_get_overview',...(opts || {})}),
      userPost:opts=>sendSwarmMsg({op:'swarm_user_post',from:'user',kind:'directive',...(opts || {})}),
      softStopMember:opts=>sendSwarmMsg({op:'swarm_soft_stop_member',...(opts || {})}),
      respawnMember:opts=>sendSwarmMsg({op:'swarm_respawn_member',...(opts || {})}),
      kill:opts=>sendSwarmMsg({op:'swarm_kill',...(opts || {})}),
      focusMemberTab:opts=>sendSwarmMsg({op:'swarm_focus_member_tab',...(opts || {})}),
      subscribePanel:opts=>sendSwarmMsg({op:'swarm_panel_subscribe',...(opts || {})}),
      unsubscribePanel:()=>sendSwarmMsg({op:'swarm_panel_unsubscribe'}),
      onActiveChange:active=>{
        if (swarmHost) swarmHost.hidden=!active && !swarmDrawer?.isExpanded?.();
      }
    });
    if (swarmHost && (swarmDrawer?.hasActiveSwarm?.() || swarmDrawer?.isExpanded?.())) {
      swarmHost.hidden=false;
    }
    return swarmDrawer;
  }
  function render(workspaceChanged=false) {
    if (!root) return;
    syncGeminiTheme();
    const path=ws.route();
    if (currentPath && currentPath!==path) {
      projectQuery=skillQuery='';catalog=null;clearTimeout(catalogTimer);
      lastSyncedTitle='';permOpen=false;lastRenderedTab='';
      clearPendingDelete();openActionKey='';cancelEditingDelete=null;clearPanelNotice();
      editing=false;if (!ws.draftRoute(currentPath)) open=false;
    }
    currentPath=path;
    const onChatRoute=ws.draftRoute(path)||ws.chatRoute(path);
    root.hidden=!onChatRoute;
    if (!onChatRoute && swarmDrawer?.isExpanded?.()) swarmDrawer.setExpanded(false);
    const project=activeProject();
    launcher.title=project?'项目与技能 · '+project.name:'项目与技能';
    launcher.toggleAttribute('data-bound',!!project);
    if (open && panel.hidden) globalThis.GeminiOfficeIDE?.closeDrawers();
    launcher.setAttribute('aria-expanded',String(open));panel.hidden=!open;
    renderProjectPill(path,project);
    renderNativeModeSwitch(path);
    renderPermControls(path);
    if (project) syncActiveChatTitle(project);
    if (!open) return;
    const notice=ws.error || panelNotice || '';
    if (status.textContent!==notice) status.textContent=notice;
    if (editing) return;
    if (tab==='context') tab='settings';
    const title=tab==='settings'?'设置':tab==='cards'?'酒馆制卡':'项目与技能';
    panel.dataset.section=tab;
    panel.querySelector('h2').textContent=title;panel.setAttribute('aria-label',title);
    const sameTab=tab===lastRenderedTab;
    const info=project?.root && ws.folderInfo(project.root);
    const bodyRenderKey=JSON.stringify([
      path,tab,settingsViewMode,project?.id,project?.rev,project?.root,hostPermissionsActive,allSitesEnabled,
      info?.revision,info?.skills_revision,info?.error,
      tab==='settings' && settingsViewMode==='full' && ws.settings(),
      tab==='projects' && ws.all('project').map(p=>[p.id,p.rev,p.archived]),
      tab==='projects' && ws.all('chat').map(c=>[c.path,c.project,c.title,c.rev]),
      tab==='skills' && ws.all('skill').map(s=>[s.id,s.rev,s.archived]),
      tab==='skills' && ws.globalSkillsInfo?.()?.revision
    ]);
    if (workspaceChanged && sameTab && lastBodyKey===bodyRenderKey) {
      if (tab==='settings') syncModeSettings();
      return;
    }
    lastBodyKey=bodyRenderKey;
    const activeEl=root.getRootNode().activeElement,focus=sameTab?activeEl?.dataset?.focus:undefined;
    const start=focus?activeEl.selectionStart:null,end=focus?activeEl.selectionEnd:null;
    const scroll=sameTab?body.scrollTop:0;
    lastRenderedTab=tab;
    body.replaceChildren();
    if (hostPermissionsActive===null) void syncHostPermissions(false);
    if (allSitesEnabled===null) void syncAllSitesEnabled(false);
    if (tab==='settings' && settingsViewMode==='full') {
      const hostPermBanner=buildHostPermissionBanner();
      if (hostPermBanner) body.append(hostPermBanner);
      const allSitesBanner=buildAllSitesBanner();
      if (allSitesBanner) body.append(allSitesBanner);
    }
    for (const b of panel.querySelectorAll('[data-tab]')) b.setAttribute('aria-pressed',String(tab===b.dataset.tab));
    syncContextPanel=null;
    if (tab==='settings') showSettings();
    else if (tab==='projects') showProjects();
    else if (tab==='cards') showCardsTab();
    else showSkills();
    if (focus) {
      const next=body.querySelector('[data-focus="'+CSS.escape(focus)+'"]');next?.focus({preventScroll:true});
      if (next?.setSelectionRange && start!=null) next.setSelectionRange(start,end);
    }
    body.scrollTop=scroll;
  }
  function dismiss() {
    open=editing=false;
    lastRenderedTab='';
    cancelEditingDelete=null;
    clearPendingDelete();
    openActionKey='';
    clearPanelNotice();
    render();
    launcher.focus({preventScroll:true});
  }
  function mount() {
    if (!document.body || root?.isConnected) return;
    const host=el('div');host.id='gemini-office-workspace';host.dataset.goUi='';
    host.dataset.companionVersion=chrome.runtime.getManifest?.().version || '1.7.0';
    const shadow=host.attachShadow({mode:'closed'});
    const styles=el('link');styles.rel='stylesheet';styles.href=chrome.runtime.getURL('conversation.css');
    root=el('div','','go-workspace');root.dataset.goUi='';
    launcher=button('',()=>{
      open=!open;editing=false;cancelEditingDelete=null;clearPendingDelete();openActionKey='';
      if (!open) clearPanelNotice();
      render();
      if(open) panel.querySelector('[data-tab][aria-pressed=true]')?.focus({preventScroll:true});
    },'go-launcher');
    const glyph=el('span','','go-folder-glyph');glyph.setAttribute('aria-hidden','true');launcher.append(glyph);
    launcher.setAttribute('aria-label','项目与技能');launcher.setAttribute('aria-controls','go-project-panel');
    panel=el('section','','go-panel');panel.id='go-project-panel';panel.setAttribute('role','dialog');panel.setAttribute('aria-label','项目与技能');panel.hidden=true;
    const close=button('',dismiss,'go-close');close.title='关闭';close.setAttribute('aria-label','关闭');
    const header=el('header');header.append(el('h2','项目与技能'),close);
    const tabs=el('div','','go-tabs');
    for (const [id,title] of [['projects','项目'],['skills','技能'],['settings','设置'],['cards','制卡']]) {
      const b=button(title,()=>{
        tab=id;editing=false;cancelEditingDelete=null;clearPendingDelete();openActionKey='';clearPanelNotice();
        render();
      },'');
      b.dataset.tab=id;
      tabs.append(b);
    }
    body=el('div','','go-panel-content');status=el('p','','go-status');status.setAttribute('role','status');
    panel.append(header,tabs,body,status);root.append(launcher,panel);
    if (ws.context) {
      meter=button('',()=>{
        open=true;editing=false;cancelEditingDelete=null;clearPendingDelete();openActionKey='';tab='settings';render();
        const advEl=body?.querySelector('details.go-diagnostics');
        if (advEl) advEl.open=true;
      },'go-context-meter');
      meterLabel=el('span');meterBar=el('progress');meterBar.setAttribute('aria-label','本地接续阈值');
      meter.append(meterLabel,meterBar);root.prepend(meter);
      if (!contextListenerBound) {
        contextListenerBound=true;
        ws.context.onChange(()=>{paintMeter();if(open && tab==='settings') syncContextPanel?.();});
      }
      paintMeter();
    }
    shadow.append(styles,root);document.body.append(host);
    startThemeObserver();
    ensureSwarmDrawer();
    root.addEventListener('keydown',e=>{
      if (e.key==='Escape' && !e.isComposing && open) {
        e.preventDefault();
        if (pendingDeleteKey) {
          if (editing && typeof cancelEditingDelete==='function') {cancelEditingDelete();return;}
          clearPendingDelete();clearPanelNotice();render();return;
        }
        if (openActionKey) {
          const key=openActionKey;
          openActionKey='';render();
          body.querySelector('[data-focus="more:'+CSS.escape(key)+'"]')?.focus();
          return;
        }
        dismiss();
      }
    });
    root.addEventListener('pointerdown',event=>{
      if (!open || !openActionKey) return;
      const path=event.composedPath();
      if (!path.some(n=>n?.nodeType===1 && n.matches?.('button,a,input,select,textarea,summary,label,.go-row-options,[data-go-move-chat="1"],.go-inline-confirm'))) {
        openActionKey='';
        render();
      }
    },true);
    render();
  }
  ws.onChange(()=>{mount();render(true);},'panel');
  window.addEventListener('gemini-office:project-exit',()=>{render();});
  window.addEventListener('gemini-office:swarm-board-event',event=>{
    const drawer=ensureSwarmDrawer();
    if (drawer) {
      drawer.onBoardEvent?.(event.detail);
      if (swarmHost && (drawer.hasActiveSwarm?.() || drawer.isExpanded?.())) swarmHost.hidden=false;
    }
  });
  document.addEventListener('pointerdown',event=>{
    const path=event.composedPath();
    if (open && !body.querySelector('form') && !path.includes(root.getRootNode().host) && !(projectPill && path.includes(projectPill))) {
      open=editing=false;cancelEditingDelete=null;clearPendingDelete();openActionKey='';clearPanelNotice();render();
    }
    if (permOpen && permWrap && !path.includes(permWrap)) {
      permOpen=false;paintPermControls();
    }
  },true);
  document.addEventListener('gemini-office:composer-appearance',()=>{
    const checkbox=body?.querySelector('[data-go-composer-details]');
    if (checkbox) checkbox.checked=ws.composerAppearance.detailed;
  });
  document.addEventListener('visibilitychange',()=>{
    if (!document.hidden && (ws.draftRoute(ws.route()) || ws.chatRoute(ws.route()))) void ensurePermissionSynced(false);
  });
  document.addEventListener('DOMContentLoaded',()=>{startThemeObserver();mount();},{once:true});
  function handleRouteChange() {
    for (const element of programReviews.values()) element.remove();
    programReviews.clear();programReviewWraps.clear();permOpen=false;
    clearPendingDelete();openActionKey='';cancelEditingDelete=null;
    ws.syncRoute();render();
  }
  window.addEventListener('popstate',handleRouteChange);
  try {
    window.navigation?.addEventListener?.('currententrychange',handleRouteChange);
  } catch {}
  window.addEventListener('gemini-office:native-state',()=>{
    renderNativeModeSwitch(ws.route());
    if (open && tab==='settings' && !editing) syncSettingsNativeControls();
  });
  window.addEventListener('gemini-office:native-ready',()=>{
    renderNativeModeSwitch(ws.route());
    void ensurePermissionSynced(false);
  });
  void ws.ready.then(mount);
  // Gemini uses pushState for chat navigation. The existing companion tick
  // dispatches a route event without touching the page's history methods.
  document.addEventListener('gemini-office:route',handleRouteChange);
  mount();
})();
