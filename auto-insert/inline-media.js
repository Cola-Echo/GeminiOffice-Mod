// Inline local image renderer, lightbox viewer, and clickable local file chips
// inside settled Gemini replies. Talks to ProjectFolderHost via relay-background.
(() => {
  'use strict';

  const LOCAL_MEDIA_TYPE = 'gemini-office:local-media';
  const IMAGE_LRU_MAX = 40;
  const IMAGE_ERR_TTL_MS = 5000;
  const STAT_CACHE_MAX = 256;
  const STAT_CACHE_TTL_MS = 15000;
  const STAT_BATCH_MAX = 24;

  const _dom = globalThis.GeminiOfficeDOM || globalThis.GeminiOfficeWorkspace?.dom || {};
  const domSel = (k, fb) => (typeof _dom[k] === 'string' && _dom[k]) ? _dom[k] : fb;
  const DOM = {
    stopButton: domSel('stopButton', 'button[aria-label="Stop response" i],button[aria-label="Stop generating" i],button[aria-label*="Stop generating" i],button[aria-label*="Stop response" i],button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="停止回复"],button[aria-label="停止响应"],button[aria-label*="停止回答"],button[aria-label*="停止生成"],button[aria-label*="停止响应"],button.send-button.stop'),
    thoughts: domSel('thoughts', 'model-thoughts,thoughts-panel,thinking-panel,thinking-overlay,.thoughts-container,[data-test-id="model-thoughts"]'),
    conversationRow: domSel('conversationRow', '.conversation-container'),
    chatWindow: domSel('chatWindow', 'chat-window'),
    composer: domSel('composer', 'input-area-v2,.input-area'),
    inputArea: domSel('inputArea', 'input-area-v2'),
    inputAreaClass: domSel('inputAreaClass', 'input-area'),
    editorExclude: domSel('editorExclude', '.ql-editor,rich-textarea,[contenteditable="true"]'),
    userQuery: domSel('userQuery', 'user-query'),
    modelResponse: domSel('modelResponse', 'model-response'),
    messageContent: domSel('messageContent', 'message-content'),
    markdown: domSel('markdown', '.markdown'),
    responseMarkdown: domSel('responseMarkdown', 'message-content .markdown'),
    responseMarkdownAny: domSel('responseMarkdownAny', 'message-content .markdown,.markdown,message-content:not(:has(.markdown))'),
    ownUi: domSel('ownUi', '[data-go-ui]')
  };
  const RESPONSE_OR_ROW_SELECTOR = DOM.modelResponse + ',' + DOM.conversationRow;
  const RESPONSE_ADDED_SELECTOR = DOM.modelResponse + ',' + DOM.conversationRow + ',' + DOM.messageContent + ',' + DOM.markdown;
  const OBSERVE_MOUNT_SELECTOR = DOM.chatWindow + ',main,' + DOM.composer;
  const USER_QUERY_RESULT_SELECTOR = DOM.userQuery + ' .function-result-container';

  const SKIP_ANCESTOR =
    '[hidden],[data-go-folded],[data-go-chain-hidden],[data-go-ui],[data-go-media-done],' +
    DOM.thoughts + ',' +
    '.function-block,.function-results-panel,details[data-go-card],[data-call-id],[data-go-checkpoint],' +
    'pre,code-block,script,style,textarea,input,button,svg';

  const RESPONSE_SKIP_ONLY =
    '[data-go-folded],[data-go-chain-hidden],[data-go-ui],' +
    DOM.thoughts + ',' +
    '.function-block,.function-results-panel,details[data-go-card],[data-call-id],[data-go-checkpoint]';

  const GENERATING_SELECTOR = DOM.stopButton;

  const CALL_JSONL_RE = /"type"\s*:\s*"function_call_(?:start|end)"|<\/?function_result\b/i;
  const SINGLE_CALL_TURN_RE = /"turn"\s*:\s*"[0-9a-f-]{6,36}"/i;
  const SINGLE_CALL_TOOL_RE = /"(?:tool|name)"\s*:\s*"[a-z][a-z0-9-]*\.[A-Za-z_]/i;
  function isCallJsonl(text) {
    if (!text) return false;
    if (CALL_JSONL_RE.test(text)) return true;
    if (globalThis.GeminiOfficeProtocol?.isToolCallText?.(text)) return true;
    return SINGLE_CALL_TURN_RE.test(text) && SINGLE_CALL_TOOL_RE.test(text);
  }

  const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|tiff?)$/i;
  const MARKER_RE = /【\s*(展示图片|打开文件)\s*[:：]\s*([^】|\n｜]+?)(?:\s*[|｜]\s*([^】\n]*?))?\s*】/g;

  // Known extensions for matching spaced filenames in plain prose safely.
  const KNOWN_EXT_GROUP =
    'xlsx?|xlsm|csv|tsv|docx?|pptx?|pdf|txt|md|markdown|json|xml|ya?ml|log|ini|toml|' +
    'png|jpe?g|webp|gif|bmp|svg|tiff?|ico|mp4|webm|mov|mp3|wav|m4a|html?|py|tsx?|jsx?|css|scss|sql|' +
    'zip|7z|rar|exe|msi|msp|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|scr|com|pif|lnk|reg|hta|cpl|inf|jar|dll|sys';

  const PLAIN_PATH_RE = new RegExp(
    '(file:\\/\\/\\/[A-Za-z]:\\/[^\\s"\'<>|?*>,，。;；!！]+)|' +
    '((?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\/(?!\\/))(?:[^\\\\/:*?"<>|\\r\\n’”「」,，。;；!！《》`]+[\\\\/])*[^\\\\/:*?"<>|\\r\\n’”「」,，。;；!！《》`]{1,140}?\\.(?:' + KNOWN_EXT_GROUP + ')(?=$|[)）】\\]’”\\s"\'<>|?*>,，。;；!！、:：]))|' +
    '((?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\/(?!\\/))[^\\s"\'<>|?*\\r\\n’”「」《》,，。;；!！、`:：]+)',
    'gi'
  );

  const TIGHT_PATH_RE = /^[A-Za-z]:(?:\\|\/(?!\/))[^\s"'<>|?*\r\n’”「」《》,，。;；!！、`:：]+/;

  const imageCache = new Map();       // key -> { ts, value }
  const imageInFlight = new Map();    // key -> Promise
  const statCache = new Map();        // key -> { ts, value }
  const statInFlight = new Map();     // key -> Promise
  const responseIds = new WeakMap();
  const imageCards = new WeakMap();
  let nextResponseId = 0;
  function responseId(resp) {
    if (!responseIds.has(resp)) responseIds.set(resp, ++nextResponseId);
    return responseIds.get(resp);
  }
  const sourceMarkers = new WeakMap(); // explicit replacements only, scoped to the original answer
  const scanningMarkdown = new WeakSet();
  const rescanMarkdown = new WeakSet();
  const processedNodes = new WeakSet();
  const processedText = new WeakMap();

  let activeLightbox = null;
  let activeLightboxKeyHandler = null;
  let scheduled = false;
  let fullScanPending = false;
  const changedResponses = new Set();
  let mutating = false;

  function withDomMutation(fn) {
    const prev = mutating;
    mutating = true;
    try {
      return fn();
    } finally {
      mutating = prev;
    }
  }

  function isGenerating() {
    try {
      return !!document.querySelector(GENERATING_SELECTOR);
    } catch {
      return false;
    }
  }

  function sendLocalMedia(payload) {
    try {
      const fn = globalThis.chrome?.runtime?.sendMessage;
      if (typeof fn !== 'function') {
        return Promise.resolve({ ok: false, error: '扩展本机通道不可用' });
      }
      const res = fn({ type: LOCAL_MEDIA_TYPE, ...payload });
      if (res && typeof res.then === 'function') {
        return res.then(r => r || { ok: false, error: '本机未返回结果' })
          .catch(err => ({ ok: false, error: err?.message || '本机通信失败' }));
      }
      return Promise.resolve(res || { ok: false, error: '本机未返回结果' });
    } catch (err) {
      return Promise.resolve({ ok: false, error: err?.message || '本机通信异常' });
    }
  }

  function cleanRawPath(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    // Strip wrapping backticks or quotes if Gemini formatted path inside quotes.
    if ((s.startsWith('`') && s.endsWith('`')) ||
        (s.startsWith('"') && s.endsWith('"')) ||
        (s.startsWith("'") && s.endsWith("'"))) {
      s = s.slice(1, -1).trim();
    }
    // Strip trailing sentence punctuation that occasionally sticks to paths.
    if (!/(?:^|[\\/\\\\])\\.{1,2}$/.test(s)) s = s.replace(/[.,;:!?。，；：！？、]+$/, '');
    const pairs = {')':'(', '）':'（', ']':'[', '】':'【', '》':'《'};
    while (Object.hasOwn(pairs, s.at(-1))) {
      const close = s.at(-1);
      if (s.split(close).length <= s.split(pairs[close]).length) break;
      s = s.slice(0,-1);
    }
    return s;
  }

  function normalizeWindowsPath(raw) {
    let p = cleanRawPath(raw);
    if (!p) return '';
    if (/^file:\/\//i.test(p) || /^\/[a-z]:\//i.test(p)) {
      if (/^file:/i.test(p) && !/^file:\/\/\//i.test(p)) return '';
      let rest = p.startsWith('/') ? p.slice(1) : p.slice(8);
      try {
        rest = decodeURIComponent(rest);
      } catch {
        return '';
      }
      p = rest.trim();
    }
    p = p.replace(/\//g, '\\');
    if (p.startsWith('\\\\')) return '';
    if (!/^[A-Za-z]:\\/.test(p)) return '';
    if (p.indexOf(':', 2) >= 0) return '';
    if (/[<>|"*?\r\n\0]/.test(p)) return '';
    const segments = p.slice(3).split('\\');
    if (segments.some(seg => seg === '..')) return '';
    return p;
  }

  function pathCacheKey(path) {
    const norm = normalizeWindowsPath(path);
    return (norm || String(path || '').trim()).replace(/\\+$/, '').toLowerCase();
  }

  function baseName(path) {
    const clean = String(path || '').replace(/[\\/]+$/, '');
    if (!clean) return String(path || '');
    const idx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'));
    return idx >= 0 && idx < clean.length - 1 ? clean.slice(idx + 1) : clean;
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function iconForStat(stat) {
    if (!stat) return '📎';
    if (stat.isDir) return '📂';
    if (!stat.safeOpen) return '⚙';
    const ext = String(stat.ext || '').toLowerCase();
    if (/^\.(?:xlsx?|xlsm|csv|tsv)$/.test(ext)) return '📊';
    if (/^\.(?:docx?|pdf)$/.test(ext)) return '📄';
    if (/^\.(?:pptx?)$/.test(ext)) return '📽';
    if (IMAGE_EXT_RE.test(ext) || ext === '.ico') return '🖼';
    if (/^\.(?:mp4|webm|mov)$/.test(ext)) return '🎬';
    if (/^\.(?:mp3|wav|m4a)$/.test(ext)) return '🎵';
    if (/^\.(?:zip|7z|rar)$/.test(ext)) return '📦';
    if (/^\.(?:py|tsx?|jsx?|css|scss|sql|html?|json|xml|ya?ml|md|markdown|txt|log|ini|toml)$/.test(ext)) return '📝';
    return '📎';
  }

  function parseMarkers(text) {
    const src = String(text || '');
    const results = [];
    MARKER_RE.lastIndex = 0;
    let m;
    while ((m = MARKER_RE.exec(src)) !== null) {
      const kind = m[1] === '展示图片' ? 'image' : 'file';
      const rawPath = cleanRawPath(m[2]);
      const extra = String(m[3] || '').trim();
      const entry = {
        kind,
        raw: m[0],
        path: rawPath,
        normalizedPath: normalizeWindowsPath(rawPath),
        index: m.index,
        length: m[0].length
      };
      if (kind === 'image') entry.caption = extra;
      else entry.label = extra;
      results.push(entry);
    }
    return results;
  }

  function extractPaths(text) {
    const src = String(text || '');
    if (!src || (src.indexOf(':\\') < 0 && src.indexOf(':/') < 0 && src.indexOf('file:///') < 0 && src.indexOf('FILE:///') < 0)) {
      return [];
    }
    const found = [];
    PLAIN_PATH_RE.lastIndex = 0;
    let m;
    while ((m = PLAIN_PATH_RE.exec(src)) !== null) {
      const raw = m[1] || m[2] || m[3] || '';
      const parsed = globalThis.GeminiOfficeProtocol?.proseResource?.(raw) ?? raw;
      const cleaned = cleanRawPath(parsed);
      if (cleaned.length && cleaned.length < raw.length) PLAIN_PATH_RE.lastIndex = m.index + cleaned.length;
      const norm = normalizeWindowsPath(cleaned);
      if (!norm) continue;
      const lead = raw.indexOf(cleaned);
      const start = m.index + (lead > 0 ? lead : 0);
      const entry = {
        raw: cleaned,
        normalized: norm,
        index: start,
        end: start + cleaned.length
      };
      if (/\s/.test(cleaned) && !/^file:\/\/\//i.test(cleaned)) {
        const tightMatch = cleaned.match(TIGHT_PATH_RE);
        if (tightMatch) {
          const tightClean = cleanRawPath(tightMatch[0]);
          const tightNorm = normalizeWindowsPath(tightClean);
          if (tightNorm && tightNorm !== norm) {
            entry.fallback = {
              raw: tightClean,
              normalized: tightNorm,
              index: start,
              end: start + tightClean.length
            };
          }
        }
      }
      found.push(entry);
    }
    return found;
  }

  // LRU image fetch with in-flight deduplication.
  function readLocalImage(path,resp) {
    const norm = normalizeWindowsPath(path);
    if (!norm) return Promise.resolve({ ok: false, error: '路径无效，仅支持本机绝对盘符路径' });
    const key = responseId(resp)+'|'+pathCacheKey(norm);
    const cached = imageCache.get(key);
    if (cached) {
      if (cached.value.ok || Date.now() - cached.ts < IMAGE_ERR_TTL_MS) {
        imageCache.delete(key);
        imageCache.set(key, cached);
        return Promise.resolve(cached.value);
      }
      imageCache.delete(key);
    }
    if (imageInFlight.has(key)) return imageInFlight.get(key);
    const req = sendLocalMedia({ op: 'read_local_image', path: norm }).then(reply => {
      const result = reply && reply.ok && typeof reply.base64 === 'string' && typeof reply.mime === 'string'
        ? {
            ok: true,
            mime: reply.mime,
            base64: reply.base64,
            dataUrl: 'data:' + reply.mime + ';base64,' + reply.base64,
            width: Number(reply.width) || 0,
            height: Number(reply.height) || 0,
            origWidth: Number(reply.origWidth || reply.width) || 0,
            origHeight: Number(reply.origHeight || reply.height) || 0,
            bytes: Number(reply.bytes) || 0,
            name: String(reply.name || baseName(norm)),
            path: String(reply.path || norm),
            sha256: reply.sha256,
            downscaled: reply.downscaled === true
          }
        : { ok: false, error: String(reply?.error || '无法读取图片') };
      imageCache.delete(key);
      imageCache.set(key, { ts: Date.now(), value: result });
      while (imageCache.size > IMAGE_LRU_MAX) {
        const oldest = imageCache.keys().next().value;
        imageCache.delete(oldest);
      }
      return result;
    }).finally(() => {
      imageInFlight.delete(key);
    });
    imageInFlight.set(key, req);
    return req;
  }

  // Batch stat with caching and 24-item chunking.
  async function statLocalPaths(rawPaths, resp) {
    const now = Date.now();
    const resultMap = new Map();
    const pendingToFetch = [];
    const pendingKeys = new Set();
    const waitPromises = [];

    for (const raw of rawPaths) {
      const norm = normalizeWindowsPath(raw);
      if (!norm) continue;
      const key = pathCacheKey(norm);
      const cacheKey = responseId(resp)+'|'+key;
      if (resultMap.has(key)) continue;
      const cached = statCache.get(cacheKey);
      if (cached && now - cached.ts < STAT_CACHE_TTL_MS) {
        resultMap.set(key, cached.value);
        continue;
      }
      if (statInFlight.has(cacheKey)) {
        waitPromises.push(statInFlight.get(cacheKey).then(val => resultMap.set(key, val)));
        continue;
      }
      if (!pendingKeys.has(key)) {
        pendingKeys.add(key);
        pendingToFetch.push({ key, cacheKey, norm });
      }
    }

    for (let i = 0; i < pendingToFetch.length; i += STAT_BATCH_MAX) {
      const chunk = pendingToFetch.slice(i, i + STAT_BATCH_MAX);
      const batchPromise = sendLocalMedia({
        op: 'stat_local_paths',
        paths: chunk.map(item => item.norm)
      }).then(reply => {
        const ok = !!(reply && reply.ok && reply.items && typeof reply.items === 'object');
        const items = ok ? reply.items : null;
        const ts = Date.now();
        const batchResults = new Map();
        for (const item of chunk) {
          const stat = ok
            ? (items[item.norm] || { exists: false })
            : { exists: false, transientError: true };
          if (ok) {
            statCache.delete(item.cacheKey);
            statCache.set(item.cacheKey, { ts, value: stat });
            while (statCache.size > STAT_CACHE_MAX) {
              statCache.delete(statCache.keys().next().value);
            }
          }
          batchResults.set(item.key, stat);
          resultMap.set(item.key, stat);
        }
        return batchResults;
      });

      for (const item of chunk) {
        const perKey = batchPromise.then(batchResults => batchResults.get(item.key) || { exists: false, transientError: true })
          .finally(() => { if (statInFlight.get(item.cacheKey) === perKey) statInFlight.delete(item.cacheKey); });
        statInFlight.set(item.cacheKey, perKey);
        waitPromises.push(perKey.then(val => resultMap.set(item.key, val)));
      }
    }

    if (waitPromises.length) await Promise.all(waitPromises);
    return resultMap;
  }

  async function copyImageToClipboard(info, imgEl, btn) {
    const setTempLabel = text => {
      if (!btn || !btn.isConnected) return;
      const prev = btn.dataset.goBaseLabel || btn.textContent || '复制';
      btn.dataset.goBaseLabel = prev;
      btn.textContent = text;
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = prev;
      }, 1600);
    };

    try {
      if (!navigator.clipboard?.write || typeof ClipboardItem !== 'function') {
        setTempLabel('不支持复制');
        return false;
      }
      let pngBlob = null;
      if (info.mime === 'image/png' && info.base64) {
        const bin = atob(info.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        pngBlob = new Blob([bytes], { type: 'image/png' });
      } else if (imgEl && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
        const canvas = document.createElement('canvas');
        canvas.width = imgEl.naturalWidth;
        canvas.height = imgEl.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(imgEl, 0, 0);
          pngBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        }
      }
      if (!pngBlob) {
        setTempLabel('复制失败');
        return false;
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      setTempLabel('已复制');
      return true;
    } catch {
      setTempLabel('复制失败');
      return false;
    }
  }

  async function triggerOpenFile(path, mode, btn) {
    const reply = await sendLocalMedia({ op: 'open_local_file', path, mode });
    if (!reply?.ok && btn && btn.isConnected) {
      const prevTitle = btn.title;
      btn.title = String(reply?.error || '无法打开目标文件');
      btn.dataset.goError = '1';
      setTimeout(() => {
        if (btn.isConnected) {
          delete btn.dataset.goError;
          btn.title = prevTitle;
        }
      }, 2400);
    }
    return reply;
  }

  function closeLightbox() {
    if (activeLightboxKeyHandler) {
      document.removeEventListener('keydown', activeLightboxKeyHandler, true);
      activeLightboxKeyHandler = null;
    }
    if (activeLightbox) {
      const node = activeLightbox;
      activeLightbox = null;
      withDomMutation(() => node.remove());
    }
  }

  function openLightbox(info) {
    if (!info || !document.body) return null;
    closeLightbox();

    const overlay = document.createElement('div');
    overlay.className = 'go-lightbox';
    overlay.dataset.goUi = '';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', info.caption || info.name || '图片预览');

    const img = document.createElement('img');
    img.className = 'go-lightbox-img';
    img.src = info.src || info.dataUrl || '';
    img.alt = info.caption || info.name || '';

    const bar = document.createElement('div');
    bar.className = 'go-lightbox-bar';

    const cap = document.createElement('span');
    cap.className = 'go-inline-image-caption';
    const metaParts = [];
    if (info.caption) metaParts.push(info.caption);
    if (info.name && info.name !== info.caption) metaParts.push(info.name);
    const w = info.origWidth || info.width;
    const h = info.origHeight || info.height;
    if (w && h) metaParts.push(w + '×' + h);
    const sizeText = formatBytes(info.bytes);
    if (sizeText) metaParts.push(sizeText);
    cap.textContent = metaParts.join(' · ') || '本地图片';
    if (info.path) cap.title = info.path;

    const actions = document.createElement('span');
    actions.className = 'go-inline-image-actions';

    if (info.base64 || info.src || info.dataUrl) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'go-inline-image-btn';
      copyBtn.dataset.action = 'copy';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', e => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        void copyImageToClipboard(info, img, copyBtn);
      });
      actions.append(copyBtn);
    }

    if (info.path) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'go-inline-image-btn';
      openBtn.dataset.action = 'open';
      openBtn.textContent = '打开';
      openBtn.addEventListener('click', e => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        void triggerOpenFile(info.path, 'open', openBtn);
      });

      const revealBtn = document.createElement('button');
      revealBtn.type = 'button';
      revealBtn.className = 'go-inline-image-btn';
      revealBtn.dataset.action = 'reveal';
      revealBtn.textContent = '定位';
      revealBtn.addEventListener('click', e => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        void triggerOpenFile(info.path, 'reveal', revealBtn);
      });
      actions.append(openBtn, revealBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'go-lightbox-close';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', e => {
      e.stopPropagation();
      closeLightbox();
    });

    actions.append(closeBtn);
    bar.append(cap, actions);
    overlay.append(img, bar);

    overlay.addEventListener('click', e => {
      if (e.target === overlay) closeLightbox();
    });

    activeLightboxKeyHandler = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeLightbox();
      }
    };
    document.addEventListener('keydown', activeLightboxKeyHandler, true);

    withDomMutation(() => {
      document.body.append(overlay);
    });
    activeLightbox = overlay;
    return overlay;
  }

  function createImageErrorEl(path, reason) {
    const el = document.createElement('span');
    el.className = 'go-inline-image-error';
    el.dataset.goUi = '';
    el.dataset.goMediaPath = path;
    const name = baseName(path) || path;
    el.textContent = '图片无法显示（' + name + '）：' + (reason || '文件不可用');
    el.title = path;
    return el;
  }

  function buildImageFigure(path, caption, info) {
    const fig = document.createElement('figure');
    fig.className = 'go-inline-image';
    fig.dataset.goUi = '';
    fig.dataset.goMediaPath = info.path || path;

    const img = document.createElement('img');
    img.className = 'go-inline-image-img';
    img.src = info.dataUrl;
    img.alt = caption || info.name || baseName(path);
    img.loading = 'eager';
    img.decoding = 'async';

    const lightboxPayload = {
      src: info.dataUrl,
      dataUrl: info.dataUrl,
      mime: info.mime,
      base64: info.base64,
      caption: caption || '',
      name: info.name || baseName(path),
      path: info.path || path,
      width: info.width,
      height: info.height,
      origWidth: info.origWidth,
      origHeight: info.origHeight,
      bytes: info.bytes
    };

    img.addEventListener('click', () => {
      openLightbox(lightboxPayload);
    });

    const bar = document.createElement('figcaption');
    bar.className = 'go-inline-image-bar';

    const cap = document.createElement('span');
    cap.className = 'go-inline-image-caption';
    const displayName = info.name || baseName(path);
    cap.textContent = caption ? (caption + ' · ' + displayName) : displayName;
    const dimText = (info.origWidth && info.origHeight) ? (info.origWidth + '×' + info.origHeight) : '';
    const sizeText = formatBytes(info.bytes);
    const tipParts = [info.path || path, dimText, sizeText, info.downscaled ? '已缩放预览' : ''].filter(Boolean);
    cap.title = tipParts.join(' · ');

    const actions = document.createElement('span');
    actions.className = 'go-inline-image-actions';

    const zoomBtn = document.createElement('button');
    zoomBtn.type = 'button';
    zoomBtn.className = 'go-inline-image-btn';
    zoomBtn.dataset.action = 'zoom';
    zoomBtn.textContent = '放大';
    zoomBtn.addEventListener('click', () => openLightbox(lightboxPayload));

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'go-inline-image-btn';
    copyBtn.dataset.action = 'copy';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', e => {
      if (!e.isTrusted) return;
      void copyImageToClipboard(lightboxPayload, img, copyBtn);
    });

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'go-inline-image-btn';
    openBtn.dataset.action = 'open';
    openBtn.textContent = '打开';
    openBtn.addEventListener('click', e => {
      if (!e.isTrusted) return;
      void triggerOpenFile(info.path || path, 'open', openBtn);
    });

    const revealBtn = document.createElement('button');
    revealBtn.type = 'button';
    revealBtn.className = 'go-inline-image-btn';
    revealBtn.dataset.action = 'reveal';
    revealBtn.textContent = '定位';
    revealBtn.addEventListener('click', e => {
      if (!e.isTrusted) return;
      void triggerOpenFile(info.path || path, 'reveal', revealBtn);
    });

    actions.append(zoomBtn, copyBtn);
    if (!info.attachment) actions.append(openBtn, revealBtn);
    bar.append(cap, actions);
    fig.append(img, bar);
    return fig;
  }

  function createImagePlaceholder(path, caption) {
    const fig = document.createElement('figure');
    fig.className = 'go-inline-image';
    fig.dataset.goUi = '';
    fig.dataset.goLoading = '1';
    fig.dataset.goMediaPath = path;

    const bar = document.createElement('figcaption');
    bar.className = 'go-inline-image-bar';
    const cap = document.createElement('span');
    cap.className = 'go-inline-image-caption';
    cap.textContent = '正在加载图片：' + (caption || baseName(path) || path);
    bar.append(cap);
    fig.append(bar);
    return fig;
  }

  function createFileChip(path, stat, label) {
    const resolved = stat?.resolved || path;
    const safeOpen = stat?.safeOpen === true;
    const chip = document.createElement('span');
    chip.className = 'go-file-chip';
    chip.dataset.goUi = '';
    chip.dataset.goMediaPath = resolved;
    chip.dataset.safeOpen = safeOpen ? 'true' : 'false';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'go-file-chip-open';
    openBtn.title = safeOpen
      ? ('打开 ' + resolved)
      : ('安全保护：将在资源管理器中定位 ' + resolved);

    const icon = document.createElement('span');
    icon.className = 'go-file-chip-icon';
    icon.textContent = iconForStat(stat);

    const name = document.createElement('span');
    name.className = 'go-file-chip-name';
    const cleanLabel = String(label || '').trim();
    const displayText = cleanLabel || stat?.name || baseName(resolved);
    name.textContent = displayText + ' · ' + (safeOpen ? '打开' : '定位');

    openBtn.append(icon, name);
    openBtn.addEventListener('click', e => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      void triggerOpenFile(resolved, safeOpen ? 'open' : 'reveal', openBtn);
    });

    const revealBtn = document.createElement('button');
    revealBtn.type = 'button';
    revealBtn.className = 'go-file-chip-reveal';
    revealBtn.textContent = '📁';
    revealBtn.title = '在资源管理器中定位 ' + resolved;
    revealBtn.setAttribute('aria-label', '在资源管理器中定位 ' + displayText);
    revealBtn.addEventListener('click', e => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      void triggerOpenFile(resolved, 'reveal', revealBtn);
    });

    chip.append(openBtn, revealBtn);
    return chip;
  }

  function isSkippedNode(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    if (!el) return true;
    return !!el.closest(SKIP_ANCESTOR);
  }
  function answerMarkdown(resp) {
    return [...resp.querySelectorAll(DOM.responseMarkdownAny)]
      .find(el=>el.closest(DOM.modelResponse)===resp&&!el.closest(RESPONSE_SKIP_ONLY));
  }

  function isToolCallResponse(resp) {
    if (!resp) return false;
    const row = resp.closest(DOM.conversationRow);
    if (row?.nextElementSibling?.querySelector?.(USER_QUERY_RESULT_SELECTOR)) {
      return true;
    }
    const md = answerMarkdown(resp);
    if (!md) return false;
    for (const p of md.children) {
      if (p.matches('[data-go-ui],pre,code-block')) continue;
      const txt = (p.textContent || '').trim();
      if (txt.replace(/[。.!！]$/, '') === '【本轮工具已就绪】') return true;
    }
    if (resp.querySelector('.function-block,.function-results-panel,details[data-go-card],[data-call-id]')) {
      // Only skip whole response if there are no normal answer blocks outside tool cards/thoughts.
      const hasProse = [...md.children].some(el =>
        !el.matches(RESPONSE_SKIP_ONLY + ',pre,code-block') &&
        (el.textContent || '').trim().length > 0 &&
        !isCallJsonl(el.textContent || '')
      );
      if (!hasProse) return true;
    }
    return false;
  }

  function collectInlineTextRuns(block) {
    const runs = [];
    let total = 0;
    const walk = node => {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          const text = child.nodeValue || '';
          if (text.length) {
            runs.push({ node: child, start: total, end: total + text.length });
            total += text.length;
          }
        } else if (child.nodeType === 1) {
          if (child.matches(SKIP_ANCESTOR)) {
            continue;
          }
          walk(child);
        }
      }
    };
    walk(block);
    return { runs, text: runs.map(r => r.node.nodeValue).join('') };
  }

  // Pure-DOM inline range replacement (works identically in Chromium and happy-dom).
  function replaceInlineRange(block, start, end, replacementNode) {
    const { runs } = collectInlineTextRuns(block);
    const affected = runs.filter(r => r.end > start && r.start < end);
    if (!affected.length) return false;

    const first = affected[0];
    const last = affected[affected.length - 1];

    if (first === last) {
      const val = first.node.nodeValue || '';
      const a = Math.max(0, start - first.start);
      const b = Math.min(val.length, end - first.start);
      const before = val.slice(0, a);
      const after = val.slice(b);
      const parent = first.node.parentNode;
      if (!parent) return false;
      if (before) parent.insertBefore(document.createTextNode(before), first.node);
      parent.insertBefore(replacementNode, first.node);
      if (after) first.node.nodeValue = after;
      else parent.removeChild(first.node);
      return true;
    }

    // Multi-node marker (e.g. text + <code>path</code> + text).
    const firstVal = first.node.nodeValue || '';
    const firstKeep = firstVal.slice(0, Math.max(0, start - first.start));
    const lastVal = last.node.nodeValue || '';
    const lastKeep = lastVal.slice(Math.min(lastVal.length, end - last.start));

    first.node.nodeValue = firstKeep;
    last.node.nodeValue = lastKeep;

    const cleanupAncestors = [];
    for (let i = 1; i < affected.length - 1; i++) {
      const mid = affected[i].node;
      if (mid.parentElement && mid.parentElement !== block) {
        cleanupAncestors.push(mid.parentElement);
      }
      mid.nodeValue = '';
    }

    // Insert replacementNode at the lowest common ancestor of first.node and last.node
    // (bounded by block) right after first's child under that LCA, preserving exact order.
    let lca = first.node.parentNode;
    while (lca && lca !== block && !lca.contains(last.node)) {
      lca = lca.parentNode;
    }
    if (!lca || !block.contains(lca)) lca = block;
    let anchor = first.node;
    while (anchor.parentNode && anchor.parentNode !== lca) {
      anchor = anchor.parentNode;
    }
    if (anchor.parentNode === lca) {
      lca.insertBefore(replacementNode, anchor.nextSibling);
    } else if (first.node.parentNode) {
      first.node.parentNode.insertBefore(replacementNode, first.node.nextSibling);
    }

    if (!firstKeep && first.node.parentNode) {
      const p = first.node.parentElement;
      first.node.parentNode.removeChild(first.node);
      if (p && p !== block) cleanupAncestors.push(p);
    }
    if (!lastKeep && last.node.parentNode) {
      const p = last.node.parentElement;
      last.node.parentNode.removeChild(last.node);
      if (p && p !== block) cleanupAncestors.push(p);
    }
    for (const el of cleanupAncestors) {
      if (el.isConnected && el !== block && !el.hasAttribute('data-go-ui') &&
          !el.querySelector('[data-go-ui]') && !(el.textContent || '').trim()) {
        el.remove();
      }
    }
    return true;
  }

  function replacePlaceholder(placeholder, card) {
    const source = sourceMarkers.get(placeholder);
    if (source) sourceMarkers.set(card, source);
    placeholder.replaceWith(card);
  }

  async function hydrateImagePlaceholder(placeholder, path, caption, resp) {
    const attachment=/^gemini-screen-[a-f0-9-]{36}\.(?:png|webp|jpg)$/i.test(path);
    const info = attachment
      ? globalThis.GeminiOfficeNative?.answerImage?.(resp,path)
      : await readLocalImage(path,resp);
    if (!resp.contains(placeholder)) return;
    withDomMutation(() => {
      if (info?.dataUrl) {
        imageCards.set(placeholder,{path,caption,info:attachment?{...info,attachment}:info});
      } else {
        const errEl = createImageErrorEl(path, info?.error || '原回执中的图片暂不可用');
        if (attachment) errEl.dataset.goRetryImage=caption || '';
        replacePlaceholder(placeholder, errEl);
      }
    });
  }

  function reconcileImageCards(resp) {
    const seenPaths=new Set(), seenContents=new Set();
    for(const card of resp.querySelectorAll('.go-inline-image,[data-go-image-alias],[data-go-retry-image]')){
      const entry=imageCards.get(card);
      if(!entry)continue;
      const {path,caption,info}=entry;
      const key=pathCacheKey(info.path||path);
      const content=info.sha256||(!info.downscaled&&info.base64);
      const duplicate=seenPaths.has(key)||Boolean(content&&seenContents.has(content));
      seenPaths.add(key);
      if(content)seenContents.add(content);
      if(duplicate===card.hasAttribute('data-go-image-alias')&&!card.hasAttribute('data-go-loading')&&!card.hasAttribute('data-go-retry-image'))continue;
      const next=duplicate?document.createElement('span'):buildImageFigure(path,caption,info);
      if(duplicate){next.dataset.goUi='';next.dataset.goImageAlias='';next.hidden=true;}
      imageCards.set(next,entry);
      replacePlaceholder(card,next);
    }
  }

  async function hydrateExplicitFileChip(placeholder, path, label,resp) {
    const norm = normalizeWindowsPath(path);
    if (!norm) {
      if (placeholder.isConnected) {
        withDomMutation(() => replacePlaceholder(placeholder, createImageErrorEl(path, '文件路径无效')));
      }
      return;
    }
    const stats = await statLocalPaths([norm],resp);
    if (!placeholder.isConnected) return;
    const stat = stats.get(pathCacheKey(norm));
    withDomMutation(() => {
      if (stat && stat.exists) {
        replacePlaceholder(placeholder, createFileChip(norm, stat, label));
      } else if (stat && stat.transientError) {
        const retryEl = document.createElement('span');
        retryEl.className = 'go-inline-image-error';
        retryEl.dataset.goUi = '';
        retryEl.dataset.goRetryFile = '1';
        retryEl.dataset.goMediaPath = norm;
        if (label) retryEl.dataset.goMediaLabel = label;
        retryEl.textContent = (label || baseName(norm)) + '（本机暂不可用，稍后重试）';
        retryEl.title = norm;
        replacePlaceholder(placeholder, retryEl);
      } else {
        const missing = document.createElement('span');
        missing.className = 'go-inline-image-error';
        missing.dataset.goUi = '';
        missing.dataset.goMediaPath = norm;
        missing.textContent = (label || baseName(norm)) + '（文件不存在）';
        missing.title = norm;
        replacePlaceholder(placeholder, missing);
      }
    });
  }

  function getScanBlocks(md) {
    const blocks = [];
    for (const el of md.querySelectorAll('p,li,td,th,dd,blockquote,h1,h2,h3,h4,h5,h6')) {
      if (isSkippedNode(el)) continue;
      // If a <li> or <blockquote> contains child <p>, scan the inner <p> instead of duplicating.
      if ((el.tagName === 'LI' || el.tagName === 'BLOCKQUOTE') && el.querySelector('p')) continue;
      blocks.push(el);
    }
    // Also handle bare text/inline directly inside .markdown (rare in Gemini, common in minimal tests).
    if (!blocks.length && !isSkippedNode(md)) blocks.push(md);
    return blocks;
  }

  async function scanMarkdown(md, resp) {
    if (!md || !md.isConnected) return;
    if (md.closest(RESPONSE_SKIP_ONLY)) return;
    if (scanningMarkdown.has(md)) {
      rescanMarkdown.add(md);
      return;
    }
    scanningMarkdown.add(md);
    try {
      await scanMarkdownOnce(md, resp);
    } finally {
      scanningMarkdown.delete(md);
    }
    if (rescanMarkdown.has(md)) {
      rescanMarkdown.delete(md);
      if (md.isConnected) await scanMarkdown(md, resp);
    }
  }

  async function scanMarkdownOnce(md, resp) {
    if (!md || !md.isConnected) return;
    if (md.closest(RESPONSE_SKIP_ONLY)) return;

    const tasks = [];
    for(const el of md.querySelectorAll('[data-go-retry-image]')){
      tasks.push(hydrateImagePlaceholder(el,el.dataset.goMediaPath,el.dataset.goRetryImage,resp));
    }

    // 0. Retry any explicit file chips that failed due to transient host disconnect.
    for (const retryEl of md.querySelectorAll('[data-go-retry-file="1"]')) {
      const targetPath = retryEl.dataset.goMediaPath || '';
      if (!targetPath) continue;
      tasks.push(hydrateExplicitFileChip(retryEl, targetPath, retryEl.dataset.goMediaLabel || '',resp));
    }

    // 1. Scan broken/local <img> elements (file:///C:/... or C:\...\foo.png).
    for (const img of md.querySelectorAll('img:not([data-go-ui]):not([data-go-media-done])')) {
      if (isSkippedNode(img) || processedNodes.has(img)) continue;
      const rawSrc = img.getAttribute('src') || '';
      const norm = normalizeWindowsPath(rawSrc);
      if (!norm || !IMAGE_EXT_RE.test(norm)) continue;
      processedNodes.add(img);
      const caption = (img.getAttribute('alt') || '').trim();
      const placeholder = createImagePlaceholder(norm, caption);
      withDomMutation(() => {
        img.setAttribute('data-go-media-done', '1');
        img.hidden = true;
        img.style.display = 'none';
        img.after(placeholder);
      });
      tasks.push(hydrateImagePlaceholder(placeholder, norm, caption, resp));
    }

    // 2. Scan explicit 【展示图片：...】 and 【打开文件：...】 markers inside blocks.
    const blocks = getScanBlocks(md);
    for (const block of blocks) {
      if (!block.isConnected || isSkippedNode(block)) continue;
      const { text } = collectInlineTextRuns(block);
      if (!text || isCallJsonl(text)) continue;
      if (text.indexOf('【') >= 0 && (text.indexOf('展示图片') >= 0 || text.indexOf('打开文件') >= 0)) {
        const markers = parseMarkers(text);
        if (markers.length) {
          // Replace back-to-front so offsets remain exact.
          for (let i = markers.length - 1; i >= 0; i--) {
            const mk = markers[i];
            if (mk.kind === 'image') {
              const targetPath = mk.normalizedPath || mk.path;
              const placeholder = createImagePlaceholder(targetPath, mk.caption);
              const replaced = withDomMutation(() => replaceInlineRange(block, mk.index, mk.index + mk.length, placeholder));
              if (replaced) {
                sourceMarkers.set(placeholder, {response: resp, raw: mk.raw});
                tasks.push(hydrateImagePlaceholder(placeholder, targetPath, mk.caption, resp));
              }
            } else {
              const targetPath = mk.normalizedPath || mk.path;
              const placeholder = document.createElement('span');
              placeholder.className = 'go-file-chip';
              placeholder.dataset.goUi = '';
              placeholder.dataset.goLoading = '1';
              placeholder.textContent = mk.label || baseName(targetPath);
              const replaced = withDomMutation(() => replaceInlineRange(block, mk.index, mk.index + mk.length, placeholder));
              if (replaced) {
                sourceMarkers.set(placeholder, {response: resp, raw: mk.raw});
                tasks.push(hydrateExplicitFileChip(placeholder, targetPath, mk.label,resp));
              }
            }
          }
        }
      }
    }

    // 3. Auto-detect local paths in <a href="file:///...">, inline <code>, and plain text.
    const candidates = [];
    const statTargets = [];

    // 3a. <a href="file:///...">
    for (const a of md.querySelectorAll('a[href]:not([data-go-ui]):not([data-go-media-done])')) {
      if (isSkippedNode(a) || processedNodes.has(a)) continue;
      const href = a.getAttribute('href') || '';
      const norm = normalizeWindowsPath(href);
      if (!norm || a.querySelector('[data-go-ui]')) continue;
      const rawLabel = (a.textContent || '').trim();
      const label = rawLabel && !/^file:\/\/\//i.test(rawLabel) && pathCacheKey(rawLabel) !== pathCacheKey(norm)
        ? rawLabel : '';
      candidates.push({ kind: 'link', el: a, norm, label });
      statTargets.push(norm);
    }

    // 3b. Inline <code> (never inside <pre> or <code-block>)
    for (const code of md.querySelectorAll('code:not([data-go-ui]):not([data-go-media-done])')) {
      if (isSkippedNode(code) || processedNodes.has(code) || code.closest('a')) continue;
      const rawText = (code.textContent || '').trim();
      if (!rawText || rawText.length > 500 || isCallJsonl(rawText)) continue;
      const norm = normalizeWindowsPath(rawText);
      if (!norm) continue;
      candidates.push({ kind: 'code', el: code, norm });
      statTargets.push(norm);
    }

    // 3c. Plain text nodes inside blocks
    const scannedTextNodes = [];
    for (const block of blocks) {
      if (!block.isConnected || isSkippedNode(block)) continue;
      const fullText = block.textContent || '';
      if (isCallJsonl(fullText)) continue;
      const textNodes = [];
      const walkPlain = node => {
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.nodeType === 3) {
            if (processedText.get(child)!==child.nodeValue && child.nodeValue &&
                (child.nodeValue.indexOf(':\\') >= 0 || child.nodeValue.indexOf(':/') >= 0 || /file:\/\/\//i.test(child.nodeValue))) {
              textNodes.push(child);
            }
          } else if (child.nodeType === 1) {
            if (child.matches('a,code,pre,code-block,button,svg,script,style,[data-go-ui],[data-go-media-done],[data-go-folded],[data-go-chain-hidden]')) {
              continue;
            }
            walkPlain(child);
          }
        }
      };
      walkPlain(block);

      for (const tn of textNodes) {
        scannedTextNodes.push(tn);
        const matches = extractPaths(tn.nodeValue || '');
        if (!matches.length) continue;
        candidates.push({ kind: 'text', node: tn, block, matches });
        for (const mt of matches) {
          statTargets.push(mt.normalized);
          if (mt.fallback) statTargets.push(mt.fallback.normalized);
        }
      }
    }

    const transientNodes = new Set();
    if (statTargets.length) {
      const stats = await statLocalPaths(statTargets,resp);
      const previewOrChip=(path,stat,label)=>{
        const resolved=stat.resolved||path;
        if(stat.isDir||!IMAGE_EXT_RE.test(resolved))return createFileChip(path,stat,label);
        const el=createImagePlaceholder(resolved,label);
        tasks.push(hydrateImagePlaceholder(el,resolved,label,resp));
        return el;
      };
      const chippedOnBlock = new WeakMap();
      const markChipped = (container, key) => {
        let set = chippedOnBlock.get(container);
        if (!set) { set = new Set(); chippedOnBlock.set(container, set); }
        if (set.has(key)) return false;
        set.add(key);
        return true;
      };

      withDomMutation(() => {
        for (const cand of candidates) {
          if (cand.kind === 'link') {
            if (!cand.el.isConnected || isSkippedNode(cand.el) || processedNodes.has(cand.el)) continue;
            const stat = stats.get(pathCacheKey(cand.norm));
            if (stat?.transientError) continue;
            processedNodes.add(cand.el);
            cand.el.setAttribute('data-go-media-done', '1');
            if (!stat || !stat.exists) continue;
            const canonicalKey = pathCacheKey(stat.resolved || cand.norm);
            cand.el.hidden = true;
            cand.el.style.display = 'none';
            const card=previewOrChip(cand.norm,stat,cand.label);
            sourceMarkers.set(card,{response:resp,raw:cand.el.textContent||cand.norm});
            cand.el.after(card);
            const ownerBlock = cand.el.closest('p,li,td,th,dd,blockquote') || md;
            markChipped(ownerBlock, canonicalKey);
          } else if (cand.kind === 'code') {
            if (!cand.el.isConnected || isSkippedNode(cand.el) || processedNodes.has(cand.el)) continue;
            const stat = stats.get(pathCacheKey(cand.norm));
            if (stat?.transientError) continue;
            processedNodes.add(cand.el);
            cand.el.setAttribute('data-go-media-done', '1');
            if (!stat || !stat.exists) continue;
            const canonicalKey = pathCacheKey(stat.resolved || cand.norm);
            const ownerBlock = cand.el.closest('p,li,td,th,dd,blockquote') || md;
            if (!markChipped(ownerBlock, canonicalKey)) continue;
            cand.el.after(document.createTextNode(' '), previewOrChip(cand.norm, stat, ''));
          } else if (cand.kind === 'text') {
            if (!cand.node.isConnected || isSkippedNode(cand.node) || processedText.get(cand.node)===cand.node.nodeValue) continue;
            let hadTransient = false;
            const validMatches = [];
            for (const mt of cand.matches) {
              let chosen = mt;
              let stat = stats.get(pathCacheKey(mt.normalized));
              if (stat?.transientError) hadTransient = true;
              if ((!stat || !stat.exists) && mt.fallback) {
                const fbStat = stats.get(pathCacheKey(mt.fallback.normalized));
                if (fbStat?.transientError) hadTransient = true;
                if (fbStat && fbStat.exists) {
                  chosen = mt.fallback;
                  stat = fbStat;
                }
              }
              if (!stat || !stat.exists) continue;
              const canonicalKey = pathCacheKey(stat.resolved || chosen.normalized);
              if (!markChipped(cand.block, canonicalKey)) continue;
              validMatches.push({ mt: chosen, stat });
            }
            if (hadTransient && !validMatches.length) {
              transientNodes.add(cand.node);
              continue;
            }
            if (!validMatches.length) continue;
            const currentNode = cand.node;
            for (let i = validMatches.length - 1; i >= 0; i--) {
              const { mt, stat } = validMatches[i];
              const curVal = currentNode.nodeValue || '';
              if (mt.end > curVal.length) continue;
              const before = curVal.slice(0, mt.end);
              const after = curVal.slice(mt.end);
              currentNode.nodeValue = before;
              const parent = currentNode.parentNode;
              if (!parent) break;
              const nextSib = currentNode.nextSibling;
              const space = document.createTextNode(' ');
              const chip = previewOrChip(mt.normalized, stat, '');
              parent.insertBefore(space, nextSib);
              parent.insertBefore(chip, nextSib);
              if (after) {
                const afterNode = document.createTextNode(after);
                processedText.set(afterNode,afterNode.nodeValue);
                parent.insertBefore(afterNode, nextSib);
              }
            }
          }
        }
      });
    }

    withDomMutation(() => {
      for (const tn of scannedTextNodes) {
        if (!transientNodes.has(tn)) processedText.set(tn,tn.nodeValue);
      }
    });

    if (tasks.length) await Promise.all(tasks);
    withDomMutation(()=>reconcileImageCards(resp));
    if(md.isConnected && !md.querySelector('img,.go-inline-image,.go-inline-image-error') &&
       /【答复】|截图|附图|图片|截屏|screenshot|attached image/i.test(md.textContent||'')){
      const info=globalThis.GeminiOfficeNative?.answerImage?.(resp);
      if(info?.dataUrl){
        const entry={path:info.name,caption:'',info:{...info,attachment:true}};
        const fig=buildImageFigure(entry.path,'',entry.info);
        imageCards.set(fig,entry);
        withDomMutation(()=>md.append(fig));
      }
    }
  }

  async function scan(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    const explicitScope = !!root;
    const responses = [];
    if (scope.nodeType === 1 && scope.matches?.(DOM.modelResponse)) {
      responses.push(scope);
    } else {
      for (const resp of scope.querySelectorAll(DOM.modelResponse)) {
        responses.push(resp);
      }
    }
    if (!responses.length) return;

    const busy = !explicitScope && isGenerating();
    const latestResp = responses[responses.length - 1];
    const jobs = [];

    for (const resp of responses) {
      if (busy && resp === latestResp) continue;
      if (resp.closest('[data-go-folded],[data-go-chain-hidden],[data-go-ui]')) continue;
      if (isToolCallResponse(resp)) continue;
      const md = answerMarkdown(resp);
      if (!md) continue;
      jobs.push(scanMarkdown(md, resp));
    }

    if (jobs.length) await Promise.all(jobs);
  }

  let wasGenerating = false;
  let pendingPostGenScan = false;

  function flush() {
    scheduled = false;
    const all = fullScanPending;
    const changed = [...changedResponses];
    changedResponses.clear();
    fullScanPending = false;
    if (isGenerating()) {
      wasGenerating = true;
      pendingPostGenScan = true;
      if (all) {
        void scan();
        return;
      }
      const active = [...document.querySelectorAll(DOM.modelResponse)].at(-1);
      for (const response of changed) {
        if (!response.isConnected) continue;
        if (response !== active) void scan(response);
      }
      return;
    }
    wasGenerating = false;
    pendingPostGenScan = false;
    if (all) {
      void scan();
      return;
    }
    for (const response of changed) {
      if (!response.isConnected) continue;
      void scan(response);
    }
  }

  function schedule() {
    fullScanPending = true;
    queueScan();
  }

  let mediaRaf = null;
  function queueScan() {
    if (scheduled) return;
    scheduled = true;
    if (document.hidden || typeof requestAnimationFrame !== 'function') {
      setTimeout(flush, document.hidden ? 140 : 100);
      return;
    }
    mediaRaf = requestAnimationFrame(() => {
      mediaRaf = null;
      flush();
    });
  }

  const EDITOR_EXCLUDE_SELECTOR = DOM.editorExclude;
  function isEditorMutationTarget(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    if (el.isContentEditable) return true;
    return Boolean(el.matches?.(EDITOR_EXCLUDE_SELECTOR) || el.closest?.(EDITOR_EXCLUDE_SELECTOR));
  }

  function shouldIgnoreMutation(m) {
    if (mutating) return true;
    if (isEditorMutationTarget(m.target)) return true;
    const target = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
    if (!target) return true;
    if (target.closest('[data-go-ui],.go-lightbox')) return true;
    if (m.type === 'childList') {
      const nodes = [...m.addedNodes, ...m.removedNodes];
      if (nodes.length && nodes.every(n =>
        (n.nodeType === 1 && (n.hasAttribute('data-go-ui') || n.closest?.('[data-go-ui],.go-lightbox'))) ||
        (n.nodeType === 3 && n.parentElement?.closest?.('[data-go-ui],.go-lightbox'))
      )) {
        return true;
      }
    }
    return false;
  }

  function isRelevantMutation(m) {
    if (shouldIgnoreMutation(m)) return false;
    const target = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
    if (!target) return false;
    if (m.type === 'attributes') {
      if (m.attributeName === 'aria-label' && target.matches?.('button')) {
        return /停止|stop|发送|send/i.test(target.getAttribute('aria-label') || '');
      }
      if (m.attributeName === 'aria-busy') {
        return target.getAttribute('aria-busy') !== 'true' && !!target.closest?.(RESPONSE_OR_ROW_SELECTOR);
      }
      // Only rescan when the user expands a previously collapsed group (avoids feedback loop with conversation-view folding!).
      if (m.attributeName === 'data-go-group-expanded') {
        return target.hasAttribute('data-go-group-expanded') && !!target.closest(RESPONSE_OR_ROW_SELECTOR);
      }
      return false;
    }
    if (target.closest(DOM.modelResponse)) return true;
    if (m.type === 'childList') {
      if ([...m.addedNodes,...m.removedNodes].some(n => n.nodeType === 1 &&
          (n.matches?.(GENERATING_SELECTOR) || n.querySelector?.(GENERATING_SELECTOR)))) return true;
      for (const n of m.addedNodes) {
        if (n.nodeType === 1 && (n.matches?.(RESPONSE_ADDED_SELECTOR) ||
            n.querySelector?.(DOM.modelResponse))) {
          return true;
        }
      }
    }
    return false;
  }

  let mediaObserver = null;
  let composerAttrObserver = null;
  let mountObserver = null;
  let observedRoot = null;
  let observedComposer = null;
  const MEDIA_OBSERVER_OPTS = {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['aria-label', 'aria-busy', 'data-go-group-expanded']
  };
  const COMPOSER_ATTR_OPTS = {
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-label']
  };

  function resolveMediaObserveRoot() {
    return document.querySelector(DOM.chatWindow)
      || document.querySelector('main')
      || document.body
      || document.documentElement
      || document;
  }

  function attachScopedMediaObservers() {
    if (!mediaObserver) return;
    const nextRoot = resolveMediaObserveRoot();
    const isChatWin = nextRoot?.tagName?.toLowerCase?.() === DOM.chatWindow;
    if (nextRoot && nextRoot !== observedRoot) {
      mediaObserver.disconnect();
      mediaObserver.observe(nextRoot, MEDIA_OBSERVER_OPTS);
      observedRoot = nextRoot;
      observedComposer = null;
    }
    const composer = document.querySelector(DOM.composer);
    if (composer && observedRoot && !observedRoot.contains?.(composer)) {
      if (composer !== observedComposer && composerAttrObserver) {
        composerAttrObserver.disconnect();
        composerAttrObserver.observe(composer, COMPOSER_ATTR_OPTS);
        observedComposer = composer;
      }
    } else if (observedComposer && composerAttrObserver) {
      composerAttrObserver.disconnect();
      observedComposer = null;
    }
    if (isChatWin) {
      if (mountObserver) { mountObserver.disconnect(); mountObserver = null; }
    } else if (!mountObserver && (document.documentElement || document)) {
      mountObserver = new MutationObserver(muts => {
        for (let i = 0; i < muts.length; i++) {
          const m = muts[i];
          if (isEditorMutationTarget(m.target) || !m.addedNodes?.length) continue;
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            const tag = n.tagName?.toLowerCase?.();
            if (tag === DOM.chatWindow || tag === 'main' || tag === DOM.inputArea || n.classList?.contains?.(DOM.inputAreaClass) || n.querySelector?.(OBSERVE_MOUNT_SELECTOR)) {
              attachScopedMediaObservers();
              return;
            }
          }
        }
      });
      mountObserver.observe(document.documentElement || document, { childList: true, subtree: true });
    }
  }

  function startObserver() {
    if (typeof MutationObserver !== 'function') return;
    const handleMutations = mutations => {
      if (!observedRoot?.isConnected) attachScopedMediaObservers();
      let hasNonEditor = false;
      for (let i = 0; i < mutations.length; i++) {
        if (!isEditorMutationTarget(mutations[i].target)) { hasNonEditor = true; break; }
      }
      if (!hasNonEditor) return;
      // Stay completely idle during active streaming generation on the latest response
      // and run a single coalesced scan once generation finishes.
      const generatingNow = isGenerating();
      if (generatingNow) {
        wasGenerating = true;
        pendingPostGenScan = true;
        let latestResp = null;
        let latestResolved = false;
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          if (m.type === 'characterData' || isEditorMutationTarget(m.target)) continue;
          const target = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
          const response = target?.closest?.(DOM.modelResponse);
          if (!response) continue;
          const row = response.closest?.(DOM.conversationRow);
          if (row && !row.nextElementSibling) continue;
          if (!latestResolved) {
            latestResp = [...document.querySelectorAll(DOM.modelResponse)].at(-1) || null;
            latestResolved = true;
          }
          if (response === latestResp) continue;
          if (isRelevantMutation(m)) {
            changedResponses.add(response);
            queueScan();
          }
        }
        return;
      }
      if (wasGenerating) {
        wasGenerating = false;
        if (pendingPostGenScan || changedResponses.size) {
          pendingPostGenScan = false;
          const latest=[...document.querySelectorAll(DOM.modelResponse)].at(-1);
          if(latest)changedResponses.add(latest);
          queueScan();
        }
      }
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (isRelevantMutation(m)) {
          const target = m.target.nodeType === 1 ? m.target : m.target.parentElement;
          const response = target?.closest(DOM.modelResponse);
          if (!response) {
            schedule();
            return;
          }
          changedResponses.add(response);
          queueScan();
        }
      }
    };
    mediaObserver = new MutationObserver(handleMutations);
    composerAttrObserver = new MutationObserver(handleMutations);
    attachScopedMediaObservers();
  }

  function clearCache() {
    imageCache.clear();
    statCache.clear();
  }

  function onRoute() {
    changedResponses.clear();
    closeLightbox();
    attachScopedMediaObservers();
    schedule();
  }

  globalThis.GeminiOfficeInlineMedia = {
    sourceMarker(node, response) {
      const source = sourceMarkers.get(node);
      if (source && source.response === response) return source.raw;
    },
    scan,
    parseMarkers,
    extractPaths,
    openLightbox,
    closeLightbox,
    clearCache
  };

  startObserver();
  document.addEventListener('gemini-office:answer-image-ready',()=>{
    const response=[...document.querySelectorAll(DOM.modelResponse)].at(-1);
    if(response){changedResponses.add(response);queueScan();}
  });
  window.addEventListener('gemini-office:native-phase',()=>{
    if(pendingPostGenScan && !isGenerating()){
      wasGenerating=false;pendingPostGenScan=false;
      const latest=[...document.querySelectorAll(DOM.modelResponse)].at(-1);
      if(latest){changedResponses.add(latest);queueScan();}
    }
  });
  document.addEventListener('gemini-office:route', onRoute);
  window.addEventListener('popstate', onRoute);
  globalThis.GeminiOfficeWorkspace?.onChange?.(schedule, 'conversation');
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { attachScopedMediaObservers(); schedule(); }, { once: true });
  } else {
    schedule();
  }
})();
