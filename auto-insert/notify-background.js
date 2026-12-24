// On-demand native desktop toast notification scheduler with zero idle overhead.
// Loaded via importScripts('notify-background.js') in relay-background.js.
(() => {
  'use strict';
  const SETTINGS_KEY = 'goOfficeNotify';
  const VALID_DESKTOP_MODES = new Set(['off', 'critical_only', 'smart', 'all']);
  const DEFAULT_SETTINGS = Object.freeze({
    desktopMode: 'smart',
    enabled: true,
    onComplete: true,
    onIntervention: true,
    suppressWhenFocused: true,
    sound: false,
    muteUntil: 0
  });
  const IDLE_DISCONNECT_MS = 15000;
  const ASKS_USER_FOCUS_DISMISS_MS = 1500;
  const HOST_BACKOFF_MS = 5000;
  const MAX_INFO_AUTO_CLOSE_MS = 7000;
  const DEFAULT_AUTO_CLOSE_MS = 7000;

  let settingsCache = null;
  let notifyPort = null;
  let notifyPortEverShown = false;
  let notifyIdleTimer = null;
  let hostUnavailableUntil = 0;

  // Map<dedupKey, ToastEntry>
  const activeToasts = new Map();
  // Map<dedupKey, TimeoutId>
  const delayedDismissTimers = new Map();
  const TOAST_SESSION_KEY = 'goActiveToastsV1';
  const COMPLETED_SESSION_KEY = 'goCompletedToastTurnsV1';
  const completedTurns = new Map();
  const URGENT_LOCAL_KEY = 'goUrgentToastsV1';
  const DELIVERY_KEY = 'goSuccessNoticeDeliveryV2';
  const DELIVERY_ALARM = 'goSuccessNoticeRetry';
  const PAGE_OUTBOX = 'goPendingSuccess:';
  const deliveryTimers = new Map();
  const PAGE_OUTBOX_TTL_MS = 60000;
  const TOAST_TTL_MS = 24 * 3600000;
  let hydratedToastsPromise = null;
  let toastsHydrated = false;
  const preHydrateDismissedIds = new Set();
  const preHydrateDismissedTabs = new Set();
  const preHydrateDismissedRoutes = [];
  let preHydrateCloseAll = false;

  function persistToasts() {
    if (!toastsHydrated) {
      // Never overwrite persisted storage before cold-wake hydration finishes.
      return hydrateToasts().then(() => persistToasts());
    }
    const now = Date.now();
    const allEntries = {};
    const urgentEntries = {};
    for (const [id, entry] of activeToasts.entries()) {
      const ttl = entry.delivery ? PAGE_OUTBOX_TTL_MS : TOAST_TTL_MS;
      if (now - (entry.updatedAt || entry.createdAt || 0) > ttl) {
        activeToasts.delete(id);
        continue;
      }
      allEntries[id] = entry;
      if (entry.level === 'urgent' || entry.attention === 'input_required' || entry.category === 'review' || entry.category === 'program_approval') {
        urgentEntries[id] = entry;
      }
    }
    const pending = {};
    for (const [id, entry] of activeToasts) {
      if (entry.delivery && !entry.shown) {
        // Session storage keeps the full card. Persist only routing and a generic card across browser restarts.
        pending[id] = {...entry, title:'任务已完成', body:'可以返回原对话查看结果。', meta:''};
      }
    }
    const receipts = Object.fromEntries(completedTurns);
    return Promise.allSettled([
      chrome.storage?.session?.set?.({[TOAST_SESSION_KEY]:allEntries,[COMPLETED_SESSION_KEY]:receipts}),
      chrome.storage?.local?.set?.({[URGENT_LOCAL_KEY]:urgentEntries,[DELIVERY_KEY]:{pending,receipts}})
    ]).then(([,local]) => !!chrome.storage?.local?.set && local.status==='fulfilled');
  }

  async function hydrateToasts() {
    if (hydratedToastsPromise) return hydratedToastsPromise;
    hydratedToastsPromise = (async () => {
      const now = Date.now();
      try {
        const [sess, loc, completed, durable] = await Promise.all([
          chrome.storage?.session?.get?.(TOAST_SESSION_KEY).catch(() => null),
          chrome.storage?.local?.get?.(URGENT_LOCAL_KEY).catch(() => null),
          chrome.storage?.session?.get?.(COMPLETED_SESSION_KEY).catch(() => null),
          chrome.storage?.local?.get?.(DELIVERY_KEY).catch(() => null)
        ]);
        for (const [token, value] of Object.entries({...completed?.[COMPLETED_SESSION_KEY], ...durable?.[DELIVERY_KEY]?.receipts})) {
          const at = typeof value === 'number' ? value : value?.at;
          if (Number.isFinite(at) && now - at < TOAST_TTL_MS) completedTurns.set(token,value);
        }
        const merged = {
          ...durable?.[DELIVERY_KEY]?.pending,
          ...(loc?.[URGENT_LOCAL_KEY] && typeof loc[URGENT_LOCAL_KEY] === 'object' ? loc[URGENT_LOCAL_KEY] : {}),
          ...(sess?.[TOAST_SESSION_KEY] && typeof sess[TOAST_SESSION_KEY] === 'object' ? sess[TOAST_SESSION_KEY] : {})
        };
        if (!preHydrateCloseAll) {
          for (const [id, entry] of Object.entries(merged)) {
            if (!entry || typeof entry !== 'object' || activeToasts.has(id)) continue;
            if (preHydrateDismissedIds.has(id)) continue;
            const awaitingDisplay=entry.delivery && !entry.shown;
            if (Number.isInteger(entry.tabId) && preHydrateDismissedTabs.has(entry.tabId)) {
              if (!awaitingDisplay) continue;
              entry.tabId=null;
              entry.windowId=null;
            }
            if (!awaitingDisplay && entry.category !== 'review' && entry.category !== 'program_approval' &&
                preHydrateDismissedRoutes.some(r => r.tabId === entry.tabId && (!r.route || r.route === entry.route))) continue;
            const ttl = entry.delivery ? PAGE_OUTBOX_TTL_MS : TOAST_TTL_MS;
            if (now - (entry.updatedAt || entry.createdAt || 0) > ttl) continue;
            if (entry.delivery && !entry.shown && completedTurns.has(entry.turnToken)) continue;
            activeToasts.set(id, entry);
          }
        }
      } catch {} finally {
        toastsHydrated = true;
        preHydrateDismissedIds.clear();
        preHydrateDismissedTabs.clear();
        preHydrateDismissedRoutes.length = 0;
        preHydrateCloseAll = false;
        for (const entry of activeToasts.values()) {
          if (entry.delivery && !entry.shown) scheduleDelivery(entry,100);
        }
        if (chrome.storage?.local?.getKeys) void chrome.storage.local.getKeys().then(keys => {
          for (const key of keys) if (key.startsWith(PAGE_OUTBOX)) resumePageNotice(key);
        }).catch(() => {});
      }
    })();
    return hydratedToastsPromise;
  }
  void hydrateToasts();

  function mergeSettings(raw) {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
    let desktopMode = VALID_DESKTOP_MODES.has(raw.desktopMode)
      ? raw.desktopMode
      : (raw.enabled === false
          ? 'off'
          : (raw.onComplete === false && raw.onIntervention !== false ? 'critical_only' : 'smart'));
    if (raw.enabled === false) desktopMode = 'off';
    const enabled = desktopMode !== 'off';
    return {
      desktopMode,
      enabled,
      onComplete: enabled && ((desktopMode === 'smart' || desktopMode === 'all') ? raw.onComplete !== false : raw.onComplete === true),
      onIntervention: enabled && ((desktopMode === 'critical_only' || desktopMode === 'smart' || desktopMode === 'all') ? raw.onIntervention !== false : raw.onIntervention === true),
      suppressWhenFocused: raw.suppressWhenFocused !== false,
      sound: raw.sound === true,
      muteUntil: Number.isFinite(Number(raw.muteUntil)) ? Number(raw.muteUntil) : 0
    };
  }

  async function getSettings() {
    if (settingsCache) return settingsCache;
    if (!chrome.storage?.local?.get) {
      settingsCache = { ...DEFAULT_SETTINGS };
      return settingsCache;
    }
    try {
      const saved = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
      settingsCache = mergeSettings(saved);
    } catch {
      settingsCache = { ...DEFAULT_SETTINGS };
    }
    return settingsCache;
  }

  async function updateSettings(patch) {
    const current = await getSettings();
    const merged = { ...current, ...patch };
    if (patch?.enabled === false || patch?.desktopMode === 'off') {
      merged.desktopMode = 'off';
      merged.enabled = false;
      merged.onComplete = false;
      merged.onIntervention = false;
    } else if (patch?.desktopMode === 'critical_only') {
      merged.enabled = true;
      if (!('onIntervention' in patch)) merged.onIntervention = true;
      if (!('onComplete' in patch)) merged.onComplete = false;
    } else if (patch?.desktopMode === 'smart' || patch?.desktopMode === 'all') {
      merged.enabled = true;
      if (!('onIntervention' in patch)) merged.onIntervention = true;
      if (!('onComplete' in patch)) merged.onComplete = true;
    } else if (patch?.enabled === true && !('desktopMode' in patch)) {
      merged.desktopMode = (current.desktopMode === 'off' || merged.onComplete !== false) ? 'smart' : 'critical_only';
      if (!('onIntervention' in patch)) merged.onIntervention = true;
      if (!('onComplete' in patch) && current.desktopMode === 'off') merged.onComplete = true;
    } else if (patch && 'onComplete' in patch && merged.enabled && !('desktopMode' in patch)) {
      if (patch.onComplete === true && merged.desktopMode === 'critical_only') merged.desktopMode = 'smart';
    }
    const next = mergeSettings(merged);
    settingsCache = next;
    try {
      if (chrome.storage?.local?.set) await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    } catch {}
    return next;
  }

  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === 'local' && Object.hasOwn(changes, SETTINGS_KEY)) {
      settingsCache = mergeSettings(changes[SETTINGS_KEY].newValue);
    }
    if (areaName === 'local') for (const key of Object.keys(changes)) {
      if (key.startsWith(PAGE_OUTBOX) && changes[key].newValue) resumePageNotice(key);
    }
  });

  function resumePageNotice(key) {
    setTimeout(async () => {
      try {
        await hydrateToasts();
        const entry=(await chrome.storage.local.get(key))[key];
        if (!entry || key !== PAGE_OUTBOX+entry.id) return;
        const settings = await getSettings();
        if (mutedReason(settings)) {
          await chrome.storage.local.remove(key);
          return;
        }
        if (Date.now()-entry.at > PAGE_OUTBOX_TTL_MS || completedTurns.has(entry.turnToken) && await persistToasts()) {
          await chrome.storage.local.remove(key);
          return;
        }
        if (activeToasts.has(entry.id) || completedTurns.has(entry.turnToken)) return;
        const scheduleCheck=()=>chrome.alarms?.create?.(key,{when:Date.now()+30000})?.catch?.(()=>{});
        if (!entry.runId || entry.id!==entry.runId+':completed' || !['completed','answered'].includes(entry.phase)) {
          await chrome.storage.local.remove(key);
          return;
        }
        let state;
        try {
          state=await globalThis.nativeOffice({operation:'run_journal',action:'get',run_id:entry.runId,tail_lines:0});
        } catch {}
        const manifest=state?.manifest, receipt=manifest?.success_notice;
        if (!state?.ok || !manifest?.closed_at) {await scheduleCheck();return;}
        if (manifest.run_id!==entry.runId || manifest.phase!==entry.phase || receipt?.id!==entry.id ||
            receipt.phase!==entry.phase || receipt.turn_token!==entry.turnToken) {
          await chrome.storage.local.remove(key);
          return;
        }
        let sender=null;
        if (entry.route && chrome.tabs?.query) {
          const tabs=await chrome.tabs.query({url:'https://gemini.google.com/*'}).catch(()=>[]);
          sender=tabs.find(tab=>{try{return new URL(tab.url).pathname===entry.route;}catch{return false;}}) || null;
        }
        await dispatch({dedupKey:entry.id,turnToken:entry.turnToken,route:entry.route,
          attention:'completed',category:'task_completed',kind:'completed'},sender);
      } catch {}
    },1000);
  }

  function clearIdleTimer() {
    if (notifyIdleTimer) {
      clearTimeout(notifyIdleTimer);
      notifyIdleTimer = null;
    }
  }

  function scheduleIdleDisconnect(port) {
    clearIdleTimer();
    notifyIdleTimer = setTimeout(() => {
      notifyIdleTimer = null;
      if (notifyPort === port && !activeToasts.size) {
        notifyPort = null;
        try { port.disconnect(); } catch {}
      }
    }, IDLE_DISCONNECT_MS);
  }

  function cancelDelayedDismiss(id) {
    const timer = delayedDismissTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      delayedDismissTimers.delete(id);
    }
  }

  function clearDelivery(id) {
    clearTimeout(deliveryTimers.get(id));
    deliveryTimers.delete(id);
    void chrome.alarms?.clear?.(DELIVERY_ALARM + ':' + id)?.catch?.(() => {});
  }

  function recordOutcome(token, id, state, reason) {
    if (!token) return;
    completedTurns.delete(token);
    completedTurns.set(token,{at:Date.now(),id,state,reason});
    if (completedTurns.size > 512) completedTurns.delete(completedTurns.keys().next().value);
    // Write the final receipt before removing the page's recovery instruction.
    void persistToasts().then(stored => stored && chrome.storage.local.remove(PAGE_OUTBOX + id)).catch(() => {});
  }

  function scheduleDelivery(entry, delay) {
    clearTimeout(deliveryTimers.get(entry.id));
    const retry = () => {
      deliveryTimers.delete(entry.id);
      void retryDelivery(entry.id).catch(() => {});
    };
    deliveryTimers.set(entry.id,setTimeout(retry,delay));
    // Alarms survive service-worker suspension. A live worker uses the shorter timer.
    void chrome.alarms?.create?.(DELIVERY_ALARM + ':' + entry.id,{when:Date.now()+Math.max(30000,delay)})?.catch?.(() => {});
  }

  chrome.alarms?.onAlarm?.addListener(alarm => {
    if (alarm.name.startsWith(PAGE_OUTBOX)) {resumePageNotice(alarm.name);return;}
    if (alarm.name.startsWith(DELIVERY_ALARM + ':')) {
      void hydrateToasts().then(() => retryDelivery(alarm.name.slice(DELIVERY_ALARM.length+1))).catch(() => {});
    }
  });

  function mutedReason(settings) {
    if (settings.desktopMode === 'off' || !settings.enabled) return 'disabled';
    if (settings.muteUntil > Date.now()) return 'muted';
    return settings.onComplete ? '' : 'onComplete_off';
  }

  function postCompletion(entry, settings, focused) {
    entry.attempts = (entry.attempts || 0) + 1;
    const sent = postToHost({
      op:'show', id:entry.id, once:true, level:'info', title:entry.title, body:entry.body, meta:entry.meta,
      autoCloseMs:Math.min(MAX_INFO_AUTO_CLOSE_MS, Math.max(1500, Number(entry.autoCloseMs) || DEFAULT_AUTO_CLOSE_MS)),
      primaryLabel:entry.actionPrimary?.label || '查看结果',
      secondaryLabel:entry.actionSecondary?.label, sound:settings.sound === true,
      checkForegroundIfSuppress:settings.suppressWhenFocused && focused && entry.allowFocusSuppression,
      browserFocusedOnTab:!!focused,
      tabId:entry.tabId ?? -1, windowId:entry.windowId ?? -1
    });
    if (!sent || entry.attempts >= 3) {
      entry.fallbackBadge = true;
      refreshBadge();
    }
    if (!entry.shown && activeToasts.get(entry.id) === entry) {
      scheduleDelivery(entry,entry.attempts < 4 ? 1800 * entry.attempts : 30000);
    }
    return sent;
  }

  async function retryDelivery(id) {
    const entry = activeToasts.get(id);
    if (!entry?.delivery || entry.shown) return;
    if (Date.now()-entry.createdAt >= PAGE_OUTBOX_TTL_MS) { dismiss(id,'expired'); return; }
    const settings = await getSettings();
    const reason = mutedReason(settings);
    if (reason) { dismiss(id,reason); return; }
    const focused = await isTabFocused(entry.tabId);
    if (activeToasts.get(id) !== entry || entry.shown) return;
    if (settings.suppressWhenFocused && focused && entry.allowFocusSuppression) {
      dismiss(id,'foreground');
      return;
    }
    postCompletion(entry,settings,focused);
    await persistToasts();
  }

  function refreshBadge() {
    if (!chrome.action?.setBadgeText) return;
    const fallbackEntries = [...activeToasts.values()].filter(e => e.fallbackBadge);
    if (!fallbackEntries.length) {
      try { void chrome.action.setBadgeText({ text: '' }); } catch {}
      return;
    }
    const hasUrgent = fallbackEntries.some(e => e.level === 'urgent');
    const hasWarn = fallbackEntries.some(e => e.level === 'warn');
    const text = (hasUrgent || hasWarn) ? '!' : String(Math.min(fallbackEntries.length, 99));
    const color = hasUrgent ? '#D93025' : hasWarn ? '#D97706' : '#4285F4';
    try {
      void chrome.action.setBadgeText({ text });
      chrome.action.setBadgeBackgroundColor?.({ color });
    } catch {}
  }

  async function isDesktopLeaseBusy() {
    const lease = globalThis.geminiOfficeDesktopLease;
    if (!lease) return false;
    try {
      if (typeof lease.isActive === 'function' && lease.isActive()) return true;
      if (typeof lease.checkActive === 'function') return Boolean(await lease.checkActive(250));
    } catch {}
    return false;
  }

  async function focusTab(tabId, clickMsg, record) {
    if (!Number.isInteger(tabId) || !chrome.tabs?.get) return false;
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return false;
    }
    if (!tab || !Number.isInteger(tab.id)) return false;
    // Wave 6A Conflict #4: Check desktopLease before stealing OS window focus so clicking a Toast
    // never interrupts another window's active foreground desktop CUA execution.
    if (await isDesktopLeaseBusy()) {
      try {
        postToHost({
          op: 'show',
          id: 'desktop-lease-focus-deferred:' + tab.id,
          once: true,
          level: 'info',
          title: '正在执行桌面操作，已暂缓切焦',
          body: '另一窗口正持有桌面控制租约，为避免中断桌面操作已跳过切窗，稍后可手动切回目标标签页。',
          meta: '桌面租约保护',
          autoCloseMs: 4000,
          primaryLabel: '知道了',
          sound: false,
          tabId: tab.id,
          windowId: tab.windowId ?? -1
        });
      } catch {}
      return false;
    }
    try {
      if (Number.isInteger(tab.windowId) && chrome.windows?.get && chrome.windows?.update) {
        const win = await chrome.windows.get(tab.windowId).catch(() => null);
        const updateInfo = { focused: true };
        if (win?.state === 'minimized') updateInfo.state = 'normal';
        await chrome.windows.update(tab.windowId, updateInfo);
      }
      await chrome.tabs.update(tab.id, { active: true });
    } catch {
      return false;
    }
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: 'gemini-office:focus-alert',
        id: clickMsg?.id || record?.id || '',
        dedupKey: record?.dedupKey || clickMsg?.id || '',
        category: record?.category || ''
      });
    } catch {}
    return true;
  }

  async function openApprovalPage(payload, tabId, windowId) {
    const hash = payload?.approvalId && /^[a-f0-9]{64}$/.test(payload.approvalId)
      ? '#program-' + payload.approvalId
      : (typeof payload?.hash === 'string' && /^#[\w-]{1,80}$/.test(payload.hash) ? payload.hash : '');
    const url = chrome.runtime?.getURL?.('business-site.html' + hash);
    if (!url || !chrome.tabs?.create) return false;
    let targetWindowId = Number.isInteger(windowId) ? windowId : undefined;
    let openerTabId;
    if (Number.isInteger(tabId) && chrome.tabs?.get) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab) {
          openerTabId = tab.id;
          targetWindowId = tab.windowId;
        }
      } catch {}
    }
    const leaseBusy = await isDesktopLeaseBusy();
    if (!leaseBusy && Number.isInteger(targetWindowId) && chrome.windows?.get && chrome.windows?.update) {
      try {
        const win = await chrome.windows.get(targetWindowId);
        const updateInfo = { focused: true };
        if (win?.state === 'minimized') updateInfo.state = 'normal';
        await chrome.windows.update(targetWindowId, updateInfo);
      } catch {}
    }
    try {
      await chrome.tabs.create({
        url,
        active: !leaseBusy,
        ...(Number.isInteger(targetWindowId) ? { windowId: targetWindowId } : {}),
        ...(Number.isInteger(openerTabId) ? { openerTabId } : {})
      });
      return true;
    } catch {
      return false;
    }
  }

  async function handleHostClick(msg) {
    await hydrateToasts();
    const id = String(msg.id || '');
    const record = activeToasts.get(id);
    if (record) {
      if (record.delivery && !record.shown) {
        clearDelivery(id);
        recordOutcome(record.turnToken,id,'shown');
      }
      cancelDelayedDismiss(id);
      activeToasts.delete(id);
      persistToasts();
      refreshBadge();
    }
    const tabId = Number.isInteger(record?.tabId) && record.tabId >= 0 ? record.tabId
      : Number.isInteger(msg.tabId) && msg.tabId >= 0 ? msg.tabId : null;
    const windowId = Number.isInteger(record?.windowId) && record.windowId >= 0 ? record.windowId
      : Number.isInteger(msg.windowId) && msg.windowId >= 0 ? msg.windowId : null;
    const button = msg.button || 'body';
    const action = button === 'secondary' ? record?.actionSecondary : record?.actionPrimary;
    const guard=globalThis.geminiOfficeReviewGuard;
    if (guard?.notice(record) && await guard.unattended(tabId,null,record)) return;

    if (action?.op === 'open_review_dialog' && action.payload?.reviewId) {
      if (typeof reviewRecord === 'function' && typeof showDesktopReview === 'function') {
        try {
          const { record: reviewRec } = await reviewRecord(action.payload.reviewId);
          if (reviewRec?.phase === 'pending') {
            showDesktopReview(action.payload.reviewId, reviewRec);
            return;
          }
        } catch {}
      }
      // Fall back to focusing the owning Gemini tab if the review already finished or expired.
      if (tabId !== null) await focusTab(tabId, msg, record);
      return;
    }

    if (action?.op === 'open_approval_page') {
      const opened = await openApprovalPage(action.payload || {}, tabId, windowId);
      if (!opened && tabId !== null) await focusTab(tabId, msg, record);
      return;
    }

    if (tabId !== null) {
      await focusTab(tabId, msg, record);
    }
  }

  function handleHostMessage(port, msg) {
    if (notifyPort !== port || !msg || typeof msg !== 'object') return;
    const event = msg.event;
    if (event === 'shown') {
      notifyPortEverShown = true;
      clearIdleTimer();
      const entry = activeToasts.get(msg.id);
      if (entry) {
        entry.shown = true;
        entry.fallbackBadge = false;
        if (entry.delivery) {
          clearDelivery(entry.id);
          recordOutcome(entry.turnToken,entry.id,'shown');
          if (msg.replayed) activeToasts.delete(entry.id);
          void persistToasts();
        }
        refreshBadge();
      }
      return;
    }
    if (event === 'queued' || event === 'delivery_error') {
      const entry = activeToasts.get(msg.id);
      if (entry?.delivery && !entry.shown) {
        if (event === 'delivery_error') { entry.fallbackBadge = true; refreshBadge(); }
        scheduleDelivery(entry,event === 'queued' ? 30000 : Math.min(300000,2000*(entry.attempts || 1)));
      }
      return;
    }
    if (event === 'suppressed_foreground') {
      notifyPortEverShown = true;
      cancelDelayedDismiss(msg.id);
      const entry = activeToasts.get(msg.id);
      if (entry?.delivery) {
        clearDelivery(msg.id);
        recordOutcome(entry.turnToken,msg.id,'suppressed','foreground');
      }
      activeToasts.delete(msg.id);
      persistToasts();
      refreshBadge();
      if (!activeToasts.size) scheduleIdleDisconnect(port);
      return;
    }
    if (event === 'click') {
      notifyPortEverShown = true;
      void handleHostClick(msg).catch(() => {});
      return;
    }
    if (event === 'dismiss') {
      const entry = activeToasts.get(msg.id);
      // If the display ACK was lost, only a visible-card event can corroborate it.
      if (entry?.delivery && !entry.shown && ['timeout','replaced','user'].includes(msg.reason)) {
        recordOutcome(entry.turnToken,entry.id,'shown');
        clearDelivery(entry.id);
      } else if (entry?.delivery && !entry.shown) {
        return;
      }
      cancelDelayedDismiss(msg.id);
      activeToasts.delete(msg.id);
      persistToasts();
      refreshBadge();
      return;
    }
    if (event === 'mute') {
      const minutes = Math.max(1, Math.min(24 * 60, Number(msg.minutes) || 30));
      void updateSettings({ muteUntil: Date.now() + minutes * 60000 });
      for (const [id, entry] of [...activeToasts.entries()]) {
        if (entry.level === 'info') {
          if (entry.delivery) {
            clearDelivery(id);
            if (!entry.shown) recordOutcome(entry.turnToken,id,'suppressed','muted');
          }
          cancelDelayedDismiss(id);
          activeToasts.delete(id);
          try { port.postMessage({ op: 'dismiss', id }); } catch {}
        }
      }
      persistToasts();
      refreshBadge();
      return;
    }
    if (event === 'empty') {
      scheduleIdleDisconnect(port);
    }
  }

  function ensurePort(forceRetry = false) {
    if (notifyPort) return notifyPort;
    const hostTransport = globalThis.GeminiOfficeHostTransport;
    const hasHostTransport = typeof hostTransport?.openChannel === 'function';
    if (!hasHostTransport && !chrome.runtime?.connectNative) return null;
    if (!forceRetry && Date.now() < hostUnavailableUntil) return null;
    let port;
    try {
      // Connect via typed HostTransport logical 'notify' channel in MV3 SW;
      // fall back to chrome.runtime.connectNative ONLY when loaded standalone in tests without relay-background.js.
      port = hasHostTransport
        ? hostTransport.openChannel('notify')
        : chrome.runtime.connectNative('com.gemini_office.folders');
      notifyPort = port;
      notifyPortEverShown = false;
      clearIdleTimer();
      port.onMessage.addListener(msg => handleHostMessage(port, msg));
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (notifyPort !== port) return;
        notifyPort = null;
        clearIdleTimer();
        if (!notifyPortEverShown) {
          hostUnavailableUntil = Date.now() + HOST_BACKOFF_MS;
        }
        // Any still-active toasts fall back to the action badge when the native host drops.
        if (activeToasts.size) {
          for (const entry of activeToasts.values()) if (!entry.shown) entry.fallbackBadge = true;
          refreshBadge();
        }
      });
      port.postMessage({ operation: 'connect_notifier' });
      return port;
    } catch {
      if (notifyPort === port) notifyPort = null;
      try { port?.disconnect(); } catch {}
      hostUnavailableUntil = Date.now() + HOST_BACKOFF_MS;
      return null;
    }
  }

  function postToHost(payload, forceRetry = false) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const port = ensurePort(forceRetry);
      if (!port) return false;
      try {
        clearIdleTimer();
        port.postMessage(payload);
        return true;
      } catch {
        if (notifyPort === port) notifyPort = null;
        try { port.disconnect(); } catch {}
        for (const entry of activeToasts.values()) entry.fallbackBadge = true;
        refreshBadge();
      }
    }
    hostUnavailableUntil = Date.now() + HOST_BACKOFF_MS;
    return false;
  }

  async function isTabFocused(tabId) {
    if (!Number.isInteger(tabId) || !chrome.tabs?.get) return false;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab?.active) return false;
      if (chrome.windows?.getLastFocused) {
        const lastWin = await chrome.windows.getLastFocused().catch(() => null);
        if (lastWin) {
          return !!(lastWin.id === tab.windowId && lastWin.focused && lastWin.state !== 'minimized');
        }
      }
      if (chrome.windows?.get) {
        const win = await chrome.windows.get(tab.windowId).catch(() => null);
        return !!(win?.focused && win.state !== 'minimized');
      }
      return false;
    } catch {
      return false;
    }
  }

  const VALID_ATTENTIONS = new Set(['input_required', 'completed', 'interrupted', 'quiet']);

  function resolveLevel(event) {
    if (event.level === 'info' || event.level === 'warn' || event.level === 'urgent') return event.level;
    if (event.kind === 'urgent') return 'urgent';
    if (event.attention === 'completed' || event.kind === 'completed' || event.category === 'task_completed' || event.category === 'swarm_completed') return 'info';
    if (['review', 'program_approval', 'login', 'needs_user_login', 'swarm_blocked', 'origin_unapproved', 'host_permission_missing',
         'profile_recovery_required', 'window_handoff', 'submit_stalled', 'image_gate',
         'loop_guard', 'needs_confirmation', 'desktop_stopped'].includes(event.category)) {
      return 'urgent';
    }
    return 'warn';
  }

  function sanitizeText(value, maxLen) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }

  // A tool result or a recovery control can appear while the task is still making progress.
  // Only the owner of a finished task or an actual human handoff/interruption may interrupt the desktop.
  // Explicit `attention` ('input_required'|'completed'|'interrupted'|'quiet') is authoritative;
  // legacy callers omitting `attention` fall back to humanGates / terminal categories.
  const humanGates = new Set([
    'login', 'needs_user_login', 'swarm_blocked', 'review', 'program_approval', 'needs_confirmation', 'destructive_confirm', 'payment',
    'desktop_stopped', 'asks_user', 'origin_unapproved', 'host_permission_missing',
    'profile_recovery_required', 'window_handoff'
  ]);
  const CRITICAL_DESKTOP_GATES = new Set([
    'login', 'needs_user_login', 'swarm_blocked', 'swarm_stall', 'review', 'program_approval', 'needs_confirmation', 'destructive_confirm', 'payment',
    'desktop_stopped', 'asks_user', 'task_failed', 'watch_update', 'submit_stalled', 'loop_guard',
    'image_gate', 'window_handoff', 'origin_unapproved', 'host_permission_missing',
    'profile_recovery_required'
  ]);
  function resolveAttention(event) {
    if (!event || typeof event !== 'object') return 'quiet';
    if (VALID_ATTENTIONS.has(event.attention)) return event.attention;
    if ((event.category === 'task_completed' || event.category === 'swarm_completed') && event.kind === 'completed') return 'completed';
    if (event.category === 'task_failed' || event.category === 'swarm_stall') return 'interrupted';
    if (humanGates.has(event.category)) return 'input_required';
    return 'quiet';
  }
  function desktopOutcome(event) {
    const attention = resolveAttention(event);
    if (attention === 'completed') return 'completed';
    if (attention === 'input_required' || attention === 'interrupted') return 'intervention';
    return null;
  }

  // Wave 6D: Swarm Aggregated Toast Scheduler.
  // Converges regular Worker progress/completion notices into a single in-place progress card
  // (`swarm-progress:<swarmId>`, `[蜂群] X/Y 完成 · Z 运行中`) so the 3-card stack never overflows,
  // while preserving independent high-priority red/yellow/blue cards tagged with `[Worker名]` for
  // blocked workers (e.g. needs_user_login), `[stall]` alerts, and full Swarm completion.
  const swarmToastStates = new Map(); // swarmId -> state
  const SWARM_PROGRESS_PREFIX = 'swarm-progress:';

  function getOrCreateSwarmState(swarmId) {
    const sid = sanitizeText(swarmId, 80);
    if (!sid) return null;
    let st = swarmToastStates.get(sid);
    if (!st) {
      st = {
        swarmId: sid,
        title: '',
        status: 'active',
        coordinatorTabId: null,
        windowId: null,
        members: new Map(),
        explicitCounts: null,
        explicitCountsAt: 0,
        membersUpdatedAt: 0,
        completedNotified: false,
        lastStallSeq: 0,
        updatedAt: Date.now()
      };
      swarmToastStates.set(sid, st);
    }
    return st;
  }

  function syncMembersFromSwarmTabs(st) {
    const tabsMap = globalThis.geminiOfficeSwarmHandlers?.tabs;
    if (!st || !(tabsMap instanceof Map)) return;
    for (const [tid, rec] of tabsMap.entries()) {
      if (!rec || rec.swarm_id !== st.swarmId) continue;
      const wname = String(rec.worker_name || rec.name || '').trim().toLowerCase();
      if (!wname) continue;
      if (wname === 'coordinator' || rec.role === 'coordinator') {
        if (Number.isInteger(tid)) st.coordinatorTabId = tid;
        if (Number.isInteger(rec.window_id)) st.windowId = rec.window_id;
        continue;
      }
      const existing = st.members.get(wname);
      if (!existing) {
        st.members.set(wname, {
          name: wname,
          role: String(rec.role || 'worker').toLowerCase(),
          state: 'working',
          done: false,
          tabId: Number.isInteger(tid) ? tid : null,
          windowId: Number.isInteger(rec.window_id) ? rec.window_id : null,
          blockedReason: ''
        });
      } else {
        if (Number.isInteger(tid)) existing.tabId = tid;
        if (Number.isInteger(rec.window_id)) existing.windowId = rec.window_id;
      }
    }
  }

  function resolveSwarmContext(event, tabId) {
    const rawSid = sanitizeText(event?.swarm_id || event?.swarmId || '', 80);
    const rawWorker = sanitizeText(event?.worker_name || event?.workerName || event?.member || '', 32).toLowerCase();
    if (rawSid) {
      const st = swarmToastStates.get(rawSid) || getOrCreateSwarmState(rawSid);
      syncMembersFromSwarmTabs(st);
      let workerName = rawWorker;
      if (!workerName && Number.isInteger(tabId)) {
        const tabRec = globalThis.geminiOfficeSwarmHandlers?.tabs?.get?.(tabId);
        if (tabRec && tabRec.swarm_id === rawSid) {
          workerName = String(tabRec.worker_name || '').trim().toLowerCase();
        } else if (st?.coordinatorTabId === tabId) {
          workerName = 'coordinator';
        } else if (st) {
          for (const m of st.members.values()) {
            if (m.tabId === tabId) { workerName = m.name; break; }
          }
        }
      }
      if (st && st.status !== 'killed') {
        return { swarmId: rawSid, workerName, state: st };
      }
    }
    if (Number.isInteger(tabId)) {
      const tabRec = globalThis.geminiOfficeSwarmHandlers?.tabs?.get?.(tabId);
      if (tabRec?.swarm_id) {
        const st = getOrCreateSwarmState(tabRec.swarm_id);
        syncMembersFromSwarmTabs(st);
        if (st && st.status !== 'killed') {
          return {
            swarmId: tabRec.swarm_id,
            workerName: String(tabRec.worker_name || '').trim().toLowerCase(),
            state: st
          };
        }
      }
      for (const st of swarmToastStates.values()) {
        if (st.status === 'killed') continue;
        if (st.coordinatorTabId === tabId) {
          return { swarmId: st.swarmId, workerName: 'coordinator', state: st };
        }
        for (const m of st.members.values()) {
          if (m.tabId === tabId) {
            return { swarmId: st.swarmId, workerName: m.name, state: st };
          }
        }
      }
    }
    return null;
  }

  function computeSwarmProgress(st) {
    if (!st) return { done: 0, total: 0, running: 0, waiting: 0, blocked: 0, stopped: 0 };
    syncMembersFromSwarmTabs(st);
    const workers = [...st.members.values()].filter(m => m.role !== 'coordinator' && m.state !== 'killed');
    if (st.explicitCounts && st.explicitCountsAt >= st.membersUpdatedAt) {
      const c = st.explicitCounts;
      const total = Math.max(workers.length, Number(c.total) || 0);
      const done = Math.max(0, Math.min(total || 999, Number(c.done ?? c.completed) || 0));
      const running = Math.max(0, (Number(c.working) || 0) + (Number(c.spawning) || 0));
      const waiting = Math.max(0, Number(c.waiting) || 0);
      const blocked = Math.max(0, Number(c.blocked) || 0);
      const stopped = Math.max(0, Number(c.stopped) || 0);
      return { done, total: Math.max(total, done), running, waiting, blocked, stopped };
    }
    const explicitTotal = Number(st.explicitCounts?.total) || 0;
    const total = Math.max(workers.length, explicitTotal);
    let done = 0, running = 0, waiting = 0, blocked = 0, stopped = 0;
    for (const m of workers) {
      if (m.done || m.state === 'done' || m.state === 'completed') done++;
      if (m.state === 'blocked') blocked++;
      else if (m.state === 'stopped') stopped++;
      else if (!m.done && (m.state === 'working' || m.state === 'spawning')) running++;
      else waiting++;
    }
    return { done, total: Math.max(total, done), running, waiting, blocked, stopped };
  }

  function ensureWorkerTag(title, workerName) {
    const cleanName = sanitizeText(workerName, 32);
    const cleanTitle = sanitizeText(title, 80);
    if (!cleanName) return cleanTitle;
    const tag = '[' + cleanName + ']';
    if (cleanTitle.includes(tag)) return cleanTitle;
    return sanitizeText(tag + ' ' + cleanTitle, 80);
  }

  function registerSwarmMember(info) {
    if (!info || typeof info !== 'object') return null;
    const st = getOrCreateSwarmState(info.swarm_id || info.swarmId);
    if (!st) return null;
    if (typeof info.title === 'string' && info.title.trim()) st.title = sanitizeText(info.title, 80);
    const name = String(info.worker_name || info.workerName || info.name || info.member || '').trim().toLowerCase();
    const role = String(info.role || (name === 'coordinator' ? 'coordinator' : 'worker')).trim().toLowerCase();
    const tabId = Number.isInteger(info.tab_id) ? info.tab_id : (Number.isInteger(info.tabId) ? info.tabId : null);
    const windowId = Number.isInteger(info.window_id) ? info.window_id : (Number.isInteger(info.windowId) ? info.windowId : null);
    if (role === 'coordinator' || name === 'coordinator') {
      if (tabId !== null) st.coordinatorTabId = tabId;
      if (windowId !== null) st.windowId = windowId;
    } else if (name) {
      const prev = st.members.get(name);
      const stateStr = String(info.state || prev?.state || 'working').trim().toLowerCase();
      st.members.set(name, {
        name,
        role,
        state: stateStr,
        done: info.done === true || stateStr === 'done' || stateStr === 'completed' || Boolean(prev?.done && stateStr !== 'working'),
        tabId: tabId !== null ? tabId : (prev?.tabId ?? null),
        windowId: windowId !== null ? windowId : (prev?.windowId ?? null),
        blockedReason: typeof info.blockedReason === 'string' ? info.blockedReason : (prev?.blockedReason || '')
      });
      st.membersUpdatedAt = Date.now();
    }
    st.updatedAt = Date.now();
    return computeSwarmProgress(st);
  }

  async function upsertSwarmProgressCard(swarmId, opts = {}) {
    const st = swarmToastStates.get(swarmId);
    if (!st || st.status === 'killed') return { ok: false, error: 'swarm_not_active' };
    await hydrateToasts();
    const settings = await getSettings();
    const reason = mutedReason(settings);
    const id = SWARM_PROGRESS_PREFIX + swarmId;
    if (reason) return { ok: true, suppressed: reason, aggregated: true, id, swarmId };

    const prog = computeSwarmProgress(st);
    const title = sanitizeText('[蜂群] ' + prog.done + '/' + prog.total + ' 完成 · ' + prog.running + ' 运行中', 80);
    const summaryBits = [];
    if (opts.workerName && opts.summary) {
      summaryBits.push('[' + opts.workerName + '] ' + opts.summary);
    } else if (opts.summary) {
      summaryBits.push(opts.summary);
    } else if (opts.workerName) {
      summaryBits.push('[' + opts.workerName + '] 进度已更新');
    }
    if (prog.blocked > 0) summaryBits.push('受阻 ' + prog.blocked);
    if (prog.stopped > 0) summaryBits.push('停机 ' + prog.stopped);
    const body = sanitizeText(summaryBits.join(' · ') || (st.title ? ('蜂群「' + st.title + '」正在协同执行') : '蜂群正在协同执行'), 220);
    const meta = sanitizeText((st.title ? ('蜂群 ' + st.title) : ('蜂群 ' + swarmId)) + ' · 单卡聚合进度', 120);
    const targetTabId = Number.isInteger(st.coordinatorTabId) ? st.coordinatorTabId : (Number.isInteger(opts.tabId) ? opts.tabId : null);
    const targetWindowId = Number.isInteger(st.windowId) ? st.windowId : (Number.isInteger(opts.windowId) ? opts.windowId : null);

    const existing = activeToasts.get(id);
    if (existing && existing.title === title && existing.body === body && existing.meta === meta && !existing.fallbackBadge) {
      return { ok: true, deduped: true, aggregated: true, id, swarmId, progress: prog };
    }

    const entry = {
      id,
      dedupKey: id,
      turnToken: '',
      tabId: targetTabId,
      hostTabId: targetTabId ?? -1,
      windowId: targetWindowId,
      route: '',
      category: 'swarm_progress',
      kind: 'swarm_progress',
      attention: 'completed',
      level: 'info',
      title,
      body,
      meta,
      swarmId,
      actionPrimary: { label: '查看蜂群', op: 'focus_tab' },
      actionSecondary: null,
      shown: false,
      fallbackBadge: false,
      createdAt: existing?.createdAt || Date.now(),
      updatedAt: Date.now()
    };
    cancelDelayedDismiss(id);
    activeToasts.set(id, entry);
    void persistToasts();

    // Intentionally omit `once: true` so ToastNotifier.cs updates this single card in-place
    // whenever progress ticks (1/3 -> 2/3 -> 3/3) without stacking multiple cards.
    const sent = postToHost({
      op: 'show',
      id,
      level: 'info',
      title,
      body,
      meta,
      autoCloseMs: Math.min(MAX_INFO_AUTO_CLOSE_MS, DEFAULT_AUTO_CLOSE_MS),
      primaryLabel: '查看蜂群',
      sound: settings.sound === true && !existing,
      checkForegroundIfSuppress: false,
      browserFocusedOnTab: false,
      tabId: targetTabId ?? -1,
      windowId: targetWindowId ?? -1
    });
    if (!sent) {
      entry.fallbackBadge = true;
      void persistToasts();
      refreshBadge();
      return { ok: true, aggregated: true, mode: 'badge', fallback: true, id, swarmId, progress: prog };
    }
    return { ok: true, aggregated: true, mode: 'native', id, swarmId, progress: prog };
  }

  async function handleSwarmBoardEvent(rawEv) {
    if (!rawEv || typeof rawEv !== 'object') return { ok: false, ignored: true };
    const ev = rawEv.event && typeof rawEv.event === 'object' ? rawEv.event : rawEv;
    const swarmId = sanitizeText(ev.swarm_id || ev.swarmId || '', 80);
    if (!swarmId) return { ok: false, ignored: true };

    const kind = String(ev.kind || '').trim().toLowerCase();
    const status = String(ev.status || '').trim().toLowerCase();
    const postKind = String(ev.post?.kind || '').trim().toLowerCase();
    const postText = String(ev.post?.text || ev.text || '').trim();
    const rawMember = String(ev.member || ev.worker_name || ev.post?.from || ev.from || '').trim().toLowerCase();
    const workerName = rawMember && rawMember !== 'system' && rawMember !== 'user' ? rawMember : '';

    // Whole swarm killed -> clean up progress & stall cards
    if ((kind === 'kill' || status === 'killed') && (!ev.member && !ev.worker_name)) {
      dismiss(SWARM_PROGRESS_PREFIX + swarmId, 'swarm_killed');
      dismiss('swarm-stall:' + swarmId, 'swarm_killed');
      swarmToastStates.delete(swarmId);
      return { ok: true, cleaned: true, swarmId };
    }

    const st = getOrCreateSwarmState(swarmId);
    if (typeof ev.title === 'string' && ev.title.trim()) st.title = sanitizeText(ev.title, 80);
    if (status && status !== 'idle') st.status = status;
    if (Number.isInteger(ev.coordinator_tab_id)) st.coordinatorTabId = ev.coordinator_tab_id;
    if (Number.isInteger(ev.window_id)) st.windowId = ev.window_id;
    if (workerName === 'coordinator' && Number.isInteger(ev.tab_id)) st.coordinatorTabId = ev.tab_id;

    if (Array.isArray(ev.members)) {
      for (const m of ev.members) registerSwarmMember({ ...m, swarm_id: swarmId });
    }
    if (workerName && workerName !== 'coordinator') {
      const nextMemberState = ev.state
        ? String(ev.state).trim().toLowerCase()
        : (kind === 'blocked' || postKind === 'blocker' ? 'blocked'
          : (kind === 'kill' ? 'killed'
            : (kind === 'soft_stop' || kind === 'tab_closed' ? 'stopped'
              : (kind === 'done' || postKind === 'done' ? 'waiting'
                : (kind === 'spawn' || kind === 'respawn' ? 'working' : '')))));
      const isWorkerDone = kind === 'done' || postKind === 'done' || /\[done\]/i.test(postText);
      registerSwarmMember({
        swarm_id: swarmId,
        worker_name: workerName,
        role: ev.role || 'worker',
        ...(nextMemberState ? { state: nextMemberState } : {}),
        ...(isWorkerDone ? { done: true } : {}),
        ...(Number.isInteger(ev.tab_id) ? { tab_id: ev.tab_id } : {}),
        ...(Number.isInteger(ev.window_id) ? { window_id: ev.window_id } : {}),
        ...(ev.reason || ev.stop_reason ? { blockedReason: String(ev.reason || ev.stop_reason) } : {})
      });
    }

    const rawCounts = (ev.counts && typeof ev.counts === 'object')
      ? ev.counts
      : ((ev.members_summary && typeof ev.members_summary === 'object') ? ev.members_summary : null);
    if (rawCounts) {
      st.explicitCounts = { ...rawCounts };
      st.explicitCountsAt = Date.now();
    }
    st.updatedAt = Date.now();

    // 1. High-priority RED Toast: Worker entered `blocked` (e.g. needs_user_login)
    const isBlocked = kind === 'blocked' || String(ev.state || '').toLowerCase() === 'blocked' || postKind === 'blocker' ||
      String(ev.reason || ev.stop_reason || '').toLowerCase().includes('needs_user_login');
    if (isBlocked) {
      const tagName = workerName || 'worker';
      const memberRec = st.members.get(tagName);
      const reasonText = sanitizeText(ev.reason || ev.stop_reason || postText || '需要人工协助处理（如登录/验证码/授权确认）。', 220);
      return dispatch({
        dedupKey: 'swarm-blocked:' + swarmId + ':' + tagName,
        swarm_id: swarmId,
        worker_name: tagName,
        swarmHighPriority: true,
        attention: 'input_required',
        kind: 'urgent',
        level: 'urgent',
        category: 'swarm_blocked',
        title: ensureWorkerTag('需要人工协助', tagName),
        body: reasonText,
        meta: sanitizeText('蜂群 ' + (st.title || swarmId) + ' · 点击跳转该 Worker 标签页', 120),
        tabId: Number.isInteger(ev.tab_id) ? ev.tab_id : (memberRec?.tabId ?? st.coordinatorTabId),
        windowId: Number.isInteger(ev.window_id) ? ev.window_id : (memberRec?.windowId ?? st.windowId),
        checkForegroundIfSuppress: false,
        actionPrimary: { label: '前往协助', op: 'focus_tab' }
      });
    }

    // 2. High-priority YELLOW Toast: Swarm `[stall]` detected
    const isStall = kind === 'stall' || postKind === 'stall' || /\[stall\]/i.test(postText);
    if (isStall) {
      const seqNum = Number(ev.seq || ev.post?.seq) || 0;
      if (seqNum > 0 && seqNum <= st.lastStallSeq) {
        return { ok: true, deduped: true, kind: 'stall', swarmId };
      }
      if (seqNum > 0) st.lastStallSeq = seqNum;
      const tagName = workerName || 'coordinator';
      return dispatch({
        dedupKey: 'swarm-stall:' + swarmId,
        swarm_id: swarmId,
        worker_name: tagName,
        swarmHighPriority: true,
        attention: 'interrupted',
        kind: 'warn',
        level: 'warn',
        category: 'swarm_stall',
        title: ensureWorkerTag('蜂群停滞告警 [stall]', tagName),
        body: sanitizeText(postText || '蜂群长时间无新进展，请打开监控抽屉查看或向成员发送指令。', 220),
        meta: sanitizeText('蜂群 ' + (st.title || swarmId) + ' · 确定性停滞检测', 120),
        tabId: st.coordinatorTabId,
        windowId: st.windowId,
        checkForegroundIfSuppress: false,
        actionPrimary: { label: '查看蜂群', op: 'focus_tab' }
      });
    }

    // 3. High-priority BLUE Toast: Entire Swarm Completed
    const isSwarmDone = kind === 'completed' || status === 'completed' ||
      (workerName === 'coordinator' && (kind === 'done' || postKind === 'done' || /\[done\]/i.test(postText)));
    if (isSwarmDone && !st.completedNotified) {
      st.completedNotified = true;
      st.status = 'completed';
      dismiss(SWARM_PROGRESS_PREFIX + swarmId, 'swarm_completed');
      const prog = computeSwarmProgress(st);
      const tagName = workerName || 'coordinator';
      return dispatch({
        dedupKey: 'swarm-completed:' + swarmId,
        swarm_id: swarmId,
        worker_name: tagName,
        swarmFinal: true,
        swarmHighPriority: true,
        attention: 'completed',
        kind: 'completed',
        level: 'info',
        category: 'swarm_completed',
        title: ensureWorkerTag('蜂群任务已全部完成', tagName),
        body: sanitizeText((st.title ? ('「' + st.title + '」') : '') + '共完成 ' + prog.done + '/' + prog.total + ' 项子任务，可返回主控对话查看结果。', 220),
        meta: '蜂群完成 · 7 秒后自动收起',
        autoCloseMs: 7000,
        tabId: st.coordinatorTabId,
        windowId: st.windowId,
        checkForegroundIfSuppress: false,
        actionPrimary: { label: '查看结果', op: 'focus_tab' }
      });
    }

    // 4. Regular worker done/progress/status -> converge into 1 single progress card (`swarm-progress:<swarmId>`)
    const isWorkerProgress = kind === 'done' || kind === 'progress' || postKind === 'done' ||
      /\[done\]/i.test(postText) ||
      (activeToasts.has(SWARM_PROGRESS_PREFIX + swarmId) && ['status', 'soft_stop', 'respawn', 'tab_closed', 'kill'].includes(kind));
    if (isWorkerProgress) {
      return upsertSwarmProgressCard(swarmId, {
        workerName,
        summary: postText ? sanitizeText(postText, 120) : (kind === 'done' || postKind === 'done' ? '子任务已完成' : ''),
        tabId: Number.isInteger(ev.tab_id) ? ev.tab_id : st.coordinatorTabId,
        windowId: Number.isInteger(ev.window_id) ? ev.window_id : st.windowId
      });
    }

    return { ok: true, tracked: true, swarmId, progress: computeSwarmProgress(st) };
  }

  function clearSwarmState(swarmId) {
    if (swarmId) {
      const sid = sanitizeText(swarmId, 80);
      dismiss(SWARM_PROGRESS_PREFIX + sid, 'cleared');
      dismiss('swarm-stall:' + sid, 'cleared');
      swarmToastStates.delete(sid);
    } else {
      for (const sid of [...swarmToastStates.keys()]) {
        dismiss(SWARM_PROGRESS_PREFIX + sid, 'cleared');
        dismiss('swarm-stall:' + sid, 'cleared');
      }
      swarmToastStates.clear();
    }
    return { ok: true };
  }

  function getSwarmProgress(swarmId) {
    const st = swarmToastStates.get(sanitizeText(swarmId, 80));
    if (!st) return null;
    return {
      swarmId: st.swarmId,
      status: st.status,
      progress: computeSwarmProgress(st),
      activeProgressCard: activeToasts.get(SWARM_PROGRESS_PREFIX + st.swarmId) || null
    };
  }

  async function dispatch(event, senderTab = null) {
    if (!event || typeof event !== 'object') return { ok: false, error: '无效通知载荷' };
    const guard=globalThis.geminiOfficeReviewGuard;
    if (guard?.notice(event) && await guard.unattended(senderTab?.id ?? event.tabId,null,event)) {
      return {ok:true,suppressed:'unattended'};
    }
    const isTest = event.forceTest === true;
    const attention = resolveAttention(event);
    const outcome = desktopOutcome(event);
    if (!outcome && !isTest) return { ok: true, suppressed: 'task_continues', attention };

    const tabId = Number.isInteger(event.tabId) ? event.tabId : Number.isInteger(senderTab?.id) ? senderTab.id : null;
    let windowId = Number.isInteger(event.windowId) ? event.windowId : Number.isInteger(senderTab?.windowId) ? senderTab.windowId : null;

    // Wave 6D Swarm Toast Aggregator interception:
    // - Regular Worker completions/progress converge into ONE fixed card `swarm-progress:<swarmId>`.
    // - Worker `blocked` / human-intervention alerts pop independently with `[Worker名]` tag.
    const swarmCtx = !isTest ? resolveSwarmContext(event, tabId) : null;
    if (swarmCtx && event.swarmHighPriority !== true) {
      const isWorkerCompleted = outcome === 'completed' && event.swarmFinal !== true;
      if (isWorkerCompleted) {
        if (swarmCtx.workerName && swarmCtx.workerName !== 'coordinator') {
          registerSwarmMember({
            swarm_id: swarmCtx.swarmId,
            worker_name: swarmCtx.workerName,
            state: 'waiting',
            done: true,
            ...(tabId !== null ? { tab_id: tabId } : {}),
            ...(windowId !== null ? { window_id: windowId } : {})
          });
          return upsertSwarmProgressCard(swarmCtx.swarmId, {
            workerName: swarmCtx.workerName,
            summary: sanitizeText(event.body || event.title || '子任务已完成', 120),
            tabId,
            windowId
          });
        }
        // Coordinator intermediate turn while workers are still active -> converge into progress card
        const prog = computeSwarmProgress(swarmCtx.state);
        if (prog.running > 0) {
          return upsertSwarmProgressCard(swarmCtx.swarmId, {
            workerName: 'coordinator',
            summary: sanitizeText(event.body || event.title || '协调器正在推进', 120),
            tabId,
            windowId
          });
        }
      } else if (outcome === 'intervention' && swarmCtx.workerName) {
        // Worker blocked / needs_user_login / intervention -> mark blocked & emit tagged high-priority Toast!
        registerSwarmMember({
          swarm_id: swarmCtx.swarmId,
          worker_name: swarmCtx.workerName,
          state: 'blocked',
          ...(tabId !== null ? { tab_id: tabId } : {}),
          ...(windowId !== null ? { window_id: windowId } : {}),
          blockedReason: sanitizeText(event.category || event.title || 'blocked', 80)
        });
        event = {
          ...event,
          title: ensureWorkerTag(event.title || '需要人工协助', swarmCtx.workerName),
          dedupKey: event.dedupKey || ('swarm-blocked:' + swarmCtx.swarmId + ':' + swarmCtx.workerName + ':' + (event.category || 'blocked'))
        };
      }
    }

    await hydrateToasts();
    const settings = await getSettings();
    const level = outcome === 'completed' ? 'info' : resolveLevel(event) === 'urgent' ? 'urgent' : 'warn';

    if (!isTest) {
      const reason = level === 'info' ? mutedReason(settings) :
        (settings.desktopMode === 'off' || !settings.enabled ? 'disabled' : settings.muteUntil > Date.now() ? 'muted' : '');
      if (reason) {
        if (outcome === 'completed') {
          recordOutcome(sanitizeText(event.turnToken,120),sanitizeText(event.dedupKey,180),'suppressed',reason);
          await persistToasts();
        }
        return {ok:true,suppressed:reason,attention};
      }
      if ((level === 'warn' || level === 'urgent') && !settings.onIntervention) return { ok: true, suppressed: 'onIntervention_off', attention };
      if (settings.desktopMode === 'critical_only' && level !== 'info' && !CRITICAL_DESKTOP_GATES.has(event.category)) {
        return { ok: true, suppressed: 'non_critical_gate', attention };
      }
    }

    let browserFocusedOnTab = false;
    if (tabId !== null && chrome.tabs?.get) {
      try {
        const liveTab = await chrome.tabs.get(tabId);
        if (liveTab) {
          windowId = liveTab.windowId;
          if (liveTab.active) {
            if (chrome.windows?.getLastFocused) {
              const lastWin = await chrome.windows.getLastFocused().catch(() => null);
              if (lastWin) {
                browserFocusedOnTab = !!(lastWin.id === liveTab.windowId && lastWin.focused && lastWin.state !== 'minimized');
              }
            } else if (chrome.windows?.get) {
              const win = await chrome.windows.get(liveTab.windowId).catch(() => null);
              browserFocusedOnTab = !!(win?.focused && win.state !== 'minimized');
            }
          }
        }
      } catch {}
    }

    const rawId = sanitizeText(event.dedupKey || event.id || (
      [tabId ?? 'global', event.route || '', event.turnToken || '', event.category || level].join('|')
    ), 180);
    const id = rawId || ('toast-' + Date.now());
    const title = sanitizeText(event.title || (level === 'info' ? '任务已完成' : '需要您确认'), 80);
    const body = sanitizeText(event.body || '', 220);
    const meta = sanitizeText(event.meta || '', 120);
    const primaryLabel = sanitizeText(event.actionPrimary?.label || event.primaryLabel || (level === 'info' ? '查看结果' : '前往处理'), 24);
    const secondaryLabel = event.actionSecondary?.label || event.secondaryLabel
      ? sanitizeText(event.actionSecondary?.label || event.secondaryLabel, 24)
      : undefined;
    const rawAutoClose = Number(event.autoCloseMs);
    const autoCloseMs = level === 'info'
      ? (Number.isFinite(rawAutoClose) && rawAutoClose > 0
          ? Math.min(MAX_INFO_AUTO_CLOSE_MS, Math.max(1500, Math.round(rawAutoClose)))
          : DEFAULT_AUTO_CLOSE_MS)
      : (Number.isFinite(rawAutoClose) && rawAutoClose >= 0 ? Math.round(rawAutoClose) : 0);

    const existing = activeToasts.get(id);
    const turnToken = sanitizeText(event.turnToken,120);
    if (!isTest && turnToken) {
      const receipt = completedTurns.get(turnToken);
      const completedAt = typeof receipt === 'number' ? receipt : receipt?.at;
      if (completedAt && Date.now()-completedAt < TOAST_TTL_MS) return { ok:true, deduped:true, id, attention };
      if (outcome === 'completed') {
        for (const [oldId,card] of activeToasts) {
          if (card.turnToken === turnToken && oldId !== id) dismiss(oldId);
        }
      }
    }
    if (existing?.delivery && !existing.shown) {
      return {ok:true,pending:true,id,attention,mode:existing.fallbackBadge?'badge':'native'};
    }
    if (existing && !isTest &&
        existing.level === level && existing.attention === attention &&
        existing.title === title && existing.body === body && existing.meta === meta &&
        !existing.fallbackBadge) {
      // Identical active toast already displayed: avoid re-chiming or flickering on poll loops.
      return { ok: true, deduped: true, id, attention };
    }

    // Honor browser-reported focus state directly via chrome.windows.getLastFocused;
    // when focused on this tab and suppressWhenFocused is true, suppress cleanly without waking OS toasts.
    const checkForegroundIfSuppress = !isTest &&
      event.checkForegroundIfSuppress !== false &&
      settings.suppressWhenFocused &&
      browserFocusedOnTab;
    if (checkForegroundIfSuppress) {
      if (outcome === 'completed') {
        recordOutcome(turnToken, id, 'suppressed', 'foreground');
        await persistToasts();
      }
      return { ok: true, suppressed: 'foreground', id, attention };
    }

    const sound = isTest
      ? settings.sound === true
      : (settings.sound === true && !existing);

    const entry = {
      id,
      dedupKey: id,
      turnToken,
      tabId,
      hostTabId: tabId ?? -1,
      windowId,
      route: typeof event.route === 'string' ? event.route : '',
      category: String(event.category || (level === 'info' ? 'task_completed' : 'intervention')),
      kind: String(event.kind || (level === 'info' ? 'completed' : level)),
      attention,
      level,
      title,
      body,
      meta,
      actionPrimary: event.actionPrimary || { label: primaryLabel, op: 'focus_tab' },
      actionSecondary: event.actionSecondary || null,
      shown: false,
      fallbackBadge: false,
      createdAt: existing?.createdAt || Date.now(),
      updatedAt: Date.now()
    };
    cancelDelayedDismiss(id);
    activeToasts.set(id, entry);
    if (!isTest && outcome === 'completed' && event.swarmHighPriority !== true) {
      entry.delivery = true;
      entry.autoCloseMs = autoCloseMs;
      entry.allowFocusSuppression = event.checkForegroundIfSuppress !== false;
      await persistToasts();
      const sent = postCompletion(entry,settings,browserFocusedOnTab);
      return {ok:true,pending:true,mode:sent?'native':'badge',id,attention};
    }
    void persistToasts();

    const payload = {
      op: 'show',
      id,
      level,
      title,
      body,
      meta,
      autoCloseMs,
      primaryLabel,
      ...(secondaryLabel ? { secondaryLabel } : {}),
      sound,
      checkForegroundIfSuppress,
      browserFocusedOnTab,
      tabId: tabId ?? -1,
      windowId: windowId ?? -1
    };

    const sent = postToHost(payload, isTest);
    if (!sent) {
      // Fallback when native host is unavailable: show badge unless suppressed by local browser focus.
      if (checkForegroundIfSuppress) {
        activeToasts.delete(id);
        persistToasts();
        return { ok: true, suppressed: 'focused_fallback', mode: 'badge', id, attention };
      }
      entry.fallbackBadge = true;
      persistToasts();
      refreshBadge();
      return { ok: true, mode: 'badge', fallback: true, id, attention };
    }
    return { ok: true, mode: 'native', id, attention };
  }

  function dismiss(dedupKey, reason = 'dismissed') {
    const id = sanitizeText(dedupKey, 180);
    if (!id) return { ok: true };
    if (!toastsHydrated) preHydrateDismissedIds.add(id);
    cancelDelayedDismiss(id);
    const entry = activeToasts.get(id);
    if (entry?.delivery) {
      clearDelivery(id);
      if (!entry.shown) recordOutcome(entry.turnToken,id,'suppressed',reason);
    }
    const existed = activeToasts.delete(id);
    if (existed || !toastsHydrated) persistToasts();
    refreshBadge();
    if (notifyPort) {
      try { notifyPort.postMessage({ op: 'dismiss', id }); } catch {}
    }
    return { ok: true, dismissed: existed };
  }

  function dismissRoute(tabId, route) {
    if (!toastsHydrated && Number.isInteger(tabId)) {
      preHydrateDismissedRoutes.push({ tabId, route: route || '' });
      persistToasts();
    }
    let count = 0;
    for (const [id, entry] of [...activeToasts.entries()]) {
      if ((Number.isInteger(tabId) && entry.tabId === tabId) &&
          (!route || entry.route === route)) {
        // Keep active reviews/program approvals unless explicitly dismissed by their own lifecycle.
        if (entry.category === 'review' || entry.category === 'program_approval' || entry.delivery && !entry.shown) continue;
        dismiss(id);
        count++;
      }
    }
    return { ok: true, count };
  }

  function dismissTab(tabId) {
    if (!Number.isInteger(tabId)) return { ok: true, count: 0 };
    if (!toastsHydrated) {
      preHydrateDismissedTabs.add(tabId);
      persistToasts();
    }
    let count = 0;
    const reboundIds = [];
    for (const [id, entry] of [...activeToasts.entries()]) {
      if (entry.tabId === tabId) {
        if (entry.delivery && !entry.shown) {
          entry.tabId = null;
          entry.windowId = null;
          count++;
          continue;
        }
        cancelDelayedDismiss(id);
        activeToasts.delete(id);
        if (entry.hostTabId !== tabId) reboundIds.push(id);
        count++;
      }
    }
    if (count) persistToasts();
    refreshBadge();
    if (notifyPort) {
      for (const id of reboundIds) {
        try { notifyPort.postMessage({ op: 'dismiss', id }); } catch {}
      }
      try { notifyPort.postMessage({ op: 'dismiss_tab', tabId }); } catch {}
    }
    return { ok: true, count };
  }

  function closeAll() {
    if (!toastsHydrated) preHydrateCloseAll = true;
    for (const id of [...delayedDismissTimers.keys()]) cancelDelayedDismiss(id);
    for (const entry of activeToasts.values()) if (entry.delivery) {
      clearDelivery(entry.id);
      if (!entry.shown) recordOutcome(entry.turnToken,entry.id,'suppressed','dismissed');
    }
    activeToasts.clear();
    persistToasts();
    refreshBadge();
    if (notifyPort) {
      try { notifyPort.postMessage({ op: 'close_all' }); } catch {}
    }
    return { ok: true };
  }

  function bindTab(dedupKey, tabId, windowId) {
    const key = sanitizeText(dedupKey, 180);
    const apply = () => {
      const entry = activeToasts.get(key);
      if (!entry) return;
      if (Number.isInteger(tabId)) entry.tabId = tabId;
      if (Number.isInteger(windowId)) entry.windowId = windowId;
      persistToasts();
    };
    if (!toastsHydrated) {
      void hydrateToasts().then(apply).catch(() => {});
      return;
    }
    apply();
  }

  async function test(senderTab = null) {
    return dispatch({
      forceTest: true,
      dedupKey: 'test:' + Date.now(),
      attention: 'completed',
      kind: 'completed',
      level: 'info',
      category: 'task_completed',
      title: '右下角弹窗提醒已就绪',
      body: '任务完成或需要人工介入时，会在这里不抢焦点提醒您，点击可一键返回原对话。',
      meta: '测试通知 · 7 秒后自动收起',
      autoCloseMs: 7000,
      actionPrimary: { label: '返回对话', op: 'focus_tab' }
    }, senderTab);
  }

  async function handleTabBecameFocused(tabId) {
    await hydrateToasts();
    if (!Number.isInteger(tabId) || !activeToasts.size) return;
    if (!(await isTabFocused(tabId))) return;
    for (const [id, entry] of [...activeToasts.entries()]) {
      if (entry.tabId !== tabId) continue;
      if ((entry.category === 'task_completed' || entry.level === 'info') &&
          (!entry.delivery || entry.shown) && (await getSettings()).suppressWhenFocused) {
        dismiss(id);
      } else if ((entry.category === 'asks_user' ||
          (entry.level === 'warn' && entry.category !== 'review' && entry.category !== 'program_approval')) &&
          !delayedDismissTimers.has(id)) {
        const timer = setTimeout(() => {
          delayedDismissTimers.delete(id);
          void isTabFocused(tabId).then(stillFocused => {
            if (stillFocused && activeToasts.has(id)) dismiss(id);
          });
        }, ASKS_USER_FOCUS_DISMISS_MS);
        delayedDismissTimers.set(id, timer);
      }
    }
  }

  chrome.tabs?.onActivated?.addListener(info => {
    if (Number.isInteger(info?.tabId)) void handleTabBecameFocused(info.tabId);
  });

  chrome.windows?.onFocusChanged?.addListener(windowId => {
    if (!Number.isInteger(windowId) || windowId === chrome.windows?.WINDOW_ID_NONE) return;
    if (!chrome.tabs?.query) return;
    void chrome.tabs.query({ active: true, windowId }).then(tabs => {
      if (tabs?.[0]?.id != null) void handleTabBecameFocused(tabs[0].id);
    }).catch(() => {});
  });

  chrome.tabs?.onRemoved?.addListener(tabId => {
    dismissTab(tabId);
  });

  globalThis.geminiOfficeNotify = Object.freeze({
    dispatch,
    dismiss,
    dismissRoute,
    dismissTab,
    closeAll,
    bindTab,
    test,
    isTabFocused,
    getSettings,
    updateSettings,
    resolveAttention,
    handleSwarmBoardEvent,
    registerSwarmMember,
    clearSwarmState,
    getSwarmProgress
  });
})();
