// Chromium FileList, Quill instances, and passive network sensors must belong to the page's own JS realm (MAIN world).
(() => {
  'use strict';
  if (window.__geminiOfficeMainV133) return;
  window.__geminiOfficeMainV133 = true;

  // Guard Gemini web Notification API in MAIN world at document_start:
  // 1) Unconditionally block raw extension protocol leakage (jsonl {"turn":..., [[GEMINI_OFFICE_..., etc.)
  // 2) When native tricolor cards are ready & active, take over Gemini's own reply Notification cleanly.
  // Controlled by document.documentElement.dataset.goSuppressWebNotify !== '0' (default ON).
  // Never touches visible-tab requestAnimationFrame or typing/IME/composition events (Contract 3).
  try {
    const WEB_NOTIFY_PROTOCOL_RE = /jsonl\s*\{\s*"turn"\s*:|\[\[GEMINI_OFFICE_|【工具回执】|本地回执\s|<function_result\b|<go_patch\b|~~~~(?:apply_patch|write_file)\b/i;
    const isProtocolWebNotification = (title, options) => {
      try {
        const parts = [
          typeof title === 'string' ? title : String(title ?? ''),
          typeof options?.body === 'string' ? options.body : '',
          typeof options?.tag === 'string' ? options.tag : ''
        ];
        return WEB_NOTIFY_PROTOCOL_RE.test(parts.join('\n'));
      } catch {
        return false;
      }
    };
    const shouldSuppressWebNotification = (title, options) => {
      try {
        const d = document.documentElement?.dataset;
        if (d?.goSuppressWebNotify === '0') return false;
        if (isProtocolWebNotification(title, options)) return true;
        if (d?.goNativeState === 'ready' && d?.goNativeNotifyActive !== '0') return true;
      } catch {}
      return false;
    };
    const createSilentNotification = (title, options) => {
      const opts = options && typeof options === 'object' ? options : {};
      const base = typeof EventTarget === 'function' ? new EventTarget() : {
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return true; }
      };
      return Object.assign(base, {
        title: String(title ?? ''),
        body: String(opts.body ?? ''),
        dir: opts.dir || 'auto',
        lang: opts.lang || '',
        tag: opts.tag || '',
        icon: opts.icon || '',
        badge: opts.badge || '',
        silent: opts.silent !== undefined ? Boolean(opts.silent) : true,
        requireInteraction: Boolean(opts.requireInteraction),
        data: opts.data ?? null,
        timestamp: Date.now(),
        onclick: null,
        onclose: null,
        onerror: null,
        onshow: null,
        close() {},
        __goSuppressed: true
      });
    };
    if (typeof window.Notification === 'function') {
      const OrigNotification = window.Notification;
      try {
        const GuardedNotification = new Proxy(OrigNotification, {
          construct(target, argList, newTarget) {
            try {
              if (shouldSuppressWebNotification(argList[0], argList[1])) {
                return createSilentNotification(argList[0], argList[1]);
              }
            } catch {}
            return Reflect.construct(target, argList, newTarget === GuardedNotification ? target : newTarget);
          },
          apply(target, thisArg, argList) {
            try {
              if (shouldSuppressWebNotification(argList[0], argList[1])) {
                return createSilentNotification(argList[0], argList[1]);
              }
            } catch {}
            return Reflect.apply(target, thisArg, argList);
          }
        });
        window.Notification = GuardedNotification;
      } catch {}
    }
    if (typeof window.ServiceWorkerRegistration === 'function' &&
        window.ServiceWorkerRegistration.prototype &&
        typeof window.ServiceWorkerRegistration.prototype.showNotification === 'function') {
      const origShowNotification = window.ServiceWorkerRegistration.prototype.showNotification;
      try {
        window.ServiceWorkerRegistration.prototype.showNotification = function geminiOfficeShowNotification(title, options) {
          try {
            if (shouldSuppressWebNotification(title, options)) {
              return Promise.resolve();
            }
          } catch {}
          return origShowNotification.apply(this, arguments);
        };
      } catch {}
    }
  } catch {}

  // Gemini also renders streamed replies on animation frames.
  // Never intercept rAF while the tab is visible (!document.hidden); only drive bounded post-net_end
  // or hidden-submit flush ticks when Chromium actually suspends rAF on a hidden tab.
  let hiddenTickBudget=0;
  let scheduleHiddenFlush=()=>{};
  let scheduleHiddenResponsesPump=()=>{};
  if(typeof window.requestAnimationFrame==='function'&&typeof window.cancelAnimationFrame==='function'){
    const nativeFrame=window.requestAnimationFrame.bind(window),nativeCancel=window.cancelAnimationFrame.bind(window);
    const pending=new Map();
    let requested=false,requestedAt=0,fallbackTimer=null;
    function clearRequest(){
      requested=false;requestedAt=0;
      if(fallbackTimer!==null)clearTimeout(fallbackTimer);
      fallbackTimer=null;
    }
    let lastHiddenPhase='';
    const MAX_HIDDEN_TICKS=12;
    const RESPONSES_HIDDEN_PUMP_MS=250;
    let lastResponsesTickAt=0;
    let responsesPumpTimer=null;
    const clearResponsesPump=()=>{
      if(responsesPumpTimer!==null){clearTimeout(responsesPumpTimer);responsesPumpTimer=null;}
    };
    const live=()=>{
      const d=document.documentElement?.dataset;
      return d?.goNativeLive==='1'&&['responses','inserting','submitting'].includes(d.goNativePhase)||
        document.hidden===true&&d?.goNativeSwarmBoot==='1';
    };
    const isHidden=()=>document.hidden===true;
    const currentPhase=()=>{
      const d=document.documentElement?.dataset;
      return isHidden()&&d?.goNativeSwarmBoot==='1'&&d.goNativeLive!=='1'?'swarm_boot':d?.goNativePhase||'';
    };
    function requestTick(forceBudget=0){
      if(requested&&Date.now()-requestedAt>=1500){
        clearRequest();
        hiddenTickBudget=Math.max(hiddenTickBudget,1);
      }
      if(forceBudget>0)hiddenTickBudget=Math.max(hiddenTickBudget,Math.min(forceBudget,MAX_HIDDEN_TICKS));
      if(!requested&&pending.size&&live()&&isHidden()&&hiddenTickBudget>0){
        requested=true;requestedAt=Date.now();
        hiddenTickBudget--;
        fallbackTimer=setTimeout(flushHiddenFrame,1200);
        document.dispatchEvent(new Event('gemini-office:frame-pending'));
      }
    }
    scheduleHiddenResponsesPump=()=>{
      if(!isHidden()||!live()||!['responses','swarm_boot'].includes(currentPhase())||!pending.size)return;
      const now=Date.now();
      if(!lastResponsesTickAt)lastResponsesTickAt=now;
      const elapsed=now-lastResponsesTickAt;
      if(!requested&&elapsed>=RESPONSES_HIDDEN_PUMP_MS){
        clearResponsesPump();
        lastResponsesTickAt=now;
        requestTick(1);
      }else if(!requested&&responsesPumpTimer===null){
        const wait=Math.max(16,RESPONSES_HIDDEN_PUMP_MS-elapsed);
        responsesPumpTimer=setTimeout(()=>{
          responsesPumpTimer=null;
          if(isHidden()&&live()&&['responses','swarm_boot'].includes(currentPhase())&&pending.size&&!requested){
            lastResponsesTickAt=Date.now();
            requestTick(1);
          }
        },wait);
      }
    };
    scheduleHiddenFlush=(budget=MAX_HIDDEN_TICKS)=>{
      if(isHidden()&&live()){
        clearResponsesPump();
        requestTick(budget);
      }
    };
    window.requestAnimationFrame=callback=>{
      if(!isHidden()||!live()){lastHiddenPhase='';lastResponsesTickAt=0;clearResponsesPump();}
      if(!isHidden()||!live()||typeof callback!=='function')return nativeFrame(callback);
      const id=nativeFrame(time=>{if(pending.delete(id))callback.call(window,time);});
      pending.set(id,callback);
      const phase=currentPhase();
      if(phase!==lastHiddenPhase){
        lastHiddenPhase=phase;
        lastResponsesTickAt=0;
        clearResponsesPump();
        if(phase==='inserting')requestTick(MAX_HIDDEN_TICKS);
        else if(phase&&phase!=='responses')requestTick(4);
        else if(phase==='responses'){
          if(hiddenTickBudget>0)requestTick();
          else scheduleHiddenResponsesPump();
        }
      }else if(hiddenTickBudget>0||requested&&Date.now()-requestedAt>=1500){
        requestTick();
      }else if(phase==='responses'||phase==='swarm_boot'){
        scheduleHiddenResponsesPump();
      }
      return id;
    };
    window.cancelAnimationFrame=id=>{pending.delete(id);nativeCancel(id);};
    function flushHiddenFrame(){
      clearRequest();
      if(!live()||!isHidden()){clearResponsesPump();return;}
      const phase=currentPhase();
      if(phase==='responses'||phase==='swarm_boot')lastResponsesTickAt=Date.now();
      const time=performance.now();
      for(const [id,callback] of [...pending]){
        if(!pending.delete(id))continue;
        nativeCancel(id);
        try{callback.call(window,time);}catch(error){window.reportError?.(error);}
      }
      if(pending.size){
        if(hiddenTickBudget>0)requestTick();
        else if(phase==='responses'||phase==='swarm_boot')scheduleHiddenResponsesPump();
      }
    }
    document.addEventListener('gemini-office:render-tick',flushHiddenFrame);
    document.addEventListener('visibilitychange',()=>{
      clearRequest();
      if(!isHidden()){
        clearResponsesPump();
        hiddenTickBudget=0;
        lastHiddenPhase='';
        lastResponsesTickAt=0;
        if(pending.size){
          const time=performance.now();
          for(const [id,callback] of [...pending]){
            if(!pending.delete(id))continue;
            nativeCancel(id);
            try{callback.call(window,time);}catch(error){window.reportError?.(error);}
          }
        }
      }else if(live()&&currentPhase()==='responses'&&pending.size){
        scheduleHiddenResponsesPump();
      }
    });
  }

  const mimeExtensions = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'};
  // Wave 6D (S8-08): Centralized MAIN-world DOM selector truth table, auto-synced from isolated-world GeminiOfficeDOM.
  const MAIN_DOM_SELECTORS = {
    editor: '.ql-editor[contenteditable="true"],rich-textarea [role="textbox"][contenteditable="true"],:is(input-area-v2,input-area-v3,.input-area,[data-node-type="input-area"]) [contenteditable="true"]',
    qlContainer: '.ql-container',
    qlBlankClass: 'ql-blank',
    richTextarea: 'rich-textarea',
    textInputField: '.text-input-field',
    composer: 'input-area-v2,input-area-v3,.input-area,[data-node-type="input-area"]',
    dropZone: '[xapfileselectordropzone]',
    userQuery: 'user-query',
    chatWindowOrMain: 'chat-window,main',
    stopButtonBroad: 'button:is([aria-label*="Stop" i],[aria-label*="停止"],[data-test-id="stop-button"],.send-button.stop,:has(mat-icon[fonticon="stop"])):not([data-go-ui]):not([data-go-ui] *)',
    sendButtonCandidates: [
      'button.send-button:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button[data-test-id="send-button"]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Submit" i]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="发送"]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label="提交"]:not([disabled]):not([aria-disabled="true"])',
      'button[mattooltip*="Send" i]:not([disabled]):not([aria-disabled="true"])',
      'button[mattooltip*="发送"]:not([disabled]):not([aria-disabled="true"])',
      'button:has(mat-icon[fonticon="send"]):not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button:has([data-mat-icon-name="send"]):not(.stop):not([disabled]):not([aria-disabled="true"])'
    ]
  };
  const DOM = MAIN_DOM_SELECTORS;
  function currentEditor(){
    // Gemini can keep an old input mounted while switching conversation layouts.
    const usable=el=>el&&!el.closest?.('[hidden],[aria-hidden="true"],[inert],[data-go-ui]')&&
      (!el.checkVisibility||el.checkVisibility({visibilityProperty:true}));
    const focused=document.activeElement?.closest?.(DOM.editor);
    if(focused?.closest(DOM.composer)&&usable(focused))return focused;
    const first=document.querySelector(DOM.editor);
    if(!first||first.closest?.(DOM.composer)&&usable(first))return first;
    const visible=[...document.querySelectorAll(DOM.editor)].filter(usable);
    return visible.find(el=>el.closest(DOM.composer))||visible[0]||null;
  }
  const MAIN_DOM_SYNC_KEYS = [
    'editor', 'qlContainer', 'qlBlankClass', 'richTextarea', 'textInputField',
    'composer', 'dropZone', 'userQuery', 'chatWindowOrMain', 'stopButtonBroad'
  ];
  document.addEventListener('gemini-office:dom-selectors', e => {
    try {
      const next = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (next && typeof next === 'object') {
        for (const k of MAIN_DOM_SYNC_KEYS) {
          if (typeof next[k] === 'string' && next[k]) MAIN_DOM_SELECTORS[k] = next[k];
        }
      }
    } catch {}
  });
  document.dispatchEvent(new Event('gemini-office:dom-selectors-ready'));

  const MAIN_IMAGE_CACHE_MAX = 12;
  const mainImageCache = new Map();
  function decodeBase64Main(b64) {
    if(typeof Uint8Array.fromBase64==='function')return Uint8Array.fromBase64(b64);
    const bin = atob(b64);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function getMainImageFile(image) {
    const name = 'gemini-screen-' + image.id + '.' + mimeExtensions[image.mime];
    const key = [image.id, image.sha256 || '', image.bytes, image.mime].join('|');
    const hit = mainImageCache.get(key);
    if (hit && hit.data === image.data) {
      mainImageCache.delete(key);
      mainImageCache.set(key, hit);
      return { name: hit.name, file: hit.file };
    }
    const bytes = decodeBase64Main(image.data);
    if (bytes.length !== image.bytes) throw new Error('附件数据不完整');
    const file = new File([bytes], name, { type: image.mime });
    mainImageCache.delete(key);
    mainImageCache.set(key, { name, file, data:image.data });
    while (mainImageCache.size > MAIN_IMAGE_CACHE_MAX) {
      mainImageCache.delete(mainImageCache.keys().next().value);
    }
    return { name, file };
  }

  let streamSeq = 0, netEpoch = 0;
  const captureReaders = new Set();
  function parseEpochValue(raw) {
    if (Number.isSafeInteger(raw) && raw > 0) return raw;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const n = Number(raw.trim());
      return Number.isSafeInteger(n) && n > 0 ? n : 0;
    }
    if (raw && typeof raw === 'object') {
      const n = Number(raw.epoch);
      return Number.isSafeInteger(n) && n > 0 ? n : 0;
    }
    return 0;
  }
  function activeNetEpoch() {
    const ds = document.documentElement?.dataset?.goNetEpoch;
    const fromDs = parseEpochValue(ds);
    if (fromDs > 0 && fromDs > netEpoch) netEpoch = fromDs;
    return netEpoch;
  }
  document.addEventListener('gemini-office:net-capture', e => {
    const nextEpoch = parseEpochValue(e.detail);
    if (nextEpoch === netEpoch) return;
    netEpoch = nextEpoch;
    for (const reader of captureReaders) {
      try { reader.cancel().catch(() => {}); } catch {}
    }
    captureReaders.clear();
  });
  document.dispatchEvent(new Event('gemini-office:net-capture-ready'));
  const STREAM_GEN_PATH_RE = /(?:\/|\.|:)(?:StreamGenerate(?:Content|Response)?|GenerateContentStream)(?:[/:;.?]|$)/i;
  const STREAM_GEN_SERVICE_RE = /BardFrontendService\/StreamGenerate/i;
  const STREAM_GEN_HOST_RE = /(?:^|\.)(?:gemini\.google\.com|clients6\.google\.com|generativelanguage\.googleapis\.com)$/i;
  function isGenerationRequest(input) {
    if (!activeNetEpoch() || !input) return false;
    try {
      const url = new URL(input, location.href);
      const hostOk = url.origin === location.origin || STREAM_GEN_HOST_RE.test(url.hostname || '');
      if (!hostOk) return false;
      const pathAndSearch = (url.pathname || '') + (url.search || '');
      return STREAM_GEN_PATH_RE.test(url.pathname || '') || STREAM_GEN_SERVICE_RE.test(pathAndSearch);
    } catch { return false; }
  }

  function emitNet(detail) {
    const epoch = activeNetEpoch();
    if (!epoch || !detail.streamId.startsWith(epoch + ':')) return;
    try {
      document.dispatchEvent(new CustomEvent('gemini-office:net-stream', {detail: JSON.stringify(detail)}));
    } catch {}
    if (detail.event === 'end') {
      try { scheduleHiddenFlush(12); } catch {}
    } else if (detail.event === 'start' || detail.event === 'chunk') {
      try { scheduleHiddenResponsesPump(); } catch {}
    }
  }

  function extractUrl(input) {
    try {
      if (typeof input === 'string') return input;
      if (input && typeof input.url === 'string') return input.url;
      if (input && typeof input.href === 'string') return input.href;
      if (input instanceof URL) return input.href;
    } catch {}
    return '';
  }

  // Pillar A1: Passive fetch wrapper — NEVER mutates request/response, NEVER throws into page code.
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    try {
      window.fetch = function geminiOfficeFetchProxy(input, init) {
        const url = extractUrl(input);
        if (!isGenerationRequest(url)) return origFetch.apply(this, arguments);
        const startedAt = Date.now();
        const promise = origFetch.apply(this, arguments);
        try {
          const epoch = activeNetEpoch();
          const streamId = epoch + ':f_' + (++streamSeq);
          const shortUrl = url.slice(0, 240);
          emitNet({event: 'start', transport: 'fetch', streamId, url: shortUrl, at: startedAt});
          if (promise && typeof promise.then === 'function') {
            promise.then(response => {
              try {
                if (activeNetEpoch() !== epoch || !streamId.startsWith(epoch + ':')) return;
                const status = Number(response?.status) || 0;
                const ok = !!response?.ok;
                if (!response || response.bodyUsed || !response.body || typeof response.clone !== 'function') {
                  emitNet({event: 'end', transport: 'fetch', streamId, url: shortUrl, status, ok, bytes: 0, durationMs: Date.now() - startedAt, at: Date.now()});
                  return;
                }
                let cloned;
                try {
                  cloned = response.clone();
                } catch {
                  emitNet({event: 'end', transport: 'fetch', streamId, url: shortUrl, status, ok, bytes: 0, durationMs: Date.now() - startedAt, at: Date.now()});
                  return;
                }
                if (!cloned?.body || typeof cloned.body.getReader !== 'function') {
                  emitNet({event: 'end', transport: 'fetch', streamId, url: shortUrl, status, ok, bytes: 0, durationMs: Date.now() - startedAt, at: Date.now()});
                  return;
                }
                const reader = cloned.body.getReader();
                captureReaders.add(reader);
                let bytes = 0, lastEmit = 0, readErr = null, streamDone = false;
                (async () => {
                  try {
                    while (activeNetEpoch() === epoch) {
                      const step = await reader.read();
                      if (step.done) { streamDone = true; break; }
                      if (activeNetEpoch() !== epoch) break;
                      const len = step.value?.byteLength || step.value?.length || 0;
                      if (!len) continue;
                      bytes += len;
                      const now = Date.now();
                      if (lastEmit === 0 || now - lastEmit >= 250) {
                        lastEmit = now;
                        emitNet({event: 'chunk', transport: 'fetch', streamId, url: shortUrl, status, ok, bytes, durationMs: now - startedAt, at: now});
                      }
                    }
                  } catch (err) {
                    readErr = err;
                  } finally {
                    captureReaders.delete(reader);
                    if (!streamDone || activeNetEpoch() !== epoch) {
                      try { await Promise.race([reader.cancel().catch(() => {}), new Promise(r => setTimeout(r, 100))]); } catch {}
                    }
                    try { reader.releaseLock(); } catch {}
                    const now = Date.now();
                    emitNet({
                      event: 'end',
                      transport: 'fetch',
                      streamId,
                      url: shortUrl,
                      status,
                      ok: ok && !readErr,
                      bytes,
                      durationMs: now - startedAt,
                      at: now,
                      ...(readErr ? {error: String(readErr?.message || readErr).slice(0, 160)} : {})
                    });
                  }
                })();
              } catch {}
            }, err => {
              try {
                const now = Date.now();
                emitNet({
                  event: 'end',
                  transport: 'fetch',
                  streamId,
                  url: shortUrl,
                  status: 0,
                  ok: false,
                  bytes: 0,
                  durationMs: now - startedAt,
                  at: now,
                  error: String(err?.message || err || 'fetch_error').slice(0, 160)
                });
              } catch {}
            });
          }
        } catch {}
        return promise;
      };
    } catch {}
  }

  // Pillar A1: Passive XHR wrapper — observes Gemini RPCs without mutating payloads or throwing.
  if (typeof window.XMLHttpRequest === 'function' && window.XMLHttpRequest.prototype) {
    const proto = window.XMLHttpRequest.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;
    const xhrMeta = new WeakMap();
    if (typeof origOpen === 'function' && typeof origSend === 'function') {
      try {
        proto.open = function geminiOfficeXhrOpen(method, url) {
          try {
            xhrMeta.set(this, {url: extractUrl(url)});
          } catch {}
          return origOpen.apply(this, arguments);
        };
        proto.send = function geminiOfficeXhrSend() {
          try {
            const meta = xhrMeta.get(this);
            const url = meta?.url || '';
            if (isGenerationRequest(url)) {
              const epoch = activeNetEpoch();
              const streamId = epoch + ':x_' + (++streamSeq);
              let startedAt;
              const shortUrl = url.slice(0, 240);
              let ended = false, lastEmit = 0, lastBytes = 0;
              const safeXhrTextLen = () => {
                try {
                  if (!this.responseType || this.responseType === 'text') {
                    return typeof this.responseText === 'string' ? this.responseText.length : 0;
                  }
                } catch {}
                return 0;
              };
              const onProgress = e => {
                if (ended) return;
                try {
                  const loaded = Number(e?.loaded) || safeXhrTextLen() || lastBytes;
                  if (loaded <= lastBytes) return;
                  lastBytes = Math.max(lastBytes, loaded);
                  const now = Date.now();
                  if (lastEmit === 0 || now - lastEmit >= 250) {
                    lastEmit = now;
                    emitNet({event: 'chunk', transport: 'xhr', streamId, url: shortUrl, status: Number(this.status) || 0, ok: this.status >= 200 && this.status < 300, bytes: lastBytes, durationMs: now - startedAt, at: now});
                  }
                } catch {}
              };
              const finish = (errLabel = '') => {
                if (ended) return;
                ended = true;
                try {
                  const status = Number(this.status) || 0;
                  const ok = !errLabel && status >= 200 && status < 300;
                  const bytes = Math.max(lastBytes, safeXhrTextLen());
                  const now = Date.now();
                  emitNet({
                    event: 'end',
                    transport: 'xhr',
                    streamId,
                    url: shortUrl,
                    status,
                    ok,
                    bytes,
                    durationMs: now - startedAt,
                    at: now,
                    ...(errLabel ? {error: errLabel} : {})
                  });
                } catch {}
              };
              this.addEventListener('progress', onProgress);
              this.addEventListener('readystatechange', () => {
                try {
                  if (this.readyState === 3) {
                    const len = safeXhrTextLen();
                    if (len > lastBytes || lastEmit === 0) onProgress({loaded: len});
                  } else if (this.readyState === 4) {
                    queueMicrotask(() => {
                      if (!ended) finish(this.status === 0 ? 'xhr_done_status0' : '');
                    });
                  }
                } catch {}
              });
              this.addEventListener('load', () => finish(''));
              this.addEventListener('error', () => finish('xhr_error'));
              this.addEventListener('abort', () => finish('xhr_abort'));
              this.addEventListener('timeout', () => finish('xhr_timeout'));
              startedAt = Date.now();
              emitNet({event: 'start', transport: 'xhr', streamId, url: shortUrl, at: startedAt});
            }
          } catch {}
          return origSend.apply(this, arguments);
        };
      } catch {}
    }
  }

  // Pillar A2: MAIN-world Composer Bridge — Quill 2 Parchment-safe, strictly single-strategy write
  // (zero replaceChildren() blot corruption, zero synthetic beforeinput + execCommand double-write cascade).
  function normDraft(el) {
    if (!el) return '';
    return String(el.textContent || '').replace(/[\u200B\uFEFF]/g, '').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim();
  }
  function draftMatches(el, expected) {
    const a = normDraft(el).replace(/\s+/g, '');
    const b = String(expected || '').replace(/[\u200B\uFEFF]/g, '').replace(/\u00a0/g, ' ').replace(/\s+/g, '');
    return a === b;
  }
  function isQuillApi(obj) {
    return !!(obj && typeof obj === 'object' && (
      typeof obj.setText === 'function' ||
      (typeof obj.deleteText === 'function' && typeof obj.insertText === 'function')
    ));
  }
  function findParchmentScroll(editor) {
    if (!editor) return null;
    const candidates = [
      editor.__blot?.blot?.scroll,
      editor.__blot?.scroll,
      editor.__blot?.blot,
      editor.firstElementChild?.__blot?.blot?.scroll,
      editor.firstElementChild?.__blot?.scroll
    ];
    for (const c of candidates) {
      if (c && typeof c === 'object' && (c.domNode === editor || typeof c.deleteAt === 'function' || c.quill)) {
        return c;
      }
    }
    return null;
  }
  function findQuillInNgContext(editor) {
    const roots = [
      editor,
      editor.parentElement,
      editor.closest?.(MAIN_DOM_SELECTORS.qlContainer),
      editor.closest?.(MAIN_DOM_SELECTORS.richTextarea),
      editor.closest?.(MAIN_DOM_SELECTORS.textInputField),
      editor.closest?.(MAIN_DOM_SELECTORS.composer)
    ];
    const seen = new WeakSet();
    const scanObj = (obj, depth) => {
      if (!obj || typeof obj !== 'object' || seen.has(obj)) return null;
      if (typeof Node === 'function' && obj instanceof Node) return null;
      if (obj === window || obj === document) return null;
      seen.add(obj);
      if (isQuillApi(obj) && (
        obj.root === editor ||
        obj.scroll?.domNode === editor ||
        typeof obj.getText === 'function' ||
        typeof obj.updateContents === 'function'
      )) {
        return obj;
      }
      if (depth >= 2) return null;
      const priorityKeys = ['quill', 'quillEditor', '_quill', 'editor', 'editorInstance', '_editor', 'instance'];
      for (const k of priorityKeys) {
        try {
          const v = obj[k];
          if (v && typeof v === 'object') {
            const hit = scanObj(v, depth + 1);
            if (hit) return hit;
          }
        } catch {}
      }
      if (depth === 0) {
        let checked = 0;
        for (const k of Object.keys(obj)) {
          if (++checked > 32) break;
          if (priorityKeys.includes(k)) continue;
          try {
            const v = obj[k];
            if (v && typeof v === 'object') {
              const hit = scanObj(v, depth + 1);
              if (hit) return hit;
            }
          } catch {}
        }
      }
      return null;
    };
    for (const node of roots) {
      if (!node) continue;
      const ctx = node.__ngContext__;
      const lView = Array.isArray(ctx) ? ctx : (ctx && Array.isArray(ctx.lView) ? ctx.lView : null);
      if (!lView) continue;
      const limit = Math.min(lView.length, 64);
      for (let i = 0; i < limit; i++) {
        const slot = lView[i];
        if (!slot || typeof slot !== 'object') continue;
        const hit = scanObj(slot, 0);
        if (hit) return hit;
      }
    }
    return null;
  }
  function discoverQuill2(editor) {
    if (!editor) return null;
    // 1a. Quill 2 WeakMap registry (window.Quill.find)
    try {
      const Q = window.Quill;
      if (Q && typeof Q.find === 'function') {
        for (const node of [editor, editor.closest?.(MAIN_DOM_SELECTORS.qlContainer), editor.parentElement]) {
          if (!node) continue;
          const found = Q.find(node, true) || Q.find(node);
          if (isQuillApi(found)) return found;
        }
      }
    } catch {}
    // 1b. Quill 2 Parchment ScrollBlot (editor.__blot?.blot?.scroll)
    try {
      const scroll = findParchmentScroll(editor);
      if (scroll) {
        for (const cand of [scroll.quill, scroll.emitter?.quill, scroll.domNode?.__quill, scroll.domNode?.parentElement?.__quill, scroll]) {
          if (isQuillApi(cand)) return cand;
        }
      }
    } catch {}
    // 1c. Angular Ivy __ngContext__ on <rich-textarea> / .ql-container
    try {
      const ngQuill = findQuillInNgContext(editor);
      if (isQuillApi(ngQuill)) return ngQuill;
    } catch {}
    // 2. Fallback: legacy/mocked __quill property (keeps unit test mocks green)
    try {
      const legacy = editor.__quill || editor.parentElement?.__quill || editor.closest?.(MAIN_DOM_SELECTORS.qlContainer)?.__quill || editor.closest?.(MAIN_DOM_SELECTORS.richTextarea)?.__quill;
      if (isQuillApi(legacy)) return legacy;
    } catch {}
    return null;
  }
  function isLiveQuill2(editor) {
    return !!(editor && (editor.__blot || editor.firstElementChild?.__blot || editor.closest?.(MAIN_DOM_SELECTORS.richTextarea)));
  }
  function selectEditorContents(editor) {
    const sel = window.getSelection?.();
    if (!sel || typeof document.createRange !== 'function') return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }
  function awaitOneTick() {
    return new Promise(resolve => {
      queueMicrotask(() => {
        if (!document.hidden && typeof window.requestAnimationFrame === 'function') {
          let settled = false;
          const finish = () => { if (!settled) { settled = true; resolve(); } };
          window.requestAnimationFrame(finish);
          setTimeout(finish, 32);
        } else if (document.hidden) {
          let settled = false;
          const finish = () => { if (!settled) { settled = true; resolve(); } };
          if (typeof MessageChannel === 'function') {
            try {
              const ch = new MessageChannel();
              ch.port1.onmessage = () => {
                try { ch.port1.close(); ch.port2.close(); } catch {}
                finish();
              };
              ch.port2.postMessage(0);
              setTimeout(finish, 16);
              return;
            } catch {}
          }
          setTimeout(finish, 16);
        } else {
          setTimeout(resolve, 0);
        }
      });
    });
  }

  let mainComposing = null;
  document.addEventListener('compositionstart', event => {
    const editor = currentEditor();
    if (event.isTrusted && editor?.contains(event.target)) mainComposing = editor;
  }, true);
  for (const type of ['compositionend', 'focusout']) {
    document.addEventListener(type, event => {
      if (event.isTrusted && mainComposing?.contains(event.target)) mainComposing = null;
    }, true);
  }
  // Chromium can report an untrusted compositionend after committing IME text.
  // Mirror the isolated world's check before it consumes the next real Enter.
  window.addEventListener?.('keydown', event => {
    if (mainComposing?.contains(event.target) && event.isTrusted && event.isComposing === false &&
        event.key === 'Enter' && event.keyCode === 13 && !event.repeat &&
        !event.shiftKey && !event.altKey) mainComposing = null;
  }, true);

  // Quill paragraphs represent line breaks even when textContent joins them.
  const MAIN_BLOCK_TAGS = 'p,div,li,h1,h2,h3,h4,h5,h6,pre,blockquote';
  const MAIN_CONTAINER_TAGS = 'ul,ol,table,thead,tbody,tfoot,tr,td,th,section,article';
  function exactComposerDraft(editor) {
    if (editor.childNodes.length === 1 && editor.firstChild.nodeName === 'BR') return '';
    const inline = node => {
      if (node.nodeType === 3) return node.nodeValue || '';
      if (node.nodeType !== 1) return '';
      if (node.matches?.('.ql-ui,.ql-cursor')) return '';
      if (node.nodeName === 'BR') return '\n';
      return Array.from(node.childNodes, inline).join('');
    };
    const lines = [];
    let run = '';
    const flush = () => {
      const cleanRun = run.replace(/\uFEFF/g, '');
      if (cleanRun) lines.push(cleanRun);
      run = '';
    };
    const walk = children => {
      for (const node of children) {
        if (node.nodeType === 1 && node.matches?.('.ql-ui,.ql-cursor')) continue;
        if (node.nodeType === 1 && node.matches?.(MAIN_CONTAINER_TAGS)) {
          flush();
          walk(node.childNodes);
        } else if (node.nodeType === 1 && node.matches?.(MAIN_BLOCK_TAGS)) {
          flush();
          lines.push((node.childNodes.length === 1 && node.firstChild.nodeName === 'BR' ? '' : inline(node)).replace(/\uFEFF/g, ''));
        } else {
          run += inline(node);
        }
      }
    };
    walk(editor.childNodes);
    flush();
    return lines.join('\n');
  }

  document.addEventListener('gemini-office:compose-v1', event => {
    let reqId = '';
    const reply = payload => {
      if (payload?.ok) scheduleHiddenFlush(12);
      try {
        document.dispatchEvent(new CustomEvent('gemini-office:compose-ack-v1', {detail: JSON.stringify(payload)}));
      } catch {}
    };
    try {
      const packet = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
      reqId = String(packet?.reqId || '');
      const ownerExtId = typeof packet?.ownerExtId === 'string' ? packet.ownerExtId : '';
      const activeOwner = document.documentElement?.dataset?.goOwnerExtId || '';
      if (ownerExtId && activeOwner && ownerExtId !== activeOwner) {
        if (event.cancelable) event.preventDefault();
        reply({reqId, ok: false, error: 'duplicate_extension_owner'});
        return;
      }
      const route = packet?.route;
      if (route && location.pathname !== route) throw new Error('对话路由已变化');
      const textVal = String(packet?.text ?? '');
      const editor = currentEditor();
      if (!editor) throw new Error('未找到对话输入框');
      // Synchronously claim this write so isolated-world callers never stack a duplicate fallback write.
      if (event.cancelable) event.preventDefault();

      if (packet.requireNotComposing && mainComposing === editor) {
        reply({reqId, ok: false, reason: 'ime_composing'});
        return;
      }
      const normEq = (a, b) => typeof a === 'string' && typeof b === 'string' &&
        a.replace(/\uFEFF/g, '').replace(/\r\n?/g, '\n') === b.replace(/\uFEFF/g, '').replace(/\r\n?/g, '\n');
      if (Object.hasOwn(packet, 'expectedDraft') && !normEq(exactComposerDraft(editor), packet.expectedDraft)) {
        reply({reqId, ok: false, reason: 'draft_mismatch'});
        return;
      }

      // Strategy 1: Direct MAIN-world Quill 2 instance API (Parchment / Quill.find / Angular __ngContext__ -> __quill fallback).
      // Works completely focus-free (zero editor.focus() stealing in unfocused/side-by-side windows).
      const quill = discoverQuill2(editor);
      if (quill) {
        if (typeof quill.setText === 'function') {
          quill.setText(textVal, 'user');
        } else {
          const curLen = typeof quill.getLength === 'function' ? Number(quill.getLength()) || 0 : (normDraft(editor).length + 1);
          if (curLen > 1) quill.deleteText(0, curLen - 1, 'user');
          if (textVal) quill.insertText(0, textVal, 'user');
        }
        const deltaMatches = typeof quill.getText !== 'function' || draftMatches({textContent: quill.getText()}, textVal);
        const matched = draftMatches(editor, textVal) && deltaMatches;
        if (matched) {
          editor.classList.toggle(MAIN_DOM_SELECTORS.qlBlankClass, !textVal.trim());
          editor.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
          editor.dispatchEvent(new Event('change', {bubbles: true}));
        }
        reply({reqId, ok: matched, method: 'quill', len: textVal.length, deltaSynced: typeof quill.getText === 'function'});
        return;
      }

      const liveQuill = isLiveQuill2(editor);
      const focused = typeof document.hasFocus === 'function' ? document.hasFocus() : false;

      // Prefer ScrollBlot writes in both focused and background tabs.
      {
        const scroll = findParchmentScroll(editor);
        if (scroll && typeof scroll.deleteAt === 'function' && typeof scroll.insertAt === 'function' && typeof scroll.length === 'function') {
          try {
            const curLen = Number(scroll.length()) || 0;
            if (curLen > 1) scroll.deleteAt(0, curLen - 1);
            if (textVal) scroll.insertAt(0, textVal);
            scroll.optimize?.();
          } catch {}
          if (draftMatches(editor, textVal)) {
            editor.classList.toggle(MAIN_DOM_SELECTORS.qlBlankClass, !textVal.trim());
            editor.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
            editor.dispatchEvent(new Event('change', {bubbles: true}));
            reply({reqId, ok: true, method: 'parchment', len: textVal.length});
            return;
          }
        }
      }

      // Strategy 2: Focused tab — single selectAll + execCommand('insertText' | 'delete'), NO fallthrough double-write.
      if (focused && typeof document.execCommand === 'function') {
        let cmdOk = false;
        const previousFocus = document.activeElement;
        try {
          editor.focus({preventScroll: true});
          if (!selectEditorContents(editor)) document.execCommand('selectAll', false);
          cmdOk = textVal
            ? document.execCommand('insertText', false, textVal)
            : document.execCommand('delete', false);
        } catch {} finally {
          if (document.activeElement === editor && previousFocus !== editor) {
            previousFocus?.focus?.({preventScroll:true});
            if (document.activeElement === editor) editor.blur();
          }
        }
        const matched = draftMatches(editor, textVal);
        if (cmdOk || matched || liveQuill) {
          if (cmdOk || matched) editor.classList.toggle(MAIN_DOM_SELECTORS.qlBlankClass, !textVal.trim());
          reply({reqId, ok: matched || cmdOk, method: 'execCommand', len: textVal.length});
          return;
        }
      }

      // Strategy 3: Unfocused tab — Parchment-safe clear or single DataTransfer paste awaited 1 microtask/frame.
      // NEVER call editor.replaceChildren() on a live Quill 2 editor, and NEVER fall through to a second write.
      if (!textVal) {
        const scroll = findParchmentScroll(editor);
        if (scroll && typeof scroll.deleteAt === 'function' && typeof scroll.length === 'function') {
          try {
            const curLen = Number(scroll.length()) || 0;
            if (curLen > 1) scroll.deleteAt(0, curLen - 1);
            scroll.optimize?.();
          } catch {}
        } else if (typeof document.execCommand === 'function') {
          try {
            selectEditorContents(editor);
            document.execCommand('delete', false);
          } catch {}
        } else if (!liveQuill) {
          editor.textContent = '';
        }
        editor.classList.toggle(MAIN_DOM_SELECTORS.qlBlankClass, true);
        editor.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
        editor.dispatchEvent(new Event('change', {bubbles: true}));
        reply({reqId, ok: draftMatches(editor, ''), method: 'clear', len: 0});
        return;
      }

      if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function') {
        let ev = null;
        try {
          if (normDraft(editor)) {
            const scroll = findParchmentScroll(editor);
            if (scroll && typeof scroll.deleteAt === 'function' && typeof scroll.length === 'function') {
              const curLen = Number(scroll.length()) || 0;
              if (curLen > 1) scroll.deleteAt(0, curLen - 1);
            }
          }
          selectEditorContents(editor);
          const dt = new DataTransfer();
          dt.setData('text/plain', textVal);
          ev = new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, composed: true, cancelable: true});
          editor.dispatchEvent(ev);
        } catch {}
        if (ev?.defaultPrevented || liveQuill) {
          const finishPaste = () => {
            const matched = draftMatches(editor, textVal);
            if (matched) {
              editor.classList.toggle(MAIN_DOM_SELECTORS.qlBlankClass, !textVal.trim());
              editor.dispatchEvent(new Event('change', {bubbles: true}));
            }
            reply({reqId, ok: matched, method: 'paste', len: textVal.length});
          };
          void awaitOneTick().then(() => {
            if (!draftMatches(editor, textVal) && document.hidden) {
              setTimeout(finishPaste, 16);
              return;
            }
            finishPaste();
          });
          return;
        }
      }

      // Plain non-Quill contenteditable fixture fallback (only when !liveQuill and no paste handler exists).
      if (!liveQuill) {
        editor.textContent = textVal;
        editor.classList.toggle(MAIN_DOM_SELECTORS.qlBlankClass, !textVal.trim());
        editor.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
        editor.dispatchEvent(new Event('change', {bubbles: true}));
        reply({reqId, ok: draftMatches(editor, textVal), method: 'plain', len: textVal.length});
        return;
      }
      reply({reqId, ok: false, method: 'none', error: '未命中可用的 Quill 写入通道'});
    } catch (error) {
      reply({reqId, ok: false, error: String(error?.message || error)});
    }
  });

  // Wave 6A Conflict #2: Focus-free MAIN-world send button / Angular send action + 120ms MutationObserver verification.
  function findComposerSendButton(editor) {
    const scope = editor?.closest?.(MAIN_DOM_SELECTORS.composer) || document.querySelector(MAIN_DOM_SELECTORS.composer) || document;
    for (const sel of MAIN_DOM_SELECTORS.sendButtonCandidates) {
      try {
        const candidates = scope.querySelectorAll(sel);
        for (const btn of candidates) {
          if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
          const lbl = (btn.getAttribute('aria-label') || btn.textContent || '').trim();
          if (/stop|停止|中止/i.test(lbl)) continue;
          return btn;
        }
      } catch {}
    }
    return null;
  }
  function invokeAngularSendAction(editor, sendBtn) {
    const roots = [
      sendBtn,
      sendBtn?.parentElement,
      editor?.closest?.(MAIN_DOM_SELECTORS.composer),
      editor?.closest?.(MAIN_DOM_SELECTORS.richTextarea),
      editor?.parentElement
    ];
    const methodNames = ['sendMessage', 'submitPrompt', 'onSendClick', 'onSubmit', 'handleSend', 'sendPrompt', 'submit'];
    const seen = new WeakSet();
    for (const node of roots) {
      if (!node) continue;
      const ctx = node.__ngContext__;
      const lView = Array.isArray(ctx) ? ctx : (ctx && Array.isArray(ctx.lView) ? ctx.lView : null);
      if (!lView) continue;
      const limit = Math.min(lView.length, 64);
      for (let i = 0; i < limit; i++) {
        const slot = lView[i];
        if (!slot || typeof slot !== 'object' || seen.has(slot)) continue;
        if (typeof Node === 'function' && slot instanceof Node) continue;
        if (slot === window || slot === document) continue;
        seen.add(slot);
        for (const fnName of methodNames) {
          try {
            if (typeof slot[fnName] === 'function') {
              slot[fnName]();
              return fnName;
            }
          } catch {}
        }
      }
    }
    return '';
  }
  document.addEventListener('gemini-office:stop-v1', event => {
    let reqId='', ok=false;
    try {
      const packet=typeof event.detail==='string'?JSON.parse(event.detail):event.detail;
      reqId=String(packet?.reqId||'');
      const owner=document.documentElement.dataset.goOwnerExtId;
      if(!reqId||!owner||packet.route!==location.pathname||packet.ownerExtId!==owner)return;
      const editor=currentEditor();
      const composer=editor?.closest('input-area-v2')||editor?.closest('.input-area');
      const button=[...(composer?.querySelectorAll(DOM.stopButtonBroad)||[])].find(el=>
        !el.closest('[data-go-ui],[hidden],[inert],[aria-hidden="true"]')&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&el.checkVisibility?.()!==false);
      if(!button)return;
      if(event.cancelable)event.preventDefault();
      button.click();
      ok=true;
    }catch{ok=false;}finally{
      document.dispatchEvent(new CustomEvent('gemini-office:stop-ack-v1',{detail:JSON.stringify({reqId,ok})}));
    }
  });
  document.addEventListener('gemini-office:submit-v1', event => {
    let reqId = '';
    const reply = payload => {
      if (payload?.ok) scheduleHiddenFlush(12);
      try {
        document.dispatchEvent(new CustomEvent('gemini-office:submit-ack-v1', {detail: JSON.stringify(payload)}));
      } catch {}
    };
    try {
      const packet = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
      reqId = String(packet?.reqId || '');
      const ownerExtId = typeof packet?.ownerExtId === 'string' ? packet.ownerExtId : '';
      const activeOwner = document.documentElement?.dataset?.goOwnerExtId || '';
      if (ownerExtId && activeOwner && ownerExtId !== activeOwner) {
        if (event.cancelable) event.preventDefault();
        reply({reqId, ok: false, error: 'duplicate_extension_owner'});
        return;
      }
      const route = packet?.route;
      if (route && location.pathname !== route) throw new Error('对话路由已变化');
      const editor = currentEditor();
      if (!editor) throw new Error('未找到对话输入框');
      if (event.cancelable) event.preventDefault();
      const beforeQueries = document.querySelectorAll(MAIN_DOM_SELECTORS.userQuery).length;
      const beforeDraft = normDraft(editor);
      const sendBtn = findComposerSendButton(editor);
      let method = '';
      if (sendBtn) {
        method = 'send_button';
        try { sendBtn.click(); } catch {}
      }
      const didTrigger = () => {
        if (document.querySelectorAll(MAIN_DOM_SELECTORS.userQuery).length > beforeQueries) return true;
        if (beforeDraft && !normDraft(editor)) return true;
        if (document.querySelector(MAIN_DOM_SELECTORS.stopButtonBroad)) return true;
        return false;
      };
      if (didTrigger()) {
        reply({reqId, ok: true, method: method || 'send_button', verified: true});
        return;
      }
      const ngMethod = invokeAngularSendAction(editor, sendBtn);
      if (ngMethod) method = method ? (method + '+ng:' + ngMethod) : ('ng:' + ngMethod);
      if (didTrigger()) {
        reply({reqId, ok: true, method: method || 'ng_send', verified: true});
        return;
      }
      if (typeof MutationObserver === 'function') {
        let settled = false;
        let obs = null;
        let timer = null;
        const finish = verified => {
          if (settled) return;
          settled = true;
          if (timer !== null) { clearTimeout(timer); timer = null; }
          if (obs) { try { obs.disconnect(); } catch {} obs = null; }
          reply({reqId, ok: Boolean(verified || method), method: method || 'none', verified: Boolean(verified)});
        };
        try {
          obs = new MutationObserver(() => {
            if (didTrigger()) finish(true);
          });
          const targetRoot = editor.closest?.(MAIN_DOM_SELECTORS.composer) || editor;
          obs.observe(targetRoot, {subtree: true, childList: true, characterData: true, attributes: true});
          const historyRoot = document.querySelector(MAIN_DOM_SELECTORS.chatWindowOrMain) || document.body;
          if (historyRoot && historyRoot !== targetRoot) {
            obs.observe(historyRoot, {subtree: true, childList: true});
          }
        } catch {
          obs = null;
        }
        scheduleHiddenFlush(6);
        timer = setTimeout(() => finish(didTrigger()), 120);
        return;
      }
      reply({reqId, ok: Boolean(method), method: method || 'none', verified: didTrigger()});
    } catch (error) {
      reply({reqId, ok: false, error: String(error?.message || error)});
    }
  });

  // A listener can queue a FileList without cancelling the paste or drop event.
  // Observe only our synthetic transfer during dispatch, and return the original native lists.
  function offerFileEvent(target,event,transfer) {
    let inspected=false;
    const saved=new Map();
    try {
      for(const key of ['files','items']){
        const descriptor=Object.getOwnPropertyDescriptor(transfer,key);
        if(descriptor&&!descriptor.configurable)continue;
        const list=transfer[key];
        if(!list)continue;
        try{
          Object.defineProperty(transfer,key,{configurable:true,get(){inspected=true;return list;}});
          saved.set(key,descriptor);
        }catch{}
      }
      const handled=!target.dispatchEvent(event);
      return {handled,inspected};
    }finally{
      for(const [key,descriptor] of saved){
        if(descriptor)Object.defineProperty(transfer,key,descriptor);
        else delete transfer[key];
      }
    }
  }
  const binaryType='application/x-gemini-office-attachments';
  document.addEventListener('gemini-office:binary-attach-ready',event=>event.preventDefault());
  function attachFiles(event) {
    let id;
    try {
      const binary=event.type==='gemini-office:attach-files-v3';
      const packet=JSON.parse(binary?event.clipboardData.getData(binaryType):event.detail);
      const {method,route}=packet, images=packet.images || [packet.image];
      id=images[0]?.id;
      if (location.pathname!==route || !Array.isArray(images) || !images.length || images.length>10)
        throw new Error('图片或对话标识无效');
      const supplied=binary?event.clipboardData.files:null;
      if(binary && supplied.length!==images.length)throw Error('附件数量与本轮不符');
      const transfer = new DataTransfer();
      const names=[];
      let handled=false,inspected=false;
      for (const [index,image] of images.entries()) {
        const screenshot=Object.hasOwn(mimeExtensions,image.mime);
        const mediaType=/^(?:audio\/[a-z0-9][a-z0-9.+_-]{0,99}|video\/(?:mp4|webm|quicktime|x-matroska)|text\/(?:plain|csv)|application\/(?:pdf|zip|vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)))$/;
        if (!/^[a-f0-9-]{36}$/.test(image.id) || (!screenshot && (!binary || !mediaType.test(image.mime))) ||
            !Number.isSafeInteger(image.bytes) || image.bytes<1 || image.bytes>(screenshot?4194304:50*1024*1024) ||
            (!binary && (typeof image.data!=='string'||image.data.length>5592408)))
          throw new Error('附件格式无效');
        const name=screenshot?'gemini-screen-'+image.id+'.'+mimeExtensions[image.mime]:image.name;
        if(typeof name!=='string' || !name || name.length>255 || /[\\/:*?"<>|\x00-\x1f\x7f]/.test(name))
          throw new Error('附件名称无效');
        const file=binary?supplied[index]:getMainImageFile(image).file;
        if(file.name!==name || file.type!==image.mime || file.size!==image.bytes)throw Error('原附件与本轮描述不符');
        names.push(name);transfer.items.add(file);
      }
      if (method === 'input') {
        const input = document.querySelector('input[type=file][data-gemini-office-upload="' + id + '"]');
        if (!input || input.disabled || input.hasAttribute('webkitdirectory') || images.length>1 && !input.multiple)
          throw new Error('本地文件上传控件已变化');
        input.files = transfer.files;
        if (input.files?.length!==images.length || names.some((name,i)=>input.files[i].name!==name || input.files[i].size!==images[i].bytes))
          throw Error('原生图片控件没有接受所选文件');
        const originalEditor=currentEditor();
        input.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
        if (input.isConnected===false || input.disabled || location.pathname!==route || currentEditor()!==originalEditor) {
          input.value='';
          throw Error('原对话的文件上传控件已变化');
        }
        input.dispatchEvent(new Event('change', {bubbles: true, composed: true}));
        handled=true;
      } else if (method === 'drop') {
        const editor=currentEditor();
        const composer=editor?.closest(DOM.composer);
        const zone=editor?.closest(DOM.dropZone) || composer?.querySelector(DOM.dropZone) || composer || editor;
        if (!zone) throw Error('原对话的投放区域已变化');
        for (const type of ['dragenter','dragover','drop']) {
          if (zone.isConnected===false || location.pathname!==route || currentEditor()!==editor)
            throw Error('原对话的投放区域已变化');
          const event=new DragEvent(type,{dataTransfer:transfer,bubbles:true,composed:true,cancelable:true});
          if(type==='drop')({handled,inspected}=offerFileEvent(zone,event,event.dataTransfer||transfer));
          else zone.dispatchEvent(event);
        }
      } else if (method === 'paste') {
        const editor = currentEditor();
        if (!editor) throw new Error('未找到对话输入框');
        let evt;
        try {
          evt=new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,composed:true,cancelable:true});
        } catch {
          evt=new Event('paste',{bubbles:true,composed:true,cancelable:true});
        }
        if (!evt.clipboardData || !evt.clipboardData.files?.length) {
          try { Object.defineProperty(evt,'clipboardData',{value:transfer}); } catch {}
        }
        const media=images.some(image=>!Object.hasOwn(mimeExtensions,image.mime));
        const zone=media && (editor.closest(DOM.dropZone) || editor.closest(DOM.composer)?.querySelector(DOM.dropZone));
        ({handled,inspected}=offerFileEvent(zone || editor,evt,evt.clipboardData||transfer));
      } else throw new Error('未知的图片上传方式');
      scheduleHiddenFlush(12);
      acknowledge(id, true, undefined, handled, inspected);
    } catch (error) { acknowledge(id, false, error.message); }
  }
  document.addEventListener('gemini-office:attach-v2',attachFiles);
  document.addEventListener('gemini-office:attach-files-v3',attachFiles);
  function acknowledge(id, ok, error, handled=false, inspected=false) {
    document.dispatchEvent(new CustomEvent('gemini-office:attach-ack-v2', {detail: JSON.stringify({id, ok, error, handled, inspected})}));
  }
})();
