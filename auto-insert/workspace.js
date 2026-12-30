// Shared by this extension's content scripts in their isolated world.
(() => {
  'use strict';
  // The worker can verify this document's current route from the first native state request onward.
  let onWorkspaceChangedEvent=null;
  globalThis.chrome?.runtime?.onMessage?.addListener((message,sender,reply)=>{
    if(message?.type==='gemini-office:window-route' && sender.id===chrome.runtime.id && !sender.tab)
      reply({route:location.pathname});
    else if(message?.type==='gemini-office:workspace-changed' && sender.id===chrome.runtime.id && !sender.tab)
      onWorkspaceChangedEvent?.(message);
  });
  // A4-2 / Wave 6D (S8-08): Single source of truth for Gemini DOM selectors across all content scripts (loaded 1st in ISOLATED world).
  const hostStopButton='button:is([aria-label*="Stop" i],[aria-label*="停止"],[data-test-id="stop-button"],.send-button.stop,:has(mat-icon[fonticon="stop"])):not([data-go-ui]):not([data-go-ui] *)';
  const DOM_SELECTORS = {
    // Composer & input controls
    editor: '.ql-editor[contenteditable="true"],rich-textarea [role="textbox"][contenteditable="true"],:is(input-area-v2,input-area-v3,.input-area,[data-node-type="input-area"]) [contenteditable="true"]',
    qlEditor: '.ql-editor',
    qlEditorClass: 'ql-editor',
    qlContainer: '.ql-container',
    qlBlankClass: 'ql-blank',
    richTextarea: 'rich-textarea',
    textInputField: '.text-input-field',
    inputArea: 'input-area-v2',
    inputAreaClass: 'input-area',
    composerPrimary: 'input-area-v2',
    composer: 'input-area-v2,input-area-v3,.input-area,[data-node-type="input-area"]',
    composerArea: 'input-area-v2,input-area-v3,.input-area,[data-node-type="input-area"]',
    composerFocusTarget: '.ql-editor[contenteditable="true"],rich-textarea [role="textbox"][contenteditable="true"],input-area-v2,input-area-v3,.input-area,[data-node-type="input-area"]',
    composerBusy: 'input-area-v2 [aria-busy=true],input-area-v3 [aria-busy=true],.input-area [aria-busy=true]',
    editorExclude: '.ql-editor,rich-textarea,[contenteditable="true"]',
    dropZone: '[xapfileselectordropzone]',
    uploaderHost: 'uploader,images-files-uploader,[xapfileselectordropzone],hidden-local-file-upload-button',
    uploaderTag: 'uploader,images-files-uploader',
    sendButton: 'button:is([aria-label="发送"],[aria-label="发送消息"],[aria-label*="发送提示"],[aria-label*="发送提问"],[aria-label="提交"],[aria-label="Send" i],[aria-label="Send message" i],[aria-label*="Send prompt" i],[data-test-id="send-button"],[mattooltip="发送"],[mattooltip*="发送消息"],[mattooltip*="发送提示"],[mattooltip="Send" i],[mattooltip*="Send message" i],[mattooltip*="Send prompt" i],.send-button,:has(mat-icon[fonticon="send"]),:has([data-mat-icon-name="send"])):not(.stop):not([aria-label*="Stop" i]):not([aria-label*="停止"]):not([aria-label*="反馈"]):not([aria-label*="feedback" i]):not([data-go-ui]):not([data-go-ui] *)',
    stopButton: hostStopButton,
    stopButtonBroad: hostStopButton,
    retryButton: 'button[aria-label*="Retry" i],button[aria-label*="Regenerate" i],button[aria-label*="Try again" i],button[aria-label*="重试"],button[aria-label*="重新生成"]',
    modeMenuButton: 'button[data-test-id="bard-mode-menu-button"],[data-test-id="bard-mode-menu-button"] button,[data-test-id="bard-mode-menu-button"]',
    modePickerAnchor: 'bard-mode-switcher,model-picker,input-area-v2,.input-area,header,top-bar-actions,[class*="mode-switcher" i],[class*="model-picker" i]',
    responseActions: 'message-actions,message-actions button[aria-label*="Copy" i],message-actions button[aria-label*="复制"]',
    messageActions: 'message-actions',
    // Attachments & previews
    attachmentLeaf: '.file-preview-chip,user-query-file-preview,gem-media-attachment',
    attachmentRaw: '.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container',
    attachmentContainer: '.file-preview-container',
    attachmentContainerMedia: 'img,video,canvas,a,button,[role="button"],[aria-label],[title]',
    attachmentChipSimple: '.file-preview-chip',
    userQueryFilePreview: 'user-query-file-preview',
    attachmentMediaLeaf: 'gem-media-attachment,.file-preview-chip',
    attachmentCarousel: '.file-preview-container,user-query-file-carousel',
    attachmentHost: 'user-query-file-preview,gem-media-attachment,.file-preview-chip,.file-preview-container,user-query-file-carousel',
    attachmentExtra: '[data-test-id*="file-preview"],[aria-label*="Remove file" i]',
    attachmentDraftInComposer: '.input-area user-query-file-preview,.input-area .file-preview-chip',
    attachmentChip: '.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container:has(img,video,canvas,a,button,[role="button"],[aria-label],[title])',
    attachmentAny: '.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container:has(img,video,canvas,a,button,[role="button"],[aria-label],[title]),[data-test-id*="file-preview"],[aria-label*="Remove file" i]',
    attachmentLoading: '[role="progressbar"],mat-progress-spinner,.uploading,[aria-busy="true"],[aria-label="正在加载图片"],[aria-label="Loading image" i]',
    postedPreviewImg: 'img.preview-image,img[data-test-id*="image" i],img[alt*="上传"],img[alt*="pload"],img[alt*="preview" i],img[alt*="预览"],img[class*="image"]',
    uploadMenuOpen: 'button[aria-label="上传和工具"],button[aria-label="Open upload file menu" i],button[aria-label="Add files" i],button[aria-label="Uploads and tools" i]',
    chipRemoveButton: 'button[aria-label*="Remove" i],button[aria-label*="Delete" i],button[aria-label*="移除"],button[aria-label*="删除"],button[aria-label*="取消"],button[aria-label*="关闭"],button[data-test-id*="remove" i],button.remove-button,button.close-button',
    // Transcript, bubbles & responses
    conversationRow: '.conversation-container',
    conversationContainer: '.conversation-container',
    chatWindow: 'chat-window',
    chatWindowOrMain: 'chat-window,main',
    chatHistory: 'infinite-scroller.chat-history,.chat-history',
    chatHistoryContainer: '#chat-history, chat-history, infinite-scroller[data-test-id="chat-history-container"], main',
    userQuery: 'user-query',
    queryText: '.query-text',
    queryTextAny: '.query-text,[data-test-id="query-text"]',
    queryTextLine: '.query-text-line',
    queryContent: '.query-content',
    queryContentOrText: '.query-content,.query-text',
    systemMessageContent: '.system-message-content',
    queryBodyAny: '.system-message-content,.query-content,.function-result-content,.query-text',
    modelResponse: 'model-response',
    messageContent: 'message-content',
    markdown: '.markdown',
    responseMarkdown: 'message-content .markdown',
    responseMarkdownAny: 'message-content .markdown,.markdown,message-content:not(:has(.markdown))',
    responseResultPanel: 'model-response .function-results-panel[data-call-id]',
    modelThoughts: 'model-thoughts',
    thoughts: 'model-thoughts,thoughts-panel,thinking-panel,thinking-overlay,.thoughts-container,[data-test-id="model-thoughts"]',
    canvasResponse: 'immersive-entry-chip,code-immersive-panel,canvas-container,artifact-card,response-container-content .immersive-editor,[data-test-id*="immersive" i],[data-test-id*="canvas" i],[data-test-id*="artifact" i]',
    canvasPanel: 'code-immersive-panel,canvas-container,.immersive-editor',
    // Sidebar & navigation
    sidenav: 'bard-sidenav',
    sidenavLayout: 'bard-sidenav-container > bard-sidenav, bard-sidenav',
    sidenavChatLinks: 'bard-sidenav a[href*="/app/"], bard-sidenav a[href*="/gem/"], nav a[href*="/app/"], nav a[href*="/gem/"]',
    chatNavLinks: 'a[href*="/app/"],a[href*="/gem/"]',
    // Extension-owned UI marker
    ownUi: '[data-go-ui]'
  };
  const SELECTOR_OVERRIDE_KEY = 'go-dom-selector-overrides-v1';
  function readSelectorOverrides() {
    try {
      if (typeof localStorage === 'undefined') return {};
      const raw = localStorage.getItem(SELECTOR_OVERRIDE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const clean = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof k === 'string' && typeof v === 'string' && v.trim() && Object.hasOwn(DOM_SELECTORS, k)) {
          clean[k] = v.trim();
        }
      }
      return clean;
    } catch {
      return {};
    }
  }
  const activeSelectorOverrides = readSelectorOverrides();
  Object.assign(DOM_SELECTORS, activeSelectorOverrides);
  function setSelectorOverrides(map = {}) {
    const clean = {};
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [k, v] of Object.entries(map)) {
        if (typeof k === 'string' && typeof v === 'string' && v.trim() && Object.hasOwn(DOM_SELECTORS, k)) {
          clean[k] = v.trim();
          DOM_SELECTORS[k] = v.trim();
        }
      }
    }
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(SELECTOR_OVERRIDE_KEY, JSON.stringify(clean));
    } catch {}
    return clean;
  }
  const sel = (key, fallback = '') => (typeof key === 'string' && typeof DOM_SELECTORS[key] === 'string')
    ? DOM_SELECTORS[key]
    : (typeof fallback === 'string' && fallback ? fallback : (typeof key === 'string' ? key : ''));
  const resolveQueryArgs = (rootOrKey, maybeKey, maybeFallback) => {
    if (typeof rootOrKey === 'string') {
      return { root: typeof document !== 'undefined' ? document : null, selector: sel(rootOrKey, maybeKey) };
    }
    return { root: rootOrKey || (typeof document !== 'undefined' ? document : null), selector: sel(maybeKey, maybeFallback) };
  };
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
  const DOM = Object.freeze({
    ...DOM_SELECTORS,
    currentEditor,
    sel,
    q(rootOrKey, key, fallback = '') {
      const { root, selector } = resolveQueryArgs(rootOrKey, key, fallback);
      if (!root || !selector || typeof root.querySelector !== 'function') return null;
      try { return root.querySelector(selector); } catch { return null; }
    },
    qa(rootOrKey, key, fallback = '') {
      const { root, selector } = resolveQueryArgs(rootOrKey, key, fallback);
      if (!root || !selector || typeof root.querySelectorAll !== 'function') return [];
      try { return [...root.querySelectorAll(selector)]; } catch { return []; }
    },
    matches(el, key, fallback = '') {
      if (!el || typeof el.matches !== 'function') return false;
      const selector = sel(key, fallback);
      if (!selector) return false;
      try { return el.matches(selector); } catch { return false; }
    },
    closest(el, key, fallback = '') {
      if (!el || typeof el.closest !== 'function') return null;
      const selector = sel(key, fallback);
      if (!selector) return null;
      try { return el.closest(selector); } catch { return null; }
    }
  });
  const LEAF_ATTACHMENT_SELECTOR = DOM.attachmentLeaf;
  const RAW_ATTACHMENT_SELECTOR = DOM.attachmentRaw;
  const CONTAINER_MEDIA_SELECTOR = DOM.attachmentContainerMedia;
  function isNodeVisible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (el.hidden || el.getAttribute?.('aria-hidden') === 'true') return false;
    if (el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
    if (el.closest?.('[hidden],[aria-hidden="true"],' + DOM.ownUi)) return false;
    return typeof el.checkVisibility === 'function' ? el.checkVisibility() : true;
  }
  function hasContainerAttachmentContent(el) {
    if (!el || el.nodeType !== 1) return false;
    for (const child of el.querySelectorAll(CONTAINER_MEDIA_SELECTOR)) {
      if (isNodeVisible(child)) return true;
    }
    return !!(el.textContent || '').trim();
  }
  function isRealAttachmentChip(el) {
    if (!isNodeVisible(el)) return false;
    if (el.matches?.(DOM.attachmentContainer)) {
      for (const child of el.querySelectorAll(LEAF_ATTACHMENT_SELECTOR)) {
        if (isNodeVisible(child)) return false;
      }
      return hasContainerAttachmentContent(el);
    }
    return true;
  }
  function findAttachmentChips(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const nodes = [...root.querySelectorAll(RAW_ATTACHMENT_SELECTOR)].filter(isRealAttachmentChip);
    return nodes.filter(el => !nodes.some(other => other !== el && el.contains(other)));
  }
  globalThis.GeminiOfficeDOM = DOM;
  const DOM_CRITICAL_KEYS = ['editor', 'composer', 'chatWindowOrMain'];
  const DOM_INTERACTIVE_KEYS = ['sendButton', 'stopButton', 'retryButton', 'modeMenuButton'];
  function checkSelectorHealth(root = document) {
    if (!root || typeof root.querySelector !== 'function') {
      return { ok: false, checkedAt: Date.now(), missingCritical: [...DOM_CRITICAL_KEYS], missingInteractive: [], found: {} };
    }
    const found = {};
    const missingCritical = [];
    const missingInteractive = [];
    for (const key of DOM_CRITICAL_KEYS) {
      const hit = !!DOM.q(root, key);
      found[key] = hit;
      if (!hit) missingCritical.push(key);
    }
    for (const key of DOM_INTERACTIVE_KEYS) {
      const hit = !!DOM.q(root, key);
      found[key] = hit;
      if (!hit) missingInteractive.push(key);
    }
    return {
      ok: missingCritical.length === 0,
      checkedAt: Date.now(),
      missingCritical,
      missingInteractive,
      found
    };
  }
  const syncMainSelectors = () => {
    try {
      document.dispatchEvent(new CustomEvent('gemini-office:dom-selectors', { detail: JSON.stringify(DOM) }));
    } catch {}
  };
  document.addEventListener('gemini-office:dom-selectors-ready', syncMainSelectors);
  syncMainSelectors();

  // A4-2: Shared bounded LRU base64 decode & image dimension cache (eliminates 3x sync atob() on main thread).
  const IMAGE_CACHE_MAX = 16;
  const imageDecodeCache = new Map();
  function decodeBase64(b64) {
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
    const bin = atob(b64);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function imageCacheKey(img) {
    if (!img || typeof img !== 'object') return '';
    if (typeof img.sha256 === 'string' && img.sha256) return 'sha:' + img.sha256;
    const dLen = typeof img.data === 'string' ? img.data.length : 0;
    return [img.id || '', img.bytes || 0, img.mime || '', dLen].join('|');
  }
  function touchImageEntry(key, entry) {
    imageDecodeCache.delete(key);
    imageDecodeCache.set(key, entry);
    while (imageDecodeCache.size > IMAGE_CACHE_MAX) {
      imageDecodeCache.delete(imageDecodeCache.keys().next().value);
    }
    return entry;
  }
  const isByteArray = v => v instanceof Uint8Array || (ArrayBuffer.isView(v) && v.BYTES_PER_ELEMENT === 1);
  function matchesCachedData(entry, img) {
    if (!entry || !img) return false;
    if (typeof img.data !== 'string') {
      return !entry.sha256 || !img.sha256 || entry.sha256 === img.sha256;
    }
    return entry.data === img.data;
  }
  function parseHeaderDimsFromBytes(hdr, mime) {
    if (!hdr || hdr.length < 24) return null;
    if (mime === 'image/png' || (hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[2] === 0x4E && hdr[3] === 0x47)) {
      if (hdr.length >= 24 && hdr[12] === 0x49 && hdr[13] === 0x48 && hdr[14] === 0x44 && hdr[15] === 0x52) {
        const view = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
        const w = view.getUint32(16), h = view.getUint32(20);
        if (w > 0 && h > 0 && w <= 65536 && h <= 65536) return { w, h };
      }
      return null;
    }
    if ((mime === 'image/webp' || (hdr[0] === 0x52 && hdr[1] === 0x49 && hdr[2] === 0x46 && hdr[3] === 0x46)) &&
        hdr.length >= 30 && hdr[8] === 0x57 && hdr[9] === 0x45 && hdr[10] === 0x42 && hdr[11] === 0x50) {
      const c0 = hdr[12], c1 = hdr[13], c2 = hdr[14], c3 = hdr[15];
      if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) { // VP8X
        const w = 1 + (hdr[24] | (hdr[25] << 8) | (hdr[26] << 16));
        const h = 1 + (hdr[27] | (hdr[28] << 8) | (hdr[29] << 16));
        if (w > 0 && h > 0 && w <= 65536 && h <= 65536) return { w, h };
      } else if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4C && hdr[20] === 0x2F) { // VP8L
        const b0 = hdr[21], b1 = hdr[22], b2 = hdr[23], b3 = hdr[24];
        const w = 1 + (((b1 & 0x3F) << 8) | b0);
        const h = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6));
        if (w > 0 && h > 0 && w <= 65536 && h <= 65536) return { w, h };
      } else if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20 &&
          hdr[23] === 0x9D && hdr[24] === 0x01 && hdr[25] === 0x2A) { // VP8
        const w = (hdr[26] | (hdr[27] << 8)) & 0x3FFF;
        const h = (hdr[28] | (hdr[29] << 8)) & 0x3FFF;
        if (w > 0 && h > 0 && w <= 65536 && h <= 65536) return { w, h };
      }
    }
    return null;
  }
  function parseHeaderDims(img) {
    if (!img || typeof img.data !== 'string' || img.data.length < 32) return null;
    if (img.mime !== 'image/png' && img.mime !== 'image/webp') return null;
    try {
      const sliceLen = img.mime === 'image/png' ? 36 : 44;
      const chunk = img.data.slice(0, Math.min(img.data.length, sliceLen));
      const aligned = chunk.slice(0, chunk.length - (chunk.length % 4));
      if (aligned.length < 32) return null;
      return parseHeaderDimsFromBytes(decodeBase64(aligned), img.mime);
    } catch { return null; }
  }
  const imageCacheApi = Object.freeze({
    decodeBase64,
    put(img, bytes, extra = {}) {
      const key = typeof img === 'string' ? img : imageCacheKey(img);
      if (!key || !isByteArray(bytes)) return null;
      const cached = imageDecodeCache.get(key);
      const existing = matchesCachedData(cached,img) ? cached : null;
      const dims = extra.dims ||
        (Number.isFinite(extra.width) && extra.width > 0 && Number.isFinite(extra.height) && extra.height > 0 ? { w: extra.width, h: extra.height } : null) ||
        (typeof img === 'object' && Number.isFinite(img?.preview_width) && img.preview_width > 0 && Number.isFinite(img?.preview_height) && img.preview_height > 0 ? { w: img.preview_width, h: img.preview_height } : null) ||
        existing?.dims || parseHeaderDimsFromBytes(bytes, extra.mime || img?.mime || '');
      const entry = {
        bytes,
        dims: dims || null,
        sha256: extra.sha256 || img?.sha256 || existing?.sha256 || '',
        mime: extra.mime || img?.mime || existing?.mime || '',
        data: typeof img?.data === 'string' ? img.data : existing?.data
      };
      return touchImageEntry(key, entry);
    },
    getBytes(img) {
      if (!img) return null;
      if (isByteArray(img._bytes) && (!img.bytes || img._bytes.length === img.bytes)) return img._bytes;
      const key = imageCacheKey(img);
      const hit = key ? imageDecodeCache.get(key) : null;
      if (hit?.bytes && matchesCachedData(hit, img)) {
        touchImageEntry(key, hit);
        return hit.bytes;
      }
      if (typeof img.data !== 'string') return null;
      const bytes = decodeBase64(img.data);
      if (key) this.put(img, bytes);
      return bytes;
    },
    async getDimensions(img) {
      if (!img) return null;
      if (Number.isFinite(img.preview_width) && img.preview_width > 0 &&
          Number.isFinite(img.preview_height) && img.preview_height > 0) {
        return { w: img.preview_width, h: img.preview_height };
      }
      const key = imageCacheKey(img);
      const cached = key ? imageDecodeCache.get(key) : null;
      const hit = matchesCachedData(cached,img) ? cached : null;
      if (hit?.dims) {
        touchImageEntry(key, hit);
        return hit.dims;
      }
      const fromHdr = hit?.bytes ? parseHeaderDimsFromBytes(hit.bytes, img.mime) : parseHeaderDims(img);
      if (fromHdr) {
        if (hit) hit.dims = fromHdr;
        else if (key && typeof img.data === 'string') {
          touchImageEntry(key, {
            bytes: null,
            dims: fromHdr,
            sha256: img.sha256 || '',
            mime: img.mime || '',
            data: img.data
          });
        }
        return fromHdr;
      }
      try {
        if (typeof createImageBitmap === 'function' && (hit?.bytes || img.data)) {
          const bytes = this.getBytes(img);
          if (!bytes) return null;
          const bmp = await createImageBitmap(new Blob([bytes], { type: img.mime }));
          try {
            const dims = { w: bmp.width, h: bmp.height };
            if (key) {
              const cur = imageDecodeCache.get(key);
              if (cur) cur.dims = dims;
            }
            return dims;
          } finally { bmp.close(); }
        }
      } catch {}
      return null;
    },
    evict(imgOrKey) {
      const key = typeof imgOrKey === 'string' ? imgOrKey : imageCacheKey(imgOrKey);
      if (key) imageDecodeCache.delete(key);
    },
    clear() { imageDecodeCache.clear(); }
  });
  globalThis.GeminiOfficeImageCache = imageCacheApi;

  const prefix = 'gemini-office:';
  const draftKey='gemini-office:selected-draft-project';
  const draftSessionKey='gemini-office:draft-session-token';
  const start = '【本地工作上下文】';
  const end = '【工作上下文结束】';
  const format = '最终给用户的答复用单独一行【答复】开头。需要用户决定时用单独一行【请确认】开头。工具调用沿用原格式。';
  const routeVersion=globalThis.chrome?.runtime?.getManifest?.().version || '1.28.11';
  const showVersion=()=>{document.documentElement.dataset.geminiOfficeCompanionVersion=routeVersion;};
  if(document.documentElement) showVersion();
  else document.addEventListener('DOMContentLoaded',showVersion,{once:true});
  const commonRoutes = '处理本机任务时，目录中已有参数示例的工具可直接调用。只有参数不清楚才用 office.tool_help，拿到定义后继续执行实际操作，按回执回答。每次收到回执，按原指令继续操作到目标端结果可核实。原指令要求核验时，直接读取已生成的成品或页面结果，沿用已有操作记录，避免重复提交或导出。独立读取可以同轮发起。多份源码用 office.code_context 的 paths；运行本地项目命令用 office.code_exec。办公脚本用 office.python_script。工作网页可用 office.browser 的 open、snapshot、act。输出本轮全部工具调用后，在代码块外单独一行写【本轮工具已就绪】，结束本轮并等待回执。只读回执支持 result_view 时可传 {"find":"关键词"} 取命中位置。';
  const fileRoutes = '下载和桌面可用 downloads:子目录/文件名、desktop:文件名。微信文件用 office.recent_files 的 location="wechat"。旧 XLS、DOC 和多文件用 office.inspect_many，按编号传 find_id，找原文传 find_text。图片用 office.inspect 直接看图，扫描件转文字传 ocr:true，按 text_continuations 续读。只查合计或跨表差异用 office.query 的 sources、queries，直接回读 rows。生成报表用 office.deliver 的 engine="duckdb"。';
  const groupedRoute = '单份表保留全部明细，按一列分组并合计一列时，文件和列名已明确就直接调用 office.deliver，参数 {"job_id":"任务名","summary":{"path":"downloads:实际文件.csv","group_by":"原分组列名","sum":"原数值列名","filename":"成品.xlsx"}}。用户点名项目目录时传 project_root，成品目录由工具创建。回执 files 的 path 和 group_summary 是已回读的成品和合计，可直接交付。缺少列名时先读表头；有筛选、指定只留部分列或多项计算等要求时用完整报表参数。';
  const officeRoutes = 'office.browser 的 tabs 列工作页，用户点名日常已打开的地址可用 surface:daily、attach 和完整 url 绑定，重复地址再加 tab_id。snapshot 读 main_text 和控件，长文按 next_text_offset 续读。act 用原 ref 与稳定 request_id，可滚动、搜索回车，include_snapshot 读新控件。用 wait 核对结果。network 在查询前开始观察，按响应 id 取 JSON。工作页导出在同批 steps 内对当前快照的导出按钮 click 一次，紧跟 wait_download，读取本次文件的路径、字节数和 SHA-256。用稳定 request_id 查询已经发出的操作。上传成品用 upload 的 artifact:{job_id,filename}。核对单据和批量业务用 office.browser_workflow，传 source_url、key、value 或 values，可带 joins 和 draft，按 completed、failed、remaining 接续。';
  function wantsBrowserWorkflow(task) {
    const records=/订单|单据|单号|order number|order id/.test(task);
    const webTable=/业务页|登录页|网页|浏览器|browser|webpage/.test(task) && /查表|表格|清单|填表|回填|草稿|table|form/.test(task);
    return task.includes('office.browser_workflow') || /网页|网站|工作页|业务页|报表页|报销单|工单|请假申请|采购申请/.test(task) && /搜索|筛选|翻页|导出|上传|接口响应|登录标签|页签|排序|展开|草稿|提交|送审|送财务复核/.test(task) ||
      (records || webTable) && /核对|校验|联查|查表|查单|查找|查询|填表|回填|对账|reconcil|look ?up|verify/.test(task);
  }
  function wantsCode(task) {
    return /编程|源码|代码|仓库|重构|单元测试|集成测试|构建项目|编译|修.{0,6}bug|跑.{0,4}测试|单测|类型检查|堆栈|\b(?:repo(?:sitory)?|refactor(?:ing)?|debug(?:ging)?|unit tests?|npm|pytest|typecheck|lint|git diff|source code)\b|\.(?:py|[mc]?[jt]sx?|cs|go|rs|cpp)\b/i.test(task) ||
      /(?:编写|写|开发|实现|调试|修复|分析|运行|排查|优化).{0,20}(?:程序|脚本|函数|接口|组件|后端服务|网页游戏|命令行工具)|\b(?:python|javascript|typescript|node|rust|go|java)\s+(?:scripts?|projects?|modules?|functions?|tests?)\b/i.test(task);
  }
  const builtins = [
    {id:'web-review', name:'网页核对', triggers:['网页核对','网页查询','网页筛选','筛选订单'], body:'沿用已登录的浏览器标签页。读取当前页面和筛选条件，完成必要的筛选、翻页和详情核对。以详情页的实际字段和来源为准，给出能复核的结果。'},
    {id:'sheet-review', name:'表格对账', triggers:['对账','核对表格','核对金额','匹配明细'], body:'先检查相关工作表的实际列名、匹配键和金额单位。标出重复键和缺失项，比较明细及汇总金额。按用户要求交付差异记录，说明核对范围。'}
  ];
  const records = new Map();
  const catalogs = new Map(['project','skill','chat'].map(kind=>[kind,new Map()]));
  const projectChats = new Map(), skillMatchers = new WeakMap();
  let folderMatchers = new WeakMap();
  const listeners = new Map(), updates = new Set();
  function notify(scope='all') {
    if (!updates.size) queueMicrotask(()=>{
      const changed=new Set(updates);updates.clear();
      for (const [fn,kind] of listeners) if (kind==='all' || changed.has('all') || changed.has(kind)) fn();
    });
    updates.add(scope);
  }
  const route = () => location.pathname.replace(/\/$/, '') || '/';
  const draftRoute = path => /^(?:\/u\/\d+)?(?:\/app|\/gem\/[\w-]+)?\/?$/.test(path);
  const chatRoute = path => /^(?:\/u\/\d+)?(?:\/app\/[\w-]+|\/gem\/[\w-]+\/[\w-]+)\/?$/.test(path);
  const account = path => path.match(/^\/u\/\d+/)?.[0] || '';
  const binding = path => records.get('chat:'+path);
  const outline = path => records.get('outline:'+path) || [];
  const writingOutline = new Set(), pendingOutlines = new Map();
  const normalizeToolViewMode = mode => String(mode || '').trim().toLowerCase() === 'legacy' ? 'legacy' : 'tier1';
  const settings = () => {
    const v = records.get('view') || {};
    return { fold: v.fold !== false, ideFlow: v.ideFlow !== false, toolViewMode: normalizeToolViewMode(v.toolViewMode) };
  };
  const toolViewMode = () => settings().toolViewMode;
  const setToolViewMode = mode => {
    const next={ ...settings(), toolViewMode: normalizeToolViewMode(mode) };
    return write('view', next).then(res=>{void pushPrefsToRegistry({view:next});return res;});
  };
  const all = type => catalogs.has(type)?[...catalogs.get(type).values()]:[...records].filter(([key])=>key.startsWith(type+':')).map(([,v])=>v);
  const chatGroup = chat => chat?.project && chatRoute(chat.path)?account(chat.path)+'|'+chat.project:'';
  const chatsForProject = id => [...(projectChats.get(account(route())+'|'+id) || [])].map(key=>records.get(key));
  const unassignedChats = () => {
    const scope=account(route());
    return all('chat')
      .filter(c=>c && !c.project && chatRoute(c.path) && account(c.path)===scope)
      .sort((a,b)=>(b.updatedAt || 0)-(a.updatedAt || 0));
  };
  const normalize = value => String(value || '').normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
  const isGlobalSkillRef = ref => typeof ref==='string' && /^(?:~|global)\//.test(ref);
  const normalizeGlobalRef = ref => typeof ref==='string'?ref.replace(/^global\//,'~/'):ref;
  const SKILL_DOC_RE=/^(?:(?:~|global)\/)?\.(?:gemini|agents)\/skills\/(?!\.{1,2}\/)[^/\\\r\n]+\/SKILL\.md$/;
  const DELETED_BUILTINS_KEY='deleted-builtins';
  const SKILL_ALWAYS_KEY='skill-always-v1';
  let draftProject = '', draftSessionToken = '', draftSession = null, previous = route(), pending = null;
  const mintDraftToken = () => 'draft_' + (globalThis.crypto?.randomUUID?.()?.replace(/-/g,'').slice(0,16) || Math.random().toString(36).slice(2,14));
  let loaded = false, loadError = '', historyLoadedFor='';
  let globalSkillsCache = null, readingGlobalSkills = null, globalSkillsForcePending = false, globalSkillsCheckedAt = 0, lastPruneAt = 0;
  let migratingLocalSkills = null;
  const loadedSkillsByRoute = new Map();
  const knownRegistryProjects = new Set();
  const knownRegistryChats = new Set();
  const historyKeys = new Map(), loadsInFlight=new Set();
  const folders = new Map(), readingFolders = new Map(), forcedReads = new Set(), checkedAt = new Map();
  const storage = chrome.storage?.local;
  const historyPath = key => key.startsWith('outline:') ? key.slice(8) :
    key.startsWith('human:') && key.includes('|') ? key.slice(6,key.indexOf('|')) : '';
  function indexHistory(key,path,present) {
    if (!present) {historyKeys.get(path)?.delete(key);return;}
    if (!historyKeys.has(path)) historyKeys.set(path,new Set());
    historyKeys.get(path).add(key);
  }
  function setRecord(key,value) {
    const kind=key.split(':',1)[0], catalog=catalogs.get(kind);
    if (kind==='chat') {
      const old=chatGroup(records.get(key)), next=chatGroup(value);
      if (old!==next) {
        const group=projectChats.get(old);
        if (group) {group.delete(key);if (!group.size) projectChats.delete(old);}
        if (next) {
          if (!projectChats.has(next)) projectChats.set(next,new Set());
          projectChats.get(next).add(key);
        }
      }
    }
    if (value===undefined) {records.delete(key);catalog?.delete(key);}
    else {records.set(key,value);catalog?.set(key,value);}
  }
  for (const s of builtins) setRecord('skill:'+s.id,{...s,rev:'builtin-1'});
  function deletedBuiltinIds() {
    const raw=records.get(DELETED_BUILTINS_KEY);
    return new Set(Array.isArray(raw)?raw.filter(id=>typeof id==='string' && id):[]);
  }
  function pruneDeletedBuiltins() {
    const deleted=deletedBuiltinIds();
    for (const id of deleted) {
      if (builtins.some(s=>s.id===id)) setRecord('skill:'+id,undefined);
    }
  }
  function applyChange(key,value) {
    for (const changed of loadsInFlight) changed.add(key);
    const path=historyPath(key);
    if (path) {
      indexHistory(key,path,value!==undefined);
      if (path!==route()) return;
    }
    setRecord(key,value);
    if (key===DELETED_BUILTINS_KEY) {
      pruneDeletedBuiltins();
      notify('panel');
      return;
    }
    if (key===SKILL_ALWAYS_KEY) {
      folderMatchers=new WeakMap();
      notify('panel');
      notify('native-project');
      return;
    }
    if (key.startsWith('skill:') && value!==undefined && deletedBuiltinIds().has(key.slice(6))) {
      setRecord(key,undefined);
    }
    if (path || key==='view' || key==='chat:'+route()) notify();
    else if (key.startsWith('project:')) { notify('panel'); notify('native-project'); }
    else if (key.startsWith('chat:') || key.startsWith('skill:')) notify('panel');
  }
  // Keep an onChanged value that arrived after an asynchronous storage read began.
  async function loadHistory(path) {
    if (historyLoadedFor===path) return;
    const keys=[...(historyKeys.get(path) || [])], changed=new Set();
    if (!keys.length) {historyLoadedFor=path;return;}
    loadsInFlight.add(changed);
    try {
      const saved=await storage.get(keys.map(k=>prefix+k));
      if (route()!==path) return;
      for (const key of keys) if (!changed.has(key)) setRecord(key,saved[prefix+key]);
      historyLoadedFor=path;
    } catch { if (route()===path) loadError='无法读取本对话的导航记录。'; }
    finally {loadsInFlight.delete(changed);notify();}
  }
  async function writeRecords(entries) {
    if (!storage) throw new Error('扩展本地存储不可用，请重新加载扩展。');
    await storage.set(Object.fromEntries(entries.map(([key,value])=>[prefix+key,value])));
    for (const [key,value] of entries) applyChange(key,value);
  }
  const write=(key,value)=>writeRecords([[key,value]]);
  const locked=(key,action)=>navigator.locks?.request?navigator.locks.request(prefix+key,action):action();
  async function latest(kind,id) {
    const key=prefix+kind+':'+id;
    const value=(await storage.get(key))[key] || (kind==='skill' && builtins.some(s=>s.id===id) && !deletedBuiltinIds().has(id) && records.get('skill:'+id));
    if (!value) throw new Error('找不到这个'+(kind==='skill'?'技能':'项目')+'。');
    return value;
  }
  function checkRevision(record,expected) {
    if (expected && record?.rev!==expected) throw new Error('另一页已更新这条记录。请取消编辑，重新打开后再保存。');
  }
  // Drafts share the same page URL in different tabs. Keep the authoritative
  // selection in extension session storage, which is isolated from page scripts.
  async function draftBinding(project) {
    if (!chrome.runtime?.id || !chrome.runtime.sendMessage) return null;
    const res=await chrome.runtime.sendMessage({type:'gemini-office:native',op:'draft_project',route:route(),
      ...(project===undefined?{}:{project})});
    if (!res?.ok) throw Error(res?.error || '无法核对草稿项目');
    return res.project;
  }
  // Disk-backed Workspace Registry sync (Chrome <-> Edge live parity; degrades silently offline with dirty-queue reconcile).
  let lastRegistryRev=0, syncingRegistry=null;
  const REGISTRY_MIGRATION_KEY='registry-migrated-v1';
  const REGISTRY_DIRTY_KEY='registry-dirty-queue-v1';
  function emptyDirtyQueue() {
    return {projects:{},deletedProjects:{},chats:{},prefs:0};
  }
  function getDirtyQueue() {
    const raw=records.get(REGISTRY_DIRTY_KEY);
    if (!raw || typeof raw!=='object') return emptyDirtyQueue();
    return {
      projects:raw.projects && typeof raw.projects==='object' && !Array.isArray(raw.projects)?{...raw.projects}:{},
      deletedProjects:raw.deletedProjects && typeof raw.deletedProjects==='object' && !Array.isArray(raw.deletedProjects)?{...raw.deletedProjects}:{},
      chats:raw.chats && typeof raw.chats==='object' && !Array.isArray(raw.chats)?{...raw.chats}:{},
      prefs:Number.isFinite(Number(raw.prefs))?Math.max(0,Math.round(Number(raw.prefs))):0
    };
  }
  function hasDirtyRegistryQueue(q=getDirtyQueue()) {
    return Object.keys(q.projects).length>0 || Object.keys(q.deletedProjects).length>0 ||
      Object.keys(q.chats).length>0 || q.prefs>0;
  }
  function saveDirtyQueue(q) {
    const clean={
      projects:q.projects || {},
      deletedProjects:q.deletedProjects || {},
      chats:q.chats || {},
      prefs:Number(q.prefs) || 0
    };
    const nonEmpty=hasDirtyRegistryQueue(clean);
    if (nonEmpty) {
      records.set(REGISTRY_DIRTY_KEY,clean);
      if (storage) void storage.set({[prefix+REGISTRY_DIRTY_KEY]:clean}).catch(()=>{});
    } else {
      records.delete(REGISTRY_DIRTY_KEY);
      if (storage) void storage.remove(prefix+REGISTRY_DIRTY_KEY).catch(()=>{});
    }
  }
  function markDirtyProject(id,ts=Date.now()) {
    if (!id) return;
    const q=getDirtyQueue();
    q.projects[id]=Math.max(Number(q.projects[id]) || 0,Number(ts) || Date.now());
    delete q.deletedProjects[id];
    saveDirtyQueue(q);
  }
  function clearDirtyProject(id,ts=Infinity) {
    if (!id) return;
    const q=getDirtyQueue();
    if (!Object.hasOwn(q.projects,id)) return;
    if (ts===Infinity || Number(q.projects[id] || 0)<=Number(ts)) {
      delete q.projects[id];
      saveDirtyQueue(q);
    }
  }
  function markDirtyDelete(id,folderKey='',ts=Date.now()) {
    if (!id) return;
    const q=getDirtyQueue();
    delete q.projects[id];
    q.deletedProjects[id]={deletedAt:Number(ts) || Date.now(),...(folderKey?{folderKey}:{})};
    saveDirtyQueue(q);
  }
  function clearDirtyDelete(id,ts=Infinity) {
    if (!id) return;
    const q=getDirtyQueue();
    if (!Object.hasOwn(q.deletedProjects,id)) return;
    if (ts===Infinity || Number(q.deletedProjects[id]?.deletedAt || 0)<=Number(ts)) {
      delete q.deletedProjects[id];
      saveDirtyQueue(q);
    }
  }
  function markDirtyChat(path,ts=Date.now()) {
    if (!path || !chatRoute(path)) return;
    const q=getDirtyQueue();
    q.chats[path]=Math.max(Number(q.chats[path]) || 0,Number(ts) || Date.now());
    saveDirtyQueue(q);
  }
  function clearDirtyChat(path,ts=Infinity) {
    if (!path) return;
    const q=getDirtyQueue();
    if (!Object.hasOwn(q.chats,path)) return;
    if (ts===Infinity || Number(q.chats[path] || 0)<=Number(ts)) {
      delete q.chats[path];
      saveDirtyQueue(q);
    }
  }
  function markDirtyPrefs(ts=Date.now()) {
    const q=getDirtyQueue();
    q.prefs=Math.max(q.prefs || 0,Number(ts) || Date.now());
    saveDirtyQueue(q);
  }
  function clearDirtyPrefs(ts=Infinity) {
    const q=getDirtyQueue();
    if (!q.prefs) return;
    if (ts===Infinity || q.prefs<=Number(ts)) {
      q.prefs=0;
      saveDirtyQueue(q);
    }
  }
  async function registryRpc(action,payload={}) {
    if (!chrome.runtime?.id || !chrome.runtime?.sendMessage) return null;
    try {
      const res=await chrome.runtime.sendMessage({type:'gemini-office:native',op:'workspace_registry',action,...payload});
      return res && res.ok ? res : null;
    } catch { return null; }
  }
  function toRegistryProject(p) {
    if (!p || !p.id) return null;
    return {
      project_id:p.id,id:p.id,name:p.name || '',root:p.root || '',folder_key:p.folderKey || '',
      description:p.body || '',body:p.body || '',pinned_skills:[...(p.skills || [])],skills:[...(p.skills || [])],
      archived:!!p.archived,rev:p.rev || '',updated_at:p.updatedAt || Date.now()
    };
  }
  function buildChatBindingsSnapshot() {
    const out={};
    for (const c of all('chat')) {
      if (!c?.path || !chatRoute(c.path) || !c.project) continue;
      out[c.path]={
        path:c.path,chat_route:c.path,account_scope:account(c.path),
        project_id:c.project,title:c.title || '',updated_at:c.updatedAt || Date.now()
      };
    }
    return out;
  }
  async function reconcileDirtyRegistryQueue(remoteReg=null) {
    const q=getDirtyQueue();
    if (!hasDirtyRegistryQueue(q)) return {ok:true,flushed:0,remaining:0};
    if (!chrome.runtime?.id || !chrome.runtime?.sendMessage) {
      return {ok:false,flushed:0,remaining:Object.keys(q.projects).length+Object.keys(q.deletedProjects).length+Object.keys(q.chats).length+(q.prefs?1:0)};
    }
    const remoteProjectsById=new Map();
    const remoteProjects=Array.isArray(remoteReg?.projects)
      ? remoteReg.projects
      : (remoteReg?.projects && typeof remoteReg.projects==='object' ? Object.values(remoteReg.projects) : []);
    for (const rp of remoteProjects) {
      const pid=rp?.project_id || rp?.id;
      if (pid) remoteProjectsById.set(pid,rp);
    }
    const remoteBindings=remoteReg?.chat_bindings && typeof remoteReg.chat_bindings==='object' ? remoteReg.chat_bindings : {};
    let flushed=0, failed=false, latestRes=null;
    for (const [pid,dirtyTs] of Object.entries(q.projects)) {
      const local=records.get('project:'+pid);
      if (!local) {clearDirtyProject(pid,dirtyTs);continue;}
      const remote=remoteProjectsById.get(pid);
      const rUpd=Number(remote?.updated_at ?? remote?.updatedAt) || 0;
      const lUpd=Math.max(Number(local.updatedAt) || 0,Number(dirtyTs) || 0);
      if (remote && rUpd>lUpd) {clearDirtyProject(pid,dirtyTs);continue;}
      const payload=toRegistryProject(local);
      if (!payload) {clearDirtyProject(pid,dirtyTs);continue;}
      const res=await registryRpc('upsert_project',{project:payload});
      if (res) {
        const r=Number(res.rev ?? res.registry?.rev) || 0;
        if (r>lastRegistryRev) lastRegistryRev=r;
        clearDirtyProject(pid,lUpd);
        flushed++;latestRes=res;
      } else {failed=true;}
    }
    for (const [pid,meta] of Object.entries(q.deletedProjects)) {
      const delAt=Number(meta?.deletedAt) || 0;
      const remote=remoteProjectsById.get(pid);
      const rUpd=Number(remote?.updated_at ?? remote?.updatedAt) || 0;
      if (remote && rUpd>delAt) {clearDirtyDelete(pid,delAt);continue;}
      const res=await registryRpc('delete_project',{project_id:pid,...(meta?.folderKey?{folder_key:meta.folderKey}:{})});
      if (res) {
        const r=Number(res.rev ?? res.registry?.rev) || 0;
        if (r>lastRegistryRev) lastRegistryRev=r;
        clearDirtyDelete(pid,delAt);
        flushed++;latestRes=res;
      } else {failed=true;}
    }
    for (const [chatPath,dirtyTs] of Object.entries(q.chats)) {
      const local=records.get('chat:'+chatPath);
      if (!local || !chatRoute(chatPath)) {clearDirtyChat(chatPath,dirtyTs);continue;}
      const remote=remoteBindings[chatPath];
      const rUpd=Number(remote?.updated_at ?? remote?.updatedAt) || 0;
      const lUpd=Math.max(Number(local.updatedAt) || 0,Number(dirtyTs) || 0);
      if (remote && rUpd>lUpd) {clearDirtyChat(chatPath,dirtyTs);continue;}
      const res=await registryRpc('bind_chat',{
        chat_route:local.path,path:local.path,account_scope:account(local.path),
        project_id:local.project || '',title:local.title || '',updated_at:lUpd
      });
      if (res) {
        const r=Number(res.rev ?? res.registry?.rev) || 0;
        if (r>lastRegistryRev) lastRegistryRev=r;
        if (local.project) knownRegistryChats.add(local.path);
        else knownRegistryChats.delete(local.path);
        clearDirtyChat(chatPath,lUpd);
        flushed++;latestRes=res;
      } else {failed=true;}
    }
    if (q.prefs>0) {
      const res=await registryRpc('set_prefs',{preferences:{view:settings(),skillAlways:skillAlwaysMap(),updated_at:q.prefs}});
      if (res) {
        const r=Number(res.rev ?? res.registry?.rev) || 0;
        if (r>lastRegistryRev) lastRegistryRev=r;
        clearDirtyPrefs(q.prefs);
        flushed++;latestRes=res;
      } else {failed=true;}
    }
    const after=getDirtyQueue();
    const remaining=Object.keys(after.projects).length+Object.keys(after.deletedProjects).length+Object.keys(after.chats).length+(after.prefs?1:0);
    return {ok:!failed,flushed,remaining,latest:latestRes};
  }
  async function applyRegistrySnapshot(raw,fromBroadcast=false) {
    const reg=raw?.registry && typeof raw.registry==='object' ? raw.registry : raw;
    if (!reg || typeof reg!=='object' || !storage) return false;
    const dirty=getDirtyQueue();
    const rev=Number(reg.rev ?? raw?.rev) || 0;
    if (rev>lastRegistryRev) lastRegistryRev=rev;
    const toWrite={}, toRemove=new Set();
    const remoteProjects=Array.isArray(reg.projects)
      ? reg.projects
      : (reg.projects && typeof reg.projects==='object' ? Object.values(reg.projects) : []);
    const remoteProjectIds=new Set();
    for (const rp of remoteProjects) {
      const pid=rp?.project_id || rp?.id;
      if (!pid || typeof pid!=='string') continue;
      const rUpd=Number(rp.updated_at ?? rp.updatedAt) || 0;
      if (dirty.deletedProjects[pid] && (Number(dirty.deletedProjects[pid].deletedAt) || 0)>=rUpd) continue;
      remoteProjectIds.add(pid);
      knownRegistryProjects.add(pid);
      const local=records.get('project:'+pid);
      const lUpd=Number(local?.updatedAt) || 0;
      if (dirty.projects[pid] && local && Math.max(lUpd,Number(dirty.projects[pid]) || 0)>=rUpd) continue;
      const nextProj={
        ...(local || {}),
        id:pid,
        name:String(rp.name || local?.name || '').trim().slice(0,70) || '未命名项目',
        body:String((rp.body!==''?rp.body:undefined) ?? rp.description ?? (rp.body ?? local?.body ?? '')).slice(0,4500),
        skills:Array.isArray(rp.skills)?rp.skills:(Array.isArray(rp.pinned_skills)?rp.pinned_skills:(local?.skills || [])),
        archived:rp.archived!==undefined?!!rp.archived:!!local?.archived,
        rev:rp.rev || local?.rev || crypto.randomUUID(),
        updatedAt:Math.max(rUpd,lUpd) || Date.now()
      };
      const rRoot=rp.root || local?.root || '';
      const rKey=rp.folder_key || rp.folderKey || local?.folderKey || '';
      if (rRoot) nextProj.root=rRoot;
      if (rKey) nextProj.folderKey=rKey;
      const skillsChanged=JSON.stringify(local?.skills || [])!==JSON.stringify(nextProj.skills || []);
      const changed=!local || rUpd>lUpd || skillsChanged || (fromBroadcast && (
        local.name!==nextProj.name || local.body!==nextProj.body || (local.root || '')!==(nextProj.root || '') ||
        (local.folderKey || '')!==(nextProj.folderKey || '') || !!local.archived!==!!nextProj.archived
      ));
      if (changed) {
        toWrite[prefix+'project:'+pid]=nextProj;
        if (nextProj.folderKey) toWrite[prefix+'folder:'+nextProj.folderKey]=pid;
      }
    }
    const deletedMap=reg.deleted_projects && typeof reg.deleted_projects==='object' && !Array.isArray(reg.deleted_projects)
      ? reg.deleted_projects : {};
    const removedProjectIds=new Set();
    for (const [dpid,rawTs] of Object.entries(deletedMap)) {
      if (!dpid || remoteProjectIds.has(dpid)) continue;
      const local=records.get('project:'+dpid);
      if (!local) continue;
      const dTs=Number(rawTs) || 0;
      const lUpd=Number(local.updatedAt) || 0;
      if (dirty.projects[dpid] && Math.max(lUpd,Number(dirty.projects[dpid]) || 0)>dTs) continue;
      if (fromBroadcast || dTs>=lUpd) removedProjectIds.add(dpid);
    }
    if (fromBroadcast && Array.isArray(reg.projects)) {
      for (const knownId of [...knownRegistryProjects]) {
        if (!remoteProjectIds.has(knownId) && !dirty.projects[knownId] && records.has('project:'+knownId)) removedProjectIds.add(knownId);
      }
    }
    for (const dpid of removedProjectIds) {
      const local=records.get('project:'+dpid);
      toRemove.add(prefix+'project:'+dpid);
      if (local?.folderKey) toRemove.add(prefix+'folder:'+local.folderKey);
      knownRegistryProjects.delete(dpid);
      if (draftProject===dpid) {
        draftProject='';
        try {sessionStorage.removeItem(draftKey);} catch {}
      }
      for (const chat of all('chat')) {
        if (chat?.project===dpid && chatRoute(chat.path)) {
          toWrite[prefix+'chat:'+chat.path]={...chat,project:'',updatedAt:Date.now()};
        }
      }
    }
    const hasBindingsMap=!!(reg.chat_bindings && typeof reg.chat_bindings==='object' && !Array.isArray(reg.chat_bindings));
    const bindings=hasBindingsMap ? reg.chat_bindings : {};
    const remoteBoundChats=new Set();
    for (const [k,cb] of Object.entries(bindings)) {
      if (!cb || typeof cb!=='object') continue;
      const rawPath=cb.path || cb.chat_route || (k.includes('|')?k.slice(k.indexOf('|')+1):k);
      if (!chatRoute(rawPath)) continue;
      const local=records.get('chat:'+rawPath);
      const rProj=String(cb.project_id ?? cb.project ?? '');
      if (rProj) {
        remoteBoundChats.add(rawPath);
        knownRegistryChats.add(rawPath);
      }
      const rUpd=Number(cb.updated_at ?? cb.updatedAt) || 0;
      const lUpd=Number(local?.updatedAt) || 0;
      if (dirty.chats[rawPath] && local && Math.max(lUpd,Number(dirty.chats[rawPath]) || 0)>=rUpd) continue;
      const shouldApply=!local || rUpd>lUpd || (!local.project && !!rProj) || (fromBroadcast && (local.project || '')!==rProj);
      if (shouldApply) {
        toWrite[prefix+'chat:'+rawPath]={
          ...(local || {path:rawPath}),
          path:rawPath,
          project:rProj,
          title:cleanTitle(cb.title) || local?.title || '项目对话',
          updatedAt:Math.max(rUpd,lUpd) || Date.now()
        };
      }
    }
    if (fromBroadcast && hasBindingsMap) {
      const regTs=Number(reg.updated_at ?? raw?.updated_at) || 0;
      const effectiveTs=regTs || Date.now();
      for (const knownPath of [...knownRegistryChats]) {
        if (remoteBoundChats.has(knownPath) || dirty.chats[knownPath]) continue;
        const local=records.get('chat:'+knownPath);
        if (!local?.project) {knownRegistryChats.delete(knownPath);continue;}
        const lUpd=Number(local.updatedAt) || 0;
        if (effectiveTs<lUpd) continue;
        knownRegistryChats.delete(knownPath);
        toWrite[prefix+'chat:'+knownPath]={
          ...local,
          path:knownPath,
          project:'',
          updatedAt:Math.max(effectiveTs,lUpd)
        };
      }
    }
    const prefs=reg.preferences && typeof reg.preferences==='object' ? reg.preferences : null;
    if (prefs?.view && typeof prefs.view==='object' && !(dirty.prefs>0 && dirty.prefs>=(Number(prefs.updated_at) || 0))) {
      const curView=settings();
      const nextView={
        fold:prefs.view.fold!==undefined?Boolean(prefs.view.fold):curView.fold,
        ideFlow:prefs.view.ideFlow!==undefined?Boolean(prefs.view.ideFlow):curView.ideFlow,
        toolViewMode:prefs.view.toolViewMode!==undefined?normalizeToolViewMode(prefs.view.toolViewMode):curView.toolViewMode
      };
      if (nextView.fold!==curView.fold || nextView.ideFlow!==curView.ideFlow || nextView.toolViewMode!==curView.toolViewMode) {
        toWrite[prefix+'view']=nextView;
      }
    }
    if (prefs?.skillAlways && typeof prefs.skillAlways==='object' && !Array.isArray(prefs.skillAlways) && !(dirty.prefs>0 && dirty.prefs>=(Number(prefs.updated_at) || 0))) {
      const curAlways=skillAlwaysMap();
      if (JSON.stringify(curAlways)!==JSON.stringify(prefs.skillAlways)) {
        toWrite[prefix+SKILL_ALWAYS_KEY]={...prefs.skillAlways};
      }
    }
    const writeKeys=Object.keys(toWrite);
    const removeKeys=[...toRemove];
    if (!writeKeys.length && !removeKeys.length) return false;
    if (writeKeys.length) {
      await storage.set(toWrite).catch(()=>{});
      for (const [fullKey,val] of Object.entries(toWrite)) {
        if (fullKey.startsWith(prefix)) applyChange(fullKey.slice(prefix.length),val);
      }
    }
    if (removeKeys.length) {
      await storage.remove(removeKeys).catch(()=>{});
      for (const fullKey of removeKeys) {
        if (fullKey.startsWith(prefix)) applyChange(fullKey.slice(prefix.length),undefined);
      }
    }
    const activeProj=records.get('project:'+projectId());
    if (activeProj?.root) void refreshProject(activeProj);
    notify('panel');notify('native-project');
    return true;
  }
  function syncWorkspaceRegistry(forceGet=false) {
    if (!chrome.runtime?.id || !chrome.runtime?.sendMessage || !storage) return Promise.resolve(false);
    if (syncingRegistry && !forceGet) return syncingRegistry;
    const job=(async()=>{
      try {
        const migrated=records.get(REGISTRY_MIGRATION_KEY);
        if (!migrated && !forceGet) {
          const snapshot={
            projects:all('project').map(toRegistryProject).filter(Boolean),
            chat_bindings:buildChatBindingsSnapshot(),
            preferences:{view:settings(),skillAlways:skillAlwaysMap(),updated_at:Date.now()}
          };
          const res=await registryRpc('merge_migrate',{snapshot});
          if (!res) return false;
          const marker={migratedAt:Date.now(),rev:Number(res.rev ?? res.registry?.rev) || 1,backup:snapshot};
          records.set(REGISTRY_MIGRATION_KEY,marker);
          await storage.set({[prefix+REGISTRY_MIGRATION_KEY]:marker}).catch(()=>{});
          await applyRegistrySnapshot(res,false);
          if (hasDirtyRegistryQueue()) {
            const rec=await reconcileDirtyRegistryQueue(res.registry || res);
            if (rec?.latest?.registry) await applyRegistrySnapshot(rec.latest,false);
          }
          return true;
        }
        const res=await registryRpc('get');
        if (!res) return false;
        await applyRegistrySnapshot(res,forceGet);
        if (hasDirtyRegistryQueue()) {
          const rec=await reconcileDirtyRegistryQueue(res.registry || res);
          if (rec?.latest?.registry) await applyRegistrySnapshot(rec.latest,false);
        }
        return true;
      } catch { return false; }
    })().finally(()=>{ if (syncingRegistry===job) syncingRegistry=null; });
    syncingRegistry=job;
    return job;
  }
  onWorkspaceChangedEvent=msg=>{
    const rev=Number(msg?.rev) || 0;
    if (!rev || rev>lastRegistryRev || hasDirtyRegistryQueue()) void syncWorkspaceRegistry(true);
  };
  window.addEventListener('gemini-office:native-ready',()=>{
    if (hasDirtyRegistryQueue()) void syncWorkspaceRegistry(false);
  });
  window.addEventListener('online',()=>{
    if (hasDirtyRegistryQueue()) void syncWorkspaceRegistry(false);
  });
  function pushProjectToRegistry(project) {
    const payload=toRegistryProject(project);
    if (!payload) return Promise.resolve(null);
    knownRegistryProjects.add(payload.id);
    const ts=payload.updated_at || Date.now();
    return registryRpc('upsert_project',{project:payload}).then(res=>{
      if (res) {
        const r=Number(res?.rev ?? res?.registry?.rev) || 0;
        if (r>lastRegistryRev) lastRegistryRev=r;
        clearDirtyProject(payload.id,ts);
      } else {
        markDirtyProject(payload.id,ts);
      }
      return res;
    });
  }
  function pushDeleteProjectToRegistry(projectIdArg,folderKey='') {
    if (!projectIdArg) return Promise.resolve(null);
    knownRegistryProjects.delete(projectIdArg);
    const ts=Date.now();
    return registryRpc('delete_project',{project_id:projectIdArg,...(folderKey?{folder_key:folderKey}:{})}).then(res=>{
      if (res) {
        const r=Number(res?.rev ?? res?.registry?.rev) || 0;
        if (r>lastRegistryRev) lastRegistryRev=r;
        clearDirtyDelete(projectIdArg,ts);
      } else {
        markDirtyDelete(projectIdArg,folderKey,ts);
      }
      return res;
    });
  }
  function pushChatBindingToRegistry(chat) {
    if (!chat?.path || !chatRoute(chat.path)) return Promise.resolve(null);
    if (chat.project) knownRegistryChats.add(chat.path);
    else knownRegistryChats.delete(chat.path);
    const ts=chat.updatedAt || Date.now();
    return registryRpc('bind_chat',{
      chat_route:chat.path,path:chat.path,account_scope:account(chat.path),
      project_id:chat.project || '',title:chat.title || '',updated_at:ts
    }).then(res=>{
      if (res) {
        const r=Number(res?.rev ?? res?.registry?.rev) || 0;
        if (r>lastRegistryRev) lastRegistryRev=r;
        clearDirtyChat(chat.path,ts);
      } else {
        markDirtyChat(chat.path,ts);
      }
      return res;
    });
  }
  function pushPrefsToRegistry(prefs) {
    if (!prefs || typeof prefs!=='object') return Promise.resolve(null);
    const ts=Date.now();
    return registryRpc('set_prefs',{preferences:{view:settings(),skillAlways:skillAlwaysMap(),...prefs,updated_at:ts}}).then(res=>{
      if (res) {
        const r=Number(res?.rev ?? res?.registry?.rev) || 0;
        if (r>lastRegistryRev) lastRegistryRev=r;
        clearDirtyPrefs(ts);
      } else {
        markDirtyPrefs(ts);
      }
      return res;
    });
  }
  const ready = (async () => {
    const changed=new Set();loadsInFlight.add(changed);
    try {
      if (!storage) throw new Error();
      const initialPath=route();
      const snapshot=typeof storage.getKeys==='function'?null:await storage.get(null);
      const keys=snapshot?Object.keys(snapshot):await storage.getKeys();
      const needed=[];
      for (const full of keys) if (full.startsWith(prefix)) {
        const key=full.slice(prefix.length),path=historyPath(key);
        if (path && !changed.has(key)) indexHistory(key,path,true);
        if (path?path===initialPath:!key.startsWith('folder:')) needed.push(full);
      }
      const saved=snapshot || (needed.length?await storage.get(needed):{});
      for (const full of needed) {
        const key=full.slice(prefix.length);
        const path=historyPath(key);
        if ((!path || path===route()) && !changed.has(key) && Object.hasOwn(saved,full)) setRecord(key,saved[full]);
      }
      pruneDeletedBuiltins();
      historyLoadedFor=initialPath;
      // Await initial workspace-registry hydration (bounded 1200ms) BEFORE draft/project hydration so Chrome & Edge see synced projects immediately.
      if (chrome.runtime?.id && chrome.runtime?.sendMessage) {
        let syncTimer;
        await Promise.race([
          syncWorkspaceRegistry().catch(()=>false),
          new Promise(r=>{syncTimer=setTimeout(()=>r(false),1200);})
        ]).finally(()=>clearTimeout(syncTimer));
      }
      if (draftRoute(route())) {
        const savedProject=await draftBinding().catch(()=>'');
        if (records.has('project:'+savedProject)) {
          draftProject=savedProject;
          const storedTok=sessionStorage.getItem(draftSessionKey) || '';
          const tokPrefix=account(route())+'|'+draftProject+'|';
          draftSessionToken=storedTok.startsWith(tokPrefix)?storedTok.slice(tokPrefix.length):mintDraftToken();
          sessionStorage.setItem(draftSessionKey,tokPrefix+draftSessionToken);
        }
      }
      const token=new URLSearchParams(location.hash.slice(1)).get('local-project');
      const transfer=token && records.get('draft:'+token);
      if (transfer?.until>Date.now() && transfer.account===account(route()) && draftRoute(route()) && records.has('project:'+transfer.project)) {
        await draftBinding(transfer.project);
        draftProject=transfer.project;
        draftSessionToken=mintDraftToken();
        sessionStorage.setItem(draftKey,account(route())+'|'+draftProject);
        sessionStorage.setItem(draftSessionKey,account(route())+'|'+draftProject+'|'+draftSessionToken);
        await clearDraftHash();
      }
      const expired=Object.keys(saved).filter(k=>k.startsWith(prefix+'draft:') && !(saved[k]?.until>Date.now()));
      if (expired.length) await storage.remove(expired);
      loaded = true;
      if (route()!==initialPath) {historyLoadedFor='';await loadHistory(route());}
      const initialProject=records.get('project:'+projectId());
      if (initialProject?.root) void refreshProject(initialProject);
      else if (chrome.runtime?.id && chrome.runtime?.sendMessage) {
        let gTimer;
        await Promise.race([
          refreshGlobalSkills().catch(()=>null),
          new Promise(r=>{gTimer=setTimeout(()=>r(null),450);})
        ]).finally(()=>clearTimeout(gTimer));
      }
      if (chrome.runtime?.id && chrome.runtime?.sendMessage) void migrateLocalSkillsToDisk();
    } catch { loadError = '无法读取本地项目和技能。'; }
    finally {loadsInFlight.delete(changed);}
    notify();
  })();
  chrome.storage?.onChanged.addListener((changes,area) => {
    if (area !== 'local') return;
    for (const [k,change] of Object.entries(changes)) if (k.startsWith(prefix)) applyChange(k.slice(prefix.length),change.newValue);
  });
  async function clearDraftHash() {
    const raw=location.hash.slice(1);
    if (!raw) return;
    const params=new URLSearchParams(raw);
    const token=params.get('local-project');
    if (!token) return;
    params.delete('local-project');
    const nextHash=params.toString();
    try {
      history.replaceState(history.state,'',location.pathname+location.search+(nextHash?'#'+nextHash:''));
    } catch {}
    records.delete('draft:'+token);
    if (storage) await storage.remove(prefix+'draft:'+token).catch(()=>{});
  }
  function isDraftSessionAlive(session) {
    return !!(session && session.project && Date.now()-(session.created || 0)<=120000);
  }
  function extractTurnAnchor(text) {
    const frame=globalThis.GeminiOfficeProtocol?.parseTurn1Frame?.(text);
    if(frame)return frame.token;
    const m=String(text || '').match(/本轮标识\s+([a-zA-Z0-9_-]{6,64})/u);
    return m?m[1]:'';
  }
  function domMatchesDraftSession(session,targetPath) {
    if (!isDraftSessionAlive(session) || !chatRoute(targetPath) || account(session.path)!==account(targetPath)) return false;
    if (session.claimedRoute) return session.claimedRoute===targetPath;
    if (targetPath!==route()) return false;
    const rows=[...document.querySelectorAll(DOM.conversationRow)];
    const queries=rows.length
      ? rows.filter(r=>!(r.id && session.priorRows?.has?.(r.id))).map(r=>r.querySelector(DOM.userQuery)).filter(Boolean)
      : [...document.querySelectorAll(DOM.userQuery)];
    for (const q of queries) {
      const body=q.querySelector?.(DOM.queryTextAny)||q;
      const raw=body.innerText || body.textContent || '';
      const norm=normalize(raw);
      if (session.anchor) {
        if (extractTurnAnchor(raw)===session.anchor) return true;
        const seenAnchor=extractTurnAnchor(raw);
        if (seenAnchor && seenAnchor!==session.anchor) continue;
      }
      if (session.match && norm.includes(session.match)) return true;
      if (session.quoteText && norm.includes(session.quoteText)) return true;
      if (!session.match && session.files) {
        const row=q.closest?.(DOM.conversationRow) || q;
        if (!norm || findAttachmentChips(row).length>0) return true;
      }
    }
    return false;
  }
  function pendingProjectFor(path) {
    const activeDraft=isDraftSessionAlive(draftSession)?draftSession:null;
    if (pending?.project && Date.now()-pending.created<=120000) {
      if (pending.path===path) {
        if (!draftRoute(path) || !activeDraft?.leftDraft) return pending.project;
      }
      if (draftRoute(pending.path) && chatRoute(path) && account(pending.path)===account(path)) {
        const candidate=(activeDraft && activeDraft.token===pending.draftSessionToken)
          ? activeDraft
          : {...pending,token:pending.draftSessionToken || '',account:account(pending.path),claimedRoute:''};
        if (domMatchesDraftSession(candidate,path)) return candidate.project;
        return '';
      }
    }
    if (activeDraft && chatRoute(path) && domMatchesDraftSession(activeDraft,path)) {
      return activeDraft.project;
    }
    return '';
  }
  function projectId(path=route()) {
    if (draftRoute(path)) return draftProject || pendingProjectFor(path);
    const saved=binding(path);
    if (saved && Object.hasOwn(saved,'project')) return saved.project || '';
    return pendingProjectFor(path);
  }
  let lastDispatchedRoute = previous;
  function dispatchRoute(next) {
    if (lastDispatchedRoute === next) return;
    lastDispatchedRoute = next;
    try { document.dispatchEvent(new Event('gemini-office:route')); } catch {}
  }
  function syncRoute(emit = true) {
    const next = route();
    if (previous === next) return false;
    const sameAccount = account(previous) === account(next);
    const firstTurn = draftRoute(previous) && chatRoute(next) && sameAccount && pending?.path === previous;
    // F-04: Preserve draft-origin pending/draftSession across same-account SPA hops (/app -> chatB -> chatNew)
    // so rapid tab/chat switches never mis-bind chatB or wipe the draft session before chatNew hydrates.
    const keepDraftPending = sameAccount && pending && draftRoute(pending.path) &&
      Date.now() - pending.created <= 120000 && (!draftSession || !draftSession.claimedRoute);
    if (!firstTurn && pending?.path !== next && !keepDraftPending) pending = null;
    if (!sameAccount || (draftSession && Date.now() - draftSession.created > 120000)) {
      draftSession = null;
    } else if (draftSession && draftRoute(previous) && !draftRoute(next)) {
      draftSession.leftDraft = true;
    }
    if (!draftRoute(next) || !sameAccount) {
      draftProject = '';
      draftSessionToken = '';
      sessionStorage.removeItem(draftKey);
      sessionStorage.removeItem(draftSessionKey);
    }
    for (const key of historyKeys.get(previous) || []) records.delete(key);
    previous=next;historyLoadedFor='';
    if (loaded) void loadHistory(next);
    if (!firstTurn) void refreshProject(records.get('project:'+projectId(next)));
    if (emit) dispatchRoute(next);
    return true;
  }
  function bindDraftAnchor(anchor,token='') {
    const cleanAnchor=String(anchor || '').trim();
    if (!cleanAnchor) return false;
    let updated=false;
    if (draftSession && (!token || draftSession.token===token)) {
      draftSession.anchor=cleanAnchor;
      updated=true;
    }
    if (pending && (!token || pending.draftSessionToken===token)) {
      pending.anchor=cleanAnchor;
      updated=true;
    }
    return updated;
  }
  async function claimDraftSession(token,targetRoute=route(),opts={}) {
    syncRoute();
    const path=String(targetRoute || route()).replace(/\/$/,'') || '/';
    if (!chatRoute(path)) return {ok:false,reason:'invalid_route'};
    const session=isDraftSessionAlive(draftSession)?draftSession:null;
    if (!session) return {ok:false,reason:'no_draft_session'};
    if (token && session.token!==token) return {ok:false,reason:'token_mismatch'};
    if (account(session.path)!==account(path)) return {ok:false,reason:'account_mismatch'};
    if (session.claimedRoute && session.claimedRoute!==path) return {ok:false,reason:'already_claimed'};
    const projId=session.project;
    const existing=binding(path) || {};
    if (Object.hasOwn(existing,'project') && existing.project && existing.project!==projId && !opts?.force) {
      return {ok:false,reason:'route_already_bound',projectId:existing.project};
    }
    session.claimedRoute=path;
    const claimedClean=session.clean || '项目对话';
    const claimedSent=session.sent || existing.sent || {};
    const next={
      ...existing,
      path,
      project:Object.hasOwn(existing,'project') && !opts?.force?existing.project:projId,
      updatedAt:Date.now(),
      title:existing.title && existing.title!=='项目对话'?existing.title:claimedClean,
      sent:claimedSent
    };
    applyChange('chat:'+path,next);
    if (pending && pending.draftSessionToken===session.token) pending=null;
    draftSession=null;
    if (storage) {
      await updateChat(path,latest=>({
        ...latest,
        path,
        project:Object.hasOwn(latest,'project') && !opts?.force?latest.project:projId,
        updatedAt:Date.now(),
        title:latest.title && latest.title!=='项目对话'?latest.title:claimedClean,
        sent:latest.sent || claimedSent
      })).catch(()=>null);
    }
    notify();
    return {ok:true,projectId:next.project,route:path,token:session.token};
  }
  document.addEventListener('gemini-office:route', () => {
    lastDispatchedRoute = route();
    syncRoute(false);
  });
  window.addEventListener('popstate', () => { syncRoute(true); });
  if (window.navigation?.addEventListener) {
    window.navigation.addEventListener('currententrychange', () => { syncRoute(true); });
    window.navigation.addEventListener('navigate', () => { queueMicrotask(() => syncRoute(true)); });
  }
  function cleanTitle(value) { return String(value || '').trim().replace(/\s+/g,' ').slice(0,130); }
  function mergeQuestions(known,batch,earlier) {
    const ids=new Set(known.map(q=>q.id));
    if (!batch.some(q=>ids.has(q.id))) return earlier?[...batch,...known]:[...known,...batch];
    const updated=new Map(batch.map(q=>[q.id,q]));
    const before=new Map(),pending=[];
    let last='';
    for (const q of batch) {
      if (ids.has(q.id)) {if(pending.length) before.set(q.id,pending.splice(0));last=q.id;}
      else pending.push(q);
    }
    const merged=[];
    for (const q of known) {
      merged.push(...(before.get(q.id) || []),updated.get(q.id) || q);
      if (q.id===last) merged.push(...pending);
    }
    return merged;
  }
  async function updateChat(path,updater) {
    if (!storage) throw new Error('扩展本地存储不可用，请重新加载扩展。');
    if (!chatRoute(path)) return null;
    const key=prefix+'chat:'+path;
    return locked('chat:'+path,async()=>{
      const latest=(await storage.get(key))[key] || binding(path) || {path};
      const next=updater(latest);
      if (!next) return latest;
      await write('chat:'+path,next);
      if ((next.project || '')!==(latest.project || '') || (next.project && next.title!==latest.title)) {
        void pushChatBindingToRegistry(next);
      }
      return next;
    });
  }
  async function pruneStorage(protectKey='') {
    if (!storage) return;
    const now=Date.now();
    if (now-lastPruneAt<30000) return;
    lastPruneAt=now;
    try {
      const keys=typeof storage.getKeys==='function'
        ? await storage.getKeys()
        : Object.keys(await storage.get(null));
      const toDrop=new Set();
      const activePath=route();
      const humanPrefix=prefix+'human:';
      const hKeys=keys.filter(k=>k.startsWith(humanPrefix));
      if (hKeys.length>500) {
        const vals=await storage.get(hKeys);
        const cutoff=now-7*86400000;
        const stale=hKeys.filter(k=>k!==protectKey && !k.startsWith(humanPrefix+activePath+'|') && (vals[k]?.savedAt || 0)<cutoff);
        for (const k of stale) toDrop.add(k);
        const rem=hKeys.filter(k=>!toDrop.has(k) && k!==protectKey && !k.startsWith(humanPrefix+activePath+'|'));
        if (rem.length>450) {
          rem.sort((a,b)=>(vals[a]?.savedAt || 0)-(vals[b]?.savedAt || 0));
          for (const k of rem.slice(0,rem.length-420)) toDrop.add(k);
        }
      }
      const chatPrefix=prefix+'chat:';
      const cKeys=keys.filter(k=>k.startsWith(chatPrefix));
      const cVals=cKeys.length>300?await storage.get(cKeys):null;
      if (cVals) {
        const cutoff=now-30*86400000;
        const unbound=cKeys.filter(k=>k!==chatPrefix+activePath && !cVals[k]?.project);
        const staleChats=unbound.filter(k=>(cVals[k]?.updatedAt || 0)<cutoff);
        for (const k of staleChats) toDrop.add(k);
        const remChats=unbound.filter(k=>!toDrop.has(k));
        if (remChats.length>250) {
          remChats.sort((a,b)=>(cVals[a]?.updatedAt || 0)-(cVals[b]?.updatedAt || 0));
          for (const k of remChats.slice(0,remChats.length-220)) toDrop.add(k);
        }
      }
      const outlinePrefix=prefix+'outline:';
      const oKeys=keys.filter(k=>k.startsWith(outlinePrefix));
      if (oKeys.length>150) {
        const chatSet=new Set(cKeys.filter(k=>!toDrop.has(k)).map(k=>k.slice(chatPrefix.length)));
        const unreferenced=oKeys.filter(k=>k!==outlinePrefix+activePath && !chatSet.has(k.slice(outlinePrefix.length)));
        for (const k of unreferenced.slice(0,Math.max(0,oKeys.length-120))) toDrop.add(k);
        const remOutlines=oKeys.filter(k=>!toDrop.has(k) && k!==outlinePrefix+activePath);
        if (remOutlines.length>150) {
          for (const k of remOutlines.slice(0,remOutlines.length-120)) toDrop.add(k);
        }
      }
      const draftKeys=keys.filter(k=>k.startsWith(prefix+'draft:'));
      if (draftKeys.length) {
        const dVals=await storage.get(draftKeys);
        for (const k of draftKeys) if (!(dVals[k]?.until>now)) toDrop.add(k);
      }
      const folderKeys=keys.filter(k=>k.startsWith(prefix+'folder:'));
      if (folderKeys.length>32) {
        const projSet=new Set(keys.filter(k=>k.startsWith(prefix+'project:')).map(k=>k.slice((prefix+'project:').length)));
        const fVals=await storage.get(folderKeys);
        for (const k of folderKeys) {
          const ownerId=fVals[k];
          if (typeof ownerId!=='string' || !projSet.has(ownerId)) toDrop.add(k);
        }
      }
      if (toDrop.size) await storage.remove([...toDrop]);
    } catch {}
  }
  function rememberQuestions(path,batch,earlier) {
    const known=outline(path);
    if (!chatRoute(path) || !batch.length || !loaded || historyLoadedFor!==path) return known;
    const merged=mergeQuestions(known,batch,earlier).slice(-200);
    if (JSON.stringify(merged)===JSON.stringify(known)) return merged;
    if (writingOutline.has(path)) {
      pendingOutlines.set(path,{batch,earlier});
      return merged;
    }
    const key=prefix+'outline:'+path;
    const flush=(nextBatch,nextEarlier)=>{
      const save=async()=>{
        const latest=(await storage.get(key))[key] || [];
        const value=mergeQuestions(latest,nextBatch,nextEarlier).slice(-200);
        await write('outline:'+path,value);
      };
      writingOutline.add(path);
      const persisted=navigator.locks?.request ? navigator.locks.request(key,save) : save();
      void persisted.catch(()=>{loadError='较早提问的导航索引未能保存。';}).finally(()=>{
        writingOutline.delete(path);
        const queued=pendingOutlines.get(path);
        if (queued) {
          pendingOutlines.delete(path);
          flush(queued.batch,queued.earlier);
        }
      });
    };
    flush(batch,earlier);
    return merged;
  }
  async function exitProject(title) {
    syncRoute();
    const path=route();
    const prevId=projectId(path);
    const exitedName=records.get('project:'+prevId)?.name || '';
    if (draftRoute(path)) await draftBinding('');
    draftProject='';
    draftSessionToken='';
    sessionStorage.removeItem(draftKey);
    sessionStorage.removeItem(draftSessionKey);
    if (draftRoute(path)) {
      if (pending?.path===path) pending.project='';
      if (draftSession?.path===path) draftSession=null;
    } else if (chatRoute(path)) {
      if (pending && (pending.path===path || (draftRoute(pending.path) && draftSession && domMatchesDraftSession(draftSession,path)))) {
        pending.project='';
      }
      if (draftSession && (draftSession.claimedRoute===path || domMatchesDraftSession(draftSession,path))) {
        draftSession=null;
      }
    }
    await clearDraftHash();
    if (chatRoute(path)) {
      const current=binding(path) || {};
      if (current.project || prevId) {
        await updateChat(path,latest=>({...latest,path,project:'',updatedAt:Date.now(),title:cleanTitle(title) || latest.title || '项目对话'}));
      }
    }
    notify();
    window.dispatchEvent(new CustomEvent('gemini-office:project-exit',{detail:{route:path,id:prevId,name:exitedName}}));
    return {id:prevId,name:exitedName};
  }
  async function selectProject(id,title) {
    syncRoute();
    const path=route();
    if (!id) {
      if (!draftRoute(route()) && !chatRoute(route())) throw new Error('请先打开一个 Gemini 对话。');
      await exitProject(title);
      return;
    }
    if (!records.has('project:'+id)) throw new Error('找不到所选项目。');
    const project=records.get('project:'+id);
    if (!draftRoute(path) && !chatRoute(path)) throw new Error('请先打开一个 Gemini 对话。');
    const refresh=project.root?refreshProject(project):refreshGlobalSkills();
    if (draftRoute(path)) {
      await draftBinding(id);
      const prevDraft=draftProject;
      draftProject=id;
      if (!draftSessionToken || prevDraft!==id) draftSessionToken=mintDraftToken();
      sessionStorage.setItem(draftKey,account(path)+'|'+id);
      sessionStorage.setItem(draftSessionKey,account(path)+'|'+id+'|'+draftSessionToken);
      await clearDraftHash();
      notify('panel');notify('native-project');await refresh;return;
    }
    await updateChat(path,latest=>({...latest,path,project:id,updatedAt:Date.now(),title:cleanTitle(title) || latest.title || '项目对话'}));
    await refresh;
  }
  async function moveChatToProject(path,targetProjectId,title) {
    syncRoute();
    const normPath=typeof path==='string'?path.trim().replace(/\/$/,''):'';
    if (!normPath || !chatRoute(normPath)) {
      return {ok:false,error:'无效的对话路径。'};
    }
    const nextId=typeof targetProjectId==='string'?targetProjectId.trim():'';
    if (nextId) {
      const targetProj=records.get('project:'+nextId);
      if (!targetProj) return {ok:false,error:'找不到所选项目。'};
      if (targetProj.archived && projectId()!==nextId) {
        return {ok:false,error:'目标项目已归档，无法移入对话。'};
      }
    }
    try {
      if (normPath===route()) {
        if (nextId) await selectProject(nextId,title);
        else await exitProject(title);
        return {ok:true,path:normPath,projectId:nextId};
      }
      await updateChat(normPath,latest=>({
        ...(latest || {path:normPath}),
        path:normPath,
        project:nextId,
        title:cleanTitle(title) || latest?.title || '项目对话',
        updatedAt:Date.now()
      }));
      return {ok:true,path:normPath,projectId:nextId};
    } catch (err) {
      return {ok:false,error:err?.message || '迁移对话失败，请重试。'};
    }
  }
  async function syncProjectBindingFromJournal(targetRoute,projectOrRoot,opts={}) {
    syncRoute();
    const path=String(targetRoute || route()).replace(/\/$/,'') || '/';
    if (!chatRoute(path) && !draftRoute(path)) return {ok:false,reason:'invalid_route'};
    if (!projectOrRoot) return {ok:false,reason:'empty_project'};
    let wantedId='', wantedRoot='', wantedKey='', wantedName='';
    if (typeof projectOrRoot==='string') {
      const s=projectOrRoot.trim();
      if (!s) return {ok:false,reason:'empty_project'};
      if (records.has('project:'+s)) wantedId=s;
      else if (/^[A-Za-z]:[\\/]|^\\\\|^\//.test(s)) wantedRoot=s;
      else wantedId=s;
    } else if (typeof projectOrRoot==='object' && !Array.isArray(projectOrRoot)) {
      wantedId=String(projectOrRoot.id || projectOrRoot.project_id || '').trim();
      wantedRoot=String(projectOrRoot.root || projectOrRoot.project_root || projectOrRoot.path || '').trim();
      wantedKey=String(projectOrRoot.folderKey || projectOrRoot.folder_key || '').trim().toLowerCase();
      wantedName=String(projectOrRoot.name || '').trim().slice(0,70);
    }
    const existingChat=chatRoute(path)?binding(path):null;
    const explicitlyUnbound=!!existingChat && Object.hasOwn(existingChat,'project') && existingChat.project==='';
    if (explicitlyUnbound && !opts?.force) return {ok:false,reason:'explicitly_unbound'};
    let proj=wantedId?records.get('project:'+wantedId):null;
    if (!proj && wantedKey) proj=all('project').find(p=>p?.folderKey && p.folderKey.toLowerCase()===wantedKey) || null;
    if (!proj && wantedRoot) {
      const sp=pathSpelling(wantedRoot);
      proj=all('project').find(p=>p?.root && pathSpelling(p.root)===sp) || null;
    }
    if (!proj && wantedRoot) {
      let folder=null;
      if (chrome.runtime?.sendMessage) {
        folder=await readFolder('describe',wantedRoot,false,wantedKey || undefined).catch(()=>null);
      }
      const derivedId=wantedId || ('journal_'+crypto.randomUUID().replace(/-/g,'').slice(0,12));
      const baseName=wantedName || folder?.name || wantedRoot.split(/[\\/]/).filter(Boolean).pop() || '项目';
      const created={
        id:derivedId,
        name:baseName.slice(0,70),
        root:folder?.root || wantedRoot,
        ...(folder?.key || wantedKey?{folderKey:folder?.key || wantedKey}:{}),
        body:'',
        skills:[],
        rev:crypto.randomUUID(),
        updatedAt:Date.now(),
        fromJournal:true
      };
      if (storage) {
        const entries={[prefix+'project:'+created.id]:created};
        if (created.folderKey) entries[prefix+'folder:'+created.folderKey]=created.id;
        await storage.set(entries).catch(()=>{});
      }
      applyChange('project:'+created.id,created);
      if (created.folderKey) applyChange('folder:'+created.folderKey,created.id);
      proj=created;
    }
    if (!proj) return {ok:false,reason:'project_not_found'};
    if (draftRoute(path)) {
      const prevDraft=draftProject;
      draftProject=proj.id;
      if (!draftSessionToken || prevDraft!==proj.id) draftSessionToken=mintDraftToken();
      try {
        sessionStorage.setItem(draftKey,account(path)+'|'+proj.id);
        sessionStorage.setItem(draftSessionKey,account(path)+'|'+proj.id+'|'+draftSessionToken);
      } catch {}
      if (chrome.runtime?.id && chrome.runtime?.sendMessage) await draftBinding(proj.id).catch(()=>{});
      notify();notify('panel');notify('native-project');
      if (proj.root) void refreshProject(proj);
      return {ok:true,projectId:proj.id,project:proj,route:path};
    }
    if (draftSession && draftSession.project===proj.id && (!draftSession.claimedRoute || draftSession.claimedRoute===path)) {
      draftSession.claimedRoute=path;
      if (pending && pending.draftSessionToken===draftSession.token) pending=null;
      draftSession=null;
    }
    if (existingChat?.project===proj.id) {
      if (proj.root) void refreshProject(proj);
      return {ok:true,projectId:proj.id,project:proj,route:path,unchanged:true};
    }
    const title=cleanTitle(opts?.title || existingChat?.title || proj.name || '项目对话');
    if (storage) {
      await updateChat(path,latest=>{
        if (!opts?.force && Object.hasOwn(latest,'project') && latest.project==='') return null;
        return {...latest,path,project:proj.id,updatedAt:Date.now(),title:latest.title && latest.title!=='项目对话'?latest.title:title};
      }).catch(()=>{});
    } else {
      applyChange('chat:'+path,{...(existingChat || {path}),path,project:proj.id,updatedAt:Date.now(),title});
    }
    if (proj.root) void refreshProject(proj);
    notify();notify('panel');notify('native-project');
    return {ok:true,projectId:proj.id,project:proj,route:path};
  }
  async function newChat(id) {
    if (!records.has('project:'+id)) throw new Error('找不到所选项目。');
    const result=await chrome.runtime.sendMessage({type:'gemini-office:new-project-chat',project:id});
    if (!result?.ok) throw new Error('未能打开项目对话。');
  }
  function validatedText(value,max,field,required=false) {
    const text = String(value || '').trim();
    if (required && !text) throw new Error('请填写'+field+'。');
    if (text.length>max) throw new Error(field+'最多 '+max+' 个字符。');
    return text;
  }
  async function readFolder(operation,path,force=false,expectedKey,linked) {
    const message={type:'gemini-office:project-folder',operation,path};
    if (force) message.refresh=true;
    if (linked) message.linked=linked;
    const answer=await chrome.runtime.sendMessage(message);
    if (['choose','choose_bind','choose_link'].includes(operation) && answer?.cancelled) return null;
    if (!answer?.ok || typeof answer.root!=='string' || !/^[a-f0-9]{64}$/.test(answer.key) || !Array.isArray(answer.skills))
      throw new Error(answer?.error || '本机未返回有效的项目文件夹。');
    if (expectedKey && answer.key!==expectedKey) throw new Error('项目文件夹实际位置已改变，请核对原绑定路径。');
    folders.set(answer.root,answer);
    checkedAt.set(answer.root,answer.checked_at || Date.now());
    if (Array.isArray(answer.global_skills) && !globalSkillsCache?.complete) {
      const normalizedSkills=[...new Set(answer.global_skills.map(normalizeGlobalRef))];
      const labels={};
      for (const [k,v] of Object.entries(answer.global_skill_labels || {})) labels[normalizeGlobalRef(k)]=v;
      for (const [k,v] of Object.entries(answer.skill_labels || {})) {
        if (isGlobalSkillRef(k)) labels[normalizeGlobalRef(k)]={...labels[normalizeGlobalRef(k)],...v};
      }
      globalSkillsCache={
        ...(globalSkillsCache || {}),
        global_skills:normalizedSkills,
        global_skill_labels:labels,
        skill_labels:labels,
        global_skill_dirs:answer.global_skill_dirs || ['~/.gemini/skills','~/.agents/skills'],
        ...(answer.global_instructions?{global_instructions:answer.global_instructions,instructions:answer.global_instructions}:{}),
        ...(answer.instructions_revision?{instructions_revision:answer.instructions_revision}:{}),
        skill_documents:answer.skill_documents!==false,
        skill_library:answer.skill_library!==false,
        skills_revision:answer.skills_revision || answer.revision || '',
        revision:answer.revision || answer.skills_revision || ''
      };
    } else if (answer.global_instructions && globalSkillsCache) {
      globalSkillsCache={
        ...globalSkillsCache,
        global_instructions:answer.global_instructions,
        instructions:answer.global_instructions,
        ...(answer.instructions_revision?{instructions_revision:answer.instructions_revision}:{})
      };
    }
    return answer;
  }
  function refreshGlobalSkills(force=false) {
    if (!chrome.runtime?.sendMessage) return Promise.resolve(globalSkillsCache);
    if (readingGlobalSkills) {
      if (force) globalSkillsForcePending=true;
      return readingGlobalSkills;
    }
    const ttl=globalSkillsCache?.complete?15000:2500;
    if (!force && globalSkillsCheckedAt && Date.now()-globalSkillsCheckedAt<ttl) return Promise.resolve(globalSkillsCache);
    const previousCache=globalSkillsCache;
    const fetchGlobalGuide=async()=>{
      try {
        const g=await chrome.runtime.sendMessage({type:'gemini-office:project-folder',operation:'global_skills',path:'global'});
        return g?.ok ? g : null;
      } catch { return null; }
    };
    const fetchOnce=async()=>{
      try {
        const list=offset=>chrome.runtime.sendMessage({type:'gemini-office:project-folder',operation:'skill_library',path:'global',query:'',offset});
        const res=await list(0);
        if (res?.ok && Array.isArray(res.matches)) {
          let globalInst=res.global_instructions || res.instructions || null;
          let instRev=res.instructions_revision || '';
          const sameSkillRev=globalSkillsCache?.complete && res.skills_revision && globalSkillsCache.skills_revision===res.skills_revision;
          if (!globalInst) {
            const gRes=await fetchGlobalGuide();
            if (gRes) {
              globalInst=gRes.global_instructions || gRes.instructions || null;
              instRev=gRes.instructions_revision || instRev;
            }
          }
          if (sameSkillRev) {
            const prevInstText=globalSkillsCache.global_instructions?.text || '';
            const nextInstText=globalInst?.text || '';
            if (prevInstText===nextInstText && (globalSkillsCache.instructions_revision || '')===(instRev || '')) {
              return globalSkillsCache;
            }
            globalSkillsCache={
              ...globalSkillsCache,
              ...(globalInst?{global_instructions:globalInst,instructions:globalInst}:{global_instructions:null,instructions:null}),
              instructions_revision:instRev || (globalInst?.text?(globalInst.file||'')+':'+globalInst.text.length:'')
            };
            return globalSkillsCache;
          }
          const skills=[], labels={};
          let page=res,offset=0;
          while (true) {
            for (const row of page.matches) {
              if (!row?.document) continue;
              const doc=normalizeGlobalRef(row.document);
              if (!isGlobalSkillRef(doc)) continue;
              skills.push(doc);
              labels[doc]={...row,document:doc,scope:'global'};
            }
            if (page.next_offset==null) break;
            if (!Number.isSafeInteger(page.next_offset) || page.next_offset<=offset) throw Error('技能目录分页位置无效');
            offset=page.next_offset;
            page=await list(offset);
            if (!page?.ok || !Array.isArray(page.matches) || page.skills_revision!==res.skills_revision) throw Error('技能目录已变化');
          }
          const unique=[...new Set(skills)];
          const rev=res.skills_revision || res.revision || unique.join('|');
          globalSkillsCache={
            complete:true,global_skills:unique,
            global_skill_labels:labels,
            skill_labels:labels,
            global_skill_dirs:['~/.gemini/skills','~/.agents/skills'],
            ...(globalInst?{global_instructions:globalInst,instructions:globalInst}:{}),
            ...(instRev || globalInst?.text?{instructions_revision:instRev || (globalInst.file||'')+':'+globalInst.text.length}:{}),
            skill_documents:true,
            skill_library:true,
            root:typeof res.root==='string'?res.root:'',
            key:typeof res.key==='string'?res.key:'',
            skills_revision:rev,
            revision:rev
          };
          return globalSkillsCache;
        }
        const fallbackRes=(res?.ok && (Array.isArray(res.global_skills) || res.global_instructions || res.instructions))
          ? res : await fetchGlobalGuide();
        if (fallbackRes?.ok && (Array.isArray(fallbackRes.global_skills) || fallbackRes.global_instructions || fallbackRes.instructions)) {
          const unique=Array.isArray(fallbackRes.global_skills)?[...new Set(fallbackRes.global_skills.map(normalizeGlobalRef))]:[];
          const labels={};
          for (const [k,v] of Object.entries(fallbackRes.global_skill_labels || fallbackRes.skill_labels || {})) {
            if (isGlobalSkillRef(k)) labels[normalizeGlobalRef(k)]={...v,scope:'global'};
          }
          const globalInst=fallbackRes.global_instructions || fallbackRes.instructions || null;
          const instRev=fallbackRes.instructions_revision || (globalInst?.text?(globalInst.file||'')+':'+globalInst.text.length:'');
          const rev=fallbackRes.skills_revision || fallbackRes.revision || unique.join('|');
          globalSkillsCache={
            global_skills:unique,
            global_skill_labels:labels,
            skill_labels:labels,
            global_skill_dirs:fallbackRes.global_skill_dirs || ['~/.gemini/skills','~/.agents/skills'],
            ...(globalInst?{global_instructions:globalInst,instructions:globalInst}:{}),
            ...(instRev?{instructions_revision:instRev}:{}),
            skill_documents:fallbackRes.skill_documents!==false,
            skill_library:fallbackRes.skill_library!==false,
            root:typeof fallbackRes.root==='string'?fallbackRes.root:'',
            key:typeof fallbackRes.key==='string'?fallbackRes.key:'',
            skills_revision:rev,
            revision:rev
          };
          return globalSkillsCache;
        }
      } catch {}
      return globalSkillsCache;
    };
    const req=(async()=>{
      let attempts=0;
      do {
        globalSkillsForcePending=false;
        await fetchOnce();
      } while (globalSkillsForcePending && ++attempts<4);
      return globalSkillsCache;
    })().finally(()=>{
      readingGlobalSkills=null;
      globalSkillsForcePending=false;
      globalSkillsCheckedAt=Date.now();
      if (previousCache!==globalSkillsCache) { notify('panel'); notify('native-project'); }
    });
    readingGlobalSkills=req;
    return req;
  }
  function refreshProject(project,force=false) {
    if (!project?.root) return Promise.resolve();
    const path=project.root;
    if (readingFolders.has(path)) {
      if (force) forcedReads.add(path);
      return readingFolders.get(path);
    }
    const ttl=folders.get(path)?.error?1500:10000;
    if (!force && Date.now()-(checkedAt.get(path) || 0)<ttl) return Promise.resolve();
    if (force) forcedReads.add(path);
    const describe=refresh=>readFolder('describe',path,refresh,project.folderKey).then(info=>{
      if (info.root!==path) {folders.set(path,info);checkedAt.set(path,checkedAt.get(info.root));}
    }).catch(err=>{folders.set(path,{error:err.message});checkedAt.set(path,Date.now());});
    const read=describe(force).then(()=>{
      if (!force && forcedReads.has(path)) return describe(true);
    })
      .finally(()=>{readingFolders.delete(path);forcedReads.delete(path);notify('panel');notify('native-project');});
    readingFolders.set(path,read);
    return read;
  }
  document.addEventListener('focusin',event=>{
    if (event.target?.closest?.(DOM.editor)) {
      const proj=records.get('project:'+projectId());
      if (proj?.root) {
        void refreshProject(proj);
        if (folders.get(proj.root)?.more_global_skills) void refreshGlobalSkills();
      }
      else void refreshGlobalSkills();
    }
  });
  function parseNamedInputs(text) {
    const question=original(text);
    const mentions=[...question.matchAll(/[A-Za-z]:[\\/][^<>:"|?*\r\n《》“”，；。]{1,2040}?\.(?:xlsx?|xlsm|csv|tsv|docx?|pdf|pptx|txt|md|log|jsonl?|xml|ya?ml|png|jpe?g|webp|zip|html?)(?![\w.])/gi)].slice(0,12);
    const files=mentions.map(m=>m[0]);
    const outputs=mentions.filter(m=>{
      const before=question.slice(Math.max(0,m.index-45),m.index);
      const verb=/(?:另存为|保存[到至为]|输出[到至为]|发布[到至]|导出[到至为]|写入|save (?:as|to)|publish to|export to)[\s《“"'：:]*$/i.exec(before);
      return verb && !/(?:不要|禁止|不必|别|do not|don't|never)\s*$/i.test(before.slice(0,verb.index));
    }).map(m=>m[0]);
    return {files,outputs};
  }
  function namedInputs(text='',expectedProjectId) {
    const {files,outputs}=parseNamedInputs(text);
    if (!files.length) return null;
    const startPath=route();
    const send=()=>{
      const bound=records.get('project:'+projectId());
      if (!bound?.folderKey || startPath!==route() || (expectedProjectId && bound.id!==expectedProjectId)) return null;
      return chrome.runtime.sendMessage({type:'gemini-office:project-folder',operation:'named_inputs',path:bound.root,files,outputs}).catch(()=>null);
    };
    if (!loaded) return loadError?null:ready.then(send);
    return send();
  }
  const isResetTaskText=text=>/^(?:新任务|换个任务|换个话题|new task\b)/i.test(original(text));
  const continuesTask=text=>{
    const q=original(text);
    if (!q || isResetTaskText(q)) return false;
    return /^(?:请)?(?:继续|接着|顺便|再(?:帮我|把|补充|核对|查|看|加|改|修|跑|试|处理|汇总|导出|检查|验证)|还有|另外|同时|以及|基于(?:上面|刚才|前面|这个|当前)|按(?:照)?(?:上面|刚才|前面|同样|原)|把(?:剩下|其余|刚才|上面|这个)|continue\b|resume\b|also\b|next\b|follow(?:ing)?\s+up)/i.test(q) ||
      /(?:刚才|上面|前面|上一段|上一轮|剩下|剩余|未完成|下一步|同一|原口径|原标准|同上)/.test(q);
  };
  function recordActiveSkill(ref,meta={}) {
    const raw=typeof ref==='string'?ref:(ref?.document || ref?.id || '');
    const normalized=isGlobalSkillRef(raw)?normalizeGlobalRef(raw):String(raw || '').trim();
    if (!normalized) return false;
    const path=route();
    let set=loadedSkillsByRoute.get(path);
    if (!set) {set=new Set();loadedSkillsByRoute.set(path,set);}
    set.add(normalized);
    if (set.size>16) {
      const trimmed=[...set].slice(-16);
      loadedSkillsByRoute.set(path,new Set(trimmed));
    }
    const current=binding(path);
    if (current?.sent) {
      const prior=Array.isArray(current.sent.turnSkills)?current.sent.turnSkills:[];
      if (!prior.includes(normalized)) {
        const nextSkills=[...new Set([...prior,normalized])].slice(-8);
        const updated={...current,sent:{...current.sent,turnSkills:nextSkills}};
        setRecord('chat:'+path,updated);
        if (storage && chatRoute(path)) {
          void updateChat(path,latest=>{
            const baseSent=latest?.sent || current.sent || {};
            const baseList=Array.isArray(baseSent.turnSkills)?baseSent.turnSkills:[];
            if (baseList.includes(normalized)) return null;
            return {...latest,path,sent:{...baseSent,turnSkills:[...new Set([...baseList,normalized])].slice(-8)}};
          }).catch(()=>{});
        }
      }
    }
    return true;
  }
  function skillsForContinuation(text,ongoing=false) {
    if (isResetTaskText(text)) return;
    if (!ongoing && !continuesTask(text)) return;
    const path=route();
    const last=binding(path)?.sent,project=records.get('project:'+projectId());
    const fromSent=(last && last.project===projectId() && last.folderKey===(project?.folderKey || '') && Array.isArray(last.turnSkills))
      ? last.turnSkills : [];
    const fromLoaded=[...(loadedSkillsByRoute.get(path) || [])];
    const refs=[...new Set([...fromSent,...fromLoaded])].slice(-8);
    if (!refs.length) return;
    return {project:projectId(),folderKey:project?.folderKey || '',refs};
  }
  function withCarriedSkills(text,carry) {
    if (!carry?.refs?.length || carry.project!==projectId() ||
      carry.folderKey!==(records.get('project:'+projectId())?.folderKey || '')) return text;
    return [text,...carry.refs.map(ref=>'@{'+ref+'}')].join(' ');
  }
  function beforeSend(text='',carry) {
    if (chrome.runtime?.id) chrome.runtime.sendMessage({type:'gemini-office:wake-business'}).catch(()=>{});
    syncRoute();
    const path=route();
    const history=globalThis.GeminiOfficeWorkspace?.history;
    const req=history?.request(original(text));
    const skills=prepareSkills(withCarriedSkills(text,carry),path);
    if (!req && !carry) return skills;
    const read=req && (loaded?history.resolve(req,projectId()):ready.then(()=>history.resolve(req,projectId())));
    return Promise.all([skills,read]).then(([pages,historyText])=>route()===path?{...pages,historyText,carry}:null);
  }
  function prepareSkills(text,path) {
    if (!loaded) return loadError?null:ready.then(()=>loaded && route()===path?prepareSkills(text,path):null);
    const project=records.get('project:'+projectId());
    if (!project?.root) {
      if (globalSkillsInfo()) {void refreshGlobalSkills();return readMentionedSkills(text);}
      if (/[@＠]\{(?:~|global)\//.test(text)) return readMentionedSkills(text);
      if (!chrome.runtime?.sendMessage || (!chrome.runtime?.id && !/[@＠]/.test(text))) return null;
      if (globalSkillsCheckedAt && !/[@＠]/.test(text)) {void refreshGlobalSkills();return null;}
      const reading=refreshGlobalSkills();
      if (!readingGlobalSkills) return readMentionedSkills(text);
      let timer;
      const cap=new Promise(resolve=>{timer=setTimeout(resolve,450);});
      return Promise.race([reading,cap]).finally(()=>clearTimeout(timer))
        .then(()=>route()===path && projectId()===(project?.id || '')?readMentionedSkills(text):null);
    }
    const cached=folders.get(project.root);
    const warm=!!cached && !cached.error;
    void refreshProject(project);
    const waiting=readingFolders.get(project.root);
    // Stale-while-revalidate: use warm cached folder info immediately while background refresh runs;
    // cap cold/forced folder refresh at 800ms so sending never stalls 12s on cold host start.
    if (!waiting || (warm && !forcedReads.has(project.root))) return readMentionedSkills(text);
    let timer;
    const cap=new Promise(resolve=>{timer=setTimeout(resolve,800);});
    return Promise.race([waiting,cap]).finally(()=>clearTimeout(timer))
      .then(()=>route()===path && projectId()===project.id?readMentionedSkills(text):null);
  }
  async function openFolder() {
    const folder=await readFolder('choose_bind');
    return folder && saveProject({skills:[]},folder);
  }
  const pathSpelling=path=>String(path || '').trim().replace(/\//g,'\\').replace(/([^:\\])\\+$/,'$1').toLowerCase();
  async function saveProject({id,name,body,skills,root,expectedRev},boundFolder) {
    const known=records.get('project:'+id);
    let folder=boundFolder;
    if (root!==undefined) {
      if (!String(root).trim()) throw new Error('请选择项目文件夹或粘贴完整路径。');
      if (!known?.folderKey || pathSpelling(root)!==pathSpelling(known.root))
        folder=await readFolder('bind',String(root).trim());
    }
    const save=async()=>{
      const previous=id?await latest('project',id):null;
      checkRevision(previous,expectedRev);
      const index=folder && prefix+'folder:'+folder.key;
      if (index) {
        const owner=(await storage.get(index))[index] || all('project').find(p=>p.folderKey===folder.key)?.id;
        if (owner && owner!==id) {
          const key=prefix+'project:'+owner,existing=(await storage.get(key))[key];
          if (existing?.folderKey===folder.key) {
            if (id) throw new Error('这个文件夹已属于「'+existing.name+'」，可在项目列表中打开。');
            setRecord('project:'+existing.id,existing);
            return existing;
          }
        }
      }
      const project={...previous,id:id || crypto.randomUUID(),
        name:validatedText((name ?? previous?.name) || folder?.name?.slice(0,70),70,'项目名称',true),
        body:validatedText(body ?? previous?.body,4500,'项目说明'),
        skills:[...new Set(skills ?? previous?.skills)].filter(s=>records.has('skill:'+s)),rev:crypto.randomUUID(),
        updatedAt:Date.now()};
      if (folder || previous?.root) {
        project.root=folder?.root || previous.root;
        project.folderKey=folder?.key || previous.folderKey;
      }
      if (previous && previous.name===project.name && previous.body===project.body &&
          previous.folderKey===project.folderKey && JSON.stringify(previous.skills)===JSON.stringify(project.skills)) return previous;
      if (index) {
        await storage.set({[index]:project.id,[prefix+'project:'+project.id]:project});
        if (previous?.folderKey && previous.folderKey!==project.folderKey) {
          const oldIndex=prefix+'folder:'+previous.folderKey;
          const oldOwner=(await storage.get(oldIndex))[oldIndex];
          if (oldOwner===project.id) await storage.remove(oldIndex).catch(()=>{});
        }
        applyChange('project:'+project.id,project);
      } else await write('project:'+project.id,project);
      void pushProjectToRegistry(project);
      return project;
    };
    const bind=()=>folder?locked('folder:'+folder.key,save):save();
    return id?locked('project:'+id,bind):bind();
  }
  async function deleteProject(id) {
    if (!id) throw new Error('请选择要删除的项目。');
    if (!storage) throw new Error('扩展本地存储不可用，请重新加载扩展。');
    return locked('project:'+id,async()=>{
      const previous=records.get('project:'+id) || (await storage.get(prefix+'project:'+id))[prefix+'project:'+id];
      if (!previous) throw new Error('找不到这个项目。');
      const wasActive=projectId()===id;
      if (wasActive) {
        await exitProject().catch(()=>{});
      }
      const toRemove=[prefix+'project:'+id];
      if (previous.folderKey) {
        const idxKey=prefix+'folder:'+previous.folderKey;
        const owner=(await storage.get(idxKey))[idxKey];
        if (!owner || owner===id) toRemove.push(idxKey);
      }
      if (draftProject===id) {
        if (draftRoute(route())) await draftBinding('').catch(()=>{});
        draftProject='';
        try {sessionStorage.removeItem(draftKey);} catch {}
      }
      if (pending?.project===id) pending.project='';
      const chatUpdates={};
      for (const chat of all('chat')) {
        if (chat?.project===id && chatRoute(chat.path)) {
          chatUpdates[prefix+'chat:'+chat.path]={...chat,project:'',updatedAt:Date.now()};
          knownRegistryChats.delete(chat.path);
        }
      }
      if (Object.keys(chatUpdates).length) {
        await storage.set(chatUpdates);
        for (const [k,v] of Object.entries(chatUpdates)) applyChange(k.slice(prefix.length),v);
      }
      await storage.remove(toRemove);
      applyChange('project:'+id,undefined);
      if (previous.folderKey) applyChange('folder:'+previous.folderKey,undefined);
      void pushDeleteProjectToRegistry(id,previous.folderKey || '');
      notify('panel');notify('native-project');
      return {ok:true,id};
    });
  }
  function withSkill(project,id,enabled) {
    const skills=project.skills || [];
    if (skills.includes(id)===enabled) return project;
    return {...project,skills:enabled?[...skills,id]:skills.filter(key=>key!==id),rev:crypto.randomUUID(),updatedAt:Date.now()};
  }
  async function setProjectSkill(projectId,id,enabled) {
    return locked('project:'+projectId,async()=>{
      const project=await latest('project',projectId);
      const skill=await latest('skill',id);
      if (enabled && skill.archived) throw new Error('请先从归档中恢复这个技能。');
      const updated=withSkill(project,id,enabled);
      if (updated!==project) {
        await write('project:'+projectId,updated);
        void pushProjectToRegistry(updated);
      }
      return updated;
    });
  }
  function skillAlwaysMap() {
    const raw=records.get(SKILL_ALWAYS_KEY);
    return raw && typeof raw==='object' && !Array.isArray(raw)?raw:{};
  }
  function skillAlwaysTargetKey(skill) {
    if (!skill) return '';
    if (typeof skill==='string') return isGlobalSkillRef(skill)?normalizeGlobalRef(skill):skill.trim();
    if (typeof skill.document==='string' && skill.document.trim()) {
      return isGlobalSkillRef(skill.document)?normalizeGlobalRef(skill.document):skill.document.trim();
    }
    if (typeof skill.id==='string' && skill.id.trim()) return 'id:'+skill.id.trim();
    return '';
  }
  function skillAlwaysRevision() {
    const entries=Object.entries(skillAlwaysMap()).filter(([,v])=>typeof v==='boolean').sort(([a],[b])=>a<b?-1:(a>b?1:0));
    return entries.length?'sa:'+entries.map(([k,v])=>k+'='+(v?'1':'0')).join(','):'';
  }
  function skillHasTriggerWords(skill) {
    if (!skill) return false;
    if (Array.isArray(skill.triggers)) return skill.triggers.some(w=>String(w || '').trim().length>0);
    if (typeof skill.triggers==='string') return skill.triggers.trim().length>0;
    return false;
  }
  function effectiveSkillMode(skill) {
    if (!skill) return 'manual';
    const key=skillAlwaysTargetKey(skill);
    const map=skillAlwaysMap();
    if (key && typeof map[key]==='boolean') {
      if (map[key]===true) return 'always';
      if (skill.id && !skill.document) return matcher(skill).words.length?'keywords':'manual';
      return skillHasTriggerWords(skill)?'keywords':'manual';
    }
    if (skill.id && !skill.document) {
      return skill.mode || (matcher(skill).words.length?'keywords':'always');
    }
    const raw=skill.activation || skill.mode;
    if (['always','keywords','manual'].includes(raw)) return raw;
    return skillHasTriggerWords(skill)?'keywords':'manual';
  }
  const isSkillAlways=skill=>effectiveSkillMode(skill)==='always';
  async function clearSkillAlwaysOverride(targetKey) {
    if (!targetKey) return;
    const cur=skillAlwaysMap();
    if (!Object.hasOwn(cur,targetKey)) return;
    const next={...cur};
    delete next[targetKey];
    await locked(SKILL_ALWAYS_KEY,()=>write(SKILL_ALWAYS_KEY,next)).catch(()=>{});
    void pushPrefsToRegistry({skillAlways:next});
  }
  async function setSkillAlways(skill,alwaysOn) {
    const key=skillAlwaysTargetKey(skill);
    if (!key) throw new Error('无法识别要切换常驻状态的技能。');
    const enabled=Boolean(alwaysOn);
    await locked(SKILL_ALWAYS_KEY,async()=>{
      const next={...skillAlwaysMap(),[key]:enabled};
      await write(SKILL_ALWAYS_KEY,next);
      void pushPrefsToRegistry({skillAlways:next});
    });
    folderMatchers=new WeakMap();
    if (!enabled) {
      const dropRefs=skill?.document?[key]:(skill?.id?['技能库/'+skill.id,skill.id]:[]);
      if (dropRefs.length) await purgeActiveSkillRefs(dropRefs).catch(()=>{});
    }
    notify('panel');
    notify('native-project');
    return {ok:true,key,always:enabled,mode:effectiveSkillMode(skill)};
  }
  const activation=skill=>effectiveSkillMode(skill);
  const RESERVED_WIN_SLUG=/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
  function skillSlug(raw,fallbackId='') {
    let s=String(raw || '').normalize('NFKC').trim()
      .replace(/[^\u4e00-\u9fffA-Za-z0-9._-]+/g,'-')
      .replace(/-+/g,'-')
      .replace(/^[^A-Za-z0-9\u4e00-\u9fff]+/,'')
      .replace(/[.\s-]+$/,'')
      .slice(0,64);
    if (!s || s==='.' || s==='..' || RESERVED_WIN_SLUG.test(s)) {
      const suffix=String(fallbackId || crypto.randomUUID()).replace(/[^A-Za-z0-9_-]/g,'').slice(0,12) || 'custom';
      s=('skill-'+suffix).slice(0,64);
    }
    return s;
  }
  function liveDiskSkillDocs(folder=null) {
    const docs=new Set();
    const g=globalSkillsInfo();
    for (const f of Array.isArray(g?.global_skills)?g.global_skills:[]) docs.add(normalizeGlobalRef(f));
    const activeF=folder || folders.get(records.get('project:'+projectId())?.root);
    for (const f of Array.isArray(activeF?.skills)?activeF.skills:[]) docs.add(f);
    for (const f of Array.isArray(activeF?.global_skills)?activeF.global_skills:[]) docs.add(normalizeGlobalRef(f));
    return docs;
  }
  function isMigratedToLiveDisk(skill,folder=null) {
    if (!skill?.migratedDocument) return false;
    const normDoc=isGlobalSkillRef(skill.migratedDocument)?normalizeGlobalRef(skill.migratedDocument):skill.migratedDocument;
    return liveDiskSkillDocs(folder).has(normDoc);
  }
  async function saveDiskSkill({scope='global',slug,document,name,description,body,triggers,mode,project,files}) {
    const targetScope=scope==='project' || (document && !isGlobalSkillRef(document)) ? 'project' : 'global';
    if (targetScope==='project' && !project?.root) throw new Error('保存为项目技能前，请先绑定项目文件夹。');
    const cleanName=validatedText(name,70,'技能名称',true);
    const cleanBody=validatedText(body,128000,'流程步骤',true);
    const cleanDesc=description!==undefined?validatedText(description,500,'技能用途'):'';
    const rawTriggers=Array.isArray(triggers)?triggers.join(','):triggers;
    const words=[...new Set(validatedText(rawTriggers,1000,'触发词').split(/[,，、;；\n]/).map(s=>s.trim()).filter(Boolean))];
    const cleanMode=mode!==undefined?mode:(words.length?'keywords':'manual');
    if (!['manual','keywords','always'].includes(cleanMode)) throw new Error('请选择载入方式。');
    if (cleanMode==='keywords' && !words.length) throw new Error('请至少填写一个触发词。');
    const normDocArg=typeof document==='string' && SKILL_DOC_RE.test(document)?(isGlobalSkillRef(document)?normalizeGlobalRef(document):document):'';
    const fromDoc=normDocArg?normDocArg.split('/').at(-2):'';
    const cleanSlug=skillSlug(slug || fromDoc || cleanName);
    const skill_md=exportSkill({name:cleanName,description:cleanDesc,body:cleanBody,triggers:words,mode:cleanMode});
    if (!chrome.runtime?.sendMessage) return {ok:false,unavailable:true,error:'扩展本机通信不可用。'};
    let res=null;
    try {
      res=await chrome.runtime.sendMessage({
        type:'gemini-office:project-folder',
        operation:'save_skill',
        scope:targetScope,
        slug:cleanSlug,
        ...(normDocArg?{document:normDocArg}:{}),
        skill_md,
        ...(files && typeof files==='object'?{files}:{}),
        path:targetScope==='project'?project.root:'',
        project_root:targetScope==='project'?project.root:''
      });
    } catch (err) {
      return {ok:false,unavailable:true,error:err?.message || '无法连接本机技能服务。'};
    }
    if (!res?.ok || typeof res.document!=='string' || !SKILL_DOC_RE.test(res.document)) {
      return {ok:false,unavailable:!res || res.unavailable===true || /连接|离线|不可用|断开|offline|unavailable|disconnect|host|unsupported|未知|无效|不支持/i.test(res.error || ''),error:res?.error || '本机未支持磁盘技能写入。'};
    }
    const normDoc=isGlobalSkillRef(res.document)?normalizeGlobalRef(res.document):res.document;
    await clearSkillAlwaysOverride(normDoc);
    if (targetScope==='project' && project?.root) {
      await refreshProject(project,true).catch(()=>{});
    } else {
      await refreshGlobalSkills(true).catch(()=>{});
      const activeProj=records.get('project:'+projectId());
      if (activeProj?.root) void refreshProject(activeProj,true);
    }
    notify('panel');notify('native-project');
    return {
      ok:true,disk:true,scope:targetScope,slug:res.slug || cleanSlug,document:normDoc,
      skill_dir:res.skill_dir || '',name:cleanName,description:cleanDesc,body:cleanBody,triggers:words,mode:cleanMode
    };
  }
  async function recordDeletedBuiltins(ids) {
    const targetIds=[...new Set((ids || []).filter(id=>builtins.some(s=>s.id===id)))];
    if (!targetIds.length) return;
    const key=prefix+DELETED_BUILTINS_KEY;
    const run=async()=>{
      const saved=storage?(await storage.get(key))[key]:records.get(DELETED_BUILTINS_KEY);
      const merged=[...new Set([...(Array.isArray(saved)?saved:[]),...deletedBuiltinIds(),...targetIds])];
      if (storage) await storage.set({[key]:merged});
      applyChange(DELETED_BUILTINS_KEY,merged);
    };
    await locked(DELETED_BUILTINS_KEY,run);
  }
  async function purgeActiveSkillRefs(refs) {
    const dropSet=new Set();
    for (const raw of refs || []) {
      if (typeof raw!=='string' || !raw.trim()) continue;
      const clean=raw.trim();
      dropSet.add(clean);
      if (isGlobalSkillRef(clean)) {
        const norm=normalizeGlobalRef(clean);
        dropSet.add(norm);
        dropSet.add(norm.replace(/^~\//,'global/'));
      }
    }
    if (!dropSet.size) return;
    const filterList=list=>Array.isArray(list)
      ? list.filter(r=>!dropSet.has(r) && !(isGlobalSkillRef(r) && dropSet.has(normalizeGlobalRef(r))))
      : list;
    for (const [rPath,set] of loadedSkillsByRoute) {
      for (const ref of [...set]) {
        if (dropSet.has(ref) || (isGlobalSkillRef(ref) && dropSet.has(normalizeGlobalRef(ref)))) set.delete(ref);
      }
      if (!set.size) loadedSkillsByRoute.delete(rPath);
    }
    if (pending?.sent) {
      if (Array.isArray(pending.sent.turnSkills)) pending.sent.turnSkills=filterList(pending.sent.turnSkills);
      if (Array.isArray(pending.sent.inlineFiles)) pending.sent.inlineFiles=filterList(pending.sent.inlineFiles);
    }
    const curPath=route();
    const curChat=binding(curPath);
    if (curChat?.sent) {
      const nextTurn=filterList(curChat.sent.turnSkills);
      const nextInline=filterList(curChat.sent.inlineFiles);
      const changed=(Array.isArray(curChat.sent.turnSkills) && nextTurn.length!==curChat.sent.turnSkills.length) ||
        (Array.isArray(curChat.sent.inlineFiles) && nextInline.length!==curChat.sent.inlineFiles.length);
      if (changed) {
        const nextSent={
          ...curChat.sent,
          ...(Array.isArray(nextTurn)?{turnSkills:nextTurn}:{}),
          ...(Array.isArray(nextInline)?{inlineFiles:nextInline}:{})
        };
        setRecord('chat:'+curPath,{...curChat,sent:nextSent});
        if (storage && chatRoute(curPath)) {
          await updateChat(curPath,latest=>{
            if (!latest?.sent) return null;
            const lt=filterList(latest.sent.turnSkills);
            const li=filterList(latest.sent.inlineFiles);
            const lChanged=(Array.isArray(latest.sent.turnSkills) && lt.length!==latest.sent.turnSkills.length) ||
              (Array.isArray(latest.sent.inlineFiles) && li.length!==latest.sent.inlineFiles.length);
            if (!lChanged) return null;
            return {
              ...latest,
              path:curPath,
              sent:{
                ...latest.sent,
                ...(Array.isArray(lt)?{turnSkills:lt}:{}),
                ...(Array.isArray(li)?{inlineFiles:li}:{})
              }
            };
          }).catch(()=>{});
        }
      }
    }
  }
  async function deleteDiskSkill({scope,slug,document,project}) {
    const normDoc=typeof document==='string'?(isGlobalSkillRef(document)?normalizeGlobalRef(document):document):'';
    const targetScope=scope || (normDoc && !isGlobalSkillRef(normDoc)?'project':'global');
    const cleanSlug=slug || (normDoc?normDoc.split('/').at(-2):'');
    if (!cleanSlug) throw new Error('缺少要删除的技能标识。');
    if (targetScope==='project' && !project?.root) throw new Error('删除项目技能前，请先绑定项目文件夹。');
    if (!chrome.runtime?.sendMessage) throw new Error('本机服务不可用，暂时无法删除磁盘技能。');
    const res=await chrome.runtime.sendMessage({
      type:'gemini-office:project-folder',
      operation:'delete_skill',
      scope:targetScope,
      slug:cleanSlug,
      ...(normDoc?{document:normDoc}:{}),
      path:targetScope==='project'?project.root:'',
      project_root:targetScope==='project'?project.root:''
    });
    if (!res?.ok) throw new Error(res?.error || '未能删除磁盘技能（请确认本机服务在线）。');
    const resolvedDoc=normDoc || (typeof res.document==='string'?(isGlobalSkillRef(res.document)?normalizeGlobalRef(res.document):res.document):'');
    const purgeRefs=[];
    if (resolvedDoc) purgeRefs.push(resolvedDoc);
    // Remove any migrated legacy fallback shadow pointing to the deleted disk skill.
    if (resolvedDoc) {
      const shadows=all('skill').filter(s=>s?.migratedDocument && normalizeGlobalRef(s.migratedDocument)===resolvedDoc);
      if (shadows.length) {
        const shadowIds=shadows.map(s=>s.id);
        const shadowIdSet=new Set(shadowIds);
        const updatedProjects=[];
        for (const proj of all('project')) {
          if (proj?.skills?.some(sid=>shadowIdSet.has(sid))) {
            let nextProj=proj;
            for (const sid of shadowIds) nextProj=withSkill(nextProj,sid,false);
            if (nextProj!==proj) updatedProjects.push(nextProj);
          }
        }
        if (updatedProjects.length && storage) {
          await writeRecords(updatedProjects.map(p=>['project:'+p.id,p])).catch(()=>{});
          for (const p of updatedProjects) void pushProjectToRegistry(p);
        }
        if (storage) {
          const dropKeys=shadows.map(s=>prefix+'skill:'+s.id);
          await storage.remove(dropKeys).catch(()=>{});
        }
        const builtinShadowIds=shadowIds.filter(sid=>builtins.some(b=>b.id===sid));
        if (builtinShadowIds.length) await recordDeletedBuiltins(builtinShadowIds).catch(()=>{});
        for (const s of shadows) {
          applyChange('skill:'+s.id,undefined);
          purgeRefs.push('技能库/'+s.id,s.id);
        }
      }
    }
    if (purgeRefs.length) await purgeActiveSkillRefs(purgeRefs);
    if (resolvedDoc) await clearSkillAlwaysOverride(resolvedDoc);
    if (targetScope==='project' && project?.root) {
      await refreshProject(project,true).catch(()=>{});
    } else {
      await refreshGlobalSkills(true).catch(()=>{});
      const activeProj=records.get('project:'+projectId());
      if (activeProj?.root) void refreshProject(activeProj,true);
    }
    notify('panel');notify('native-project');
    return res;
  }
  async function deleteSkill(id) {
    if (!id) throw new Error('请选择要删除的技能。');
    const isBuiltin=builtins.some(s=>s.id===id);
    return locked('skill:'+id,async()=>{
      const existing=await latest('skill',id);
      const updatedProjects=[];
      for (const proj of all('project')) {
        if (proj?.skills?.includes(id)) {
          const nextProj=withSkill(proj,id,false);
          updatedProjects.push(nextProj);
        }
      }
      if (updatedProjects.length) {
        await writeRecords(updatedProjects.map(p=>['project:'+p.id,p]));
        for (const p of updatedProjects) void pushProjectToRegistry(p);
      }
      if (storage) await storage.remove(prefix+'skill:'+id);
      if (isBuiltin) await recordDeletedBuiltins([id]);
      applyChange('skill:'+id,undefined);
      await clearSkillAlwaysOverride('id:'+id);
      await purgeActiveSkillRefs(['技能库/'+id,id]);
      notify('panel');
      return {ok:true,id,previous:existing};
    });
  }
  function migrateLocalSkillsToDisk() {
    if (migratingLocalSkills) return migratingLocalSkills;
    if (!chrome.runtime?.id || !chrome.runtime?.sendMessage || !storage) return Promise.resolve({migrated:0});
    const job=(async()=>{
      const candidates=all('skill').filter(s=>s && !s.archived && s.rev!=='builtin-1' && !builtins.some(b=>b.id===s.id) && !s.diskMigrated && !s.migratedDocument);
      if (!candidates.length) return {migrated:0};
      const existingGlobalDocs=new Set((globalSkillsInfo()?.global_skills || []).map(normalizeGlobalRef));
      let migrated=0;
      for (const skill of candidates) {
        const slug=skillSlug(skill.name,skill.id);
        const expectedDoc='~/.gemini/skills/'+slug+'/SKILL.md';
        if (existingGlobalDocs.has(expectedDoc)) {
          const marked={...skill,diskMigrated:true,migratedDocument:expectedDoc,migratedAt:Date.now()};
          await write('skill:'+skill.id,marked).catch(()=>{});
          migrated++;
          continue;
        }
        const saved=await saveDiskSkill({
          scope:'global',slug,name:skill.name,description:skill.description || '',
          body:skill.body,triggers:skill.triggers || [],mode:activation(skill)
        }).catch(()=>null);
        if (saved?.ok && saved.document) {
          const marked={...skill,diskMigrated:true,migratedDocument:saved.document,migratedAt:Date.now()};
          await write('skill:'+skill.id,marked).catch(()=>{});
          existingGlobalDocs.add(saved.document);
          migrated++;
        } else {
          // Host offline or does not support save_skill: preserve all local skills untouched for read-only fallback.
          break;
        }
      }
      return {migrated};
    })().finally(()=>{ if (migratingLocalSkills===job) migratingLocalSkills=null; });
    migratingLocalSkills=job;
    return job;
  }
  async function saveSkill({id,name,description,body,triggers,mode,expectedRev},enableIn) {
    const key=id || crypto.randomUUID();
    const save=()=>locked('skill:'+key,async()=>{
      const old=id?await latest('skill',id):null;
      checkRevision(old,expectedRev);
      const words=validatedText(triggers,1000,'触发词').split(/[,，、;；\n]/).map(s=>s.trim()).filter(Boolean);
      let skill={...old,id:key,name:validatedText(name,70,'技能名称',true),
        body:validatedText(body,14000,'流程步骤',true),triggers:[...new Set(words)],rev:crypto.randomUUID()};
      if (description!==undefined) skill.description=validatedText(description,500,'技能用途');
      if (mode!==undefined) {
        if (!['manual','keywords','always'].includes(mode)) throw new Error('请选择载入方式。');
        if (mode==='keywords' && !words.length) throw new Error('请至少填写一个触发词。');
        skill.mode=mode;
      }
      const entries=[];
      let updatedProject=null;
      if (old && old.name===skill.name && old.body===skill.body && (old.description || '')===(skill.description || '') &&
          activation(old)===activation(skill) && JSON.stringify(old.triggers)===JSON.stringify(skill.triggers)) skill=old;
      else entries.push(['skill:'+key,skill]);
      if (enableIn) {
        if (skill.archived) throw new Error('请先从归档中恢复这个技能。');
        const project=await latest('project',enableIn);
        const updated=withSkill(project,key,true);
        if (updated!==project) {entries.push(['project:'+enableIn,updated]);updatedProject=updated;}
      }
      if (entries.length) await writeRecords(entries);
      if (mode!==undefined) await clearSkillAlwaysOverride('id:'+key);
      if (updatedProject) void pushProjectToRegistry(updatedProject);
      return skill;
    });
    return enableIn?locked('project:'+enableIn,save):save();
  }
  async function setArchived(kind,id,archived) {
    if (!['project','skill'].includes(kind)) throw new Error('请选择项目或技能。');
    return locked(kind+':'+id,async()=>{
      const value=await latest(kind,id);
      if (!!value.archived===archived) return;
      const updated={...value,archived,rev:crypto.randomUUID(),updatedAt:Date.now()};
      await write(kind+':'+id,updated);
      if (kind==='project') void pushProjectToRegistry(updated);
    });
  }
  async function skillLibrary(project,page) {
    const doc=page?.document!==undefined?normalizeGlobalRef(page.document):undefined;
    const isGlobalDoc=isGlobalSkillRef(doc);
    const nextPage=doc!==undefined?{...page,document:doc}:page;
    if (!project?.folderKey) {
      if (!isGlobalDoc && !page?.globalOnly) throw new Error('请先绑定项目文件夹。');
      const req={type:'gemini-office:project-folder',operation:'skill_library',path:'global',...nextPage};
      const result=await chrome.runtime.sendMessage(req);
      if (result?.ok) return result;
      throw new Error(result?.error || '无法读取全局技能。');
    }
    const result=await chrome.runtime.sendMessage({type:'gemini-office:project-folder',operation:'skill_library',
      path:project.root,key:project.folderKey,...nextPage});
    if (!result?.ok || result.key!==project.folderKey) throw new Error(result?.error || '无法读取项目技能。');
    return result;
  }
  function importSkill(text,filename) {
    const markdown = text.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').trim();
    const front = markdown.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
    const body = (front ? markdown.slice(front[0].length) : markdown).trim();
    const scalar=value=>{
      const s=value.trim();
      if (s.startsWith('"')) {try {const v=JSON.parse(s);if(typeof v==='string') return v;}catch {}}
      return s.replace(/^(['"])([\s\S]*)\1$/,'$2').replace(/''/g,"'");
    };
    const meta=front?.[1] || '';
    const name = scalar(meta.match(/^name:[ \t]*(.+)$/m)?.[1] || '') ||
      body.match(/^#\s+(.+)$/m)?.[1] || filename.replace(/\.md$/i,'');
    const description=scalar((meta.match(/^description:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)/m)?.[1] || '')
      .replace(/^[>|][-+]?[ \t]*\n/,'').trim().replace(/\s*\n\s*/g,' '));
    const raw=meta.match(/^triggers:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)/m)?.[1] || '';
    const triggers=raw.trim().replace(/^\[|\]$/g,'').split(/[,，、;；\n]/)
      .map(word=>scalar(word.trim().replace(/^-\s+/,''))).filter(Boolean).join('，');
    const mode=meta.match(/^activation:[ \t]*(manual|keywords|always)[ \t]*$/m)?.[1];
    return {name,body,triggers,...(description?{description}:{}),...(mode?{mode}:{})};
  }
  function exportSkill(skill) {
    const lines=['---','name: '+JSON.stringify(skill.name)];
    if (skill.description) lines.push('description: '+JSON.stringify(skill.description));
    const words=Array.isArray(skill.triggers)?skill.triggers:String(skill.triggers || '').split(/[,，、;；\n]/).filter(Boolean);
    if (words.length) lines.push('triggers:',...words.map(word=>'  - '+JSON.stringify(word)));
    lines.push('activation: '+activation(skill),'---','',skill.body,'');
    return lines.join('\n');
  }
  function original(text) {
    const frame=globalThis.GeminiOfficeProtocol?.parseTurn1Frame?.(text);
    if(frame)return frame.original;
    let value=String(text || '');
    const marker=value.lastIndexOf('\n\n'+start+'\n');
    const from=marker>=0?marker+2:value.lastIndexOf(start);
    const to=from>=0?value.lastIndexOf(end):-1;
    if (from>=0 && to>from) value=value.slice(0,from)+value.slice(to+end.length);
    value=value.replace(/【本机工具】[\s\S]*?【本机工具结束】/g,'');
    const nativeStart=value.lastIndexOf('【本机工具】');
    if (nativeStart>=0) value=value.slice(0,nativeStart);
    return value.trim();
  }
  function matcher(skill) {
    let spec=skillMatchers.get(skill);
    if (!spec) {
      const triggers=Array.isArray(skill.triggers)?skill.triggers:String(skill.triggers || '').split(/[,，、;；\n]/);
      spec={name:normalize(skill.name),words:triggers.map(normalize).filter(Boolean)};
      skillMatchers.set(skill,spec);
    }
    return spec;
  }
  function globalSkillsInfo() {
    return globalSkillsCache;
  }
  function utf8ByteLength(str) {
    const s=String(str || '');
    if (typeof TextEncoder==='function') return new TextEncoder().encode(s).length;
    return unescape(encodeURIComponent(s)).length;
  }
  function clipUtf8Bytes(str,maxBytes) {
    const s=String(str || '');
    if (utf8ByteLength(s)<=maxBytes) return s;
    let lo=0,hi=s.length;
    while (lo<hi) {
      const mid=Math.ceil((lo+hi)/2);
      if (utf8ByteLength(s.slice(0,mid))<=maxBytes) lo=mid;
      else hi=mid-1;
    }
    return s.slice(0,lo);
  }
  function formatRepoMap(repoMap,maxBytes=1200) {
    if (!repoMap) return {text:'',rev:''};
    if (typeof repoMap==='string') {
      const cleaned=repoMap.replace(/<dirty_files>[\s\S]*?<\/dirty_files>/gi,'')
        .split(/\r?\n/).filter(line=>!/^\s*(?:dirty_files|dirty|modified_files|untracked_files|branch)\s*[:=]/i.test(line))
        .map(line=>line.replace(/ \| branch: [^\n]+$/,'').replace(/^(hot: .*)$/,hot=>hot.replace(/ \[[ MADRCUT?!]{1,2}\](?=,| in:|$)/g,''))).join('\n')
        .trim().replace(/^<repo_map>\s*/,'').replace(/\s*<\/repo_map>$/,'').trim();
      const body=clipUtf8Bytes(cleaned,Math.max(0,maxBytes-'<repo_map>\n\n</repo_map>'.length)).trimEnd();
      if (!body) return {text:'',rev:''};
      const text='<repo_map>\n'+body+'\n</repo_map>';
      return {text,rev:text};
    }
    if (typeof repoMap!=='object' || Array.isArray(repoMap)) return {text:'',rev:''};
    const stack=Array.isArray(repoMap.stack)?repoMap.stack.filter(Boolean).slice(0,8):[];
    const scripts=Array.isArray(repoMap.scripts)?repoMap.scripts.filter(Boolean).slice(0,8):[];
    const hotFiles=Array.isArray(repoMap.hot_files)?repoMap.hot_files.filter(Boolean).slice(0,8)
      .map(path=>String(path).replace(/ \[[ MADRCUT?!]{1,2}\](?= in:|$)/g,'')):[];
    const hotSymbols=Array.isArray(repoMap.hot_symbols)?repoMap.hot_symbols.filter(Boolean).slice(0,4):[];
    const tree=Array.isArray(repoMap.tree)?repoMap.tree.filter(Boolean).slice(0,18):[];
    const manifests=Array.isArray(repoMap.manifests)?repoMap.manifests.filter(Boolean).slice(0,6):[];
    if (!stack.length && !scripts.length && !hotFiles.length && !hotSymbols.length && !tree.length && !manifests.length) {
      return {text:'',rev:''};
    }
    const build=(tLim,hfLim,hsLim,sLim)=>{
      const lines=['<repo_map>'];
      if (stack.length) lines.push('stack: '+stack.join(', '));
      if (scripts.length && sLim>0) lines.push('scripts: '+scripts.slice(0,sLim).join(', '));
      if (hotFiles.length && hfLim>0) lines.push('hot: '+hotFiles.slice(0,hfLim).join(', '));
      if (hotSymbols.length && hsLim>0) lines.push('symbols: '+hotSymbols.slice(0,hsLim).join(' ; '));
      if (tree.length && tLim>0) lines.push('tree: '+tree.slice(0,tLim).join(', '));
      else if (manifests.length) lines.push('manifests: '+manifests.join(', '));
      lines.push('</repo_map>');
      return lines.join('\n');
    };
    let text=build(18,8,4,8);
    const tiers=[[12,6,3,6],[8,4,2,5],[5,3,1,4],[3,2,0,3],[0,1,0,2]];
    for (const [tLim,hfLim,hsLim,sLim] of tiers) {
      if (utf8ByteLength(text)<=maxBytes) break;
      text=build(tLim,hfLim,hsLim,sLim);
    }
    if (utf8ByteLength(text)>maxBytes) {
      const inner=text.replace(/^<repo_map>\n?/,'').replace(/\n?<\/repo_map>$/,'');
      const clipped=clipUtf8Bytes(inner,Math.max(40,maxBytes-24)).trimEnd();
      text='<repo_map>\n'+clipped+'\n</repo_map>';
    }
    return {text,rev:text};
  }
  function skillLabelHasScripts(label) {
    if (!label || typeof label!=='object') return false;
    return !!(label.has_scripts || label.scripts===true || (Array.isArray(label.scripts) && label.scripts.length) ||
      (Array.isArray(label.skill_resources?.scripts) && label.skill_resources.scripts.length));
  }
  function buildSkillCatalog(folder,globalFolder,maxItems=25) {
    const bySlug=new Map();
    const clipDesc=s=>{
      const t=String(s || '').replace(/\s+/g,' ').trim();
      return t.length<=72?t:t.slice(0,71).trimEnd()+'…';
    };
    const projectFiles=Array.isArray(folder?.skills)?folder.skills:[];
    for (const file of projectFiles) {
      const slug=String(file || '').split('/').at(-2) || file;
      const slugKey=normalize(slug);
      if (!slugKey || bySlug.has(slugKey)) continue;
      const label=folder?.skill_labels?.[file] || {};
      const name=String(label.name || slug).trim();
      bySlug.set(slugKey,{slug,name,scope:'project',desc:clipDesc(label.description),file,hasScripts:skillLabelHasScripts(label)});
    }
    const globalSource=folder?.more_global_skills && globalSkillsCache?.complete
      ? globalSkillsCache
      : (Array.isArray(folder?.global_skills) && folder.global_skills.length ? folder : (globalFolder || globalSkillsCache));
    const globalList=[
      ...(Array.isArray(folder?.global_skills)?folder.global_skills:[]),
      ...(Array.isArray(globalSource?.global_skills)?globalSource.global_skills:[]),
      ...(Array.isArray(globalFolder?.global_skills)?globalFolder.global_skills:[])
    ];
    const seenGlobal=new Set();
    for (const rawFile of globalList) {
      const file=normalizeGlobalRef(rawFile);
      if (!file || seenGlobal.has(file)) continue;
      seenGlobal.add(file);
      const slug=String(file).split('/').at(-2) || file;
      const slugKey=normalize(slug);
      if (!slugKey || bySlug.has(slugKey)) continue;
      const alt=file.replace(/^~\//,'global/');
      const label={
        ...(globalFolder?.global_skill_labels?.[alt] || globalFolder?.skill_labels?.[alt]),
        ...(folder?.global_skill_labels?.[alt] || folder?.skill_labels?.[alt]),
        ...(globalSource?.global_skill_labels?.[alt] || globalSource?.skill_labels?.[alt]),
        ...(globalFolder?.global_skill_labels?.[file] || globalFolder?.skill_labels?.[file]),
        ...(folder?.global_skill_labels?.[file] || folder?.skill_labels?.[file]),
        ...(globalSource?.global_skill_labels?.[file] || globalSource?.skill_labels?.[file])
      };
      const name=String(label.name || slug).trim();
      bySlug.set(slugKey,{slug,name,scope:'global',desc:clipDesc(label.description),file,hasScripts:skillLabelHasScripts(label)});
    }
    const cmp=(a,b)=>a<b?-1:(a>b?1:0);
    const allEntries=[...bySlug.values()].sort((a,b)=>{
      if (a.scope!==b.scope) return a.scope==='project'?-1:1;
      return cmp(normalize(a.slug),normalize(b.slug)) || cmp(a.slug,b.slug);
    });
    const entries=allEntries.slice(0,maxItems);
    const rev=[
      folderCatalogRevision(folder) || '',
      globalFolder?.skills_revision || globalFolder?.revision || '',
      allEntries.map(e=>e.slug+':'+e.scope+':'+e.name+(e.hasScripts?':s':'')).join(',')
    ].join('|');
    const overflow=allEntries.length>maxItems || !!folder?.more_skills || !!folder?.more_global_skills;
    const formatEntry=e=>{
      const metaParts=[e.slug];
      if (!overflow) metaParts.push('doc:'+e.file);
      if (e.hasScripts) metaParts.push('scripts');
      return '- '+e.name+' ['+e.scope+']'+(e.desc?': '+e.desc:'')+' ('+metaParts.join(', ')+')';
    };
    const text=entries.length
      ? '<available_skills>\n'+
        entries.map(formatEntry).join('\n')+
        '\n</available_skills>'+
        (overflow?'\n（已列前 '+entries.length+' 项技能；可用 office.project_context 检索或加载完整步骤）':'')
      : '';
    return {entries,total:allEntries.length,overflow,rev,text};
  }
  function folderCatalogRevision(folder) {
    const rev=folder?.skills_revision || folder?.revision || '';
    const base=folder?.more_global_skills && globalSkillsCache?.complete?rev+'|'+globalSkillsCache.skills_revision:rev;
    const saRev=skillAlwaysRevision();
    return saRev?(base?base+'|'+saRev:saRev):base;
  }
  function fileMatchers(folder) {
    const activeFolder = folder || globalSkillsInfo();
    if (!activeFolder) return [];
    const globals=(folder?.more_global_skills && globalSkillsCache?.complete) || (!Array.isArray(folder?.global_skills) && globalSkillsCache?.global_skills?.length) ? globalSkillsCache : activeFolder;
    const cached=folderMatchers.get(activeFolder);
    if (cached?.globals===globals) return cached.specs;
    const projectFiles = Array.isArray(folder?.skills) ? folder.skills : [];
    const globalFiles = Array.isArray(globals.global_skills) ? globals.global_skills.map(normalizeGlobalRef) : [];
    // Deduplicate strictly with Project > Global precedence by slug (keeping distinct project files intact).
    const projectSlugs=new Set();
    const seenFiles=new Set();
    const allFiles=[];
    for (const file of projectFiles) {
      if (!file || seenFiles.has(file)) continue;
      seenFiles.add(file);
      const slugKey=normalize(String(file).split('/').at(-2) || '');
      if (slugKey) projectSlugs.add(slugKey);
      allFiles.push(file);
    }
    const seenGlobalSlugs=new Set();
    for (const file of globalFiles) {
      if (!file || seenFiles.has(file)) continue;
      const slugKey=normalize(String(file).split('/').at(-2) || '');
      if (slugKey && (projectSlugs.has(slugKey) || seenGlobalSlugs.has(slugKey))) continue;
      seenFiles.add(file);
      if (slugKey) seenGlobalSlugs.add(slugKey);
      allFiles.push(file);
    }
    const specs=allFiles.map(file=>{
      const isGlobal=isGlobalSkillRef(file);
      const source=isGlobal?globals:activeFolder;
      const alt=isGlobal?file.replace(/^~\//,'global/'):'';
      const label={...(source.global_skill_labels?.[alt] || source.skill_labels?.[alt]),
        ...source.global_skill_labels?.[file],...source.skill_labels?.[file]};
      const slug=String(file).split('/').at(-2) || '';
      const names=[...new Set([slug,label.name].filter(Boolean).map(normalize))];
      const triggers=(label.triggers || []).map(normalize).filter(word=>word.length>1);
      const ov=skillAlwaysMap()[file];
      const rawMode=ov===true?'always':(ov===false?(triggers.length?'keywords':'manual'):label.activation);
      const mode=['always','keywords','manual'].includes(rawMode)?rawMode:(triggers.length?'keywords':'default');
      return {file,slug:normalize(slug),names,mode,triggers,isGlobal,words:[...names,...triggers].filter(word=>word.length>1)};
    });
    folderMatchers.set(activeFolder,{globals,specs});
    return specs;
  }
  function skillRequest(task,selected,files) {
    const named=new Set();
    const natural=()=>({explicit:false,named:naturalSkillNames(task,[...files,...selected.map(s=>({names:[matcher(s).name]}))]),task});
    if (!task.includes('@')) return natural();
    const names=[...new Set([...selected.map(s=>matcher(s).name),...files.flatMap(s=>s.names)])]
      .filter(Boolean).sort((a,b)=>b.length-a.length);
    let rest='',from=0;
    for (let at=task.indexOf('@');at>=0;at=task.indexOf('@',from)) {
      const name=!/[\w.+-]/.test(task[at-1] || '') && names.find(n=>task.startsWith(n,at+1) &&
        !(/[a-z0-9_-]$/i.test(n) && /^[a-z0-9_-]/i.test(task.slice(at+1+n.length))));
      rest+=task.slice(from,at);
      if (name) {named.add(name);rest+=' ';from=at+1+name.length;}
      else {rest+='@';from=at+1;}
    }
    return named.size?{explicit:true,named,task:rest+task.slice(from)}:natural();
  }
  function matchingFiles(specs,request) {
    const named=[],candidates=[];
    for (const spec of specs) {
      if (spec.names.some(name=>request.named.has(name)) || spec.mode==='always') named.push(spec.file);
      else if (spec.mode!=='manual') {
        const weight=spec.words.reduce((best,word)=>request.task.includes(word)?Math.max(best,word.length):best,0);
        if (weight) candidates.push({file:spec.file,weight});
      }
    }
    candidates.sort((a,b)=>b.weight-a.weight);
    return [...named,...candidates.slice(0,3).map(entry=>entry.file)];
  }
  function naturalSkillNames(task,files) {
    const found=new Map();
    for (const {names} of files) for (const name of names) {
      if (!name) continue;
      let at=task.indexOf(name);
      while (at>=0) {
        const before=task.slice(Math.max(0,at-100),at).replace(/[\s《「“"']+$/u,'');
        const after=task.slice(at+name.length);
        const invoked=/(?:按照|依照|参照|参考|根据|套用|复用|使用|采用|遵循|按|用|\b(?:use|using|follow|apply)(?: (?:the|our|my))?)$/iu.exec(before);
        const negated=invoked && /(?:不要|无需|不用|不必|别|勿|不|跳过|without|do not|don't|avoid)\s*(?:再|继续|to)?$/iu.test(before.slice(0,invoked.index).trimEnd());
        if ((task===name || invoked && !negated) && !(/[\w-]$/.test(name) && /^[\w-]/.test(after)) && name.length>(found.get(at)?.length || 0)) found.set(at,name);
        at=task.indexOf(name,at+name.length);
      }
    }
    return new Set(found.values());
  }
  function resolveSkills(text,project,folder) {
    const activeLocal=skill=>skill && !skill.archived && !isMigratedToLiveDisk(skill,folder);
    const alwaysLocals=all('skill').filter(skill=>activeLocal(skill) && activation(skill)==='always');
    const baseSelected=project
      ? (project.skills || []).map(id=>records.get('skill:'+id)).filter(activeLocal)
      : all('skill').filter(skill=>activeLocal(skill) && activation(skill)!=='manual');
    const selected=[...new Map([...alwaysLocals,...baseSelected].map(s=>[s.id,s])).values()];
    const files=fileMatchers(folder), documents=new Set(), autoDocuments=new Set(), namedIds=new Set(), conflicts=[];
    // A qualified reference from the picker identifies a particular file or library entry even when names collide.
    const task=normalize(text.replace(/[@＠]\{(?:技能库\/([\w-]+)|((?:(?:~|global)\/)?\.(?:gemini|agents)\/skills\/(?!\.{1,2}\/)[^/\\\r\n]+\/SKILL\.md))\}/gu,(_,id,file)=>{
      if (file && (project?.folderKey || isGlobalSkillRef(file))) documents.add(isGlobalSkillRef(file)?normalizeGlobalRef(file):file);
      const skill=id && records.get('skill:'+id);
      if (skill && !skill.archived) {
        if (isMigratedToLiveDisk(skill,folder)) documents.add(normalizeGlobalRef(skill.migratedDocument));
        else namedIds.add(id);
      }
      return ' ';
    }).replace(/[@＠]「([^」\n]{1,70})」/gu,'@$1 '));
    const pool=task.includes('@')?all('skill').filter(activeLocal):selected;
    const request=skillRequest(task,pool,files);
    const lookups=new Set();
    const partialCatalog=folder?.more_skills || folder?.more_global_skills;
    if (partialCatalog && folder.skill_library && task.includes('@')) {
      if (request.explicit) for (const name of request.named) lookups.add(name);
      for (const hit of task.matchAll(/(?<![\w.+-])@([^\s@{}，,。.!！?？;；、「」《》"'：:]{1,70})/gu)) {
        if (![...lookups].some(name=>name===hit[1] || name.startsWith(hit[1]+' ') || hit[1].startsWith(name))) lookups.add(hit[1]);
      }
    }
    for (const name of request.named) {
      if (lookups.has(name)) continue;
      const local=(request.explicit?pool:selected).filter(skill=>matcher(skill).name===name);
      let disk=files.filter(file=>file.names.includes(name));
      if (disk.length>1) {
        const projectDisk=disk.filter(file=>!file.isGlobal);
        if (projectDisk.length) disk=projectDisk;
      }
      if (local.length+disk.length===1) {
        if (local.length) namedIds.add(local[0].id);
        else documents.add(disk[0].file);
      } else if (local.length+disk.length>1) conflicts.push(name);
    }
    const keywordHits=[];
    for (const spec of files) {
      if (documents.has(spec.file)) continue;
      if (spec.names.some(name=>conflicts.includes(name) || lookups.has(name))) continue;
      if (spec.mode==='always') {
        autoDocuments.add(spec.file);
      } else if (spec.mode==='keywords' && spec.triggers.length) {
        const weight=spec.triggers.reduce((best,word)=>request.task.includes(word)?Math.max(best,word.length):best,0);
        if (weight) keywordHits.push({file:spec.file,weight});
      }
    }
    keywordHits.sort((a,b)=>b.weight-a.weight);
    for (const hit of keywordHits.slice(0,3)) autoDocuments.add(hit.file);
    const once=[...namedIds].filter(id=>!selected.some(s=>s.id===id)).map(id=>records.get('skill:'+id));
    return {selected,once,namedIds,documents,autoDocuments,conflicts,lookups,request,files};
  }
  function skillMention(skill,project) {
    const folder=folders.get(project?.root);
    const disk=fileMatchers(folder),name=skill.name || skill.document?.split('/').at(-2);
    const normalized=normalize(name);
    const libraryMatches=all('skill').filter(s=>!s.archived && !isMigratedToLiveDisk(s,folder) && matcher(s).name===normalized);
    let fileMatches=disk.filter(s=>s.names.includes(normalized));
    if (fileMatches.length>1) {
      const projMatches=fileMatches.filter(s=>!s.isGlobal);
      if (projMatches.length) fileMatches=projMatches;
    }
    const unique=libraryMatches.length+fileMatches.length===1 &&
      (skill.id?libraryMatches[0]?.id===skill.id:fileMatches[0]?.file===skill.document);
    if (unique && (!project?.folderKey || folder?.key===project.folderKey) && !folder?.more_skills && !folder?.more_global_skills && !/[\r\n@{}]/.test(name)) return '@'+name;
    return '@{'+(skill.document || '技能库/'+skill.id)+'}';
  }
  function readMentionedSkills(text) {
    const task=original(text);
    if (!task) return null;
    const project=records.get('project:'+projectId()),folder=project?.root?folders.get(project.root):null;
    const globalFolder=folder || globalSkillsInfo();
    const projectUsable=!!(project && folder?.skill_documents && folder.key===project.folderKey);
    const globalUsable=!!(globalFolder?.skill_documents!==false && Array.isArray(globalFolder?.global_skills) && globalFolder.global_skills.length);
    if (!projectUsable && !globalUsable && !/[@＠]\{(?:~|global)\//.test(task)) return null;
    const {documents,autoDocuments,lookups,request}=resolveSkills(task,project,projectUsable?folder:null);
    const last=binding(route())?.sent;
    const sameCatalog=projectUsable
      ? (last?.project===project.id && last.folderKey===folder.key && last.catalogRevision===folderCatalogRevision(folder))
      : (last?.project===(project?.id || '') && last.globalCatalogRevision===([globalFolder?.skills_revision || globalFolder?.revision || '',skillAlwaysRevision()].filter(Boolean).join('|')));
    const explicit=request.explicit || /[@＠]\{/.test(task);
    const allowRef=ref=>projectUsable || isGlobalSkillRef(ref);
    const needed=new Set([
      ...[...documents].map(ref=>isGlobalSkillRef(ref)?normalizeGlobalRef(ref):ref).filter(ref=>allowRef(ref) && (explicit || !sameCatalog || !last?.inlineFiles?.includes(ref))),
      ...[...autoDocuments].map(ref=>isGlobalSkillRef(ref)?normalizeGlobalRef(ref):ref).filter(ref=>allowRef(ref) && (!sameCatalog || !last?.inlineFiles?.includes(ref)))
    ]);
    if (!needed.size && (!projectUsable || !lookups.size)) return null;
    const read=(async()=>{
      const reply={key:projectUsable?project.folderKey:'',project:project?.id || '',pages:[],checked:[],localIds:[],choices:[],ambiguous:[],references:[]};
      if (projectUsable && lookups.size) {
        const results=await Promise.all([...lookups].slice(0,3).map(async name=>[name,await skillLibrary(project,{query:name})]));
        for (const [name,result] of results) {
          const local=all('skill').filter(s=>!s.archived && matcher(s).name===name);
          let files=(result.matches || []).filter(s=>[s.name,s.document.split('/').at(-2)].some(n=>normalize(n)===name));
          if (files.length>1) {
            const projFiles=files.filter(s=>!isGlobalSkillRef(s.document));
            if (projFiles.length) files=projFiles;
          }
          reply.checked.push(name);
          if (local.length+files.length===1) {
            if (local.length) reply.localIds.push(local[0].id);
            else {
              const ref=isGlobalSkillRef(files[0].document)?normalizeGlobalRef(files[0].document):files[0].document;
              needed.add(ref);reply.references.push(ref);
            }
          } else if (files.length || local.length) {
            reply.ambiguous.push(name);
          } else reply.choices.push('项目技能库未找到「'+name+'」。');
        }
      }
      const refs=[...new Set([...documents,...reply.references,...needed])].filter(ref=>needed.has(ref)).slice(0,8);
      if (!refs.length) return reply;
      const allGlobal=refs.every(isGlobalSkillRef);
      const targetRoot=projectUsable?project.root:'';
      if (!targetRoot && !allGlobal) return lookups.size?reply:null;
      let answer=await chrome.runtime.sendMessage({type:'gemini-office:project-folder',operation:'skill_documents',path:targetRoot,documents:refs});
      if (!answer?.ok && targetRoot && refs.some(ref=>!/^\.(?:gemini|agents)\/skills\//.test(ref))) {
        const localRefs=refs.filter(ref=>/^\.(?:gemini|agents)\/skills\//.test(ref));
        if (localRefs.length) answer=await chrome.runtime.sendMessage({type:'gemini-office:project-folder',operation:'skill_documents',path:targetRoot,documents:localRefs});
      }
      if (!answer?.ok || (projectUsable && answer.key!==project.folderKey) || !Array.isArray(answer.documents)) return lookups.size?reply:null;
      const refSet=new Set(refs);
      reply.pages=answer.documents
        .map(p=>({...p,document:isGlobalSkillRef(p.document)?normalizeGlobalRef(p.document):p.document}))
        .filter(p=>refSet.has(p.document) && typeof p.text==='string');
      return reply;
    })().catch(()=>null);
    // The message still carries the exact skill reference when this optional prefetch is slow.
    let timer;
    const fallback=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1200);});
    return Promise.race([read,fallback]).finally(()=>clearTimeout(timer));
  }
  function inlineSkillText(page,mcpActive,nativeMode=false,chatMode=false) {
    const dirNote=!chatMode && page.skill_dir?'\n技能目录：'+page.skill_dir:'';
    if (chatMode) {
      const cleaned=page.text.replace(/\n<!-- gemini-office-browser-v1 -->\n~~~json\n[^\n]+\n~~~\s*$/,'');
      return cleaned;
    }
    if (page.next_offset) return page.text+dirNote+'\n其余步骤可用 office.project_context 传 document="'+page.document+'" 和 offset='+page.next_offset+' 续读。';
    const name=mcpActive
      ? page.document.match(/^\.gemini\/skills\/([^/]+)\/SKILL\.md$/)?.[1]
      : nativeMode ? page.document.match(/(?:^|\/)\.(?:gemini|agents)\/skills\/([^/]+)\/SKILL\.md$/)?.[1] : null;
    const block=name && page.text.match(/\n<!-- gemini-office-browser-v1 -->\n~~~json\n([^\n]+)\n~~~\s*$/);
    if (!block) return page.text+dirNote;
    try {
      const recipe=JSON.parse(block[1]);
      if (recipe.plan?.draft?.review && Array.isArray(recipe.headers) && recipe.source_site && recipe.target_site) {
        if (nativeMode) {
          return page.text.slice(0,block.index)+dirNote+'\n使用 office.browser 按以上流程处理（来源站 '+recipe.source_site+'，草稿站 '+recipe.target_site+'）。核查映射原文可用 office.project_context 读 '+page.document+'。';
        }
        return page.text.slice(0,block.index)+dirNote+'\n用 office.browser_workflow 传 skill='+JSON.stringify(name)+
          '，来源站 '+recipe.source_site+'，草稿站 '+recipe.target_site+'。核查映射原文可用 office.project_context 读 '+page.document+'。';
      }
    } catch {}
    if (nativeMode) return page.text.slice(0,block.index)+dirNote+'\n核查映射原文可用 office.project_context 读 '+page.document+'。';
    return page.text+dirNote;
  }
  function plan(text,mcpActive,inline) {
    syncRoute();
    const path=route(), id=projectId(), project=records.get('project:'+id);
    const last=binding(path)?.sent || {};
    const preservedTurnSkills=isResetTaskText(text)
      ? []
      : [...new Set([...(Array.isArray(last.turnSkills)?last.turnSkills:[]),...(loadedSkillsByRoute.get(path) || [])])].slice(-8);
    if (inline?.quickReceipt)
      return {path,project:id,sent:{...last,turnSkills:preservedTurnSkills},suffix:'\n\n'+start+'\n'+inline.quickReceipt+'\n'+end};
    if (inline?.chatOnly)
      return {path,project:id,sent:{...last,turnSkills:preservedTurnSkills},suffix:inline.continuation?'\n\n'+start+'\n'+inline.continuation+'\n'+end:''};
    const chatMode=inline?.chatMode===true;
    const gemBundled=(!chatMode && inline?.gemBundledSections && typeof inline.gemBundledSections==='object')
      ? inline.gemBundledSections
      : null;
    const nativeMode=!mcpActive && !chatMode && !!globalThis.GeminiOfficeNative?.active?.();
    const allowToolHints=(mcpActive || nativeMode) && !chatMode;
    const sameProject = (last.project || '')===id;
    const sameRevision=sameProject && last.revision===project?.rev;
    const sameScope=sameProject && (Object.hasOwn(last,'folderKey')?last.folderKey===(project?.folderKey || ''):sameRevision);
    const hadTaskScope=sameScope && (Object.hasOwn(last,'taskScopeSent')?last.taskScopeSent===true:last.chatMode!==true);
    const currentGuide=last.routes===routeVersion;
    const sent={format:!!last.format,routes:last.routes || '',fileRoutes:currentGuide && !!last.fileRoutes,groupedRoute:!!last.groupedRoute,browserRoutes:currentGuide && !!last.browserRoutes,project:id,revision:project?.rev || '',folderKey:project?.folderKey || '',chatMode,taskScopeSent:chatMode?(sameScope?!!last.taskScopeSent:false):true,skills:{}};
    const priorSkills=sameScope?(last.skills || {}):{};
    sent.codeRoutes=currentGuide && sameScope && !!last.codeRoutes;
    sent.appRoutes=currentGuide && sameScope && !!last.appRoutes;
    const info=project?.root?folders.get(project.root):null;
    const folder=info?.key===project?.folderKey?info:null;
    const skillText=withCarriedSkills(text,inline?.carry);
    const {selected,once,namedIds,documents,autoDocuments,conflicts,lookups,request,files:filesInProject}=resolveSkills(skillText,project,folder);
    const parts=[];
    const staticParts={format:[],global:[],skills:[],project:[],repo:[]};
    const addStatic=(value,section='project')=>staticParts[section].push(value);
    const addSkillPages=(pages,scope)=>{
      const always=new Set(filesInProject.filter(s=>s.mode==='always').map(s=>s.file));
      const fixed=new Map();
      for(const page of pages){
        const ref=isGlobalSkillRef(page.document)?normalizeGlobalRef(page.document):page.document;
        const named=documents.has(ref)&&!always.has(ref);
        const heading=(named?'本轮点名的':'自动载入的')+scope+'技能 ';
        const body=heading+ref+'\n'+inlineSkillText(page,mcpActive,nativeMode,chatMode);
        if(always.has(ref))fixed.set(ref,body);
        else parts.push(body);
        if(!sent.inlineFiles.includes(ref))sent.inlineFiles=[...sent.inlineFiles.slice(-11),ref];
      }
      for(const ref of [...fixed.keys()].sort())addStatic(fixed.get(ref),'skills');
    };
    const tailParts=[];
    if (project?.folderKey && inline?.key===project.folderKey) {
      for (const id of inline.localIds || []) {
        const skill=records.get('skill:'+id);
        if (!skill || skill.archived) continue;
        namedIds.add(id);if (!selected.some(s=>s.id===id)) once.push(skill);
      }
      for (const name of inline.checked || []) lookups.delete(name);
      conflicts.push(...(inline.ambiguous || []));
      for (const ref of inline.references || []) documents.add(ref);
      tailParts.push(...(inline.choices || []));
    }
    if (lookups.size && !chatMode) tailParts.push('按点名检索当前项目技能：office.project_context 传 project_root 和 skill_query（'+[...lookups].join('、')+'），从唯一匹配读取正文。');
    if (inline?.continuedLookup) tailParts.push(inline.continuedLookup);
    if (inline?.historyText) tailParts.push('旧会话接续\n'+inline.historyText);
    if (!last.format && allowToolHints) {addStatic(format,'format');sent.format=true;}
    const legacyRouteHints=mcpActive && !nativeMode && !chatMode;
    if (legacyRouteHints && /桌面|下载目录|下载文件夹|资源管理器|快捷方式|(?:找|打开|启动).{0,32}(?:文件|文件夹|游戏|软件)|\b(?:desktop|file explorer|shortcut)\b/i.test(request.task)) {
      parts.push('找文件或文件夹用 windows.Window 的 find_file，传 directory 和 match，读取 matches 的实际路径。应用查找和启动用 windows.App。');
    }
    if(legacyRouteHints && !sent.appRoutes && /(?:游戏|应用|软件|程序|\.exe\b|game|application).{0,45}(?:打开|启动|运行|找到|查找)|(?:打开|启动|运行|找到|查找|launch|open|find).{0,45}(?:游戏|应用|软件|程序|\.exe\b|game|application)|(?:打开|启动|切到|在).{0,50}(?:消息|发送|联系人|点击|输入|填入|搜索|菜单)/i.test(request.task)) {
      parts.push('windows.App 的 find 或 launch 用应用原名，aliases 可带本地名和外文名。已确定入口就用 launch_executable，读取 verified 和 window.hwnd。启动中以 launch_status 查原入口。');
      sent.appRoutes=true;
    }
    if (legacyRouteHints && !currentGuide) parts.push('用户已点名的日常办公操作直接完成，自己观察、操作、核实目标。收到工具文字或图片回执，若目标尚未达成，直接继续调用可用工具。遇到具体错误先按回执恢复，确有服务限制时引用实际错误。桌面可直接用 windows.Window 的 snapshot 按 match 标题识别唯一窗口，返回 hwnd、view 和控件 ref。需要启动用 windows.App。图标或画布加 use_vision:true，观察同帧图片后选 mark 或 0–1000 的 point_1000。act 传 hwnd、view、request_id、steps，可在 act 加 use_vision:true 查看操作后的画面。自绘文本可在同一帧用 point_1000 聚焦并 type；拖拽传 drag、起点和 to_point_1000。等待画面文字用 expect.text_contains，可限定 region_1000。快捷键用 action:key 与 key，发往绑定窗口。合并当前视图能确定的步骤，布局变化后重新定位。dispatched 后读目标实际状态，超时用 status 查原编号。网页通过 office.browser 操作。独立工作页用 surface:work；用户点名的已开网页用 surface:daily 与 attach 直接传完整 url、request_id，读取返回的 tab_id 和控件。重复地址用 tabs 带 url 与 include_open:true 区分。');
    if (legacyRouteHints && !sent.codeRoutes && wantsCode(request.task)) {
      parts.push('本机编程传 project_root。office.code_context 的 mode=tree 列目录，mode=read 加 paths 批读源码及 sha256。office.project_context 的 search 可带 regex、glob、context_lines。用 office.batch 顺序提交 office.code_patch 和 office.code_check，前者传 base_sha256 和唯一 edits，新文件用 create_text，后者传 checks 中的 target 和 run_id。其他开发命令用 office.code_exec 的 argv。running 用原号查 status，修改后换新号复测，mode=diff 核对改动。');
      sent.codeRoutes=true;
    }
    if (legacyRouteHints && !currentGuide) {parts.push(commonRoutes+' 办公 Python 用 run_id、script、inputs、outputs，无项目也可用；按回执 finish 核验成品。扫描 PDF 用 office.inspect 传 render_page 读指定页图。独立办公步骤可用 office.batch。新任务用新编号，恢复原任务用原号。明确更新已有成品时传 output_path 和 overwrite:true。保留用户前台，网页操作使用后台工作页，有人输入时暂停。');sent.routes=routeVersion;}
    if (legacyRouteHints && !sent.fileRoutes && /下载文件夹|下载目录|刚下载|下载的|桌面上|微信|多份文件|两份文件|日志|跨表|两张表|两份表|查数|扫描件|\.(?:txt|log|xlsx?|docx?|csv|tsv|parquet|jsonl|pdf|png|jpe?g|webp)\b|[a-z]:[\\/]|(?:\bdownloads?\b)/i.test(text)) {
      parts.push(fileRoutes);sent.fileRoutes=true;
    }
    if (legacyRouteHints && !sent.groupedRoute && /excel|xlsx|工作簿|明细表|做.{0,4}表/i.test(text) && /明细/.test(text) && /汇总|合计|求和|总计/.test(text)) {
      parts.push(groupedRoute);sent.groupedRoute=true;
    }
    if (legacyRouteHints && !sent.browserRoutes && wantsBrowserWorkflow(request.task)) {
      parts.push(officeRoutes+' 已授权业务页用 browse.action=controls 查看按钮。查询、筛选、排序、切页签、展开条件和导出可带 scope、region 和稳定 request_id。同源子页可指定 source_frame。导出后回读下载文件。用户已要求正式提交单据时，draft.intent=submit_record，映射来源单号并核对回执。送审等通用按钮还需实际 form_title。');sent.browserRoutes=true;
    }
    if (project?.root) {
      const ref='gpf_'+project.folderKey.slice(0,20);
      // Stage A dedup: inject 项目根目录 on Turn 1, Chat->Task switch, or root change — never repeat identically every turn.
      sent.projectRoot=chatMode?(sameScope?(last.projectRoot || ''):''):project.root;
      if (!chatMode && (!hadTaskScope || !sameScope || (last.projectRoot || '')!==project.root)) {
        addStatic(nativeMode ? '项目根目录：'+project.root : '项目根目录（支持 project_root 时传此路径）：'+project.root+'\n旧版作业标识：'+ref);
      }
      const nextFolderRevision=folder?.revision || '';
      const nextCatalogRevision=folderCatalogRevision(folder);
      sent.folderRevision=chatMode?(sameScope?(last.folderRevision || ''):''):nextFolderRevision;
      sent.guideRevision=folder?.instructions_revision || nextFolderRevision;
      sent.catalogRevision=chatMode?(sameScope?(last.catalogRevision || ''):''):nextCatalogRevision;
      sent.inlineFiles=sameScope && (chatMode || last.catalogRevision===sent.catalogRevision) ? [...(last.inlineFiles || [])] : [];
      if (folder?.linked_folders && !chatMode) {
        const signature=JSON.stringify(folder.linked_folders);
        if (!hadTaskScope || last.linkedFolders!==signature) {
          if (folder.linked_folders.length) addStatic('此项目也可按绝对路径读写以下协作文件夹：\n'+folder.linked_folders.join('\n'));
          else if (last.linkedFolders && last.linkedFolders!=='[]') parts.push('项目的协作文件夹已全部移除。');
        }
        sent.linkedFolders=signature;
      } else if (chatMode && sameScope && Object.hasOwn(last,'linkedFolders')) {
        sent.linkedFolders=last.linkedFolders;
      }
      const projectHintMode=nativeMode?'native':'compat';
      const projectHintsKey=project.root+'|'+projectHintMode;
      sent.projectHintsKey=chatMode?(sameScope?(last.projectHintsKey || ''):''):projectHintsKey;
      if (!chatMode && (!hadTaskScope || !sameScope || (last.projectHintsKey || '')!==projectHintsKey)) {
        if (nativeMode) {
          addStatic('项目内相对路径按项目根目录解析。项目说明与技能可用 office.project_context（document/skill_query）读取。');
          if (!folder?.revision && !gemBundled?.projectGeminiMd) addStatic('需要项目说明时读取根目录的 GEMINI.md 或 AGENTS.md；目录不可用时报告实际错误。');
        } else {
          parts.push('文件名按项目根目录解析。office.project_context 传 directory="." 列文件，工具支持 search 时传关键词一次递归查文件名和文本原文。多份已知文件用 office.inspect_many。接手项目作业可查 office.status。');
          parts.push('若工具定义没有 project_root，文件用项目内完整路径。读说明和技能用 office.inspect。旧版作业工具的 job_id 由上述标识、下划线、任务名组成；列本项目任务时把标识本身作为 office.status 的 job_id。');
          if (!folder?.revision && !gemBundled?.projectGeminiMd) addStatic('需要项目说明时按当前工具定义读取根目录的 GEMINI.md 或 AGENTS.md；目录不可用时报告实际错误。');
        }
      }
      if (folder?.instructions && (!sameScope || sent.guideRevision!==(last.guideRevision || last.folderRevision))) {
        const {globalGuide,projectGuide}=projectGuideSections(folder,globalSkillsInfo()?.global_instructions);
        for(const [section,guide,bundled] of [['global',globalGuide,gemBundled?.globalGeminiMd],['project',projectGuide,gemBundled?.projectGeminiMd]]){
          if(!guide||bundled)continue;
          const offsets=guide.truncated_files || {[guide.truncated_file || guide.file]:guide.next_offset};
          const pages=Object.entries(offsets).filter(([,offset])=>Number.isSafeInteger(offset) && offset>=0);
          addStatic((section==='global'?'全局规则文件 ':'项目文件 ')+guide.file+'\n'+guide.text,section);
          if(pages.length&&!chatMode)addStatic('用 office.project_context 续读说明。\n'+pages.map(([file,offset])=>
            'document='+JSON.stringify(file)+'，offset='+offset).join('\n'),section);
        }
      } else if (sameScope && folder?.revision && !folder.instructions && last.guideRevision && last.guideRevision!==sent.guideRevision) {
        parts.push('项目根目录的说明文件已移除或暂不可读，当前使用项目面板中的说明。');
      }
      const repoMapOut=!chatMode && folder?.repo_map ? formatRepoMap(folder.repo_map,1200) : {text:'',rev:''};
      // Previously saved project descriptions embedded Git status in the map.
      const branch=String(folder?.branch||folder?.repo_map?.branch||'').trim().slice(0,64);
      const dirty=folder?.dirty_files??folder?.repo_map?.dirty_files;
      const gitStatus=[branch&&'branch: '+branch,Array.isArray(dirty)&&dirty.length&&'dirty_files: '+dirty.slice(0,12).map(v=>String(v).slice(0,80)).join(', ')].filter(Boolean).join('\n');
      sent.repoGitStatus=chatMode?(sameScope?last.repoGitStatus||'':''):gitStatus;
      if(!chatMode&&gitStatus&&(!hadTaskScope||gitStatus!==last.repoGitStatus))tailParts.push(gitStatus);
      // Prefer static repoMapOut.rev (excludes dirty_files) over backend folder.repo_map_revision so edits do not re-inject <repo_map>.
      const nextRepoMapRevision=repoMapOut.rev || folder?.repo_map_revision || '';
      sent.repoMapRevision=chatMode?(sameScope?(last.repoMapRevision || ''):''):nextRepoMapRevision;
      if (repoMapOut.text && !chatMode && !gemBundled?.repoMap && (!hadTaskScope || sent.repoMapRevision!==(last.repoMapRevision || ''))) {
        const guideText=folder?.instructions?.text || '';
        if (!guideText.includes('<repo_map>')) {
          addStatic(repoMapOut.text,'repo');
        }
      }
      const globalFolder=globalSkillsInfo();
      const level0=buildSkillCatalog(folder,globalFolder);
      const nextSkillCatalogRevision=level0.entries.length?level0.rev:'';
      const hasFolderSkillsNow=!!(folder?.skills?.length || folder?.more_skills || folder?.global_skills?.length || folder?.more_global_skills || globalFolder?.global_skills?.length || documents.size || autoDocuments.size);
      sent.skillCatalogRevision=chatMode?(sameScope?(last.skillCatalogRevision || ''):''):nextSkillCatalogRevision;
      sent.hasFolderSkills=chatMode?(sameScope?!!last.hasFolderSkills:false):hasFolderSkillsNow;
      if (hasFolderSkillsNow) {
        const catalogChanged=!hadTaskScope || sent.catalogRevision!==(last.catalogRevision || last.folderRevision);
        const level0Changed=!hadTaskScope || !last.skillCatalogRevision || last.skillCatalogRevision!==sent.skillCatalogRevision;
        const small=(folder?.skills?.length || 0)<=6 && !folder?.more_skills;
        const pages=inline?.key===project.folderKey && Array.isArray(inline.pages)?inline.pages:[];
        const level0SuppressedByGem=Boolean(gemBundled?.skillsCatalog && level0.text);
        const level0Emitted=!!(level0.text && level0Changed && !chatMode && !level0SuppressedByGem);
        const level0CoversDocs=(level0Emitted || level0SuppressedByGem) && !level0.overflow;
        const files=[...new Set([...documents,...autoDocuments,...(small && catalogChanged && !level0CoversDocs?folder?.skills || []:matchingFiles(filesInProject,request))])]
          .filter(file=>!pages.some(page=>page.document===file) && (documents.has(file) || !sent.inlineFiles.includes(file)));
        if (level0Emitted) {
          addStatic(level0.text,'skills');
        }
        if (files.length && !chatMode) {
          const catalog=files.map(file=>{
            const label=folder?.skill_labels?.[file] || folder?.global_skill_labels?.[file] || globalFolder?.global_skill_labels?.[file] || globalFolder?.skill_labels?.[file];
            return [file,label?.name,small?label?.description:''].filter(Boolean).join(' · ');
          });
          parts.push('项目技能文件（office.project_context 传 document 可读流程）：\n'+catalog.join('\n'));
        }
        if (catalogChanged && hadTaskScope && last.catalogRevision && !chatMode) parts.push('文件夹技能已更新，本轮若使用请读取当前版本。');
        if (catalogChanged && !chatMode && (!small || folder?.skill_search)) {
          parts.push(folder.skill_search?'按名称或工作关键词找技能：office.project_context 传 project_root 和 skill_query，唯一匹配会同时返回流程正文。':
            '更多技能可在 '+(folder.skill_dirs || ['.gemini/skills','.agents/skills']).join('、')+' 下用 office.project_context 的 directory 分页查看。');
        }
        addSkillPages(pages,'项目');
      } else if (!chatMode && folder?.revision && hadTaskScope && last.hasFolderSkills) parts.push('当前文件夹中已没有可用的项目技能。');
    } else {
      const globalFolder=globalSkillsInfo();
      const globalGuide=globalFolder?.global_instructions || globalFolder?.instructions || null;
      sent.guideRevision=globalFolder?.instructions_revision || (globalGuide?.text?(globalGuide.file || '')+':'+globalGuide.text.length:'');
      if (globalGuide?.text && !gemBundled?.globalGeminiMd && (!sameScope || sent.guideRevision!==(last.guideRevision || ''))) {
        const offsets=globalGuide.truncated_files || (Number.isSafeInteger(globalGuide.next_offset)?{[globalGuide.truncated_file || globalGuide.file]:globalGuide.next_offset}:{});
        const pages=Object.entries(offsets).filter(([,offset])=>Number.isSafeInteger(offset) && offset>=0);
        addStatic('全局规则文件 '+(globalGuide.file || '~/.gemini/GEMINI.md')+'\n'+globalGuide.text,'global');
        if (pages.length && !chatMode) addStatic('用 office.project_context 续读全局说明。\n'+pages.map(([file,offset])=>
          'document='+JSON.stringify(file)+'，offset='+offset).join('\n'),'global');
      }
      const level0=buildSkillCatalog(null,globalFolder);
      const nextSkillCatalogRevision=level0.entries.length?level0.rev:'';
      const nextGlobalCatalogRevision=[globalFolder?.skills_revision || globalFolder?.revision || '',skillAlwaysRevision()].filter(Boolean).join('|');
      sent.skillCatalogRevision=chatMode?(sameScope?(last.skillCatalogRevision || ''):''):nextSkillCatalogRevision;
      sent.globalCatalogRevision=chatMode?(sameScope?(last.globalCatalogRevision || ''):''):nextGlobalCatalogRevision;
      sent.inlineFiles=sameScope && (chatMode || last.globalCatalogRevision===sent.globalCatalogRevision) ? [...(last.inlineFiles || [])] : [];
      const level0Changed=!hadTaskScope || !last.skillCatalogRevision || last.skillCatalogRevision!==sent.skillCatalogRevision;
      if (level0.text && level0Changed && !chatMode && !gemBundled?.skillsCatalog) {
        addStatic(level0.text,'skills');
      }
      const globalPages=Array.isArray(inline?.pages) && !inline.key && (inline.project ?? id)===id
        ? inline.pages.filter(page=>isGlobalSkillRef(page.document)) : [];
      const unloadedGlobal=[...new Set([...documents,...autoDocuments])]
        .filter(ref=>isGlobalSkillRef(ref) && (documents.has(ref) || !sent.inlineFiles.includes(ref)) &&
          !globalPages.some(page=>normalizeGlobalRef(page.document)===normalizeGlobalRef(ref)));
      if (globalPages.length || unloadedGlobal.length) {
        if (unloadedGlobal.length && !chatMode) {
          const catalog=unloadedGlobal.map(file=>{
            const label=globalFolder?.global_skill_labels?.[file] || globalFolder?.skill_labels?.[file];
            return [file,label?.name].filter(Boolean).join(' · ');
          });
          parts.push('全局技能文件（office.project_context 传 document 可读流程）：\n'+catalog.join('\n'));
        }
        addSkillPages(globalPages,'全局');
      }
    }
    if (project && (!sameProject || last.revision!==project.rev)) {
      addStatic('当前项目：'+project.name+(project.body?'\n'+project.body:''));
      if (last.project) parts.push('项目设置已切换，接下来使用当前项目的说明及选用的技能。');
    } else if (!id && last.project) {parts.push('当前任务已退出原项目，按本次用户请求执行。');}
    if (conflicts.length) parts.push('同名技能「'+conflicts.join('」、「')+'」有多个来源。请用户在技能面板中选择具体条目。');
    for (const skill of once) parts.push('仅用于本轮的技能「'+skill.name+'」\n'+skill.body);
    const retired=Object.keys(priorSkills).filter(skillId=>!selected.some(skill=>skill.id===skillId));
    if (retired.length) parts.push('项目已停用这些技能：'+retired.map(skillId=>records.get('skill:'+skillId)?.name || skillId).join('、')+'。');
    for (const skill of selected) {
      const skillId=skill.id;
      if (Object.hasOwn(priorSkills,skillId)) sent.skills[skillId]=priorSkills[skillId];
      const spec=matcher(skill), named=namedIds.has(skillId);
      if (conflicts.includes(spec.name) || lookups.has(spec.name)) continue;
      if (!(named && (request.explicit || /[@＠]\{/.test(text))) && sent.skills[skillId]===skill.rev) continue;
      const mode=activation(skill);
      if (named || mode==='always' || mode==='keywords' && spec.words.some(word=>request.task.includes(word))) {
        const body='技能「'+skill.name+'」\n'+skill.body;
        if(mode==='always')addStatic(body,'skills');else parts.push(body);
        sent.skills[skillId]=skill.rev;
      }
    }
    // Preserve active task skills (including model-loaded Level-1 skills) across normal follow-up turns & compaction handoffs (only reset on explicit new task or scope change).
    const isResetTask=isResetTaskText(text);
    if (isResetTask || !sameScope) loadedSkillsByRoute.delete(path);
    const currentTurnSkills=[...[...namedIds].map(key=>'技能库/'+key),...documents,...autoDocuments];
    const priorTurnSkills=(sameScope && !isResetTask && Array.isArray(last.turnSkills)) ? last.turnSkills : [];
    const modelLoaded=(sameScope && !isResetTask) ? [...(loadedSkillsByRoute.get(path) || [])] : [];
    // Arbitration C staticization: place dynamic lookups / continuedLookup / historyText / continuation
    // at the TAIL of 【本地工作上下文】 after static format, project docs, <repo_map>, <available_skills>, and skill bodies.
    if (tailParts.length) parts.push(...tailParts);
    if (inline?.continuation) parts.push(inline.continuation);
    sent.turnSkills=[...new Set([...priorTurnSkills,...modelLoaded,...currentTurnSkills])].slice(-8);
    const ordered=Object.values(staticParts).flat();
    if(inline?.onStaticPart){for(const part of ordered)inline.onStaticPart(part);}
    else parts.unshift(...ordered);
    return {path,project:id,sent,suffix:parts.length?'\n\n'+start+'\n'+parts.join('\n\n')+'\n'+end:''};
  }
  function capture(text,mcpActive,priorRows,files=false,inline) {
    const clean=inline?.onStaticPart?text:original(text);
    if (!clean && !files) return '';
    const entry=plan(clean,mcpActive,inline);
    const quoted=clean.match(/^\s*(?:---\s*)?<function_result\s+call_id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/function_result>\s*$/i);
    const now=Date.now();
    const isDraft=draftRoute(entry.path);
    const token=isDraft
      ? String(inline?.draftSessionToken || draftSessionToken || mintDraftToken())
      : '';
    if (isDraft && token) {
      draftSessionToken=token;
      if (entry.project) {
        try { sessionStorage.setItem(draftSessionKey,account(entry.path)+'|'+entry.project+'|'+token); } catch {}
      }
    }
    const anchor=String(inline?.anchor || inline?.turnToken || extractTurnAnchor(text) || '').trim();
    const match=normalize(clean).slice(0,110);
    const cleanLabel=cleanTitle(clean)||'附件';
    const quoteId=quoted?.[1];
    const quoteText=quoted?normalize(quoted[2]).slice(0,100):'';
    pending={...entry,clean:cleanLabel,match,quoteId,quoteText,priorRows,files,created:now,
      ...(token?{draftSessionToken:token}:{}),...(anchor?{anchor}:{})};
    if (isDraft && entry.project) {
      draftSession={
        token,
        project:entry.project,
        path:entry.path,
        account:account(entry.path),
        anchor,
        match,
        clean:cleanLabel,
        sent:entry.sent,
        quoteId,
        quoteText,
        priorRows,
        files,
        created:now,
        leftDraft:false,
        claimedRoute:''
      };
    }
    return entry.suffix;
  }
  const sendButtonSelector=DOM.sendButton;
  const stopButtonSelector=DOM.stopButton;
  const attachmentSelector=DOM.attachmentAny;
  function captureDraftAttachmentOnly(event) {
    if (!event.isTrusted || event.defaultPrevented || !draftProject || !draftRoute(route()) || document.querySelector(stopButtonSelector)) return;
    const input=currentEditor();
    if (!input) return;
    const enter=event.type==='keydown' && event.key==='Enter' && !event.isComposing && event.keyCode!==229 &&
      !event.shiftKey && !event.altKey && input.contains(event.target);
    const clicked=event.type==='click' && !!event.target?.closest?.(sendButtonSelector);
    if (!enter && !clicked) return;
    const sendBtn=document.querySelector(sendButtonSelector);
    if (!sendBtn || sendBtn.disabled || sendBtn.getAttribute('aria-disabled')==='true') return;
    if (original(input.innerText || input.textContent || '')) return;
    const scope=input.closest(DOM.composerArea)?.parentElement || document;
    const hasExtraAttachment=[...scope.querySelectorAll(DOM.attachmentExtra)].some(isNodeVisible);
    if (!findAttachmentChips(scope).length && !hasExtraAttachment) return;
    const prior=new Set([...document.querySelectorAll(DOM.conversationRow+'[id]')].map(r=>r.id));
    capture('',false,prior,true);
  }
  window.addEventListener('click',captureDraftAttachmentOnly,true);
  window.addEventListener('keydown',captureDraftAttachmentOnly,true);
  function matchHuman(rowKey, text, hasFile,receiptId) {
    const saved=records.get('human:'+route()+'|'+rowKey);
    if (saved) return saved;
    syncRoute();
    if (!pending || !chatRoute(route()) || !rowKey || pending.priorRows.has(rowKey) || Date.now()-pending.created>120000) return null;
    if (pending.path!==route() && !(draftRoute(pending.path) && account(pending.path)===account(route()))) return null;
    if (pending.anchor) {
      const seenAnchor=extractTurnAnchor(text);
      if (seenAnchor && seenAnchor!==pending.anchor) return null;
    }
    const actual=normalize(text);
    const anchorHit=!!(pending.anchor && extractTurnAnchor(text)===pending.anchor);
    const quoted=pending.quoteId && pending.quoteId===receiptId && pending.quoteText && actual.includes(pending.quoteText);
    if (!anchorHit && (pending.match ? !actual.includes(pending.match) && !quoted : !(pending.files && (hasFile || !actual)))) return null;
    const matched=pending, path=route(), current=binding(path) || {};
    pending=null;
    if (draftSession && (!matched.draftSessionToken || draftSession.token===matched.draftSessionToken)) {
      draftSession.claimedRoute=path;
      draftSession=null;
    }
    const human={label:matched.clean,savedAt:Date.now()};
    const key='human:'+path+'|'+rowKey;
    const next={...current,path,project:current.project ?? matched.project,updatedAt:Date.now(),
      title:current.title && current.title!=='项目对话'?current.title:matched.clean,sent:matched.sent};
    applyChange(key,human);
    applyChange('chat:'+path,next);
    if (storage) {
      const saveChatAndHuman=async()=>{
        const chatKey=prefix+'chat:'+path;
        const latestChat=(await storage.get(chatKey))[chatKey] || current;
        const mergedChat={
          ...latestChat,
          path,
          project:Object.hasOwn(latestChat,'project')?latestChat.project:matched.project,
          updatedAt:Date.now(),
          title:latestChat.title && latestChat.title!=='项目对话'?latestChat.title:matched.clean,
          sent:matched.sent
        };
        await storage.set({[prefix+key]:human,[chatKey]:mergedChat});
        applyChange('chat:'+path,mergedChat);
        if (mergedChat.project || current.project) void pushChatBindingToRegistry(mergedChat);
      };
      void locked('chat:'+path,saveChatAndHuman)
        .then(()=>pruneStorage(prefix+key))
        .catch(()=>{ loadError='本轮设置未能保存。'; notify(); });
    }
    notify();
    return human;
  }
  const activeSkills=(path=route())=>[...new Set([...(binding(path)?.sent?.turnSkills || []),...(loadedSkillsByRoute.get(path) || [])])].slice(-8);
  function projectGuideSections(folder,fallback){
    const combined=folder?.instructions;
    const name=String(combined?.file||'');
    const globalOnly=/^(?:~\/|global[:/])/i.test(name)&&!name.includes(' + ');
    const globalGuide=folder?.global_instructions||(globalOnly?combined:fallback);
    let projectGuide=folder?.project_instructions||(globalOnly||combined?.text===globalGuide?.text?null:combined);
    if(!folder?.project_instructions&&typeof projectGuide?.text==='string'&&globalGuide?.text&&name.includes(' + ')){
      const start=projectGuide.text.indexOf(globalGuide.text);
      if(start>=0){
        const text=projectGuide.text.slice(start+globalGuide.text.length).trim();
        projectGuide=text?{...projectGuide,text}:null;
      }
    }
    return {globalGuide,projectGuide};
  }
  function getGemStaticBundleInputs(projectRoot='') {
    const root=String(projectRoot || records.get('project:'+projectId())?.root || '').trim();
    const folder=root?(folders.get(root) || null):null;
    const globalFolder=globalSkillsInfo();
    const {globalGuide,projectGuide}=projectGuideSections(folder,globalFolder?.global_instructions||globalFolder?.instructions);
    const level0=buildSkillCatalog(folder,globalFolder);
    const repoMapOut=folder?.repo_map?formatRepoMap(folder.repo_map,1200):{text:'',rev:''};
    return {
      globalGeminiMd:String(globalGuide?.text||'').trim(),
      projectGeminiMd:String(projectGuide?.text||'').trim(),
      skillsCatalog:level0?.text || '',
      repoMap:repoMapOut?.text || ''
    };
  }
  globalThis.GeminiOfficeWorkspace = {dom:DOM,checkSelectorHealth,getSelectorOverrides:readSelectorOverrides,setSelectorOverrides,findAttachmentChips,isRealAttachmentChip,imageCache:imageCacheApi,ready,route,draftRoute,chatRoute,account,syncRoute,settings,toolViewMode,setToolViewMode,all,chatsForProject,unassignedChats,projectId,selectProject,exitProject,moveChatToProject,syncProjectBindingFromJournal,claimDraftSession,bindDraftAnchor,updateChat,
    saveProject,deleteProject,openFolder,chooseFolder:()=>readFolder('choose'),refreshProject,refreshGlobalSkills,folderInfo:path=>folders.get(path),globalSkillsInfo,getGemStaticBundleInputs,beforeSend,namedInputs,
    changeLinkedFolder:(project,linked)=>readFolder(linked?'remove_link':'choose_link',project.root,true,project.folderKey,linked),skillsForContinuation,activeSkills,recordActiveSkill,buildSkillCatalog,formatRepoMap,syncRegistry:syncWorkspaceRegistry,flushDirtyRegistry:reconcileDirtyRegistryQueue,dirtyRegistryQueue:()=>JSON.parse(JSON.stringify(getDirtyQueue())),
    saveSkill,saveDiskSkill,deleteDiskSkill,deleteSkill,migrateLocalSkillsToDisk,isMigratedToLiveDisk,skillSlug,setProjectSkill,setArchived,skillLibrary,skillMention,activation,effectiveSkillMode,isSkillAlways,setSkillAlways,importSkill,exportSkill,newChat,original,capture,matchHuman,plan,rememberQuestions,get:(type,id)=>records.get(type+':'+id),
    setFlowMode:mode=>{
      const next={...settings(),ideFlow:mode==='ide',fold:mode==='fold'};
      return write('view',next).then(()=>{void pushPrefsToRegistry({view:next});});
    },
    setFold:fold=>{const next={...settings(),fold:Boolean(fold)};return write('view',next).then(res=>{void pushPrefsToRegistry({view:next});return res;});},
    setIdeFlow:ideFlow=>{const next={...settings(),ideFlow:Boolean(ideFlow)};return write('view',next).then(res=>{void pushPrefsToRegistry({view:next});return res;});},onChange:(fn,scope='all')=>listeners.set(fn,scope),get hasPending(){return !!pending;},
    get draftSessionToken(){return draftSessionToken;},get draftSession(){return draftSession?{...draftSession}:null;},
    get loaded(){return loaded;},get error(){return loadError;}};
})();
