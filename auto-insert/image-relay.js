// Consume binary MCP results before SuperAssistant's text-only auto-insert.
(() => {
  'use strict';
  const __extId = chrome.runtime?.id || '';
  if (__extId && document.documentElement) {
    const __owner = document.documentElement.dataset.goOwnerExtId || '';
    if (__owner && __owner !== __extId) {
      console.warn('[GeminiOffice] Duplicate extension instance blocked in image-relay:', __extId, 'owner:', __owner);
      return;
    }
    if (!__owner) document.documentElement.dataset.goOwnerExtId = __extId;
  }
  const VERSION = '1.3.0';
  const EVENT = 'mcp:tool-execution-complete';
  const MARKER = /\[\[GEMINI_OFFICE_IMAGE_V1 (\{[^\r\n]*?\})\]\]/g;
  const MARKER_LINE=new RegExp('^[ \\t]*'+MARKER.source+'[ \\t]*\\r?\\n','gm');
  const _dom = globalThis.GeminiOfficeDOM || globalThis.GeminiOfficeWorkspace?.dom || {};
  const domSel = (k, fb) => (typeof _dom[k] === 'string' && _dom[k]) ? _dom[k] : fb;
  const DOM = {
    editor: domSel('editor', '.ql-editor[contenteditable="true"]'),
    composerPrimary: domSel('composerPrimary', 'input-area-v2'),
    composer: domSel('composer', 'input-area-v2,.input-area'),
    composerBusy: domSel('composerBusy', 'input-area-v2 [aria-busy=true],.input-area [aria-busy=true]'),
    dropZone: domSel('dropZone', '[xapfileselectordropzone]'),
    uploaderHost: domSel('uploaderHost', 'uploader,images-files-uploader,[xapfileselectordropzone],hidden-local-file-upload-button'),
    uploaderTag: domSel('uploaderTag', 'uploader,images-files-uploader'),
    stopButton: domSel('stopButton', 'button[aria-label="Stop response" i],button[aria-label="Stop generating" i],button[aria-label*="Stop generating" i],button[aria-label*="Stop response" i],button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="停止回复"],button[aria-label="停止响应"],button[aria-label*="停止回答"],button[aria-label*="停止生成"],button[aria-label*="停止响应"],button.send-button.stop'),
    sendButton: domSel('sendButton', 'button[aria-label="发送"],button[aria-label="发送消息"],button[aria-label="Send" i],button[aria-label="Send message" i],button.send-button:not(.stop):not([aria-label*="Stop" i]):not([aria-label*="停止"])'),
    attachmentLeaf: domSel('attachmentLeaf', '.file-preview-chip,user-query-file-preview,gem-media-attachment'),
    attachmentRaw: domSel('attachmentRaw', '.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container'),
    attachmentContainer: domSel('attachmentContainer', '.file-preview-container'),
    attachmentContainerMedia: domSel('attachmentContainerMedia', 'img,video,canvas,a,button,[role="button"],[aria-label],[title]'),
    attachmentChipSimple: domSel('attachmentChipSimple', '.file-preview-chip'),
    attachmentCarousel: domSel('attachmentCarousel', '.file-preview-container,user-query-file-carousel'),
    attachmentChip: domSel('attachmentChip', '.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container:has(img,video,canvas,a,button,[role="button"],[aria-label],[title])'),
    attachmentLoading: domSel('attachmentLoading', '[role="progressbar"],mat-progress-spinner,.uploading,[aria-busy="true"],[aria-label="正在加载图片"],[aria-label="Loading image" i]'),
    postedPreviewImg: domSel('postedPreviewImg', 'img.preview-image,img[data-test-id*="image" i],img[alt*="上传"],img[alt*="pload"],img[alt*="preview" i],img[alt*="预览"],img[class*="image"]'),
    uploadMenuOpen: domSel('uploadMenuOpen', 'button[aria-label="上传和工具"],button[aria-label="Open upload file menu" i],button[aria-label="Add files" i],button[aria-label="Uploads and tools" i]'),
    chipRemoveButton: domSel('chipRemoveButton', 'button[aria-label*="Remove" i],button[aria-label*="Delete" i],button[aria-label*="移除"],button[aria-label*="删除"],button[aria-label*="取消"],button[aria-label*="关闭"],button[data-test-id*="remove" i],button.remove-button,button.close-button'),
    conversationRow: domSel('conversationRow', '.conversation-container'),
    chatHistoryContainer: domSel('chatHistoryContainer', '#chat-history, chat-history, infinite-scroller[data-test-id="chat-history-container"], main'),
    userQuery: domSel('userQuery', 'user-query'),
    queryText: domSel('queryText', '.query-text'),
    modelResponse: domSel('modelResponse', 'model-response'),
    responseMarkdown: domSel('responseMarkdown', 'message-content .markdown'),
    markdown: domSel('markdown', '.markdown'),
    responseResultPanel: domSel('responseResultPanel', 'model-response .function-results-panel[data-call-id]'),
    thoughts: domSel('thoughts', 'model-thoughts,thoughts-panel,thinking-panel,thinking-overlay,.thoughts-container,[data-test-id="model-thoughts"]'),
    ownUi: domSel('ownUi', '[data-go-ui]')
  };
  const STOP = DOM.stopButton;
  const SEND = DOM.sendButton;
  const LEAF_CHIP = DOM.attachmentLeaf;
  const RAW_CHIP = DOM.attachmentRaw;
  const CHIP_CONTAINER = DOM.attachmentContainer;
  const CHIP_SIMPLE = DOM.attachmentChipSimple;
  const CHIP_CAROUSEL = DOM.attachmentCarousel;
  const CONTAINER_MEDIA = DOM.attachmentContainerMedia;
  const POSTED_IMG_SELECTOR = DOM.postedPreviewImg;
  const CHIP = DOM.attachmentChip;
  const LOADING = DOM.attachmentLoading;
  const OPEN = DOM.uploadMenuOpen;
  const CHIP_REMOVE = DOM.chipRemoveButton;
  const RESPONSE_BODY_SELECTOR = DOM.responseMarkdown + ', ' + DOM.markdown + ', .function-results-panel[data-call-id], .function-block';
  const localDecodedCache = new Map();
  function decodeBase64Fast(b64) {
    if(typeof Uint8Array.fromBase64==='function')return Uint8Array.fromBase64(b64);
    const bin = atob(b64);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function getDecodedBytes(img) {
    const shared = globalThis.GeminiOfficeImageCache || globalThis.GeminiOfficeWorkspace?.imageCache;
    if (shared?.getBytes) return shared.getBytes(img);
    if (!img) return null;
    if ((img._bytes instanceof Uint8Array || (ArrayBuffer.isView(img._bytes) && img._bytes.BYTES_PER_ELEMENT === 1)) && (!img.bytes || img._bytes.length === img.bytes)) return img._bytes;
    const key = img.sha256 ? 'sha:' + img.sha256 : [img.id || '', img.bytes || 0, img.mime || '', (img.data || '').length].join('|');
    const hit = localDecodedCache.get(key);
    if (hit && hit.data === img.data) {
      return hit.bytes;
    }
    const bytes = decodeBase64Fast(img.data);
    localDecodedCache.set(key, { bytes, data: img.data });
    while (localDecodedCache.size > 16) localDecodedCache.delete(localDecodedCache.keys().next().value);
    return bytes;
  }
  async function getImageDimensions(img) {
    const shared = globalThis.GeminiOfficeImageCache || globalThis.GeminiOfficeWorkspace?.imageCache;
    if (shared?.getDimensions) return await shared.getDimensions(img);
    if (!img) return null;
    if (Number.isFinite(img.preview_width) && img.preview_width > 0 && Number.isFinite(img.preview_height) && img.preview_height > 0) {
      return { w: img.preview_width, h: img.preview_height };
    }
    if (img.mime === 'image/png' && typeof img.data === 'string' && img.data.length >= 32) {
      try {
        const hdr = decodeBase64Fast(img.data.slice(0, 32));
        if (hdr.length >= 24 && hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[12] === 0x49 && hdr[13] === 0x48) {
          const view = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
          const w = view.getUint32(16), h = view.getUint32(20);
          if (w > 0 && h > 0 && w <= 65536 && h <= 65536) return { w, h };
        }
      } catch {}
    }
    try {
      if (typeof createImageBitmap === 'function' && img.data) {
        const bytes = getDecodedBytes(img);
        if (!bytes) return null;
        const bmp = await createImageBitmap(new Blob([bytes], { type: img.mime }));
        try { return { w: bmp.width, h: bmp.height }; } finally { bmp.close(); }
      }
    } catch {}
    return null;
  }
  const sourceOf = img => img.getAttribute('src') || img.currentSrc || '';
  const uploadCdn = src => /^https:\/\/(?:[\w-]+\.)*googleusercontent\.com\//i.test(src);
  const isolatedOrphanChips = new WeakSet();
  const isolatedOrphanSnapshots = new WeakMap();
  const captureOrphanSnapshot = chip => {
    const imgs = [...(chip?.querySelectorAll?.('img') || [])];
    return { imgs, srcs: imgs.map(img => sourceOf(img)) };
  };
  const unisolateOrphanChip = chip => {
    if (!chip) return;
    isolatedOrphanChips.delete(chip);
    isolatedOrphanSnapshots.delete(chip);
    try { delete chip.dataset.goOrphanChip; } catch {}
  };
  const orphanContentMutated = chip => {
    const snap = isolatedOrphanSnapshots.get(chip);
    if (!snap) {
      isolatedOrphanSnapshots.set(chip, captureOrphanSnapshot(chip));
      return false;
    }
    const curImgs = [...(chip?.querySelectorAll?.('img') || [])];
    for (let i = 0; i < curImgs.length; i++) {
      const img = curImgs[i];
      const curSrc = sourceOf(img);
      const oldIdx = snap.imgs.indexOf(img);
      if (oldIdx === -1) return true;
      const prevSrc = snap.srcs[oldIdx] || '';
      if (curSrc && curSrc !== prevSrc) {
        // Same <img> transitioning from local blob: to Google CDN is the same orphan finishing upload.
        if (prevSrc.startsWith('blob:') && uploadCdn(curSrc)) {
          snap.srcs[oldIdx] = curSrc;
          continue;
        }
        return true;
      }
    }
    return false;
  };
  const isIsolatedOrphan = chip => {
    if (!chip || (!isolatedOrphanChips.has(chip) && !chip.hasAttribute?.('data-go-orphan-chip'))) return false;
    if (orphanContentMutated(chip)) {
      unisolateOrphanChip(chip);
      return false;
    }
    return true;
  };
  const isolateOrphanChip = chip => {
    if (!chip || chip.nodeType !== 1) return false;
    isolatedOrphanChips.add(chip);
    isolatedOrphanSnapshots.set(chip, captureOrphanSnapshot(chip));
    try { chip.dataset.goOrphanChip = '1'; } catch {}
    return true;
  };
  const isVisible = el => !!el && el.nodeType === 1 && el.isConnected !== false && !el.hidden &&
    el.style?.display !== 'none' && el.style?.visibility !== 'hidden' && el.getAttribute?.('aria-hidden') !== 'true' &&
    !el.closest?.('[hidden],[aria-hidden="true"]') &&
    (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  const isVisibleChipNode = el => isVisible(el) && !el.closest?.(DOM.ownUi);
  // Folded <user-query> rows have display:none via [data-go-folded], so postedImages() must NOT use checkVisibility().
  const isActiveQueryNode = el => !!el && el.nodeType === 1 && !el.hidden &&
    el.style?.display !== 'none' && el.style?.visibility !== 'hidden' && el.getAttribute?.('aria-hidden') !== 'true' &&
    !el.closest?.('[hidden],[aria-hidden="true"],' + DOM.ownUi);
  const hasContainerContent = (el, allowNode = isVisibleChipNode) => {
    if (!el || el.nodeType !== 1) return false;
    for (const child of el.querySelectorAll(CONTAINER_MEDIA)) {
      if (allowNode(child)) return true;
    }
    return !!(el.textContent || '').trim();
  };
  const isRealAttachmentChip = el => {
    if (!isVisibleChipNode(el)) return false;
    if (el.matches?.(CHIP_CONTAINER)) {
      for (const child of el.querySelectorAll(LEAF_CHIP)) {
        if (isVisibleChipNode(child)) return false;
      }
      return hasContainerContent(el);
    }
    return true;
  };
  const editor = () => document.querySelector(DOM.editor);
  const composer = () => editor()?.closest(DOM.composerPrimary) || editor()?.closest(DOM.composer + ', ' + DOM.dropZone);
  const draft = () => editor()?.textContent.trim() || '';
  const imagesInDraft = () => [...(composer()?.querySelectorAll('img') || [])].filter(img => {
    if (!isVisibleChipNode(img)) return false;
    const chip = img.closest(RAW_CHIP);
    return !!chip && !isIsolatedOrphan(chip);
  });
  const readyImage = img => img.complete && img.naturalWidth > 0 && img.naturalHeight > 0;
  const brokenImage = img => !!img && img.complete && (img.naturalWidth === 0 || img.naturalHeight === 0);
  const relayWakeCheckers = new Set();
  document.addEventListener('gemini-office:run-wake-tick', () => {
    for (const fn of [...relayWakeCheckers]) {
      try { fn(); } catch {}
    }
  });
  const sleep = ms => new Promise(resolve => {
    const delay = Math.max(0, Number(ms) || 0);
    const deadline = Date.now() + delay;
    let done = false, timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      relayWakeCheckers.delete(onWake);
      resolve();
    };
    const onWake = () => { if (Date.now() >= deadline) finish(); };
    relayWakeCheckers.add(onWake);
    timer = setTimeout(finish, delay);
  });
  const records = new Map();
  const seen = new Set();
  const pendingClicks = new WeakSet(), editorTouched = new WeakSet(), clickedButtons = new WeakMap();
  const restoredForwarded=new WeakSet();
  let owner, binding, dbPromise, processing, fallbackSend, wakeReply, staging=0, blockSend = false, nativeAttachChain = Promise.resolve();
  function identify() {
    if (!binding) {
      const key='gemini-office-relay-owner';
      binding=chrome.runtime.sendMessage({type:'gemini-office:image-owner',previous:sessionStorage.getItem(key)}).then(reply=>{
        if (!reply?.owner) throw Error('无法核对截图所属标签页');
        sessionStorage.setItem(key,reply.owner);
        return owner=reply.owner;
      }).catch(error=>{binding=null;throw error;});
    }
    return binding;
  }
  const receivedPanels = new WeakSet(), delivered=new Map(), carriedQueries=new WeakMap();
  const ATTACH_METHOD_STORAGE_PREFIX = 'gemini-office-attach-method:';
  const cachedAttachMethods = new Map();
  function attachCacheKey(route) {
    const origin = (typeof location === 'object' && location?.origin) ? location.origin : '';
    return origin || String(route || 'default');
  }
  function getCachedAttachMethod(route) {
    const key = attachCacheKey(route);
    const hit = cachedAttachMethods.get(key);
    if (hit) return hit;
    try {
      const saved = sessionStorage.getItem(ATTACH_METHOD_STORAGE_PREFIX + key);
      if (saved && ['paste', 'input', 'drop'].includes(saved)) {
        cachedAttachMethods.set(key, saved);
        return saved;
      }
    } catch {}
    return null;
  }
  function rememberAttachMethod(route, method) {
    if (!['paste', 'input', 'drop'].includes(method)) return;
    const key = attachCacheKey(route);
    cachedAttachMethods.delete(key);
    cachedAttachMethods.set(key, method);
    if (cachedAttachMethods.size > 16) cachedAttachMethods.delete(cachedAttachMethods.keys().next().value);
    try { sessionStorage.setItem(ATTACH_METHOD_STORAGE_PREFIX + key, method); } catch {}
  }
  function forgetAttachMethod(route, method) {
    const key = attachCacheKey(route);
    const cur = getCachedAttachMethod(route);
    if (method && cur !== method) return;
    cachedAttachMethods.delete(key);
    try { sessionStorage.removeItem(ATTACH_METHOD_STORAGE_PREFIX + key); } catch {}
  }
  const wireText=r=>r.wire || r.text;
  const receiptText=value=>(value || '').replace(/\r\n?/g,'\n').replace(/^\s*(?:---\s*)?/,'').trimEnd();
  function remember(record) {
    if (!record.proof?.length) return;
    for (const id of record.members || [record.id]) delivered.set(id,record);
    document.dispatchEvent(new Event('gemini-office:image-proof'));
  }
  function postedImages(query) {
    if (!query || typeof query.querySelectorAll !== 'function') return [];
    const raw = [...query.querySelectorAll(
      RAW_CHIP + ',' + CHIP_CAROUSEL + ',' + POSTED_IMG_SELECTOR + ',a[download],video,audio'
    )].filter(isActiveQueryNode);
    const candidates = raw.filter(el => {
      if (el.matches(CHIP_CAROUSEL)) {
        const hasChildMatch = raw.some(other => other !== el && el.contains(other));
        if (hasChildMatch) return false;
        return hasContainerContent(el, isActiveQueryNode);
      }
      return true;
    });
    const items = candidates.filter(el => {
      if (el.matches('img,a[download],video,audio')) {
        const hostChip = el.closest(LEAF_CHIP);
        if (hostChip && candidates.includes(hostChip)) return false;
      }
      return !candidates.some(other => other !== el && el.contains(other) && !other.matches('img,a[download],video,audio'));
    });
    const out = [];
    const seenImgs = new Set();
    for (const el of items) {
      if (el.matches('img')) {
        if (!seenImgs.has(el)) { seenImgs.add(el); out.push(el); }
        continue;
      }
      if (el.matches('a[download],video,audio') || el.querySelector('a[download],video,audio')) {
        out.push(null);
        continue;
      }
      const images = [...el.querySelectorAll('img')].filter(isActiveQueryNode);
      if (!images.length) {
        out.push(null);
      } else {
        for (const img of images) {
          if (!seenImgs.has(img)) { seenImgs.add(img); out.push(img); }
        }
      }
    }
    return out;
  }
  function deliveredOnly(query) {
    const text=query?.textContent || '';
    const hit=text.match(/\[截图 ([a-f0-9_-]{36,110}) (?:已作为本条消息的图片附件上传|随本条消息提交)/);
    const record=hit && delivered.get(hit[1]);
    if (!record || record.route!==location.pathname || !text.includes(record.callId)) return false;
    const images=postedImages(query);
    return images.length===record.proof.length && images.every(Boolean) && record.proof.every(p=>/^[a-f0-9]{64}$/.test(p.sha256));
  }
  const mediaPrefix='[[GEMINI_OFFICE_MEDIA_V1 ';
  const mediaChunkBytes=192*1024, mediaMaxBytes=50*1024*1024;
  const mediaType=/^(?:image\/(?:png|jpeg|webp|gif|bmp)|audio\/[a-z0-9][a-z0-9.+_-]{0,99}|video\/(?:mp4|webm|quicktime|x-matroska)|text\/(?:plain|csv|markdown)|application\/(?:pdf|zip|json|msword|vnd\.ms-excel|vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)))$/;
  const verifiedMedia=new WeakMap();
  function checkMedia(value){
    if(!value)throw Error('媒体附件回执不完整或校验失败');
  }
  async function pullMediaFile(meta, send, current) {
    checkMedia(current() && /^[a-f0-9-]{36}$/.test(meta?.id) && mediaType.test(meta.mime) &&
      typeof meta.name==='string' && meta.name.length>0 && meta.name.length<=255 && meta.name.trim()===meta.name &&
      !/[\\/:*?"<>|\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(meta.name) &&
      !/^\.+$/.test(meta.name) && /^[a-f0-9]{64}$/.test(meta.sha256) &&
      Number.isSafeInteger(meta.bytes) && meta.bytes>0 && meta.bytes<=mediaMaxBytes && meta.count===Math.ceil(meta.bytes/mediaChunkBytes));
    const bytes=new Uint8Array(meta.bytes);
    const read=async index=>{
      const reply=await send('chunk',{id:meta.id,index});
      const line=reply?.line;
      checkMedia(current() && reply?.ok && typeof line==='string' && line.length<=mediaChunkBytes*4/3+2048 &&
        line.startsWith(mediaPrefix) && line.endsWith(']]'));
      const part=JSON.parse(line.slice(mediaPrefix.length,-2));
      checkMedia(part?.v===1 && part.index===index &&
        ['id','name','mime','bytes','sha256','count'].every(k=>part[k]===meta[k]));
      const start=index*mediaChunkBytes, size=Math.min(mediaChunkBytes,meta.bytes-start);
      checkMedia(typeof part.data==='string' && part.data.length===Math.ceil(size/3)*4);
      const decoded=decodeBase64Fast(part.data);
      checkMedia(decoded.length===size);
      bytes.set(decoded,start);
    };
    // Keep only four native messages in flight and put each response directly in its final slot.
    for(let first=0;first<meta.count;first+=4){
      checkMedia(current());
      const batch=await Promise.allSettled(Array.from({length:Math.min(4,meta.count-first)},(_,i)=>read(first+i)));
      const failure=batch.find(result=>result.status==='rejected');
      if(failure)throw failure.reason;
    }
    const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
    checkMedia(current() && Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('')===meta.sha256);
    const file=new File([bytes],meta.name,{type:meta.mime});
    verifiedMedia.set(file,meta);
    return file;
  }
  function mediaInputAccepts(input,file){
    const accept=(input.accept||'').toLowerCase().split(',').map(v=>v.trim()).filter(Boolean);
    return !accept.length || accept.some(v=>v==='*' || v==='*/*' || v===file.type ||
      v===file.type.split('/')[0]+'/*' || (v.startsWith('.') && file.name.toLowerCase().endsWith(v)));
  }
  const pickerGrant=Symbol();
  let mediaPicking=false;
  async function pickNativeMedia(event){
    if(!(event instanceof Event) || !event.isTrusted || event.type!=='click')throw Error('请点击选择媒体附件');
    if(mediaPicking)throw Error('已有媒体附件正在处理');
    const relay=globalThis.geminiOfficeImageReceipts,originalEditor=editor(),route=location.pathname;
    if(!originalEditor || relay.hasLoginGate() || document.hidden)throw Error('请先打开可用的对话输入框');
    const send=(action,params={})=>chrome.runtime.sendMessage({type:'gemini-office:picked-media',action,route,...params});
    let invalid=false,id=null;
    const invalidate=()=>{invalid=true;};
    const visibility=()=>{if(document.hidden)invalidate();};
    const key=e=>{if(e.isTrusted && e.key==='Escape')invalidate();};
    const current=()=>!invalid && !document.hidden && location.pathname===route && editor()===originalEditor && !relay.hasLoginGate();
    mediaPicking=true;
    document.addEventListener('visibilitychange',visibility);
    document.addEventListener('keydown',key,true);
    window.addEventListener('pagehide',invalidate);
    window.addEventListener('popstate',invalidate);
    try{
      const picked=await send('pick');
      if(!picked?.ok){if(picked?.cancelled)return {cancelled:true};throw Error(picked?.error||'本机未返回可用附件');}
      id=picked.id;
      const items=picked.attachments || [picked];
      checkMedia(Array.isArray(items) && items.length>0 && items.length<=10 &&
        new Set(items.map(item=>item.id)).size===items.length);
      const files=[];
      for(const item of items)files.push(await pullMediaFile(item,send,current));
      const offered=await relay.offerNative(items,route,current,{files,pickerGrant});
      if(!current() || !offered?.ok || !await relay.verifyNativeAttachments(files,items,offered,8000,current) || !current())
        throw Error('未能确认当前输入框已接受所选附件');
      return {name:files.map(file=>file.name).join('、')};
    }finally{
      document.removeEventListener('visibilitychange',visibility);
      document.removeEventListener('keydown',key,true);
      window.removeEventListener('pagehide',invalidate);
      window.removeEventListener('popstate',invalidate);
      try{if(id)await send('release',{id});}finally{mediaPicking=false;}
    }
  }
  // Grants live only in the isolated content-script world and only for the RPC that returned them.
  const nativeMediaByCall=new Map();
  const mediaCallKey=(run,round,id)=>JSON.stringify([run,round,id]);
  function rememberNativeMedia(op,request,reply) {
    if(!request.run_id || !Number.isSafeInteger(request.round))return;
    const remember=(id,tool,result)=>{
      if(tool!=='office.inspect' || !id || result?.ok!==true || !Array.isArray(result.media_attachments))return;
      const offers=result.media_attachments.filter(item=>/^[a-f0-9-]{36}$/.test(item?.grant_id) &&
        /^(audio\/|video\/(?:mp4|webm)$|application\/pdf$)/.test(item.mime));
      if(!offers.length || offers.length>10)return;
      // Retain only current document capabilities; no grant, path or file bytes enter a checkpoint.
      for(const [key,previous] of nativeMediaByCall){
        if(previous.run!==request.run_id || previous.round!==request.round)nativeMediaByCall.delete(key);
      }
      const key=mediaCallKey(request.run_id,request.round,id);
      const entry={offers,run:request.run_id,round:request.round,route:location.pathname};
      nativeMediaByCall.set(key,entry);
      const grant=offers[0].grant_id;
      setTimeout(()=>{if(nativeMediaByCall.get(key)?.offers[0].grant_id===grant)nativeMediaByCall.delete(key);},5*60_000);
      if(nativeMediaByCall.size>32)nativeMediaByCall.delete(nativeMediaByCall.keys().next().value);
    };
    if(op==='call')remember(request.call_id,request.name,reply);
    else if(op==='execute_wave' && Array.isArray(request.calls) && Array.isArray(reply?.results)){
      const tools=new Map(request.calls.map(call=>[call.id,call.name]));
      for(const row of reply.results)if(row)remember(row.id,tools.get(row.id),row.result);
    }
  }
  async function rpcMediaFiles(owner,callId,current){
    const entry=nativeMediaByCall.get(mediaCallKey(owner.runId,owner.round,callId));
    if(!entry || entry.route!==location.pathname)return [];
    const route=entry.route,input=editor();
    const live=()=>current() && editor()===input && !!input && !document.hidden && location.pathname===route;
    const send=(action,params)=>chrome.runtime.sendMessage({type:'gemini-office:picked-media',action,route,...params});
    if(!entry.files)entry.files=(async()=>{
      const files=[];
      for(const offer of entry.offers){
        checkMedia(live());
        const claim=await send('claim',{grant_id:offer.grant_id,run_id:owner.runId});
        checkMedia(claim?.ok && claim.id===offer.grant_id);
        try {
          const meta=claim.attachments?.[0];
          checkMedia(claim.attachments?.length===1 && ['name','mime','bytes'].every(k=>meta[k]===offer[k]));
          files.push({file:await pullMediaFile(meta,send,live),meta});
        } finally {await send('release',{id:claim.id});}
      }
      return files;
    })();
    const files=await entry.files;
    checkMedia(live());
    return files;
  }
  globalThis.geminiOfficeImageReceipts = {
    pickNativeMedia,rememberNativeMedia,rpcMediaFiles,
    has:panel=>receivedPanels.has(panel), carriedText:query=>carriedQueries.get(query), deliveredOnly,
    postedPreview(query,name,names){
      const imgs=postedImages(query);
      if(imgs.length!==names.length || imgs.some(img=>!img) || !names.includes(name))return null;
      const ids=names.map(n=>n.slice(14,n.lastIndexOf('.')));
      const id=ids[names.indexOf(name)];
      const named=imgs.filter(img=>img.alt?.includes(name)||chipId(img,ids)===id);
      const img=named.length===1?named[0]:imgs.length===1?imgs[0]:null;
      const src=img&&sourceOf(img);
      if(!src||!(uploadCdn(src)||/^(?:blob:|data:image\/(?:png|webp|jpeg);base64,)/i.test(src)))return null;
      return {dataUrl:src,width:img.naturalWidth,height:img.naturalHeight,name};
    },
    postedCount(query){
      return postedImages(query).filter(img=>img&&(readyImage(img)||(!img.complete&&!!sourceOf(img)))).length;
    },
    composerChips(opts = {}){
      const includeIsolated = opts?.includeIsolated === true;
      const nodes=[...(composer()?.querySelectorAll(RAW_CHIP)||[])].filter(isRealAttachmentChip);
      const outer = nodes.filter(el=>!nodes.some(other=>other!==el&&el.contains(other)));
      return includeIsolated ? outer : outer.filter(el => !isIsolatedOrphan(el));
    },
    getOrphanChips(baselineChips){
      const base = baselineChips instanceof Set ? baselineChips : new Set(baselineChips || []);
      return this.composerChips().filter(c => !base.has(c));
    },
    isolateOrphanChip,
    isIsolatedOrphan,
    clearIsolatedOrphans(){
      const comp = composer();
      if (!comp) return;
      for (const el of comp.querySelectorAll('[data-go-orphan-chip]')) {
        unisolateOrphanChip(el);
      }
    },
    async cleanupOrphanChips(baselineChips, opts = {}){
      const stillCurrent = typeof opts?.stillCurrent === 'function' ? opts.stillCurrent : () => true;
      if (!stillCurrent()) return { found: 0, removed: 0, isolated: 0, remaining: this.getOrphanChips(baselineChips) };
      const orphans = this.getOrphanChips(baselineChips).filter(chip=>!opts.ownsChip || opts.ownsChip(chip));
      if (opts?.clearInput !== false) {
        const comp = composer();
        if (comp) {
          for (const inp of comp.querySelectorAll('input[type=file]')) {
            if (inp.files?.length) try { inp.value = ''; } catch {}
          }
        }
      }
      if (!orphans.length) return { found: 0, removed: 0, isolated: 0, remaining: [] };
      const clicked = [];
      for (const chip of orphans) {
        if (!chip.isConnected) continue;
        const btn = chip.querySelector?.(CHIP_REMOVE);
        if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
          try { btn.click(); clicked.push(chip); } catch {}
        }
      }
      const waitMs = Number.isFinite(opts?.waitMs) ? Math.max(0, opts.waitMs) : 300;
      if (clicked.length && waitMs > 0) {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline && stillCurrent() && orphans.some(c => c.isConnected)) {
          await sleep(30);
        }
      }
      let removed = 0, isolated = 0;
      for (const chip of orphans) {
        if (!chip.isConnected) { removed++; continue; }
        if (stillCurrent()) {
          isolateOrphanChip(chip);
          isolated++;
        }
      }
      return { found: orphans.length, removed, isolated, remaining: this.getOrphanChips(baselineChips) };
    },
    isLoading(){
      const comp=composer();
      if(!comp)return false;
      for(const chip of this.composerChips()){
        if(chip.matches?.(LOADING)||chip.querySelector?.(LOADING))return true;
      }
      for(const el of comp.querySelectorAll('.uploading,[aria-label="正在加载图片"],[aria-label="Loading image" i],uploader [role="progressbar"],uploader mat-progress-spinner,images-files-uploader [role="progressbar"],images-files-uploader mat-progress-spinner')){
        if(el.closest('[data-go-orphan-chip]')||isIsolatedOrphan(el.closest(CHIP)))continue;
        return true;
      }
      return false;
    },
    hasLoginGate(){
      if([...document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"]')].some(e=>isVisible(e)&&
        /^(?:登录|登入|sign in)$/i.test((e.innerText||e.getAttribute('aria-label')||'').trim())))return true;
      const menu=[...document.querySelectorAll('[role=menu],.cdk-overlay-pane')].find(el=>isVisible(el)&&el.innerText?.trim());
      return !!(menu&&/登录即可体验工具|登录.{0,16}(?:添加|上传)文件|sign in to (?:use tools|add files|upload)/i.test(menu.innerText));
    },
    cachedAttachMethod:route=>getCachedAttachMethod(route),
    offerNative(images,route,stillCurrent=()=>true,opts={}){
      const run=async()=>{
        if(!images.length || !stillCurrent() || location.pathname!==route ||
          (opts.pickerGrant!==pickerGrant && !globalThis.GeminiOfficeNative?.active()))return null;
        if(this.hasLoginGate())throw Error('Gemini 要求登录后添加文件，图片回执已保留');
        const baselineChips=new Set(this.composerChips());
        const baselineImgs=new Set(imagesInDraft());
        let wasLoading=this.isLoading();
        const sawNewLoading=()=>{
          const loading=this.isLoading();
          if(!loading){wasLoading=false;return false;}
          return !wasLoading;
        };
        const sawNewAttachment=()=>this.composerChips().some(c=>!baselineChips.has(c))||
          imagesInDraft().some(img=>!baselineImgs.has(img))||sawNewLoading();
        const waitBrief=(ms)=>new Promise(resolve=>{
          if(sawNewAttachment()){resolve(true);return;}
          const deadline=Date.now()+Math.max(0,Number(ms)||0);
          let done=false, timer, poll, obs;
          const finish=val=>{
            if(done)return;
            done=true;clearTimeout(timer);clearInterval(poll);obs?.disconnect();
            relayWakeCheckers.delete(onWake);
            resolve(val);
          };
          const check=()=>{
            if(!stillCurrent()||location.pathname!==route){finish(false);return;}
            if(sawNewAttachment()){finish(true);return;}
          };
          const onWake=()=>{
            check();
            if(!done&&Date.now()>=deadline)finish(stillCurrent()&&location.pathname===route&&sawNewAttachment());
          };
          relayWakeCheckers.add(onWake);
          const target=composer()||document.body;
          if(target&&typeof MutationObserver==='function'){
            obs=new MutationObserver(check);
            obs.observe(target,{subtree:true,childList:true,attributes:true,attributeFilter:['aria-busy','class','src']});
          }
          poll=setInterval(check,document.hidden?100:60);
          timer=setTimeout(()=>finish(stillCurrent()&&location.pathname===route&&sawNewAttachment()),ms);
        });
        const unfocused=document.hidden||(typeof document.hasFocus==='function'&&!document.hasFocus());
        const extendedWaitMs=Number.isFinite(opts?.extendedWaitMs)
          ? Math.max(100,opts.extendedWaitMs)
          : (document.hidden?3000:(unfocused?2400:1800));
        const briefWaitMs=Number.isFinite(opts?.briefWaitMs)
          ? Math.max(50,opts.briefWaitMs)
          : (unfocused?1500:350);
        const waitLazyInput=(ms,extraOpts={})=>new Promise(resolve=>{
          const probe=()=>localInput(images[0],images.length,null,{allowDocumentFallback:true,excludeInputs:attemptedInputs,...extraOpts});
          const hit=probe();
          if(hit){resolve(hit);return;}
          if(ms<=0||!stillCurrent()||location.pathname!==route){resolve(null);return;}
          const deadline=Date.now()+Math.max(0,Number(ms)||0);
          let done=false, timer, poll, obs;
          const finish=val=>{
            if(done)return;
            done=true;clearTimeout(timer);clearInterval(poll);obs?.disconnect();
            relayWakeCheckers.delete(onWake);
            resolve(val);
          };
          const check=()=>{
            if(!stillCurrent()||location.pathname!==route){finish(null);return;}
            const found=probe();
            if(found)finish(found);
          };
          const onWake=()=>{
            check();
            if(!done&&Date.now()>=deadline)finish(stillCurrent()&&location.pathname===route?probe():null);
          };
          relayWakeCheckers.add(onWake);
          const target=composer()||document.body;
          if(target&&typeof MutationObserver==='function'){
            obs=new MutationObserver(check);
            obs.observe(target,{subtree:true,childList:true});
          }
          poll=setInterval(check,80);
          timer=setTimeout(()=>finish(stillCurrent()&&location.pathname===route?probe():null),ms);
        });
        const excludeSet=new Set(opts?.excludeMethods||[]);
        // An input belonging to this composer can be selected directly, including while unfocused.
        const mediaBatch=images.some(item=>!item.mime?.startsWith('image/'));
        if(mediaBatch && (document.hidden || opts.files?.length!==images.length || !opts.files.every((file,i)=>
          images[i].mime.startsWith('image/') || verifiedMedia.get(file)===images[i])))return null;
        const tryDirect=async(method,input)=>{
          if(!stillCurrent()||location.pathname!==route)throw Error('输入框或对话已变化，图片回执已保留');
          if(sawNewAttachment())return true;
          if(this.hasLoginGate())throw Error('Gemini 要求登录后添加文件，图片回执已保留');
          let transfer;
          wasLoading=this.isLoading();
          try{
            if(mediaBatch && (document.hidden || (method==='input' && (!input?.isConnected || input.disabled ||
                !mediaUploadInput(input) || !opts.files.every(file=>mediaInputAccepts(input,file))))))return false;
            transfer=dispatchFile(route,images[0],method,input,images,opts.files);
          }catch{return false;}
          if(sawNewAttachment())return true;
          // A1-2: handled||inspected extends wait window (1.8-2.5s) instead of returning immediate success.
          // Zero DOM change means unconfirmed -> do not truncate; let remaining untried methods run.
          const waitMs=(transfer.handled||transfer.inspected)?extendedWaitMs:briefWaitMs;
          const appeared=await waitBrief(waitMs);
          if(appeared)return true;
          if(method==='input'&&input){
            try{input.value='';}catch{}
          }
          return false;
        };
        const scopedInput=localInput(images[0],images.length);
        const useInputFirst=!!scopedInput&&(!!composer()?.contains(scopedInput)||!!scopedInput.closest?.(DOM.uploaderTag) || mediaBatch && mediaUploadInput(scopedInput));
        // A1: Keep 'paste' in defaultOrder even when !document.hasFocus() (foreground desktop CUA leaves Gemini tab unfocused).
        // MAIN-world ClipboardEvent('paste') dispatches directly on editor without needing tab focus.
        const defaultOrder=(useInputFirst||unfocused)?['input','paste','drop']:['paste','input','drop'];
        const preferred=getCachedAttachMethod(route);
        const fullOrder=preferred
          ? [preferred,...defaultOrder.filter(m=>m!==preferred)]
          : defaultOrder;
        const order=fullOrder.filter(m=>!excludeSet.has(m));
        const triedMethods=[];
        const attemptedInputs=new Set();
        const opener=composer()?.querySelector(OPEN);
        const remainingAfter=idx=>{
          const rem=order.slice(idx+1).filter(m=>m!=='input'||!!localInput(images[0],images.length,null,{excludeInputs:attemptedInputs}));
          if(opener&&!excludeSet.has('menu-input')&&!triedMethods.includes('menu-input'))rem.push('menu-input');
          return rem;
        };
        let lastDispatched=null;
        for(let idx=0;idx<order.length;idx++){
          const method=order[idx];
          if(sawNewAttachment()){
            const winning=lastDispatched||preferred||method;
            rememberAttachMethod(route,winning);
            return {ok:true,method:winning,triedMethods:[...triedMethods],remainingMethods:remainingAfter(idx-1),baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
          }
          const targetInput=method==='input'?localInput(images[0],images.length,null,{excludeInputs:attemptedInputs}):null;
          if(method==='input'&&!targetInput)continue;
          if(targetInput)attemptedInputs.add(targetInput);
          lastDispatched=method;
          triedMethods.push(method);
          if(await tryDirect(method,targetInput)){
            if(sawNewAttachment())rememberAttachMethod(route,method);
            return {ok:true,method,triedMethods:[...triedMethods],remainingMethods:remainingAfter(idx),baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
          }
          if(method===preferred)forgetAttachMethod(route,method);
        }
        if(sawNewAttachment()){
          const winning=lastDispatched||'paste';
          rememberAttachMethod(route,winning);
          return {ok:true,method:winning,triedMethods:[...triedMethods],remainingMethods:[],baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
        }
        // A1/C16: Try document-level non-extension/non-sidebar file input fallback (with lazy-uploader observer wait when unfocused).
        if(!excludeSet.has('input')){
          let docInput=localInput(images[0],images.length,null,{allowDocumentFallback:true,excludeInputs:attemptedInputs});
          if(!docInput&&unfocused&&!document.hidden&&attemptedInputs.size===0&&!opener){
            docInput=await waitLazyInput(Math.min(600,Math.max(80,briefWaitMs)));
          }
          if(docInput){
            attemptedInputs.add(docInput);
            lastDispatched='input';
            if(!triedMethods.includes('input'))triedMethods.push('input');
            if(await tryDirect('input',docInput)){
              if(sawNewAttachment())rememberAttachMethod(route,'input');
              const rem=opener&&!excludeSet.has('menu-input')&&!triedMethods.includes('menu-input')?['menu-input']:[];
              return {ok:true,method:'input',triedMethods:[...triedMethods],remainingMethods:rem,baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
            }
          }
        }
        if(document.hidden){
          const lazy=excludeSet.has('input')?null:await waitLazyInput(800);
          for(const method of ['input','paste','drop']){
            if(sawNewAttachment())break;
            if(excludeSet.has(method)||(method==='input'&&!lazy))continue;
            lastDispatched=method;
            if(!triedMethods.includes(method))triedMethods.push(method);
            if(await tryDirect(method,method==='input'?lazy:null))break;
          }
          if(!sawNewAttachment())return null;
          const method=lastDispatched||preferred||'paste';
          rememberAttachMethod(route,method);
          return {ok:true,method,triedMethods,remainingMethods:[],baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
        }
        // Fallback: open upload menu to detect login gate or lazy-mounted file input.
        if(!opener||excludeSet.has('menu-input'))return null;
        const visibleMenu=()=>[...document.querySelectorAll('[role=menu],.cdk-overlay-pane')].find(el=>isVisible(el)&&(el.innerText?.trim()||el.querySelector('input[type=file]')));
        const existingOverlays=new Set(document.querySelectorAll('[role=menu],.cdk-overlay-pane'));
        const existingDocInputs=new Set(document.querySelectorAll('input[type=file]'));
        const opened=!visibleMenu();
        let menuClosed=false;
        const closeMenuIfOpened=()=>{
          if(opened&&!menuClosed&&opener.getAttribute('aria-expanded')==='true'){
            menuClosed=true;
            opener.click();
          }
        };
        try{
          if(opened)opener.click();
          const deadline=Date.now()+(document.hidden?1800:1000);
          let menu;
          while(!(menu=visibleMenu())&&Date.now()<deadline&&stillCurrent()){
            if(sawNewAttachment())return {ok:true,method:lastDispatched||'paste',triedMethods:[...triedMethods],remainingMethods:[],baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
            await sleep(document.hidden?80:40);
          }
          if(!stillCurrent()||location.pathname!==route)throw Error('输入框或对话已变化，图片回执已保留');
          if(sawNewAttachment())return {ok:true,method:lastDispatched||'paste',triedMethods:[...triedMethods],remainingMethods:[],baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
          if(menu&&/登录即可体验工具|登录.{0,16}(?:添加|上传)文件|sign in to (?:use tools|add files|upload)/i.test(menu.innerText))
            throw Error('Gemini 要求登录后添加文件，图片回执已保留');
          const menuRoots=[...document.querySelectorAll('[role=menu],.cdk-overlay-pane')].filter(el=>isVisible(el)&&(!existingOverlays.has(el)||el===menu));
          const uploadItem=menu&&[...menu.querySelectorAll('button,[role=menuitem],label')].find(el=>
            isVisible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&/上传文件|添加文件|upload files|add files/i.test(el.innerText||el.getAttribute('aria-label')||''));
          const labelForId=uploadItem?.getAttribute?.('for')||uploadItem?.closest?.('label')?.getAttribute?.('for')||'';
          const labelInput=labelForId?document.getElementById(labelForId):null;
          const validLabelInput=labelInput&&labelInput.matches?.('input[type=file]')&&!labelInput.disabled&&
            !labelInput.hasAttribute('webkitdirectory')&&!labelInput.hasAttribute('directory')&&
            !labelInput.closest?.(DOM.ownUi)&&(images.length<=1||labelInput.multiple)?labelInput:null;
          const input=validLabelInput||localInput(images[0],images.length,menuRoots,{allowDocumentFallback:true,preferNewInputs:existingDocInputs,excludeInputs:attemptedInputs});
          if(input){
            attemptedInputs.add(input);
            triedMethods.push('menu-input');
            if(await tryDirect('input',input)){
              if(sawNewAttachment())rememberAttachMethod(route,'input');
              return {ok:true,method:'menu-input',triedMethods:[...triedMethods],remainingMethods:[],baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
            }
          }
          if(!uploadItem)throw Error('Gemini 没有提供可用的文件上传入口，图片回执已保留');
          // A1/C16: Opening the menu often wakes Angular's lazy uploader/dropzone; wait with an event-driven observer for lazy input mount + 1 clean retry.
          closeMenuIfOpened();
          const lazyWaitMs=Math.min(unfocused?600:250,Math.max(80,briefWaitMs));
          const postMenuInput=await waitLazyInput(lazyWaitMs,{preferNewInputs:existingDocInputs});
          if(!stillCurrent()||location.pathname!==route)throw Error('输入框或对话已变化，图片回执已保留');
          if(postMenuInput){
            attemptedInputs.add(postMenuInput);
            if(!triedMethods.includes('menu-input'))triedMethods.push('menu-input');
            if(await tryDirect('input',postMenuInput)){
              if(sawNewAttachment())rememberAttachMethod(route,'input');
              return {ok:true,method:'menu-input',triedMethods:[...triedMethods],remainingMethods:[],baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
            }
          }
          const retryDirect=['paste','drop'].filter(m=>!excludeSet.has(m)&&(!triedMethods.includes(m)||opened));
          for(const method of retryDirect){
            if(sawNewAttachment())return {ok:true,method:lastDispatched||method,triedMethods:[...triedMethods],remainingMethods:[],baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
            lastDispatched=method;
            if(!triedMethods.includes(method))triedMethods.push(method);
            if(await tryDirect(method,null)){
              if(sawNewAttachment())rememberAttachMethod(route,method);
              return {ok:true,method,triedMethods:[...triedMethods],remainingMethods:[],baselineCount:baselineChips.size,baselineChips,sawAttachment:true};
            }
          }
          return null;
        }finally{
          closeMenuIfOpened();
        }
      };
      const pending=nativeAttachChain.then(run,run);
      nativeAttachChain=pending.catch(()=>{});
      return pending;
    },
    async verifyNativeAttachments(files,images,baselineOrOpts=0,timeoutMs=8000,stillCurrent=()=>true){
      const baselineChips=baselineOrOpts instanceof Set
        ? baselineOrOpts
        : baselineOrOpts?.baselineChips instanceof Set
          ? baselineOrOpts.baselineChips
          : null;
      const baselineCount=typeof baselineOrOpts==='number'
        ? baselineOrOpts
        : baselineChips?.size ?? (Number(baselineOrOpts?.baselineCount)||0);
      const expectedDims=files.length>1?await Promise.all(images.map(img=>img.mime.startsWith('image/')?getImageDimensions(img):null)):images.map(()=>null);
      const chipHasToken=(chip,token)=>{
        if(!token)return false;
        if(chip.dataset?.geminiOfficeId===token)return true;
        if((chip.textContent||'').includes(token))return true;
        for(const el of [chip,...chip.querySelectorAll('img,[aria-label],[title]')]){
          if(el.alt?.includes(token)||el.title?.includes(token)||el.getAttribute?.('aria-label')?.includes(token))return true;
        }
        return false;
      };
      const ensureEagerDecode=preview=>{
        if(!preview||readyImage(preview))return;
        if(preview.loading==='lazy'||preview.getAttribute?.('loading')==='lazy')preview.loading='eager';
        if(!offeredThumbs.has(preview)){
          offeredThumbs.add(preview);
          void preview.decode?.().catch(()=>{});
        }
      };
      const chipMatches=(chip,file,img,dims)=>{
        if(!img.mime.startsWith('image/')){
          if(verifiedMedia.get(file)!==img)return false;
          const name=file.name.normalize('NFC').toLowerCase(), stem=name.replace(/\.[^.]+$/,'');
          const matches=value=>{
            if(typeof value!=='string')return false;
            const label=value.trim().normalize('NFC').toLowerCase().split(/[\\/]/).pop();
            if(label===name || label===stem)return true;
            if(label.length>=4 && label.length<stem.length && stem.startsWith(label))return true;
            const shortened=/^(.+?)(?:…|\.{3})(.*)$/.exec(label);
            return !!shortened && name.startsWith(shortened[1]) && name.endsWith(shortened[2]) &&
              shortened[1].length+shortened[2].length<name.length;
          };
          return [chip,...chip.querySelectorAll('[title],[aria-label],[download],span')].some(el=>
            [el.textContent,el.title,el.getAttribute('aria-label'),el.getAttribute('download')].some(matches));
        }
        const preview=chip.querySelector('img');
        if(preview&&brokenImage(preview))return false;
        if(chipHasToken(chip,file.name)||chipHasToken(chip,img.id))return true;
        if(!preview)return false;
        ensureEagerDecode(preview);
        const src=sourceOf(preview);
        if(!readyImage(preview)){
          // Reject broken/404 thumbnails (complete && naturalWidth===0); regex fallback only while still loading.
          if(preview.complete)return false;
          // Accept fresh Gemini upload preview with verified blob/data/CDN image src once chip spinner clears.
          return /^(?:blob:|data:image\/|https:\/\/(?:[\w-]+\.)*googleusercontent\.com\/)/i.test(src);
        }
        if(!dims)return true;
        const nw=preview.naturalWidth,nh=preview.naturalHeight;
        // Real Gemini can render square-cropped or aspect-cropped thumbnails; only enforce ratio loosely for multi-file disambiguation.
        if(nw===nh)return true;
        const expectedRatio=dims.w/dims.h,actualRatio=nw/nh;
        return Math.abs(actualRatio-expectedRatio)/expectedRatio<=0.35;
      };
      const check=()=>{
        const chips=this.composerChips();
        const fresh=baselineChips?chips.filter(c=>!baselineChips.has(c)):chips.slice(baselineCount);
        for(const chip of fresh){
          const preview=chip.querySelector('img');
          if(preview)ensureEagerDecode(preview);
        }
        if(this.isLoading())return false;
        if(fresh.length!==files.length || (images.some(img=>!img.mime.startsWith('image/')) &&
          chips.length!==baselineCount+files.length))return false;
        // Several chips can share a visible prefix. Each received file needs its own matching chip.
        const assigned=new Map();
        const match=(i,visited)=>{
          for(const chip of fresh){
            if(visited.has(chip) || !chipMatches(chip,files[i],images[i],expectedDims[i]))continue;
            visited.add(chip);
            if(!assigned.has(chip) || match(assigned.get(chip),visited)){
              assigned.set(chip,i);
              return true;
            }
          }
          return false;
        };
        return files.every((_,i)=>match(i,new Set()));
      };
      const route=location.pathname;
      const confirmed=()=>{
        const method=baselineOrOpts?.method;
        rememberAttachMethod(route,method==='menu-input'?'input':method);
        return true;
      };
      const invalidated=()=>{
        const method=baselineOrOpts?.method;
        const normalized=method==='menu-input'?'input':method;
        if(normalized)forgetAttachMethod(route,normalized);
        return false;
      };
      if(stillCurrent()&&check())return confirmed();
      const effectiveTimeout=document.hidden?Math.max(timeoutMs,12000):timeoutMs;
      const baseEnd=Date.now()+effectiveTimeout;
      return await new Promise(resolve=>{
        let done=false, timer, poll, obs, deadline=baseEnd;
        const finish=val=>{
          if(done)return;
          done=true;clearTimeout(timer);clearInterval(poll);obs?.disconnect();
          document.removeEventListener('load',onTick,true);
          relayWakeCheckers.delete(onTick);
          resolve(val?confirmed():invalidated());
        };
        const onTick=()=>{
          if(done)return;
          if(!stillCurrent()){finish(false);return;}
          if(check()){finish(true);return;}
          if(this.isLoading()&&deadline<baseEnd+6000){
            deadline=Math.max(deadline,Math.min(baseEnd+6000,Date.now()+3000));
          }
          if(Date.now()>=deadline){finish(stillCurrent()&&check());return;}
        };
        relayWakeCheckers.add(onTick);
        const target=composer()||document.body;
        if(target&&typeof MutationObserver==='function'){
          obs=new MutationObserver(onTick);
          obs.observe(target,{subtree:true,childList:true,attributes:true,attributeFilter:['aria-busy','class','src','style']});
        }
        document.addEventListener('load',onTick,true);
        poll=setInterval(onTick,document.hidden?120:60);
        timer=setTimeout(onTick,Math.max(50,deadline-Date.now()));
      });
    },
    ownsIntermediate:(input,type)=>input===editor() && processing?.route===location.pathname &&
      (!draft() && !String(type || '').startsWith('delete') || ownDraft(processing) || globalThis.geminiOfficePendingImageText?.(processing,input)),
    readyForSend:()=>processing?.route===location.pathname && (processing.phase==='forwarded' &&
      ownDraft(processing) && allReady(processing) || fallbackSend===processing && fallbackOwnsComposer(processing)) && processing.callId
  };

  function banner(message) {
    if (!document.body) return;
    let box = document.getElementById('gemini-office-image-status');
    if (!message) { box?.remove(); return; }
    if (!box) {
      box = document.createElement('div');
      box.id = 'gemini-office-image-status';
      box.dataset.goUi = '';
      box.setAttribute('role', 'status');
      // Suppress fixed bottom-right floating corner popup; keep a non-blocking hidden status sink for inline diagnostics.
      box.hidden = true;
      box.style.cssText = 'display:none';
      document.body.append(box);
    }
    box.dataset.goRoute = location.pathname;
    box.textContent = message;
  }
  function clearStaleBanner() {
    const box = document.getElementById('gemini-office-image-status');
    if (box && box.dataset.goRoute !== location.pathname) box.remove();
  }
  function database() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const fail = err => {
          dbPromise = null;
          reject(err);
        };
        let req;
        try {
          req = indexedDB.open('GeminiOfficeVisualRelayV1', 1);
        } catch (err) {
          fail(err);
          return;
        }
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames?.contains?.('deliveries')) {
            req.result.createObjectStore('deliveries', {keyPath: 'id'});
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          try {
            db.onclose = () => { dbPromise = null; };
            db.onversionchange = () => { dbPromise = null; try { db.close?.(); } catch {} };
          } catch {}
          resolve(db);
        };
        req.onerror = () => fail(req.error || new Error('IndexedDB open error'));
        req.onblocked = () => fail(new Error('IndexedDB open blocked'));
      });
    }
    return dbPromise;
  }
  async function store(record, merged=[]) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('deliveries', 'readwrite');
      const records=tx.objectStore('deliveries');
      for (const id of merged) records.delete(id);
      records.put(record);
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }
  async function restore() {
    document.documentElement.dataset.geminiOfficeRelayVersion = VERSION;
    await identify();
    const db = await database();
    const saved = await new Promise((resolve, reject) => {
      const req = db.transaction('deliveries').objectStore('deliveries').getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    for (const r of saved) {
      if (Date.now() - r.created > 86400000) {
        db.transaction('deliveries', 'readwrite').objectStore('deliveries').delete(r.id);
        continue;
      }
      if (r.owner!==owner) continue;
      for (const id of r.members || [r.id]) seen.add(id);
      if (r.phase==='delivered' && r.proof?.length) {remember(r);continue;}
      if(r.phase==='forwarded' && r.validated && r.members?.length && !r.reselectedAfterReload) restoredForwarded.add(r);
      if (r.phase!=='queued' && Array.isArray(r.selections)) nativeSelections.set(r,new Set(r.selections));
      if(r.phase==='error' && r.owner===owner && r.route===location.pathname && r.members && r.validated && r.error && !r.textReceiptSent) {
        r.fallbackText ||= failurePacket(r,r.error);
        if(allReady(r) && globalThis.geminiOfficePendingImageText?.(r,editor()) && !exchange(r).query) r.phase='queued';
        else if(fallbackOwnsComposer(r) && !exchange(r).query) r.phase='fallback';
      }
      if ([VERSION,'1.2.1','1.2.0'].includes(r.version) && r.owner === owner && !records.has(r.id) &&
          ['queued', 'uploading', 'forwarded','fallback'].includes(r.phase)) records.set(r.id, r);
    }
    void pump();
  }
  function sameChat(r) {
    if (location.pathname !== r.route || r.owner !== owner) throw new Error('已切换对话，截图保留在原对话');
    if(r.resumedWindow && !r.clickAccepted && globalThis.geminiOfficeHistoricalImage?.(r)==='advanced')
      throw Error('window_receipt_superseded');
  }
  function conversationContainer() {
    const rows = document.querySelectorAll(DOM.conversationRow);
    if (rows.length) {
      const parent = rows[rows.length - 1].parentElement;
      if (parent && parent.isConnected && parent !== document.body && parent !== document.documentElement) return parent;
    }
    return document.querySelector(DOM.chatHistoryContainer) ||
      document.body || document.documentElement;
  }
  function uploadObserveRoot() {
    const comp = composer();
    const stopEl = document.querySelector(STOP);
    if (comp?.isConnected && (!stopEl || comp.contains(stopEl))) return comp;
    return document.body || document.documentElement;
  }
  function until(r,predicate,timeout,message,eventsOnly=false,observeRoot=null) {
    const deadline=Date.now()+timeout;
    return new Promise((resolve,reject)=>{
      let timer,finished=false;
      const observer=new MutationObserver(check);
      const finish=(value,error)=>{
        finished=true;clearTimeout(timer);observer.disconnect();document.removeEventListener('load',check,true);
        if(error) reject(error);else resolve(value);
      };
      function check() {
        if(finished) return;
        try {
          sameChat(r);
          const value=predicate();
          if(value) return finish(value);
          if(Date.now()>=deadline) return finish(undefined,message?Error(message):undefined);
        } catch(error) {return finish(undefined,error);}
      }
      function heartbeat() {
        check();
        if(!finished) timer=setTimeout(heartbeat,180);
      }
      document.addEventListener('load',check,true);
      const target = (observeRoot?.isConnected ? observeRoot : null) || composer() || document.body || document.documentElement;
      if (target) {
        observer.observe(target,{subtree:true,childList:true,attributes:true,
          attributeFilter:['disabled','aria-disabled','aria-busy','src','class']});
      }
      if(eventsOnly) {
        check();
        if(!finished) timer=setTimeout(()=>finish(undefined,message?Error(message):undefined),timeout);
      } else heartbeat();
    });
  }
  const validatedImages = new Map();
  async function validate(item) {
    if (item.v !== 1 || !/^[a-f0-9-]{36}$/.test(item.id) || !['image/png','image/jpeg','image/webp'].includes(item.mime) ||
        typeof item.data !== 'string' || item.data.length > 5592408)
      throw new Error('无效的截图协议');
    const cached = typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256)
      ? validatedImages.get(item.id) : null;
    if (cached && cached.sha256 === item.sha256 && cached.bytes === item.bytes &&
        cached.mime === item.mime && cached.data === item.data) {
      return;
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(item.data))
      throw new Error('无效的截图协议');
    const bytes = getDecodedBytes(item);
    if (!bytes || !bytes.length || bytes.length !== item.bytes || bytes.length > 4194304) throw new Error('截图长度不符');
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if ([...hash].map(v => v.toString(16).padStart(2, '0')).join('') !== item.sha256)
      throw new Error('截图完整性校验失败');
    validatedImages.delete(item.id);
    validatedImages.set(item.id, { sha256: item.sha256, bytes: item.bytes, mime: item.mime, data: item.data });
    while (validatedImages.size > 16) validatedImages.delete(validatedImages.keys().next().value);
  }
  function chipId(img, ids) {
    const binding=previewBindings.get(img);
    if (binding && binding.src===sourceOf(img) && ids.includes(binding.id)) return binding.id;
    const container = img.closest(CHIP_SIMPLE) || img.closest(CHIP);
    if(!container) return;
    const kept=chipBindings.get(container);
    if(processing && kept?.record===processing && ids.includes(kept.id) && !editorTouched.has(processing) &&
       container.dataset.geminiOfficeId===kept.id && container.querySelectorAll('img').length===1 &&
       (sourceOf(img)===kept.src || uploadCdn(sourceOf(img)))) {
      bindPreview(processing,img,kept.id);return kept.id;
    }
    const names = [img.alt, container.textContent];
    for (const el of [container, ...container.querySelectorAll('[aria-describedby],[title],[aria-label]')]) {
      names.push(el.title, el.getAttribute('aria-label'));
      for (const ref of (el.getAttribute('aria-describedby') || '').split(/\s+/))
        if (ref) names.push(document.getElementById(ref)?.textContent);
    }
    return ids.find(id => names.some(value => value?.includes(id)));
  }
  function checkDraft(r) {
    if (draft() && !ownDraft(r) && !globalThis.geminiOfficePendingImageText?.(r,editor())) throw new Error('输入框里有其他文字，已保留草稿');
    const ids = r.images.map(i => i.id);
    if (imagesInDraft().some(img => !chipId(img, ids))) throw new Error('输入框里有其他图片，已保留草稿');
    const attachments = composer()?.querySelectorAll(CHIP_SIMPLE) || [];
    if ([...attachments].some(chip => !chip.querySelector('img'))) throw new Error('输入框里有其他附件，已保留草稿');
  }
  function ownDraft(r) {
    return !!draft() && (receiptText(draft())===receiptText(wireText(r)) || globalThis.geminiOfficeMatchesImagePacket?.(r,editor())===true);
  }
  function mediaUploadInput(input) {
    if(input.closest(DOM.ownUi+',nav,aside,mat-sidenav,[id*="sidebar" i],[class*="sidebar" i]'))return false;
    if(composer()?.contains(input) || input.closest(DOM.uploaderHost))return true;
    const overlay=input.closest('.cdk-overlay-pane,[role=menu]');
    return !!overlay && isVisible(overlay);
  }
  function localInput(item, count = 1, menuRoot = null, opts = {}) {
    const ext = item.mime.split('/')[1].replace('jpeg', 'jpg');
    const comp = composer();
    const excludeInputs = opts?.excludeInputs instanceof Set ? opts.excludeInputs : null;
    const preferNewInputs = opts?.preferNewInputs instanceof Set ? opts.preferNewInputs : null;
    const allowDocumentFallback = opts?.allowDocumentFallback === true;
    const roots = [];
    if (comp) roots.push(comp);
    if (menuRoot) {
      const list = Array.isArray(menuRoot) ? menuRoot : [menuRoot];
      for (const root of list) {
        if (root && root.isConnected && !roots.includes(root)) roots.push(root);
      }
    }
    if (item.name && !item.mime.startsWith('image/')) {
      for (const overlay of document.querySelectorAll('.cdk-overlay-pane,[role=menu]')) {
        if (isVisible(overlay) && !roots.includes(overlay)) roots.push(overlay);
      }
    }
    for (const up of document.querySelectorAll(DOM.uploaderHost)) {
      if (up && up.isConnected && !up.closest?.(DOM.ownUi) && !roots.includes(up)) roots.push(up);
    }
    const seenInputs = new Set();
    const inputs = [];
    const acceptInput = (el, fromDocFallback = false) => {
      if (seenInputs.has(el)) return;
      seenInputs.add(el);
      if (excludeInputs?.has(el)) return;
      if (el.disabled || el.hasAttribute('webkitdirectory') || el.hasAttribute('directory')) return;
      if (el.closest(DOM.ownUi)) return;
      if (fromDocFallback && el.closest('nav,aside,mat-sidenav,[id*="sidebar" i],[class*="sidebar" i]')) return;
      if (count > 1 && !el.multiple) return;
      const types = (el.accept || '').toLowerCase().split(',').map(x => x.trim());
      if (!types.some(t => ['', '*', '*/*', item.mime.split('/')[0]+'/*', item.mime, '.' + ext].includes(t)) &&
          !(item.name && types.some(t=>t.startsWith('.') && item.name.toLowerCase().endsWith(t)))) return;
      inputs.push(el);
    };
    for (const root of roots) {
      for (const el of root.querySelectorAll('input[type=file]')) acceptInput(el, false);
    }
    if (!inputs.length && allowDocumentFallback) {
      for (const el of document.querySelectorAll('input[type=file]')) acceptInput(el, true);
    }
    if (!inputs.length) return undefined;
    const score = el => {
      let s = 0;
      if (preferNewInputs && !preferNewInputs.has(el)) s += 50;
      if (el.closest('[role=menuitem],[role=menu],mat-menu-content,.mat-mdc-menu-content,.cdk-overlay-pane')) s += 40;
      if (comp?.contains(el)) s += 30;
      if (el.closest(DOM.uploaderHost)) s += 20;
      const acc = (el.accept || '').trim().toLowerCase();
      if (acc === 'image/*' || acc === item.mime) s += 15;
      else if (acc.includes('image/')) s += 10;
      if (el.multiple) s += 3;
      return s;
    };
    inputs.sort((a, b) => score(b) - score(a));
    return inputs[0];
  }
  function binaryAttachmentEvent(route,method,images,files) {
    if(!files?.length || files.length!==images?.length || typeof DataTransfer!=='function' ||
        typeof ClipboardEvent!=='function' || document.dispatchEvent(new Event('gemini-office:binary-attach-ready',{cancelable:true})))return null;
    try{
      const transfer=new DataTransfer();
      const descriptors=images.map(({id,mime,bytes,name})=>({id,mime,bytes,...(name?{name}:{})}));
      transfer.setData('application/x-gemini-office-attachments',JSON.stringify({route,method,images:descriptors}));
      for(const file of files)transfer.items.add(file);
      const event=new ClipboardEvent('gemini-office:attach-files-v3',{clipboardData:transfer});
      return event.clipboardData?.files?.length===files.length?event:null;
    }catch{return null;}
  }
  function dispatchFile(route, image, method, input, images, verifiedFiles) {
    if(location.pathname!==route)throw Error('截图所属对话已变化');
    let ack;
    const listener = e => { const a = JSON.parse(e.detail); if (a.id === image.id) ack = a; };
    document.addEventListener('gemini-office:attach-ack-v2', listener);
    try {
      if (input) input.dataset.geminiOfficeUpload = image.id;
      const event=binaryAttachmentEvent(route,method,images,verifiedFiles);
      if(!event && images?.some(item=>!item.mime?.startsWith('image/')))throw Error('网页未提供二进制附件通道');
      const packet=images?.length>1?{images}:{image};
      document.dispatchEvent(event || new CustomEvent('gemini-office:attach-v2', {detail: JSON.stringify({...packet, method, route})}));
    } finally {
      document.removeEventListener('gemini-office:attach-ack-v2', listener);
      if (input) delete input.dataset.geminiOfficeUpload;
    }
    if (!ack?.ok) throw new Error(ack?.error || '图片上传组件尚未加载');
    return ack;
  }
  const offeredThumbs=new WeakSet(),nativeSelections=new WeakMap(),singleNativeUploads=new WeakMap();
  const verifiedSources=new WeakMap(),previewReads=new WeakMap(),previewBindings=new WeakMap(),chipBindings=new WeakMap(),samples=new WeakMap();
  function bindPreview(r,img,id) {
    img.dataset.geminiOfficeId=id;
    const src=sourceOf(img);
    previewBindings.set(img,{src,id});
    const chip=img.closest(CHIP_SIMPLE) || img.closest(CHIP);
    if(chip) {chip.dataset.geminiOfficeId=id;chipBindings.set(chip,{record:r,src,id});}
    if (src) {
      let sources=verifiedSources.get(r);
      if (!sources) verifiedSources.set(r,sources=new Map());
      sources.set(src,id);
    }
  }
  async function pixels(blob) {
    const size=32,bitmap=await createImageBitmap(blob,{resizeWidth:size,resizeHeight:size,resizeQuality:'high'});
    try {
      const context=new OffscreenCanvas(size,size).getContext('2d',{willReadFrequently:true});
      context.drawImage(bitmap,0,0);
      return context.getImageData(0,0,size,size).data;
    } finally {bitmap.close();}
  }
  async function decodedMatch(blob,items) {
    if(!items.length || typeof createImageBitmap!=='function' || typeof OffscreenCanvas!=='function') return;
    const observed=await pixels(blob), ranked=[];
    for(const item of items) {
      let sample=samples.get(item);
      if(!sample) {
        const bytes=getDecodedBytes(item);
        sample=pixels(new Blob([bytes],{type:item.mime}));samples.set(item,sample);
      }
      const reference=await sample;
      let sum=0,peak=0;
      for(let i=0;i<reference.length;i++) {
        const delta=Math.abs(reference[i]-observed[i]);sum+=delta;peak=Math.max(peak,delta);
      }
      ranked.push({item,mean:sum/reference.length,peak});
    }
    ranked.sort((a,b)=>a.mean-b.mean);
    if(ranked[0].mean>1 || ranked[0].peak>12) return;
    if(!ranked[1] || ranked[1].mean-ranked[0].mean>1) return ranked[0].item;
    // Equal-looking thumbnails alone cannot identify two different documents.
    // If their original images have identical decoded pixels, either unclaimed copy
    // represents the same observation, even if the original file encodings differ.
    const ties=ranked.filter(entry=>entry.mean-ranked[0].mean<=1);
    if(ties.every(entry=>entry.item.sha256===ties[0].item.sha256)) return ties[0].item;
    const ids=await Promise.all(ties.map(({item})=>pixelIdentity(item)));
    if(ids.every(id=>id===ids[0])) return ties[0].item;
  }
  const originalPixels=new WeakMap();
  function pixelIdentity(item) {
    if(!originalPixels.has(item)) originalPixels.set(item,(async()=>{
      const source=getDecodedBytes(item);
      const bmp=await createImageBitmap(new Blob([source],{type:item.mime}));
      try {
        if(bmp.width*bmp.height>4000000) throw Error('像素尺寸超出核对范围');
        const ctx=new OffscreenCanvas(bmp.width,bmp.height).getContext('2d',{willReadFrequently:true});
        ctx.drawImage(bmp,0,0);
        const digest=await crypto.subtle.digest('SHA-256',ctx.getImageData(0,0,bmp.width,bmp.height).data);
        return bmp.width+'x'+bmp.height+'/'+Array.from(new Uint8Array(digest)).join('.');
      } finally {bmp.close();}
    })());
    return originalPixels.get(item);
  }
  function reconcilePreviews(r) {
    const selected=nativeSelections.get(r);
    if (!selected?.size || editorTouched.has(r)) return;
    const ids=r.images.map(i=>i.id),previews=imagesInDraft();
    for (const img of previews) {
      if (chipId(img,ids)) continue;
      const src=sourceOf(img),known=verifiedSources.get(r)?.get(src);
      if (known && !previews.some(other=>other!==img && chipId(other,ids)===known)) {bindPreview(r,img,known);continue;}
      if (!(src.startsWith('blob:'+location.origin+'/') || /^data:image\/(?:png|jpeg|webp);base64,/i.test(src) ||
           /^https:\/\/([\w.-]+\.)?googleusercontent\.com\//i.test(src))) continue;
      // Cross-origin thumbnails supply dimensions only once their image request
      // completes. Waiting for load must not consume content inspection attempts.
      if(uploadCdn(src) && !readyImage(img)) continue;
      const prior=previewReads.get(img);
      if(prior?.src===src && (prior.busy || prior.count>=4 || Date.now()<prior.next)) continue;
      const read={src,count:prior?.src===src?prior.count+1:1,busy:true,next:0};
      previewReads.set(img,read);
      void (async()=>{
        let blob,hash;
        try {
          const response=await fetch(src,{credentials:'omit',referrerPolicy:'no-referrer'});
          if(response.ok) {
            blob=await response.blob();
            if(!blob.size || blob.size>4194304) return;
            hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))].map(n=>n.toString(16).padStart(2,'0')).join('');
          }
        } catch {}
        if(!blob && !readyImage(img)) return;
        if (processing!==r || editorTouched.has(r) || sourceOf(img)!==src || !imagesInDraft().includes(img)) return;
        const taken=new Set(imagesInDraft().filter(other=>other!==img).map(other=>chipId(other,ids)));
        const available=r.images.filter(i=>selected.has(i.id) && !taken.has(i.id));
        let candidate=available.find(i=>i.sha256===hash);
        if(!candidate && blob) candidate=await decodedMatch(blob,available);
        const current=imagesInDraft();
        if(!candidate && !blob && uploadCdn(src) && available.length===1 && current.length===selected.size &&
           current.filter(other=>!chipId(other,ids)).length===1 && readyImage(img) &&
           ([...(verifiedSources.get(r)?.values() || [])].includes(available[0].id) ||
            singleNativeUploads.get(r)===available[0].id && ownDraft(r))) {
          // Compare only the public layout dimensions of the uploaded thumbnail.
          // Reuse cached dimensions / single decode to determine its aspect ratio.
          const item=available[0],dims=await getImageDimensions(item);
          if(dims&&dims.w>0&&dims.h>0){
            const height=img.naturalWidth*dims.h/dims.w;
            if(Math.abs(img.naturalHeight-height)<=1) candidate=item;
          }
        }
        if (candidate && processing===r && !editorTouched.has(r) && sourceOf(img)===src && imagesInDraft().includes(img) &&
            !imagesInDraft().some(other=>other!==img && chipId(other,ids)===candidate.id)) {
          bindPreview(r,img,candidate.id);img.dispatchEvent(new Event('load'));
        }
      })().catch(()=>{}).finally(()=>{read.busy=false;read.next=Date.now()+500*read.count;});
    }
  }
  function markTime(r,phase) {
    r.timing ||= {};
    if(!r.timing[phase]) {r.timing[phase]=Date.now();r.timing[phase+'_hidden']=document.hidden;}
    document.documentElement.dataset.geminiOfficeImageProgress=JSON.stringify({id:r.id,phase,method:r.upload_method,calls:r.packet_calls,...r.timing});
  }
  async function attach(r, image, tail) {
    if([...document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"]')].some(e=>isVisible(e)&&
      /^(?:登录|登入|sign in)$/i.test((e.innerText||e.getAttribute('aria-label')||'').trim())))
      throw Error('Gemini 要求登录后添加文件，图片回执已保留');
    const baseline = new Set(imagesInDraft());
    const emptyStrip=!composer()?.querySelector(CHIP);
    const ids = r.images.map(i => i.id);
    if (nativeSelections.get(r)?.has(image.id) || [...baseline].some(img => chipId(img, ids) === image.id)) return;
    let input=localInput(image),opened=false;
    const opener=composer()?.querySelector(OPEN);
    if(!input && opener && !document.querySelector('[role=menu]')) {
      const existingOverlays=new Set(document.querySelectorAll('[role=menu],.cdk-overlay-pane'));
      opener.click();opened=true;
      input=await until(r,()=>{
        const menuRoots=[...document.querySelectorAll('[role=menu],.cdk-overlay-pane')].filter(el=>isVisible(el)&&!existingOverlays.has(el));
        return localInput(image,1,menuRoots);
      },800,undefined,false,document.body || document.documentElement);
    }
    const group=input?.multiple && tail?.length>1?tail.filter(i=>!nativeSelections.get(r)?.has(i.id) &&
      ![...baseline].some(img=>chipId(img,ids)===i.id)):[image];
    const newPreview = () => {
      reconcilePreviews(r);
      const fresh = imagesInDraft().filter(img => !baseline.has(img));
      for(const img of fresh) if(!readyImage(img) && img.loading==='lazy' && !offeredThumbs.has(img)) {offeredThumbs.add(img);img.loading='eager';void img.decode?.().catch(()=>{});}
      const named = fresh.find(img => chipId(img, ids) === image.id);
      if (named) return named;
      // Production previews can be anonymous blob URLs. Match their dimensions
      // against the supplied PNG before binding a newly created, isolated chip.
      if (group.length!==1 || fresh.length!==1 || !readyImage(fresh[0]) || editorTouched.has(r)) return;
      if(sourceOf(fresh[0]).startsWith('blob:'+location.origin+'/') || uploadCdn(sourceOf(fresh[0]))) return;
      if (ids.length>1 && [...baseline].some(img=>!img.isConnected)) return;
      if (image.mime === 'image/png') {
        const header = decodeBase64Fast(image.data.slice(0, 32));
        const view = new DataView(header.buffer);
        if (header.length < 24 || fresh[0].naturalWidth !== view.getUint32(16) || fresh[0].naturalHeight !== view.getUint32(20)) return;
      }
      return fresh[0];
    };
    checkDraft(r);
    // Gemini mounts its image/video file input with the upload menu. Keep it
    // mounted through the first native preview, with one submission per image.
    try {
      if(!input && opened && opener.getAttribute('aria-expanded')==='true') {opener.click();opened=false;}
      const method=input?'input':editor()?.closest(DOM.dropZone)?'drop':'paste';
      banner('正在把窗口图送入当前对话');
      r.upload_method=method;markTime(r,'offered');
      sameChat(r);
      dispatchFile(r.route,image,method,input,group);
      if(input && r.validated && emptyStrip && r.images.length===1 && group.length===1)
        singleNativeUploads.set(r,image.id);
      const files=nativeSelections.get(r) || new Set();
      for (const item of group) files.add(item.id);
      nativeSelections.set(r,files);r.selections=[...files];
      markTime(r,'native_selection');await store(r);
      // Gemini's image uploader can retain the file without mounting a thumbnail
      // until Send. Its FileList was checked in the page realm before change.
      const pagedUpload=r.members && input?.closest(DOM.uploaderTag) &&
        input.accept.toLowerCase().includes('image/') && !editorTouched.has(r) && ownDraft(r);
      if(pagedUpload && r.images.length===1) r.nativeSingleAccepted=true;
      const serial=group.length===1 && tail?.length>1;
      const preview=await until(r,newPreview,pagedUpload && !serial?(document.hidden?2500:1100):12000);
      if(preview) {bindPreview(r,preview,image.id);markTime(r,'preview');}
      else if(!pagedUpload || serial) throw Error('Gemini 尚未确认上一张窗口图的原生预览');
    } finally {
      if(opened && opener.getAttribute('aria-expanded')==='true') opener.click();
    }
  }
  function allReady(r) {
    reconcilePreviews(r);
    const previews = imagesInDraft();
    const ids = r.images.map(i => i.id);
    const accepted=nativeSelections.get(r);
    return !composer()?.querySelector(LOADING) && previews.length<=ids.length &&
      previews.every(img=>chipId(img,ids)) &&
      ids.every(id=>previews.some(img=>chipId(img,ids)===id && (readyImage(img) || !img.complete && previewBindings.get(img)?.id===id && !!sourceOf(img))) ||
        !previews.length && ids.length===1 && r.nativeSingleAccepted && accepted?.has(id));
  }
  async function waitForUpload(r) {
    const ready=()=>{
      const send=document.querySelector(SEND);
      return allReady(r) && !document.querySelector(STOP) &&
        (!r.members || send && !send.disabled && send.getAttribute('aria-disabled')!=='true');
    };
    const root = uploadObserveRoot();
    if(await until(r,ready,6000,undefined,false,root)) return;
    const ids=r.images.map(image=>image.id);
    const originalChips=()=>{
      const previews=imagesInDraft();
      return previews.length===ids.length && ids.every(id=>previews.some(img=>chipId(img,ids)===id));
    };
    const message='Gemini 图片附件尚未上传完成';
    if(!originalChips()) {
      await until(r,ready,9000,message,false,uploadObserveRoot());
      return;
    }
    banner('本次操作回执已保存，正在等 Gemini 完成已选图片的上传');
    await until(r,()=>{
      if(editorTouched.has(r)) throw Error('输入框已变化，已保留草稿');
      checkDraft(r);
      return originalChips() && ready();
    },90000,message,true,uploadObserveRoot());
  }
  function nextImageInReply(response,r) {
    if(!response || !r.validated) return false;
    const panels=[...response.querySelectorAll('.function-results-panel[data-call-id]')].filter(p=>
      p.closest(DOM.modelResponse)===response && !p.closest(DOM.thoughts));
    return panels.length>0 && [...records.values()].some(next=>next!==r && next.phase==='queued' &&
      next.owner===r.owner && next.route===r.route && next.images?.length && !r.members?.includes(next.id) &&
      panels.some(panel=>panel.dataset.callId===next.callId && panel.textContent.includes(next.images[0].id)));
  }
  function exchange(r) {
    const outgoing=r.phase==='fallback'?r.fallbackText:wireText(r);
    const queries=document.querySelectorAll(DOM.userQuery);
    let query;
    for(let i=queries.length-1;outgoing && i>=0;i--) {
      const el=queries[i];
      if(r.phase!=='fallback' && !el.textContent.includes(r.id)) continue;
      if(globalThis.geminiOfficeQueryHasPacket?.(el,outgoing) ||
         receiptText(el.querySelector(DOM.queryText)?.textContent || el.textContent)===receiptText(outgoing)) {query=el;break;}
    }
    if(!query) {
      // A virtualized row can retain the model reply while its already verified
      // user cell is unmounted. Never substitute an existing, different query.
      const row=r.postedRowId && document.getElementById(r.postedRowId);
      return {advanced:!!row?.matches?.(DOM.conversationRow) && !row.querySelector(DOM.userQuery) &&
        nextImageInReply(row.querySelector(DOM.modelResponse),r)};
    }
    const row=query.closest(DOM.conversationRow);
    const response=row?row.querySelector(DOM.modelResponse):query.nextElementSibling?.closest(DOM.modelResponse);
    const localFiles=r.validated && r.images?.length===r.count &&
      r.images.every(image=>r.selections?.includes(image.id)) && !editorTouched.has(r);
    const photos=postedImages(query);
    const received=photos.length===r.count && photos.every(img=>{
      if(!img) return false;
      if(readyImage(img)) return true;
      if(!localFiles || !query.closest('[data-go-folded]') || !sourceOf(img)) return false;
      // Gemini already attached the submitted files to this exact receipt.
      // Its folded history can defer decoding their thumbnails indefinitely.
      if(img.loading==='lazy') img.loading='eager';
      return !img.complete;
    });
    const body = response?.querySelector(RESPONSE_BODY_SELECTOR);
    return {query,rowId:row?.id,received,answered:received && !!body?.textContent.trim(),
      advanced:!received && localFiles && nextImageInReply(response,r)};
  }
  function forward(r) {
    sameChat(r);
    blockSend = false;
    document.dispatchEvent(new CustomEvent(EVENT, {detail: {result: r.text, geminiOfficeImageRelayed: true, skipAutoInsertCheck: false}}));
  }
  function waitForReplyChange(scopedTarget=null) {
    return new Promise(resolve=>{
      const observer=new MutationObserver(done),timer=setTimeout(done,250);
      function done() {
        clearTimeout(timer);observer.disconnect();document.removeEventListener('load',done,true);
        wakeReply=undefined;resolve();
      }
      wakeReply=done;
      const scoped=scopedTarget?.isConnected && scopedTarget!==document.body && scopedTarget!==document.documentElement
        ? scopedTarget : null;
      const target=scoped || conversationContainer();
      if(target) {
        observer.observe(target, scoped ? {subtree:true,childList:true,characterData:true} : {subtree:true,childList:true});
      }
      document.addEventListener('load',done,true);
    });
  }
  async function observe(r) {
    let sawQuery = false, rolledBackAt = 0, retainedSince = 0, previousReady;
    const end = Date.now() + 210000;
    while (Date.now() < end) {
      sameChat(r);
      const state = exchange(r);
      if (state.query) {
        markTime(r,'query');
        const firstRow=state.rowId && !r.postedRowId;
        if(firstRow) r.postedRowId=state.rowId;
        const firstReceipt=state.received && !r.timing?.received;
        if(firstReceipt) {
          markTime(r,'received');banner('原会话已收到本轮图片和文字，正在等待回答');
        }
        if(firstRow || firstReceipt) await store(r);
        if(r.wire && state.query.textContent.includes('image_packet') && state.query.textContent.includes(r.id))
          carriedQueries.set(state.query,r.text);
      }
      if (state.answered) {markTime(r,'answered');return 'delivered';}
      if (state.advanced) {markTime(r,'advanced');return 'advanced';}
      const selected=globalThis.geminiOfficeAutoOptions?.(), idleSend=document.querySelector(SEND);
      const clicked=clickedButtons.get(r);
      if(r.clickAccepted && clicked && clicked!==idleSend && !clicked.isConnected && idleSend) r.sendRemounted=true;
      if(r.clickAccepted && !state.query && (!ownDraft(r) || document.querySelector(STOP))) r.nativeProgress=true;
      const retained = !state.query && !sawQuery && r.members && r.clickAccepted && !r.retried && !r.nativeProgress &&
        !editorTouched.has(r) && !document.querySelector(STOP) && ownDraft(r) && allReady(r) &&
        selected?.autoSubmit===true && selected.autoInsert===true && idleSend && !idleSend.disabled &&
        idleSend.getAttribute('aria-disabled')!=='true' && !document.querySelector(DOM.composerBusy);
      if (retained) {
        retainedSince ||= Date.now();
        // An ignored click leaves the exact outgoing file and text in an idle
        // composer. Retry only that receipt, once, without rerunning its tool.
        if(Date.now()-retainedSince>=(r.sendRemounted?1500:3000)) {
          r.retried=true;r.clickAccepted=false;markTime(r,'receipt_retry');await store(r);sameChat(r);
          if(!exchange(r).query && !editorTouched.has(r) && !document.querySelector(STOP) && ownDraft(r) &&
             allReady(r) && idleSend===document.querySelector(SEND)) idleSend.click();
        }
      } else retainedSince=0;
      if (!state.query && !sawQuery && !r.wakeSent && !r.clickAccepted && !pendingClicks.has(r) && !editorTouched.has(r) && !document.querySelector(STOP) && ownDraft(r) && allReady(r)) {
        const opts=globalThis.geminiOfficeAutoOptions?.(),send=document.querySelector(SEND);
        if (opts?.autoInsert===true && opts.autoSubmit===true && send && !send.disabled && send.getAttribute('aria-disabled')!=='true') {
          // Wait for the same enabled control on the next observation. Angular can
          // replace its old button after an upload and silently discard that click.
          if (previousReady===send) {
            r.wakeSent=true;await store(r);sameChat(r);
            if (!r.clickAccepted && !pendingClicks.has(r) && !editorTouched.has(r) && !exchange(r).query && !document.querySelector(STOP) && ownDraft(r) && allReady(r) && send===document.querySelector(SEND)) send.click();
          }
          previousReady=send;
        } else previousReady=undefined;
      }
      if (state.query) { sawQuery = true; rolledBackAt = 0; }
      else if (sawQuery && !r.retried && !editorTouched.has(r) && ownDraft(r) && allReady(r) && !document.querySelector(STOP)) {
        rolledBackAt ||= Date.now();
        const send = document.querySelector(SEND);
        // A native optimistic message vanished and its exact payload is back in
        // the editor. Retry just that submission once, never the computer tool.
        if (Date.now() - rolledBackAt > 2500 && send && !send.disabled && send.getAttribute('aria-disabled') !== 'true') {
          r.retried = true;
          r.clickAccepted = false;
          await store(r);
          sameChat(r);
          if (ownDraft(r) && allReady(r) && !exchange(r).query) send.click();
        }
      }
      const row=state.query?.closest(DOM.conversationRow) || (r.postedRowId && document.getElementById(r.postedRowId));
      const replyTarget=state.received ? (row?.querySelector(DOM.modelResponse) || row) : (row || state.query?.nextElementSibling?.closest?.(DOM.modelResponse) || null);
      if(r.clickAccepted || sawQuery) await waitForReplyChange(replyTarget);else await sleep(250);
    }
    throw new Error('尚未确认 Gemini 收到图片并回答，截图已保留');
  }
  async function preparePacket(r) {
    if (!r.members && globalThis.geminiOfficePrepareImagePacket) {
      const packet=await until(r,()=>globalThis.geminiOfficePrepareImagePacket(
        [...records.values()].filter(x=>x.route===r.route && x.images?.length),r),18000,'同轮工具回执尚未齐全');
      if(packet.superseded) throw Error('window_receipt_superseded');
      if (!packet.single) {
        const images=packet.members.flatMap(id=>records.get(id)?.images || []);
        if (!images.length || images.length>10 || packet.text.length>512000) throw Error('同轮图片或文字过多，请分次读取');
        const merged=packet.members.filter(id=>id!==r.id);
        Object.assign(r,{members:packet.members,text:packet.text,prior:packet.prior,images,count:images.length,packet_calls:packet.ids});
        const wire=globalThis.geminiOfficeImageWireText?.(r);
        if(wire && wire!==r.text) r.wire=wire;
        await store(r,merged);
        merged.forEach(id=>records.delete(id));
      }
    }
    if (r.members && draft() && !ownDraft(r)) {
      if (draft()!==r.prior && !globalThis.geminiOfficePendingImageText?.(r,editor())) throw Error('输入框已变化，已保留草稿');
      const input=editor();input.replaceChildren();input.dispatchEvent(new Event('input',{bubbles:true}));
    }
  }
  function mergeIdenticalAttachments(r) {
    // A partially submitted draft must continue to match the files already in it.
    if(r.phase!=='queued' || r.selections?.length || r.images.length<2)return;
    const first=new Map(),aliases=new Map();
    for(const img of r.images){
      const prior=first.get(img.sha256);
      if(prior)aliases.set(img.id,prior.id);
      else first.set(img.sha256,img);
    }
    if(!aliases.size)return;
    const annotate=value=>value.replace(/\[截图 ([a-f0-9_-]+) 随本条消息提交。请核对实际附件并继续。\]/g,(marker,ids)=>{
      const refs=ids.split('_').filter(id=>aliases.has(id)).map(id=>id+' 共用附件 '+aliases.get(id));
      return refs.length?marker+'\n'+refs.join('，'):marker;
    });
    r.images=[...first.values()];r.count=r.images.length;
    r.text=annotate(r.text);
    if(r.wire)r.wire=annotate(r.wire);
  }
  function writePacket(input,text) {
    if(input.textContent===text) return;
    const para=document.createElement('p');para.textContent=text;
    input.replaceChildren(para);input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
  }
  function fallbackOwnsComposer(r) {
    const input=editor();
    if(!input || !r.fallbackText || editorTouched.has(r) || r.owner!==owner || r.route!==location.pathname ||
        document.querySelector(STOP)) return false;
    if(![input.textContent,input.innerText].some(t=>receiptText(t)===receiptText(r.fallbackText))) return false;
    return !composer()?.querySelector(CHIP) || allReady(r);
  }
  function failurePacket(r,message) {
    const why=String(message).replace(/[<>]/g,'').slice(0,180);
    const missing='本机尚未核实截图附件。'+why+'。请以消息中的实际附件为准，同次工具取得的文字和控件也可用来继续核对。';
    return r.text.replace(/\[截图 [\w-]+ (?:已作为本条消息的图片附件上传。请查看图片，继续原任务。|随本条消息提交。请核对实际附件并继续。)\]/g,missing);
  }
  async function submitFallback(r) {
    const opts=globalThis.geminiOfficeAutoOptions?.();
    if(!r.members || opts?.autoInsert!==true || opts.autoSubmit!==true || editorTouched.has(r)) return;
    fallbackSend=r;blockSend=false;
    try {
      writePacket(editor(),r.fallbackText);
      const control=()=>{const b=document.querySelector(SEND),input=editor();
        if(input && !editorTouched.has(r) && !fallbackOwnsComposer(r) &&
            globalThis.geminiOfficePendingImageText?.({...r,text:r.fallbackText},input)) writePacket(input,r.fallbackText);
        return fallbackOwnsComposer(r) && b && !b.disabled && b.getAttribute('aria-disabled')!=='true' && b;};
      const send=await until(r,control,30000);
      if(!send || exchange(r).query) return;
      send.click();
      // Only retry a discarded composer submission with its own intact draft.
      // The underlying desktop or browser action is never called a second time.
      const posted=await until(r,()=>exchange(r).query,8000,undefined,false,conversationContainer());
      if(!posted && !r.clickAccepted && control() && !exchange(r).query) control().click();
      const query=posted || await until(r,()=>exchange(r).query,20000,undefined,false,conversationContainer());
      if(query) {r.textReceiptSent=true;r.phase='reported';r.images=[];r.text='';delete r.wire;delete r.prior;await store(r);banner('本次操作回执已回到原对话');}
    } finally {fallbackSend=undefined;}
  }
  async function deliver(r) {
    sameChat(r);
    if(restoredForwarded.has(r) && !exchange(r).query) {
      restoredForwarded.delete(r);
      // Hydration can restore the text before Gemini rebuilds its attachment strip.
      // Re-select only when the original verified receipt still owns an empty strip.
      const eligible=()=>{
        const input=editor(),options=globalThis.geminiOfficeAutoOptions?.();
        return input && options?.autoInsert===true && options.autoSubmit===true && !document.querySelector(STOP) &&
          !exchange(r).query && !editorTouched.has(r) && !composer()?.querySelector(CHIP) &&
          r.images.every(item=>!localInput(item)?.files?.length) &&
          globalThis.geminiOfficeMatchesImagePacket?.(r,input)===true;
      };
      await sleep(1800);
      sameChat(r);
      if(eligible()){
        r.phase='uploading';r.reselectedAfterReload=true;r.clickAccepted=false;r.wakeSent=false;
        await store(r);
      }
    }
    if(r.validated && exchange(r).query) r.phase='forwarded';
    if (r.phase !== 'forwarded') {
      await until(r, () => editor() && !document.querySelector(STOP), 100000, 'Gemini 输入框尚未就绪', false, uploadObserveRoot());
      banner('正在合并本轮图片和文字回执');
      await preparePacket(r);
      for (const image of r.images) await validate(image);
      mergeIdenticalAttachments(r);
      if(r.phase==='uploading' && r.selections?.length) {
        const restored=imagesInDraft(),ids=r.images.map(i=>i.id);
        if(restored.length) {
          await until(r,()=>{
            reconcilePreviews(r);
            return imagesInDraft().every(img=>chipId(img,ids));
          },6000,'正在核对刷新前已选的附件，已保留草稿');
        }
        const live=new Set(imagesInDraft().map(img=>chipId(img,ids)).filter(Boolean));
        for(const item of r.images) {
          const selected=localInput(item)?.files;
          if([...selected || []].some(file=>file.name.startsWith('gemini-screen-'+item.id+'.') && file.size===item.bytes)) live.add(item.id);
        }
        nativeSelections.set(r,live);r.selections=[...live];r.nativeSingleAccepted=false;
      }
      checkDraft(r);
      r.validated = true;markTime(r,'prepared');
      sameChat(r);
      // Place the exact tool results before selecting files. The live composer
      // mounts its attachment strip while the editor contains the pending message.
      if (r.members && !editorTouched.has(r)) writePacket(editor(),wireText(r));
      r.phase = 'uploading';
      await store(r);
      for (const [index,image] of r.images.entries()) await attach(r,image,r.images.slice(index));
      await waitForUpload(r);
      checkDraft(r);
      r.phase = 'forwarded';
      await store(r);
      banner('图片已附在本对话，正在等待 Gemini 回答');
      if (r.members) {
        if (editorTouched.has(r)) throw Error('输入框已变化，已保留草稿');
        writePacket(editor(),wireText(r));
        const send=await until(r,()=>{
          const input=editor(),button=document.querySelector(SEND);
          if(!ownDraft(r) && !editorTouched.has(r) && globalThis.geminiOfficePendingImageText?.(r,input)) writePacket(input,wireText(r));
          return ownDraft(r) && allReady(r) && button && !button.disabled && button.getAttribute('aria-disabled')!=='true' && button;
        },15000,'带图回执已放入输入框，请核对发送按钮');
        if (!editorTouched.has(r)) { blockSend=false;send.click(); }
      } else forward(r);
    } else { blockSend = false; }
    r.phase=await observe(r);
    if(r.phase==='delivered') {
      r.proof=r.images.map(({id,sha256})=>({id,sha256}));
      r.images=[];r.text='';delete r.wire;delete r.prior;
    }
    await store(r);
    records.delete(r.id);
    document.documentElement.dataset.geminiOfficeImageTiming=JSON.stringify({id:r.id,method:r.upload_method,calls:r.packet_calls,...r.timing});
    if(r.phase==='delivered') {
      remember(r);
      document.documentElement.dataset.geminiOfficeLastImage=r.id;
      banner('截图已回传，Gemini 已在本对话继续回答');
    } else banner('本对话已开始下一轮，上一轮截图预览尚未核实');
  }
  async function pump() {
    if (processing) return;
    const r = [...records.values()].find(v => v.route === location.pathname && ['queued','uploading','forwarded','fallback'].includes(v.phase));
    if (!r) return;
    processing = r;
    blockSend = r.phase !== 'forwarded';
    try {
      if(r.phase==='fallback') {
        if(!exchange(r).query && await until(r,()=>fallbackOwnsComposer(r),12000)) await submitFallback(r);
        records.delete(r.id);
      } else await deliver(r);
    }
    catch (error) {
      if (location.pathname === r.route) {
        if(error.message==='window_receipt_superseded') {
          r.phase='superseded';r.images=[];r.text='';delete r.wire;delete r.prior;
          records.delete(r.id);await store(r);banner('原步骤已结束，正在处理本轮回执');return;
        }
        r.error = error.message;
        // The adapter might send an already-forwarded result later. Keep its
        // state observable on reload, without dispatching it a second time.
        if (r.phase !== 'forwarded') r.phase = 'error';
        records.delete(r.id);
        await store(r).catch(() => {});
        banner(error.message);
        // The native adapter otherwise waits indefinitely for the swallowed
        // screenshot result. Never submit a user's draft or ambiguous upload.
        const input=editor();
        if (r.phase==='error' && r.validated && r.callId && location.pathname===r.route && input &&
            !editorTouched.has(r) && (!composer()?.querySelector(CHIP) || allReady(r)) && !document.querySelector(STOP) && !exchange(r).query &&
            (!draft() || ownDraft(r) || globalThis.geminiOfficePendingImageText?.(r,input))) {
          const result=failurePacket(r,error.message);
          blockSend=false;
          if(r.members) {
            r.fallbackText=result;r.phase='fallback';await store(r);
            await submitFallback(r);
          } else {
            document.dispatchEvent(new CustomEvent(EVENT,{detail:{result,geminiOfficeImageFailure:true,skipAutoInsertCheck:false}}));
          }
        }
      }
    } finally { processing = null; blockSend = false; void pump(); }
  }
  async function queueImage(r,panel) {
    r.owner=owner || await identify();
    const chat=/^(?:\/u\/\d+)?\/(?:app\/[\w-]+|gem\/[\w-]+\/[\w-]+)\/?$/;
    if (!chat.test(r.route)) {
      const first=r.route, row=panel.closest(DOM.conversationRow);
      const scope=path=>path.match(/^\/u\/\d+/)?.[0] || '';
      if (!/^(?:\/u\/\d+)?\/(?:app\/?|gem\/[\w-]+\/?)?$/.test(first) || !row || row!==globalThis.geminiOfficeLiveToolRow?.())
        throw Error('截图与当前对话的工具调用不匹配');
      const end=Date.now()+30000;
      while (location.pathname===first && Date.now()<end && row===globalThis.geminiOfficeLiveToolRow?.()) await sleep(80);
      const current=globalThis.geminiOfficeLiveToolRow?.();
      if (!chat.test(location.pathname) || scope(first)!==scope(location.pathname) ||
          !current || ![...current.querySelectorAll(DOM.modelResponse + ' .function-results-panel')].some(
            el=>el.dataset.callId===r.callId && el.textContent.includes(r.images[0].id)))
        throw Error('未能确认首轮截图所属的正式会话');
      r.route=location.pathname;
    }
    records.set(r.id,r); blockSend=true;
    try { await store(r); }
    catch { records.delete(r.id); blockSend=!!processing; throw Error('无法保存截图回传进度'); }
    wakeReply?.();
    void pump();
  }
  document.addEventListener(EVENT, async event => {
    const detail = event.detail;
    if(typeof detail?.result!=='string')return;
    if(detail.result.includes('[[GEMINI_OFFICE_MEDIA_V1')){
      event.stopImmediatePropagation();
      return;
    }
    if(detail.geminiOfficeImageRelayed)return;
    const matches = [...detail.result.matchAll(MARKER)];
    if (!matches.length) return;
    event.stopImmediatePropagation();
    try {
      const images = matches.map(m => JSON.parse(m[1]));
      if (images.length > 3) throw new Error('单次最多回传三张图片');
      const id = images.map(i => i.id).join('_');
      if (seen.has(id)) return;
      const call = detail.result.match(/<function_result\s+call_id="([^"]+)"/)?.[1];
      const candidates=[...document.querySelectorAll(DOM.responseResultPanel)]
        .filter(panel=>panel.dataset.callId===call && !panel.closest(DOM.thoughts));
      let sourcePanel=candidates.find(panel=>panel.textContent.includes(images[0].id));
      if (!sourcePanel) {
        const row=globalThis.geminiOfficeLiveToolRow?.();
        const current=row && candidates.filter(panel=>panel.closest(DOM.conversationRow)===row);
        if (current?.length===1) {
          // The adapter keeps a truncated preview even after a tool has returned.
          // Revealing its cached text has no effect on tool execution or the draft.
          const expand=current[0].querySelector('button.result-show-all');
          if(expand) {
            expand.click();
            const until=Date.now()+1800;
            while(current[0].isConnected && !current[0].textContent.includes(images[0].id) && Date.now()<until)
              await new Promise(resolve=>setTimeout(resolve,40));
          }
          if (current[0].textContent.includes(images[0].id)) sourcePanel=current[0];
        }
      }
      if (!sourcePanel)
        throw new Error('截图与当前对话的工具调用不匹配');
      if(seen.has(id)) return;
      seen.add(id);
      const text = detail.result.replace(MARKER_LINE,'').replace(MARKER,'').trimEnd().replace(/\s*<\/function_result>$/,
        '\n[截图 ' + id + ' 随本条消息提交。请核对实际附件并继续。]\n</function_result>');
      const r = {id, owner, callId:/^[\w.:-]{1,100}$/.test(call||'')?call:undefined, version: VERSION, route: location.pathname, created: Date.now(), phase: 'queued',
        images, count: images.length, text,resumedWindow:detail.geminiOfficeWindowResumed===true};
      receivedPanels.add(sourcePanel);
      staging++;
      document.dispatchEvent(new Event('gemini-office:image-received'));
      banner('正在将电脑截图附回本对话');
      void queueImage(r,sourcePanel).catch(error=>{receivedPanels.delete(sourcePanel);banner(error.message);}).finally(()=>{staging--;});
    } catch (error) { banner(error.message); }
  }, true);
  document.addEventListener('input', event => {
    if (event.isTrusted && processing && editor()?.contains(event.target) && !globalThis.geminiOfficeImageReceipts.ownsIntermediate(editor(),event.inputType) &&
        !globalThis.geminiOfficeOwnTextDraft?.(editor()) && !globalThis.geminiOfficePendingImageText?.(processing,editor())) editorTouched.add(processing);
  }, true);
  for (const type of ['change','drop','paste']) document.addEventListener(type,event=>{
    if (!event.isTrusted || !processing) return;
    const input=event.target;
    if (type==='change' && input?.matches?.('input[type=file]') ||
        composer()?.contains(input) && (event.dataTransfer?.files?.length || event.clipboardData?.files?.length))
      editorTouched.add(processing);
  },true);
  // The native adapter may submit a sibling text result via Enter, a form, or
  // a button. Hold its synthetic send until this chat's whole packet is ready.
  function holdPartialSend(event) {
    if (globalThis.GeminiOfficeNative?.active()) return;
    const node=event.target;
    const submit=event.type==='click'?node?.closest?.('button')?.matches(SEND):
      event.type==='submit'?node?.contains?.(editor()):
      event.key==='Enter' && !event.isComposing && !event.shiftKey && editor()?.contains(node);
    if(!submit) return;
    if(event.isTrusted) {
      // A second click on a just-submitted automatic receipt can arrive while
      // the native button is still enabled. A user's own message remains editable.
      const r=processing;
      if(event.type==='submit' || !r || editorTouched.has(r) || !(pendingClicks.has(r) ||
         r.clickAccepted && Date.now()-(r.lastAcceptedAt || 0)<3000)) return;
      const options=globalThis.geminiOfficeAutoOptions?.();
      if(!options?.autoSubmit || !options.autoInsert || !globalThis.geminiOfficeImageReceipts.readyForSend()) return;
    } else if(!(blockSend || staging) || event.type==='click' && globalThis.geminiOfficeImageReceipts.readyForSend()) return;
    event.preventDefault();event.stopImmediatePropagation();
  }
  for(const type of ['click','submit','keydown','keypress']) window.addEventListener(type,holdPartialSend,true);
  document.addEventListener('click', event => {
    if (globalThis.GeminiOfficeNative?.active()) return;
    if (!event.target?.closest?.('button')?.matches(SEND)) return;
    const record = processing;
    const isReceipt = record && record.route===location.pathname && (record.phase==='forwarded' &&
      ownDraft(record) && allReady(record) || fallbackSend===record && fallbackOwnsComposer(record));
    if (!event.isTrusted && ((blockSend || staging) && !isReceipt || isReceipt &&
        (record.clickAccepted || pendingClicks.has(record) || editorTouched.has(record)))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (isReceipt) {
      pendingClicks.add(record);
      clickedButtons.set(record,event.target.closest('button'));
      queueMicrotask(() => {
        pendingClicks.delete(record);
        // A stopped click never reached the composer. Persist a successful
        // dispatch before allowing another observation or a refreshed tab.
        if (!event.defaultPrevented && (record.phase==='forwarded' || fallbackSend===record)) {
          record.clickAccepted = true;record.lastAcceptedAt=Date.now();markTime(record,'sent');
          void store(record).catch(() => {});
        }
      });
    }
  }, true);
  let restoreStarted = false;
  const runLegacyRestore = () => {
    if (restoreStarted || globalThis.GeminiOfficeNative?.active?.()) return;
    if (!/^(?:\/u\/\d+)?(?:\/app(?:\/[\w-]+)?|\/gem\/[\w-]+(?:\/[\w-]+)?)?\/?$/.test(location.pathname)) return;
    restoreStarted = true;
    void restore().catch(() => { restoreStarted = false; banner('未能恢复图片回传记录'); });
  };
  const init = () => {
    if (globalThis.GeminiOfficeNative?.active?.()) return;
    const ready = globalThis.GeminiOfficeNative?.ready;
    if (ready && typeof ready.then === 'function') {
      void ready.then(runLegacyRestore, runLegacyRestore);
      return;
    }
    // Defer legacy IndexedDB restore by one microtask so GeminiOfficeNative.ready (loaded next in manifest order)
    // can register; NEVER defer globalThis.geminiOfficeImageReceipts (already registered synchronously above).
    Promise.resolve().then(() => {
      if (globalThis.GeminiOfficeNative?.active?.()) return;
      const readyNow = globalThis.GeminiOfficeNative?.ready;
      if (readyNow && typeof readyNow.then === 'function') {
        void readyNow.then(runLegacyRestore, runLegacyRestore);
      } else {
        runLegacyRestore();
      }
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, {once:true});
  else init();
  const onRouteChange = () => { clearStaleBanner(); if (owner && restoreStarted) void pump(); else init(); };
  document.addEventListener('gemini-office:route', onRouteChange);
  window.addEventListener('popstate', clearStaleBanner);
  try { window.navigation?.addEventListener?.('currententrychange', clearStaleBanner); } catch {}
  window.addEventListener('pageshow',()=>void pump());
})();
